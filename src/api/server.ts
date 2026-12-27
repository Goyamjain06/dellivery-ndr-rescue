import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Logger } from "pino";
import { z } from "zod";
import type { Config } from "../config.js";
import { ACTIONS, brandConfigSchema, resolveBrandConfig } from "../core/brands.js";
import type { BusEvent, EventBus } from "../core/events.js";
import type { Ingestor } from "../core/ingest.js";
import { computeMetrics } from "../core/metrics.js";
import { ConflictError, NotFoundError, type Orchestrator } from "../core/orchestrator.js";
import type { Scheduler } from "../core/scheduler.js";
import type { Db } from "../db/index.js";
import type { ConversationRow, MessageRow, Repo } from "../db/repo.js";
import { TmsHttpError, TmsUnavailableError, type TmsClientRegistry } from "../tms/client.js";
import type { NdrEvent } from "../tms/types.js";
import { maskPhone } from "../core/pii.js";

export interface AppDeps {
  config: Config;
  logger: Logger;
  db: Db;
  repo: Repo;
  orchestrator: Orchestrator;
  tms: TmsClientRegistry;
  bus: EventBus;
  ingestor: Ingestor | null;
  scheduler: Scheduler | null;
  webDist?: string;
}

const slotEnum = z.enum(["morning", "afternoon", "evening"]);
const outcomeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reattempt"), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), slot: slotEnum }),
  z.object({
    action: z.literal("address_update"),
    line1: z.string().min(3),
    landmark: z.string().default(""),
    pincode: z.string().regex(/^\d{6}$/),
    city: z.string().min(2),
  }),
  z.object({ action: z.literal("prepaid") }),
  z.object({ action: z.literal("rto"), reason: z.string().min(2).default("Confirmed by NDR desk") }),
  z.object({ action: z.literal("opt_out") }),
]);

