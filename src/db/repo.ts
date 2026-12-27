import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AgentState, Outcome } from "../agent/machine.js";
import type { NdrEvent } from "../tms/types.js";
import type { Db } from "./index.js";

export interface Tenant {
  id: string;
  api_key: string;
  label: string;
  is_default: boolean;
}

export type ConvMode = "bot" | "human";

export interface ConversationRow {
  id: string;
  tenant_id: string;
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: string;
  city: string | null;
  customer_label: string;
  customer_fp: string;
  lang: string;
  status: string;
  mode: ConvMode;
  assignee: string | null;
  ops_reason: string | null;
  state: AgentState;
  outcome: Outcome | null;
  chat_token: string;
  is_eval: boolean;
  cod_amount: number | null;
  created_at: string;
  first_contact_at: string | null;
  first_reply_at: string | null;
  last_customer_at: string | null;
  last_bot_at: string | null;
  reminder_sent_at: string | null;
  handed_off_at: string | null;
  resolved_at: string | null;
  updated_at: string;
}

export interface MessageRow {
  id: number;
  conversation_id: string;
  direction: "in" | "out";
  author: "customer" | "bot" | "ops" | "system";
  text: string;
  lang: string | null;
  meta: Record<string, unknown> | null;
  created_at: string;
}

export interface TimelineRow {
  id: number;
  conversation_id: string | null;
  tenant_id: string;
  awb: string;
  type: string;
  detail: Record<string, unknown> | null;
  at: string;
}

export interface WritebackRow {
  id: number;
  conversation_id: string;
  tenant_id: string;
  awb: string;
  action: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  status: "pending" | "retrying" | "succeeded" | "rejected" | "failed" | "blocked";
  attempts: number;
  last_error: string | null;
  response: Record<string, unknown> | null;
  actor: string;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationFilters {
  status?: string;
  reason?: string;
  brand?: string;
  lang?: string;
  mode?: string;
  outcome?: "rescued" | "rto";
  q?: string;
  includeEval?: boolean;
  limit?: number;
  offset?: number;
}

function normalizeRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : typeof v === "bigint" ? Number(v) : v;
  return out as T;
}

export const tenantIdForKey = (apiKey: string) => `t_${createHash("sha256").update(apiKey).digest("hex").slice(0, 12)}`;

export class Repo {
  constructor(readonly db: Db) {}

