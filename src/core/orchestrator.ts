/**
 * Orchestrator: the only place where the agent touches the outside world.
 *   message in -> rules NLU (-> masked LLM fallback) -> pincode check -> state machine
 *   -> replies + TMS write-back -> timeline + live events.
 */
import type { Logger } from "pino";
import { brandLanguage, resolveBrandConfig, type BrandConfig } from "./brands.js";
import type { Config } from "../config.js";
import { EventBus, KeyedMutex } from "./events.js";
import { phoneFingerprint } from "./pii.js";
import { systemClock, type Clock } from "./time.js";
import { WritebackExecutor, type WriteContext } from "./writeback.js";
import { detectLanguage, detectReplyLanguage, initialLanguage, type Lang } from "../agent/lang.js";
import {
  afterWrite,
  initialState,
  openingMessage,
  reminderMessage,
  step,
  type AgentState,
  type Effect,
  type NdrFacts,
  type OpsReason,
  type Outcome,
  type StepContext,
  type StepResult,
} from "../agent/machine.js";
import { analyze, isActionable, type Analysis } from "../agent/nlu/rules.js";
import { ignoreDecisionsInQuestions, mergeAnalysis, type LlmClassifier } from "../agent/nlu/llm.js";
import type { ConversationRow, MessageRow, Repo, Tenant } from "../db/repo.js";
import type { TmsClient, TmsClientRegistry } from "../tms/client.js";
import type { NdrEvent } from "../tms/types.js";

export interface OrchestratorDeps {
  repo: Repo;
  tms: TmsClientRegistry;
  config: Config;
  logger: Logger;
  bus: EventBus;
  llm?: LlmClassifier | null;
  clock?: Clock;
}

export interface TurnResult {
  conversation: ConversationRow;
  messages: MessageRow[];
}

export class Orchestrator {
  private mutex = new KeyedMutex();
  private executor: WritebackExecutor;
  private clock: Clock;
  private brandCache = new Map<string, BrandConfig>();

  constructor(private d: OrchestratorDeps) {
    this.clock = d.clock ?? systemClock;
    this.executor = new WritebackExecutor(d.repo, d.logger, async (ctx, type, detail) => {
      await this.timeline(ctx.conversationId, ctx.tenantId, ctx.awb, type, detail);
    });
  }

  // ---------------------------------------------------------------- brand config

  async brandConfig(brand: string): Promise<BrandConfig> {
    const cached = this.brandCache.get(brand);
    if (cached) return cached;
    const rows = await this.d.repo.brandConfigs();
    for (const r of rows) this.brandCache.set(r.brand, resolveBrandConfig(r.brand, r.config));
    const cfg = this.brandCache.get(brand) ?? resolveBrandConfig(brand, undefined);
    this.brandCache.set(brand, cfg);
    return cfg;
  }
  invalidateBrandCache() {
    this.brandCache.clear();
  }

  // ---------------------------------------------------------------- start

  async startConversation(tenant: Tenant, ndr: NdrEvent, opts: { source: string; isEval?: boolean }): Promise<TurnResult> {
    const { repo } = this.d;
    await repo.upsertNdr(tenant.id, ndr, opts.source);
    if (!opts.isEval) {
      const existing = await repo.findActiveConversation(tenant.id, ndr.ndr_id);
      if (existing) return { conversation: existing, messages: [] };
    }

    const brand = await this.brandConfig(ndr.brand);
    const fp = phoneFingerprint(ndr.customer.phone);
    const lang = brandLanguage(brand, initialLanguage(ndr.customer.preferred_language, ndr.address.city));
    const state = initialState(lang);
    // Production: a customer who said STOP is never messaged again, about any order (Legal).
    // Eval/test NDRs reuse template phone numbers across shipments, so there the scope is the
    // shipment, which is also how the TMS models opt-out (POST /v1/shipments/{awb}/opt-out).
    const shipmentScoped = opts.isEval || opts.source === "demo";
    const optedOut = (await repo.awbOptedOut(tenant.id, ndr.awb)) || (!shipmentScoped && (await repo.isOptedOut(fp)));
    if (optedOut) state.status = "opted_out";

    let conv = await repo.createConversation({
      tenant_id: tenant.id,
      ndr_id: ndr.ndr_id,
      awb: ndr.awb,
      brand: ndr.brand,
      reason_code: ndr.reason_code,
      city: ndr.address.city ?? null,
      customer_label: customerLabel(ndr),
      customer_fp: fp,
      lang,
      status: state.status,
      state,
      is_eval: !!opts.isEval,
      cod_amount: ndr.cod_amount ?? null,
    });
    await this.timeline(conv.id, tenant.id, ndr.awb, "NDR_RECEIVED", {
      reason_code: ndr.reason_code,
      attempt_no: ndr.attempt_no,
      attempted_at: ndr.attempted_at,
      source: opts.source,
    });

    if (optedOut) {
      await this.timeline(conv.id, tenant.id, ndr.awb, "CONTACT_SUPPRESSED", { reason: "customer previously opted out" });
      this.publishConv(conv);
      return { conversation: conv, messages: [] };
    }

    const ctx = await this.stepContext(conv, ndr);
    const text = openingMessage(state, ctx);
    const msg = await this.sendBot(conv, text, lang, { kind: "opening" });
    conv = await repo.updateConversation(conv.id, { first_contact_at: this.now().toISOString(), last_bot_at: this.now().toISOString() });
    await this.timeline(conv.id, tenant.id, ndr.awb, "CUSTOMER_CONTACTED", { channel: "web_chat", lang });
    this.publishConv(conv);
    return { conversation: conv, messages: [msg] };
  }