export async function buildApp(d: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: d.logger as unknown as FastifyBaseLogger,
    // Per-request access logs would carry chat tokens in URLs; app events are logged explicitly instead.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    trustProxy: true,
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof z.ZodError)
      return reply.status(400).send({ error: "invalid_request", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    if (err instanceof NotFoundError) return reply.status(404).send({ error: "not_found", message: err.message });
    if (err instanceof ConflictError) return reply.status(409).send({ error: "conflict", message: err.message });
    if (err instanceof TmsHttpError) return reply.status(err.status === 404 ? 404 : 502).send({ error: "tms_error", code: err.code, message: err.message });
    if (err instanceof TmsUnavailableError) return reply.status(503).send({ error: "tms_unavailable", message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: "bad_request", message: err.message });
    req.log.error({ err: err.message, stack: err.stack?.split("\n").slice(0, 4).join(" | ") }, "request failed");
    return reply.status(500).send({ error: "internal_error" });
  });

  // ------------------------------------------------------------ health
  app.get("/healthz", async () => {
    await d.db.query("SELECT 1");
    return {
      ok: true,
      db: d.db.kind,
      evalHooks: d.config.EVAL_HOOKS_ENABLED,
      llm: Boolean(d.config.LLM_ENABLED && d.config.LLM_API_KEY),
      lastPoll: d.ingestor?.lastPoll ?? null,
      lastFullPoll: d.ingestor?.lastFullPoll ?? null,
      pollInProgress: d.ingestor?.current ?? null,
    };
  });

  // ------------------------------------------------------------ eval hooks (spec'd by the evaluators; keep exactly)
  if (d.config.EVAL_HOOKS_ENABLED) {
    const startBody = z.object({ awb: z.string().min(3), tms_api_key: z.string().min(8) });
    app.post("/api/eval/conversations", async (req, reply) => {
      const { awb, tms_api_key } = startBody.parse(req.body);
      const tenant = await d.repo.upsertTenant(tms_api_key, "eval");
      const ndr = await d.tms.get(tms_api_key).getNdrByAwb(awb);
      if (!ndr) return reply.status(404).send({ error: "not_found", message: `No NDR for AWB ${awb}` });
      const { conversation, messages } = await d.orchestrator.startConversation(tenant, ndr, { source: "eval", isEval: true });
      return reply.status(200).send({ conversation_id: conversation.id, status: conversation.status, messages: messages.map(msgOut) });
    });

    const msgBody = z.object({ text: z.string().min(1).max(2000) });
    app.post<{ Params: { id: string } }>("/api/eval/conversations/:id/messages", async (req) => {
      const { text } = msgBody.parse(req.body);
      const { conversation, messages } = await d.orchestrator.handleCustomerMessage(req.params.id, text);
      return { conversation_id: conversation.id, status: conversation.status, messages: messages.map(msgOut) };
    });

    /** Extra (not in the spec): simulate silence. 1st call sends the reminder, 2nd hands off to ops. */
    app.post<{ Params: { id: string } }>("/api/eval/conversations/:id/silence", async (req) => {
      const conv = await d.repo.getConversation(req.params.id);
      if (!conv) throw new NotFoundError("conversation not found");
      const before = (await d.repo.listMessages(conv.id)).length;
      if (!conv.reminder_sent_at) await d.orchestrator.sendReminder(conv);
      else await d.orchestrator.handOffForNoReply(conv);
      const after = await d.repo.listMessages(conv.id);
      const fresh = (await d.repo.getConversation(conv.id))!;
      return { conversation_id: conv.id, status: fresh.status, ops_reason: fresh.ops_reason, messages: after.slice(before).map(msgOut) };
    });

    app.get<{ Params: { id: string } }>("/api/eval/conversations/:id", async (req) => {
      const conv = await d.repo.getConversation(req.params.id);
      if (!conv) throw new NotFoundError("conversation not found");
      const [messages, timeline] = await Promise.all([d.repo.listMessages(conv.id), d.repo.listTimeline(conv.tenant_id, conv.awb)]);
      return { conversation_id: conv.id, status: conv.status, outcome: conv.outcome, messages: messages.map(msgOut), timeline };
    });
  }

  // ------------------------------------------------------------ TMS webhook (ndr.created)
  app.post("/api/webhooks/tms", async (req, reply) => {
    if (!d.ingestor) return reply.status(503).send({ error: "ingestion_disabled" });
    const body = req.body as Record<string, unknown> | null;
    const candidate = (body?.data ?? body?.ndr ?? body) as Partial<NdrEvent> | null;
    if (!candidate?.ndr_id || !candidate?.awb) return reply.status(400).send({ error: "invalid_event" });
    const r = await d.ingestor.ingestOne(candidate as NdrEvent, "webhook");
    return reply.status(202).send({ accepted: true, inserted: r.inserted });
  });

  // ------------------------------------------------------------ customer web chat (token in the link = access)
  app.get<{ Params: { token: string } }>("/api/chat/:token", async (req) => {
    const conv = await convByToken(d.repo, req.params.token);
    const messages = await d.repo.listMessages(conv.id);
    return {
      brand: conv.brand,
      awb: conv.awb,
      status: conv.status,
      optedOut: conv.status === "opted_out",
      messages: messages.map((m) => ({ id: m.id, from: m.author === "customer" ? "me" : m.author, text: m.text, at: m.created_at })),
    };
  });
  app.post<{ Params: { token: string } }>("/api/chat/:token/messages", async (req) => {
    const conv = await convByToken(d.repo, req.params.token);
    const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).parse(req.body);
    const { messages } = await d.orchestrator.handleCustomerMessage(conv.id, text);
    return { messages: messages.map((m) => ({ id: m.id, from: m.author, text: m.text, at: m.created_at })) };
  });
  app.get<{ Params: { token: string } }>("/api/chat/:token/stream", async (req, reply) => {
    const conv = await convByToken(d.repo, req.params.token);
    sse(req, reply, d.bus, (e) => (e.type === "message.created" || e.type === "conversation.updated") && e.conversationId === conv.id);
  });

  // ------------------------------------------------------------ ops console API
  await app.register(async (ops) => {
    ops.addHook("onRequest", async (req, reply) => {
      if (!d.config.CONSOLE_TOKEN) return;
      const q = req.query as Record<string, string | undefined>;
      const token = (req.headers["x-console-token"] as string | undefined) ?? q.token;
      if (token !== d.config.CONSOLE_TOKEN) return reply.status(401).send({ error: "unauthorized" });
    });

    ops.get("/api/console/session", async () => ({
      ok: true,
      authRequired: Boolean(d.config.CONSOLE_TOKEN),
      evalHooks: d.config.EVAL_HOOKS_ENABLED,
      opsContact: d.config.OPS_CONTACT,
    }));

    ops.get("/api/console/conversations", async (req) => {
      const q = z
        .object({
          status: z.string().optional(),
          reason: z.string().optional(),
          brand: z.string().optional(),
          lang: z.string().optional(),
          mode: z.string().optional(),
          outcome: z.enum(["rescued", "rto"]).optional(),
          q: z.string().optional(),
          include_eval: z.enum(["0", "1"]).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          offset: z.coerce.number().int().min(0).default(0),
        })
        .parse(req.query);
      const { rows, total } = await d.repo.listConversations({ ...q, includeEval: q.include_eval === "1" });
      const counts = await d.repo.queueCounts(q.include_eval === "1");
      return { total, counts, conversations: rows.map(convSummary) };
    });

    ops.get<{ Params: { id: string } }>("/api/console/conversations/:id", async (req) => {
      const conv = await d.repo.getConversation(req.params.id);
      if (!conv) throw new NotFoundError("conversation not found");
      const [messages, timeline, writebacks, ndr] = await Promise.all([
        d.repo.listMessages(conv.id),
        d.repo.listTimeline(conv.tenant_id, conv.awb),
        d.repo.writebacksForAwb(conv.tenant_id, conv.awb),
        d.repo.getNdr(conv.tenant_id, conv.ndr_id),
      ]);
      return {
        conversation: { ...convSummary(conv), state: conv.state, chat_url: `/chat/${conv.chat_token}` },
        shipment: ndr && {
          ndr_id: ndr.ndr_id,
          awb: ndr.awb,
          brand: ndr.brand,
          reason_code: ndr.reason_code,
          courier_remark: ndr.courier_remark,
          attempt_no: ndr.attempt_no,
          attempted_at: ndr.attempted_at,
          payment_mode: ndr.payment_mode,
          cod_amount: ndr.cod_amount,
          items: ndr.items,
          customer: { name: ndr.customer.name, phone: maskPhone(ndr.customer.phone), preferred_language: ndr.customer.preferred_language },
          address: ndr.address,
        },
        messages: messages.map((m) => ({ id: m.id, author: m.author, text: m.text, lang: m.lang, at: m.created_at, meta: m.meta })),
        timeline,
        writebacks: writebacks.map((w) => ({
          id: w.id,
          action: w.action,
          payload: w.payload,
          status: w.status,
          attempts: w.attempts,
          last_error: w.last_error,
          idempotency_key: w.idempotency_key,
          actor: w.actor,
          created_at: w.created_at,
          updated_at: w.updated_at,
        })),
      };
    });

    const agentBody = z.object({ agent: z.string().trim().min(1).max(60).default("NDR desk") });
    ops.post<{ Params: { id: string } }>("/api/console/conversations/:id/takeover", async (req) => {
      const { agent } = agentBody.parse(req.body ?? {});
      return convSummary(await d.orchestrator.takeover(req.params.id, agent));
    });
    ops.post<{ Params: { id: string } }>("/api/console/conversations/:id/release", async (req) => {
      const { agent } = agentBody.parse(req.body ?? {});
      return convSummary(await d.orchestrator.release(req.params.id, agent));
    });
    ops.post<{ Params: { id: string } }>("/api/console/conversations/:id/messages", async (req) => {
      const { agent, text } = agentBody.extend({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
      const m = await d.orchestrator.opsMessage(req.params.id, agent, text);
      return { id: m.id };
    });
    ops.post<{ Params: { id: string } }>("/api/console/conversations/:id/actions", async (req) => {
      const body = agentBody.extend({ outcome: outcomeSchema, notify_customer: z.boolean().default(true) }).parse(req.body);
      const { result, conversation } = await d.orchestrator.opsAction(req.params.id, body.agent, body.outcome, body.notify_customer);
      return { result, conversation: convSummary(conversation) };
    });

    ops.get("/api/console/metrics", async (req) => {
      const q = z.object({ include_eval: z.enum(["0", "1"]).optional(), since: z.string().datetime().optional() }).parse(req.query);
      return computeMetrics(d.db, d.config, { includeEval: q.include_eval === "1", sinceIso: q.since ?? null });
    });

    ops.get("/api/console/health", async () => ({
      tms: d.tms.allStats(),
      lastPoll: d.ingestor?.lastPoll ?? null,
      llm: { enabled: Boolean(d.config.LLM_ENABLED && d.config.LLM_API_KEY), model: d.config.LLM_MODEL },
      db: d.db.kind,
      reminderAfterMin: d.config.REMINDER_AFTER_MIN,
      handoffAfterReminderMin: d.config.HANDOFF_AFTER_REMINDER_MIN,
    }));

    ops.get("/api/console/ndrs", async (req) => {
      const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
      const tenant = d.ingestor?.tenant ?? (await d.repo.defaultTenant());
      if (!tenant) return { total: 0, uncontacted: 0, ndrs: [] };
      const counts = await d.repo.countNdrs(tenant.id);
      return { ...counts, ndrs: await d.repo.listUncontactedNdrs(tenant.id, q.limit, q.offset) };
    });

    ops.post("/api/console/ndrs/start", async (req) => {
      const body = z.object({ ndr_ids: z.array(z.string()).max(200).optional(), count: z.number().int().min(1).max(200).optional() }).parse(req.body ?? {});
      const tenant = d.ingestor?.tenant ?? (await d.repo.defaultTenant());
      if (!tenant) throw new ConflictError("No default TMS tenant configured (set TMS_API_KEY)");
      const ids = body.ndr_ids ?? (await d.repo.listUncontactedNdrs(tenant.id, body.count ?? 20)).map((n) => n.ndr_id);
      let started = 0;
      for (const id of ids) {
        const ndr = await d.repo.getNdr(tenant.id, id);
        if (!ndr) continue;
        await d.orchestrator.startConversation(tenant, ndr, { source: "ops_bulk" });
        started++;
      }
      return { started };
    });

    /** Demo helper: create a fresh NDR in the sandbox and open its conversation. */
    ops.post("/api/console/demo/ndr", async (req) => {
      const body = z
        .object({
          reason_code: z.enum(["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"]),
          language: z.enum(["en", "hi", "hinglish", "ta"]).optional(),
          customer_name: z.string().min(2).max(60).default("Demo Customer"),
        })
        .parse(req.body);
      const tenant = d.ingestor?.tenant ?? (await d.repo.defaultTenant());
      if (!tenant) throw new ConflictError("No default TMS tenant configured (set TMS_API_KEY)");
      const tms = d.tms.get(tenant.api_key);
      const ndr = await tms.request<NdrEvent>("POST", "/v1/sandbox/ndr", { body: body, idempotencyKey: `demo:${Date.now()}:${Math.random()}` });
      const { conversation } = await d.orchestrator.startConversation(tenant, ndr, { source: "demo" });
      return { conversation_id: conversation.id, chat_url: `/chat/${conversation.chat_token}` };
    });

    ops.get("/api/console/brands", async () => {
      const stored = new Map((await d.repo.brandConfigs()).map((r) => [r.brand, r.config]));
      const brands = await d.repo.knownBrands();
      return { actions: ACTIONS, brands: brands.map((b) => resolveBrandConfig(b, stored.get(b))) };
    });
    ops.put<{ Params: { brand: string } }>("/api/console/brands/:brand", async (req) => {
      const cfg = brandConfigSchema.parse(req.body);
      await d.repo.upsertBrandConfig(req.params.brand, cfg);
      d.orchestrator.invalidateBrandCache();
      return resolveBrandConfig(req.params.brand, cfg);
    });

    ops.get("/api/console/stream", async (req, reply) => {
      sse(req, reply, d.bus, () => true);
    });
  });

  // ------------------------------------------------------------ web app (console + customer chat)
  const dist = d.webDist ?? resolve(process.cwd(), "web/dist");
  if (existsSync(join(dist, "index.html"))) {
    await app.register(fastifyStatic, { root: dist, prefix: "/", wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) return reply.sendFile("index.html");
      return reply.status(404).send({ error: "not_found" });
    });
  }

  return app;
}