  private async q<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const rows = await this.db.query<Record<string, unknown>>(sql, params);
    return rows.map((r) => normalizeRow<T>(r));
  }

  // ---------- tenants
  async upsertTenant(apiKey: string, label: string, isDefault = false): Promise<Tenant> {
    const id = tenantIdForKey(apiKey);
    const rows = await this.q<Tenant>(
      `INSERT INTO tenants (id, api_key, label, is_default) VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET is_default = tenants.is_default OR EXCLUDED.is_default
       RETURNING *`,
      [id, apiKey, label, isDefault],
    );
    return rows[0]!;
  }
  async getTenant(id: string): Promise<Tenant | null> {
    return (await this.q<Tenant>(`SELECT * FROM tenants WHERE id=$1`, [id]))[0] ?? null;
  }
  async defaultTenant(): Promise<Tenant | null> {
    return (await this.q<Tenant>(`SELECT * FROM tenants WHERE is_default ORDER BY created_at LIMIT 1`))[0] ?? null;
  }

  // ---------- NDRs
  async upsertNdr(tenantId: string, ndr: NdrEvent, source: string): Promise<boolean> {
    const rows = await this.q<{ ndr_id: string }>(
      `INSERT INTO ndrs (tenant_id, ndr_id, awb, brand, reason_code, attempted_at, payload, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT (tenant_id, ndr_id) DO NOTHING RETURNING ndr_id`,
      [tenantId, ndr.ndr_id, ndr.awb, ndr.brand, ndr.reason_code, ndr.attempted_at, JSON.stringify(ndr), source],
    );
    return rows.length > 0;
  }
  async getNdr(tenantId: string, ndrId: string): Promise<NdrEvent | null> {
    const r = await this.q<{ payload: NdrEvent }>(`SELECT payload FROM ndrs WHERE tenant_id=$1 AND ndr_id=$2`, [tenantId, ndrId]);
    return r[0]?.payload ?? null;
  }
  async listUncontactedNdrs(tenantId: string, limit = 50, offset = 0) {
    return this.q<{ ndr_id: string; awb: string; brand: string; reason_code: string; attempted_at: string; city: string; first_seen_at: string }>(
      `SELECT n.ndr_id, n.awb, n.brand, n.reason_code, n.attempted_at, n.payload->'address'->>'city' AS city, n.first_seen_at
         FROM ndrs n
        WHERE n.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.tenant_id=n.tenant_id AND c.ndr_id=n.ndr_id)
        ORDER BY n.attempted_at DESC NULLS LAST LIMIT $2 OFFSET $3`,
      [tenantId, limit, offset],
    );
  }
  async queueCounts(includeEval: boolean) {
    const rows = await this.q<Record<string, number>>(
      `SELECT count(*) FILTER (WHERE status='needs_ops')::int AS needs_ops,
              count(*) FILTER (WHERE status IN ('awaiting_reply','collecting','awaiting_confirmation','writing'))::int AS active,
              count(*) FILTER (WHERE status='resolved' AND outcome->>'action' IN ('reattempt','address_update','prepaid'))::int AS rescued,
              count(*) FILTER (WHERE status='resolved' AND outcome->>'action'='rto')::int AS rto,
              count(*) FILTER (WHERE status='closed')::int AS closed,
              count(*) FILTER (WHERE status='opted_out')::int AS opted_out,
              count(*)::int AS all
         FROM conversations WHERE ($1 OR NOT is_eval)`,
      [includeEval],
    );
    return rows[0]!;
  }

  async countNdrs(tenantId?: string) {
    const r = await this.q<{ total: number; uncontacted: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.tenant_id=n.tenant_id AND c.ndr_id=n.ndr_id))::int AS uncontacted
         FROM ndrs n WHERE ($1::text IS NULL OR n.tenant_id=$1)`,
      [tenantId ?? null],
    );
    return r[0]!;
  }

  // ---------- conversations
  async createConversation(c: {
    tenant_id: string;
    ndr_id: string;
    awb: string;
    brand: string;
    reason_code: string;
    city: string | null;
    customer_label: string;
    customer_fp: string;
    lang: string;
    status: string;
    state: AgentState;
    is_eval: boolean;
    cod_amount: number | null;
  }): Promise<ConversationRow> {
    const id = `cv_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const token = randomBytes(18).toString("base64url");
    const rows = await this.q<ConversationRow>(
      `INSERT INTO conversations (id, tenant_id, ndr_id, awb, brand, reason_code, city, customer_label, customer_fp, lang, status, state, chat_token, is_eval, cod_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15) RETURNING *`,
      [
        id,
        c.tenant_id,
        c.ndr_id,
        c.awb,
        c.brand,
        c.reason_code,
        c.city,
        c.customer_label,
        c.customer_fp,
        c.lang,
        c.status,
        JSON.stringify(c.state),
        token,
        c.is_eval,
        c.cod_amount,
      ],
    );
    return rows[0]!;
  }
  async getConversation(id: string): Promise<ConversationRow | null> {
    return (await this.q<ConversationRow>(`SELECT * FROM conversations WHERE id=$1`, [id]))[0] ?? null;
  }
  async getConversationByToken(token: string): Promise<ConversationRow | null> {
    return (await this.q<ConversationRow>(`SELECT * FROM conversations WHERE chat_token=$1`, [token]))[0] ?? null;
  }
  async findActiveConversation(tenantId: string, ndrId: string): Promise<ConversationRow | null> {
    return (
      (
        await this.q<ConversationRow>(`SELECT * FROM conversations WHERE tenant_id=$1 AND ndr_id=$2 AND NOT is_eval ORDER BY created_at DESC LIMIT 1`, [
          tenantId,
          ndrId,
        ])
      )[0] ?? null
    );
  }

  async updateConversation(id: string, patch: Partial<Omit<ConversationRow, "id">>): Promise<ConversationRow> {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length === 0) return (await this.getConversation(id))!;
    const jsonCols = new Set(["state", "outcome"]);
    const sets = keys.map((k, i) => `${String(k)} = $${i + 2}${jsonCols.has(String(k)) ? "::jsonb" : ""}`);
    const values = keys.map((k) => (jsonCols.has(String(k)) ? (patch[k] == null ? null : JSON.stringify(patch[k])) : patch[k]));
    const rows = await this.q<ConversationRow>(`UPDATE conversations SET ${sets.join(", ")}, updated_at = now() WHERE id=$1 RETURNING *`, [id, ...values]);
    return rows[0]!;
  }

  async listConversations(f: ConversationFilters) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (!f.includeEval) where.push("NOT is_eval");
    if (f.status) {
      if (f.status === "active") where.push(`status IN ('awaiting_reply','collecting','awaiting_confirmation','writing')`);
      else add("status = ?", f.status);
    }
    if (f.reason) add("reason_code = ?", f.reason);
    if (f.brand) add("brand = ?", f.brand);
    if (f.lang) add("lang = ?", f.lang);
    if (f.mode) add("mode = ?", f.mode);
    if (f.outcome === "rescued") where.push(`status = 'resolved' AND outcome->>'action' IN ('reattempt','address_update','prepaid')`);
    if (f.outcome === "rto") where.push(`status = 'resolved' AND outcome->>'action' = 'rto'`);
    if (f.q) {
      params.push(`%${f.q}%`);
      const p = `$${params.length}`;
      where.push(`(awb ILIKE ${p} OR ndr_id ILIKE ${p} OR customer_label ILIKE ${p})`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    params.push(f.limit ?? 50, f.offset ?? 0);
    const rows = await this.q<ConversationRow & { last_text: string | null; last_author: string | null }>(
      `SELECT c.*, m.text AS last_text, m.author AS last_author
         FROM conversations c
         LEFT JOIN LATERAL (SELECT text, author FROM messages WHERE conversation_id=c.id ORDER BY id DESC LIMIT 1) m ON TRUE
         ${whereSql}
        ORDER BY c.updated_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM conversations ${whereSql}`, params.slice(0, -2));
    return { rows, total: total[0]?.n ?? 0 };
  }

  async conversationsDueForReminder(cutoffIso: string) {
    return this.q<ConversationRow>(
      `SELECT * FROM conversations
        WHERE status IN ('awaiting_reply','collecting','awaiting_confirmation') AND mode='bot' AND NOT is_eval
          AND reminder_sent_at IS NULL AND last_bot_at IS NOT NULL AND last_bot_at < $1
          AND (last_customer_at IS NULL OR last_customer_at < last_bot_at)
        LIMIT 100`,
      [cutoffIso],
    );
  }
  async conversationsDueForHandoff(cutoffIso: string) {
    return this.q<ConversationRow>(
      `SELECT * FROM conversations
        WHERE status IN ('awaiting_reply','collecting','awaiting_confirmation') AND mode='bot' AND NOT is_eval
          AND reminder_sent_at IS NOT NULL AND reminder_sent_at < $1
          AND (last_customer_at IS NULL OR last_customer_at < reminder_sent_at)
        LIMIT 100`,
      [cutoffIso],
    );
  }

  // ---------- messages
  async addMessage(m: {
    conversation_id: string;
    direction: "in" | "out";
    author: MessageRow["author"];
    text: string;
    lang?: string | null;
    meta?: Record<string, unknown> | null;
  }) {
    const rows = await this.q<MessageRow>(
      `INSERT INTO messages (conversation_id, direction, author, text, lang, meta) VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
      [m.conversation_id, m.direction, m.author, m.text, m.lang ?? null, m.meta ? JSON.stringify(m.meta) : null],
    );
    return rows[0]!;
  }
  listMessages(conversationId: string) {
    return this.q<MessageRow>(`SELECT * FROM messages WHERE conversation_id=$1 ORDER BY id`, [conversationId]);
  }

  // ---------- timeline
  async addTimeline(e: { conversation_id: string | null; tenant_id: string; awb: string; type: string; detail?: Record<string, unknown> }) {
    const rows = await this.q<TimelineRow>(`INSERT INTO timeline (conversation_id, tenant_id, awb, type, detail) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`, [
      e.conversation_id,
      e.tenant_id,
      e.awb,
      e.type,
      e.detail ? JSON.stringify(e.detail) : null,
    ]);
    return rows[0]!;
  }
  listTimeline(tenantId: string, awb: string) {
    return this.q<TimelineRow>(`SELECT * FROM timeline WHERE tenant_id=$1 AND awb=$2 ORDER BY id`, [tenantId, awb]);
  }

  // ---------- writebacks
  async getWriteback(key: string) {
    return (await this.q<WritebackRow>(`SELECT * FROM writebacks WHERE idempotency_key=$1`, [key]))[0] ?? null;
  }
  async insertWriteback(w: {
    conversation_id: string;
    tenant_id: string;
    awb: string;
    action: string;
    payload: unknown;
    idempotency_key: string;
    actor: string;
  }) {
    const rows = await this.q<WritebackRow>(
      `INSERT INTO writebacks (conversation_id, tenant_id, awb, action, payload, idempotency_key, status, actor)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,'pending',$7)
       ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = writebacks.updated_at
       RETURNING *`,
      [w.conversation_id, w.tenant_id, w.awb, w.action, JSON.stringify(w.payload), w.idempotency_key, w.actor],
    );
    return rows[0]!;
  }
  async updateWriteback(id: number, patch: Partial<Pick<WritebackRow, "status" | "attempts" | "last_error" | "response" | "next_retry_at">>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    const sets = keys.map((k, i) => `${k} = $${i + 2}${k === "response" ? "::jsonb" : ""}`);
    const values = keys.map((k) => (k === "response" ? JSON.stringify(patch[k]) : patch[k]));
    const rows = await this.q<WritebackRow>(`UPDATE writebacks SET ${sets.join(", ")}, updated_at=now() WHERE id=$1 RETURNING *`, [id, ...values]);
    return rows[0]!;
  }
  writebacksForAwb(tenantId: string, awb: string) {
    return this.q<WritebackRow>(`SELECT * FROM writebacks WHERE tenant_id=$1 AND awb=$2 ORDER BY id`, [tenantId, awb]);
  }
  writebacksDue(nowIso: string) {
    return this.q<WritebackRow>(`SELECT * FROM writebacks WHERE status='retrying' AND next_retry_at <= $1 ORDER BY next_retry_at LIMIT 20`, [nowIso]);
  }

  // ---------- opt-outs
  async addOptOut(fp: string, conversationId: string) {
    await this.q(`INSERT INTO optouts (fingerprint, conversation_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [fp, conversationId]);
  }
  async awbOptedOut(tenantId: string, awb: string) {
    return (await this.q(`SELECT 1 FROM conversations WHERE tenant_id=$1 AND awb=$2 AND status='opted_out' LIMIT 1`, [tenantId, awb])).length > 0;
  }
  async isOptedOut(fp: string) {
    return (await this.q(`SELECT 1 FROM optouts WHERE fingerprint=$1`, [fp])).length > 0;
  }

  // ---------- LLM usage
  async addLlmCall(c: {
    conversation_id: string | null;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
    cost_usd: number;
    latency_ms: number;
    ok: boolean;
  }) {
    await this.q(`INSERT INTO llm_calls (conversation_id, model, prompt_tokens, completion_tokens, cost_usd, latency_ms, ok) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
      c.conversation_id,
      c.model,
      c.prompt_tokens,
      c.completion_tokens,
      c.cost_usd,
      c.latency_ms,
      c.ok,
    ]);
  }

  // ---------- brand config
  brandConfigs() {
    return this.q<{ brand: string; config: unknown; updated_at: string }>(`SELECT * FROM brand_configs ORDER BY brand`);
  }
  async upsertBrandConfig(brand: string, config: unknown) {
    await this.q(`INSERT INTO brand_configs (brand, config) VALUES ($1,$2::jsonb) ON CONFLICT (brand) DO UPDATE SET config=EXCLUDED.config, updated_at=now()`, [
      brand,
      JSON.stringify(config),
    ]);
  }
  async knownBrands(): Promise<string[]> {
    const rows = await this.q<{ brand: string }>(`SELECT DISTINCT brand FROM ndrs UNION SELECT brand FROM brand_configs ORDER BY brand`);
    return rows.map((r) => r.brand);
  }
}