  // ---------------------------------------------------------------- inbound

  async handleCustomerMessage(conversationId: string, rawText: string): Promise<TurnResult> {
    return this.mutex.run(conversationId, async () => {
      const { repo } = this.d;
      let conv = await repo.getConversation(conversationId);
      if (!conv) throw new NotFoundError("conversation not found");
      const text = rawText.slice(0, 2000);
      const now = this.now();
      const inMsg = await repo.addMessage({ conversation_id: conv.id, direction: "in", author: "customer", text, lang: detectLanguage(text) });
      this.d.bus.publish({ type: "message.created", conversationId: conv.id, messageId: inMsg.id, author: "customer" });
      conv = await repo.updateConversation(conv.id, {
        last_customer_at: now.toISOString(),
        ...(conv.first_reply_at ? {} : { first_reply_at: now.toISOString() }),
      });
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "CUSTOMER_REPLIED", { chars: text.length });

      if (conv.state.status === "opted_out") {
        await this.timeline(conv.id, conv.tenant_id, conv.awb, "MESSAGE_IGNORED", { reason: "opted out" });
        return { conversation: conv, messages: [] };
      }

      const ndr = (await repo.getNdr(conv.tenant_id, conv.ndr_id))!;
      const ctx = await this.stepContext(conv, ndr);
      const tms = await this.tmsFor(conv.tenant_id);

      // 1. Understand.
      const lastBot = (await repo.listMessages(conv.id)).filter((m) => m.author !== "customer").at(-1)?.text;
      let analysis = analyze(text, now, {
        city: conv.city ?? undefined,
        expectingAddress: conv.state.goal === "address_update" || conv.reason_code === "ADDRESS_ISSUE",
      });
      if (!isActionable(analysis) && this.d.llm) {
        const { analysis: llm, usage } = await this.d.llm.classify(
          text,
          { name: ndr.customer.name, phone: ndr.customer.phone, addressLine: ndr.address.line1, city: ndr.address.city },
          { reasonCode: conv.reason_code, lastBotMessage: lastBot },
          now,
        );
        await repo.addLlmCall({ conversation_id: conv.id, ...usage });
        if (usage.rateLimited) await this.timeline(conv.id, conv.tenant_id, conv.awb, "LLM_RATE_LIMITED", { ...usage.rateLimited });
        analysis = mergeAnalysis(analysis, conv.state.status === "awaiting_confirmation" ? ignoreDecisionsInQuestions(llm, text) : llm);
        await this.timeline(conv.id, conv.tenant_id, conv.awb, "LLM_CLASSIFIED", {
          ok: usage.ok,
          intents: [...analysis.intents],
          latency_ms: usage.latency_ms,
        });
      }
      if (analysis.pincode) analysis.pincodeStatus = await this.checkPincode(tms, analysis.pincode);

      const brand = await this.brandConfig(conv.brand);
      const lang: Lang = brandLanguage(brand, detectReplyLanguage(text, conv.state.lang as Lang, conv.state.status !== "awaiting_reply"));

      // A human owns the chat: record, don't reply. STOP is still honoured.
      if (conv.mode === "human" && !analysis.intents.has("stop")) {
        // Keep tracking the customer's language so the agent's confirmations go out in it.
        if (lang !== conv.state.lang) await this.saveState(conv, { ...conv.state, lang });
        await this.timeline(conv.id, conv.tenant_id, conv.awb, "AWAITING_AGENT", { intents: [...analysis.intents] });
        this.publishConv(conv);
        return { conversation: conv, messages: [] };
      }

      // 2. Decide.
      const result = step(conv.state, { text, analysis, lang }, ctx);
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "AGENT_TURN", {
        intents: [...analysis.intents],
        nlu: analysis.source,
        date: analysis.date?.date ?? null,
        slot: analysis.slot ?? null,
        pincode_status: analysis.pincodeStatus ?? null,
        tags: result.tags,
        status: result.state.status,
      });

      // 3. Act.
      const sent = await this.applyResult(conv, result, ctx, tms, "bot");
      conv = (await repo.getConversation(conv.id))!;
      this.publishConv(conv);
      return { conversation: conv, messages: sent };
    });
  }

  /** Persist state, send replies, run effects (feeding write results back into the machine). */
  private async applyResult(conv: ConversationRow, result: StepResult, ctx: StepContext, tms: TmsClient, actor: string): Promise<MessageRow[]> {
    const sent: MessageRow[] = [];
    let state = result.state;
    await this.saveState(conv, state);
    for (const r of result.replies) sent.push(await this.sendBot(conv, r, state.lang, { tags: result.tags }));

    for (const effect of result.effects) {
      const follow = await this.runEffect(conv, state, effect, ctx, tms, actor);
      if (!follow) continue;
      state = follow.state;
      await this.saveState(conv, state);
      for (const r of follow.replies) sent.push(await this.sendBot(conv, r, state.lang, { tags: follow.tags }));
      for (const e of follow.effects) if (e.type === "handoff") await this.markHandoff(conv, e.reason);
    }
    return sent;
  }

  private async runEffect(
    conv: ConversationRow,
    state: AgentState,
    effect: Effect,
    ctx: StepContext,
    tms: TmsClient,
    actor: string,
  ): Promise<StepResult | null> {
    if (effect.type === "handoff") {
      await this.markHandoff(conv, effect.reason);
      return null;
    }
    const outcome = effect.outcome;
    if (outcome.action === "opt_out") {
      await this.d.repo.addOptOut(conv.customer_fp, conv.id);
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "OPTED_OUT", { source: "customer_stop" });
    }
    const wctx: WriteContext = { conversationId: conv.id, tenantId: conv.tenant_id, ndrId: conv.ndr_id, awb: conv.awb, actor };
    const { result } = await this.executor.execute(tms, wctx, outcome);
    const follow = afterWrite(state, outcome, result, ctx);
    if (result.ok && outcome.action !== "opt_out") {
      await this.d.repo.updateConversation(conv.id, { outcome, resolved_at: this.now().toISOString() });
    }
    return follow;
  }

  // ---------------------------------------------------------------- scheduler hooks

  async sendReminder(conv: ConversationRow): Promise<void> {
    await this.mutex.run(conv.id, async () => {
      const fresh = await this.d.repo.getConversation(conv.id);
      if (!fresh || fresh.reminder_sent_at || fresh.state.status === "opted_out" || fresh.mode !== "bot") return;
      const ndr = (await this.d.repo.getNdr(fresh.tenant_id, fresh.ndr_id))!;
      const ctx = await this.stepContext(fresh, ndr);
      await this.sendBot(fresh, reminderMessage(fresh.state, ctx), fresh.state.lang, { kind: "reminder" });
      const updated = await this.d.repo.updateConversation(fresh.id, { reminder_sent_at: this.now().toISOString() });
      await this.timeline(fresh.id, fresh.tenant_id, fresh.awb, "REMINDER_SENT", {});
      this.publishConv(updated);
    });
  }

  async handOffForNoReply(conv: ConversationRow): Promise<void> {
    await this.mutex.run(conv.id, async () => {
      const fresh = await this.d.repo.getConversation(conv.id);
      if (!fresh || fresh.state.status === "opted_out") return;
      const state: AgentState = { ...fresh.state, status: "needs_ops", opsReason: "no_reply" };
      await this.saveState(fresh, state);
      await this.markHandoff(fresh, "no_reply");
    });
  }

  /** Background retry of a write-back whose response never came. */
  async retryWriteback(writebackId: number): Promise<void> {
    const { repo } = this.d;
    const due = (await repo.writebacksDue(new Date(Date.now() + 1000).toISOString())).find((w) => w.id === writebackId);
    if (!due) return;
    await this.mutex.run(due.conversation_id, async () => {
      const conv = (await repo.getConversation(due.conversation_id))!;
      const ndr = (await repo.getNdr(conv.tenant_id, conv.ndr_id))!;
      const ctx = await this.stepContext(conv, ndr);
      const tms = await this.tmsFor(conv.tenant_id);
      const outcome = outcomeFromWriteback(due.action, due.payload);
      const { result } = await this.executor.attempt(
        tms,
        { conversationId: conv.id, tenantId: conv.tenant_id, ndrId: conv.ndr_id, awb: conv.awb, actor: due.actor },
        outcome,
        due,
      );
      if (!result.ok && result.kind === "unavailable") return; // still retrying; customer already told we're confirming
      const follow = afterWrite(conv.state, outcome, result, ctx);
      // The customer already got "we're confirming"; for the opt-out nothing more is ever sent.
      await this.saveState(conv, follow.state);
      if (result.ok && outcome.action !== "opt_out") await repo.updateConversation(conv.id, { outcome, resolved_at: this.now().toISOString() });
      for (const r of follow.replies) await this.sendBot(conv, r, follow.state.lang, { tags: follow.tags });
      for (const e of follow.effects) if (e.type === "handoff") await this.markHandoff(conv, e.reason);
      this.publishConv((await repo.getConversation(conv.id))!);
    });
  }

  // ---------------------------------------------------------------- ops desk

  async takeover(conversationId: string, agent: string) {
    return this.mutex.run(conversationId, async () => {
      const conv = await this.requireConv(conversationId);
      const updated = await this.d.repo.updateConversation(conv.id, {
        mode: "human",
        assignee: agent,
        handed_off_at: conv.handed_off_at ?? this.now().toISOString(),
      });
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "HUMAN_TAKEOVER", { agent });
      this.publishConv(updated);
      return updated;
    });
  }

  async release(conversationId: string, agent: string) {
    return this.mutex.run(conversationId, async () => {
      const conv = await this.requireConv(conversationId);
      const state: AgentState =
        conv.state.status === "needs_ops"
          ? { ...conv.state, status: conv.state.pending ? "awaiting_confirmation" : "collecting", opsReason: undefined }
          : conv.state;
      await this.saveState(conv, state);
      const updated = await this.d.repo.updateConversation(conv.id, { mode: "bot", assignee: null, ops_reason: null });
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "RETURNED_TO_BOT", { agent });
      this.publishConv(updated);
      return updated;
    });
  }

  async opsMessage(conversationId: string, agent: string, text: string) {
    return this.mutex.run(conversationId, async () => {
      const conv = await this.requireConv(conversationId);
      if (conv.state.status === "opted_out") throw new ConflictError("Customer opted out; messaging is blocked");
      if (conv.mode !== "human") throw new ConflictError("Take over the conversation before messaging");
      const msg = await this.d.repo.addMessage({ conversation_id: conv.id, direction: "out", author: "ops", text: text.slice(0, 2000), meta: { agent } });
      await this.d.repo.updateConversation(conv.id, { last_bot_at: this.now().toISOString() });
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "AGENT_MESSAGE", { agent });
      this.d.bus.publish({ type: "message.created", conversationId: conv.id, messageId: msg.id, author: "ops" });
      return msg;
    });
  }

  /** An agent records the outcome directly (after talking to the customer). Same idempotent write path. */
  async opsAction(conversationId: string, agent: string, outcome: Outcome, notifyCustomer: boolean) {
    return this.mutex.run(conversationId, async () => {
      const conv = await this.requireConv(conversationId);
      const ndr = (await this.d.repo.getNdr(conv.tenant_id, conv.ndr_id))!;
      const ctx = await this.stepContext(conv, ndr);
      const tms = await this.tmsFor(conv.tenant_id);
      await this.timeline(conv.id, conv.tenant_id, conv.awb, "AGENT_ACTION", { agent, action: outcome.action });
      const { result } = await this.executor.execute(
        tms,
        { conversationId: conv.id, tenantId: conv.tenant_id, ndrId: conv.ndr_id, awb: conv.awb, actor: `ops:${agent}` },
        outcome,
      );
      const follow = afterWrite({ ...conv.state, status: "writing" }, outcome, result, ctx);
      await this.saveState(conv, follow.state);
      if (result.ok && outcome.action !== "opt_out") await this.d.repo.updateConversation(conv.id, { outcome, resolved_at: this.now().toISOString() });
      if (outcome.action === "opt_out") await this.d.repo.addOptOut(conv.customer_fp, conv.id);
      if (notifyCustomer && result.ok && conv.state.status !== "opted_out") {
        for (const r of follow.replies) await this.sendBot(conv, r, follow.state.lang, { tags: follow.tags, agent });
      }
      const updated = (await this.d.repo.getConversation(conv.id))!;
      this.publishConv(updated);
      return { result, conversation: updated };
    });
  }

  // ---------------------------------------------------------------- helpers

  private async stepContext(conv: ConversationRow, ndr: NdrEvent): Promise<StepContext> {
    const brand = await this.brandConfig(conv.brand);
    const facts: NdrFacts = {
      reasonCode: conv.reason_code,
      brand: conv.brand,
      customerFirstName: (ndr.customer.name ?? "").split(/\s+/)[0] || "",
      items: ndr.items.map((i) => (i.qty > 1 ? `${i.qty} × ${i.name}` : i.name)).join(", ") || "your order",
      amount: ndr.cod_amount,
      city: ndr.address.city,
      courierRemark: ndr.courier_remark ?? "",
    };
    return { now: this.now(), ndr: facts, brand, opsContact: this.d.config.OPS_CONTACT };
  }

  private async checkPincode(tms: TmsClient, pincode: string): Promise<Analysis["pincodeStatus"]> {
    try {
      const p = await tms.checkPincode(pincode);
      return !p.valid ? "invalid" : p.serviceable ? "serviceable" : "not_serviceable";
    } catch {
      // TMS down: carry on; the address write itself validates serviceability.
      return "unknown";
    }
  }

  private async sendBot(conv: ConversationRow, text: string, lang: string, meta: Record<string, unknown> = {}): Promise<MessageRow> {
    const author = meta.agent ? "ops" : "bot";
    const msg = await this.d.repo.addMessage({ conversation_id: conv.id, direction: "out", author, text, lang, meta });
    await this.d.repo.updateConversation(conv.id, { last_bot_at: this.now().toISOString() });
    this.d.bus.publish({ type: "message.created", conversationId: conv.id, messageId: msg.id, author });
    return msg;
  }

  private async saveState(conv: ConversationRow, state: AgentState) {
    await this.d.repo.updateConversation(conv.id, { state, status: state.status, lang: state.lang });
  }

  private async markHandoff(conv: ConversationRow, reason: OpsReason) {
    await this.d.repo.updateConversation(conv.id, { status: "needs_ops", ops_reason: reason, handed_off_at: this.now().toISOString() });
    await this.timeline(conv.id, conv.tenant_id, conv.awb, "HANDED_TO_OPS", { reason });
  }

  private async timeline(conversationId: string | null, tenantId: string, awb: string, type: string, detail: Record<string, unknown> = {}) {
    await this.d.repo.addTimeline({ conversation_id: conversationId, tenant_id: tenantId, awb, type, detail });
    this.d.bus.publish({ type: "timeline.created", conversationId, awb, eventType: type });
  }

  private publishConv(conv: ConversationRow) {
    this.d.bus.publish({ type: "conversation.updated", conversationId: conv.id, status: conv.status, mode: conv.mode });
  }

  private async tmsFor(tenantId: string): Promise<TmsClient> {
    const tenant = await this.d.repo.getTenant(tenantId);
    if (!tenant) throw new Error(`unknown tenant ${tenantId}`);
    return this.d.tms.get(tenant.api_key);
  }

  private async requireConv(id: string) {
    const c = await this.d.repo.getConversation(id);
    if (!c) throw new NotFoundError("conversation not found");
    return c;
  }

  private now() {
    return this.clock();
  }
}

export function outcomeFromWriteback(action: string, payload: Record<string, unknown>): Outcome {
  switch (action) {
    case "reattempt":
      return { action, date: String(payload.date), slot: payload.slot as "morning" | "afternoon" | "evening" };
    case "address_update":
      return { action, line1: String(payload.line1), landmark: String(payload.landmark ?? ""), pincode: String(payload.pincode), city: String(payload.city) };
    case "prepaid":
      return { action };
    case "rto":
      return { action, reason: String(payload.reason ?? "") };
    default:
      return { action: "opt_out" };
  }
}

/** What ops sees in lists: first name + masked phone. Full details only inside the conversation. */
function customerLabel(ndr: NdrEvent): string {
  const first = (ndr.customer.name ?? "Customer").split(/\s+/)[0];
  const last4 = (ndr.customer.phone ?? "").replace(/\D/g, "").slice(-4);
  return last4 ? `${first} …${last4}` : (first ?? "Customer");
}

export class NotFoundError extends Error {
  readonly statusCode = 404;
}
export class ConflictError extends Error {
  readonly statusCode = 409;
}