// ------------------------------------------------------------ helpers

function msgOut(m: MessageRow) {
  return { text: m.text };
}

function convSummary(c: ConversationRow & { last_text?: string | null; last_author?: string | null }) {
  return {
    id: c.id,
    awb: c.awb,
    ndr_id: c.ndr_id,
    brand: c.brand,
    reason_code: c.reason_code,
    city: c.city,
    customer: c.customer_label,
    lang: c.lang,
    status: c.status,
    mode: c.mode,
    assignee: c.assignee,
    ops_reason: c.ops_reason,
    outcome: c.outcome,
    is_eval: c.is_eval,
    cod_amount: c.cod_amount,
    created_at: c.created_at,
    first_contact_at: c.first_contact_at,
    first_reply_at: c.first_reply_at,
    reminder_sent_at: c.reminder_sent_at,
    resolved_at: c.resolved_at,
    updated_at: c.updated_at,
    last_text: c.last_text ?? null,
    last_author: c.last_author ?? null,
  };
}

async function convByToken(repo: Repo, token: string) {
  if (!/^[\w-]{16,64}$/.test(token)) throw new NotFoundError("chat not found");
  const conv = await repo.getConversationByToken(token);
  if (!conv) throw new NotFoundError("chat not found");
  return conv;
}

function sse(req: FastifyRequest, reply: FastifyReply, bus: EventBus, filter: (e: BusEvent) => boolean) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(`retry: 3000\n\n`);
  const unsubscribe = bus.subscribe((e) => {
    if (filter(e)) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(`: ping\n\n`), 20_000);
  req.raw.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}
