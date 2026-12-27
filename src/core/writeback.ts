/**
 * Write-back executor: turns a confirmed outcome into exactly one effect in the TMS.
 *
 * Guarantees
 *  1. Deterministic Idempotency-Key per (tenant, NDR, action, payload). Every retry, from the
 *     HTTP client or from the background worker or after a process restart, reuses the key,
 *     so the TMS dedupes. A changed payload is a different key, which is why guard 3 exists.
 *  2. A write whose response was lost (500/timeout after commit) is verified by reading the
 *     shipment back before anyone retries with a new decision.
 *  3. Business guards the TMS does NOT enforce (we probed it): no re-attempt after an RTO,
 *     and never a second, different re-attempt for the same shipment (couriers get penalised).
 */
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { Outcome, WriteResult } from "../agent/machine.js";
import type { Repo, WritebackRow } from "../db/repo.js";
import { TmsHttpError, TmsUnavailableError, type TmsClient } from "../tms/client.js";
import type { Shipment } from "../tms/types.js";

export const MAX_BACKGROUND_ATTEMPTS = 20;

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

export function payloadFor(outcome: Outcome): Record<string, unknown> {
  switch (outcome.action) {
    case "reattempt":
      return { date: outcome.date, slot: outcome.slot };
    case "address_update":
      return { line1: outcome.line1, landmark: outcome.landmark, city: outcome.city, pincode: outcome.pincode };
    case "prepaid":
      return { mode: "prepaid" };
    case "rto":
      return { reason: outcome.reason };
    case "opt_out":
      return {};
  }
}

export function idempotencyKey(tenantId: string, ndrId: string, outcome: Outcome): string {
  // The RTO reason text is not part of the business decision; keep the key stable across phrasings.
  const p = outcome.action === "rto" ? {} : payloadFor(outcome);
  const h = createHash("sha256").update(canonical(p)).digest("hex").slice(0, 16);
  return `dlv:${tenantId}:${ndrId}:${outcome.action}:${h}`;
}

/** Does the shipment already reflect this outcome? Used to confirm writes whose response was lost. */
export function reflects(outcome: Outcome, s: Shipment): boolean {
  switch (outcome.action) {
    case "reattempt":
      return s.next_attempt?.date === outcome.date && s.next_attempt?.slot === outcome.slot;
    case "address_update":
      return s.address?.pincode === outcome.pincode && s.address?.line1 === outcome.line1;
    case "prepaid":
      return /^PREPAID/i.test(s.payment_mode ?? "");
    case "rto":
      return s.status === "RTO_CONFIRMED";
    case "opt_out":
      return s.opted_out === true;
  }
}

export interface WriteContext {
  conversationId: string;
  tenantId: string;
  ndrId: string;
  awb: string;
  actor: string; // "bot" | "ops:<name>"
}

export class WritebackExecutor {
  constructor(
    private repo: Repo,
    private logger: Logger,
    private onTimeline: (ctx: WriteContext, type: string, detail: Record<string, unknown>) => Promise<void>,
  ) {}

  async execute(tms: TmsClient, ctx: WriteContext, outcome: Outcome): Promise<{ result: WriteResult; row: WritebackRow }> {
    const key = idempotencyKey(ctx.tenantId, ctx.ndrId, outcome);
    const existing = await this.repo.getWriteback(key);
    if (existing?.status === "succeeded") return { result: { ok: true }, row: existing };

    const guard = await this.guard(ctx, outcome, key);
    const row =
      existing ??
      (await this.repo.insertWriteback({
        conversation_id: ctx.conversationId,
        tenant_id: ctx.tenantId,
        awb: ctx.awb,
        action: outcome.action,
        payload: payloadFor(outcome),
        idempotency_key: key,
        actor: ctx.actor,
      }));
    if (guard) {
      const blocked = await this.repo.updateWriteback(row.id, { status: "blocked", last_error: guard });
      await this.onTimeline(ctx, "TMS_WRITE_BLOCKED", { action: outcome.action, reason: guard });
      return { result: { ok: false, kind: "blocked", reason: guard }, row: blocked };
    }
    return this.attempt(tms, ctx, outcome, row);
  }

  /** One attempt (the client itself retries 5xx/429/timeouts with backoff, same key). */
  async attempt(tms: TmsClient, ctx: WriteContext, outcome: Outcome, row: WritebackRow): Promise<{ result: WriteResult; row: WritebackRow }> {
    const key = row.idempotency_key;
    const attempts = row.attempts + 1;
    await this.onTimeline(ctx, "TMS_WRITE_ATTEMPT", { action: outcome.action, attempt: attempts, idempotency_key: key });
    try {
      const res = await this.call(tms, ctx.awb, outcome, key);
      const done = await this.repo.updateWriteback(row.id, {
        status: "succeeded",
        attempts,
        response: res as unknown as Record<string, unknown>,
        last_error: null,
        next_retry_at: null,
      });
      await this.onTimeline(ctx, "TMS_WRITE_OK", {
        action: outcome.action,
        payload: payloadFor(outcome),
        status: res.status,
        next_attempt: res.next_attempt ?? null,
      });
      return { result: { ok: true }, row: done };
    } catch (err) {
      if (err instanceof TmsHttpError) {
        const failed = await this.repo.updateWriteback(row.id, { status: "rejected", attempts, last_error: `${err.status} ${err.code}` });
        await this.onTimeline(ctx, "TMS_WRITE_REJECTED", { action: outcome.action, http: err.status, code: err.code, message: err.message });
        return { result: { ok: false, kind: "rejected", code: err.code }, row: failed };
      }
      // Retries exhausted or transport failure: the write may have committed. Read back before deciding.
      const verified = await this.verify(tms, ctx.awb, outcome);
      if (verified) {
        const done = await this.repo.updateWriteback(row.id, {
          status: "succeeded",
          attempts,
          last_error: "response lost; verified by read-back",
          next_retry_at: null,
        });
        await this.onTimeline(ctx, "TMS_WRITE_OK", { action: outcome.action, payload: payloadFor(outcome), verified_by_readback: true });
        return { result: { ok: true }, row: done };
      }
      const reason = err instanceof TmsUnavailableError ? err.lastFailure : (err as Error).message;
      const giveUp = attempts >= MAX_BACKGROUND_ATTEMPTS;
      const nextRetry = new Date(Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 5))).toISOString();
      const updated = await this.repo.updateWriteback(row.id, {
        status: giveUp ? "failed" : "retrying",
        attempts,
        last_error: reason,
        next_retry_at: giveUp ? null : nextRetry,
      });
      await this.onTimeline(ctx, giveUp ? "TMS_WRITE_FAILED" : "TMS_WRITE_RETRY_SCHEDULED", {
        action: outcome.action,
        reason,
        next_retry_at: giveUp ? null : nextRetry,
      });
      this.logger.warn({ awb: ctx.awb, action: outcome.action, attempts, reason }, "write-back not confirmed");
      return giveUp
        ? { result: { ok: false, kind: "blocked", reason: `gave up: ${reason}` }, row: updated }
        : { result: { ok: false, kind: "unavailable" }, row: updated };
    }
  }

  private call(tms: TmsClient, awb: string, o: Outcome, key: string): Promise<Shipment> {
    switch (o.action) {
      case "reattempt":
        return tms.scheduleReattempt(awb, { date: o.date, slot: o.slot, note: "Rescheduled by customer via NDR rescue chat" }, key);
      case "address_update":
        return tms.updateAddress(awb, { line1: o.line1, landmark: o.landmark, city: o.city, pincode: o.pincode }, key);
      case "prepaid":
        return tms.switchToPrepaid(awb, key);
      case "rto":
        return tms.confirmRto(awb, o.reason, key);
      case "opt_out":
        return tms.optOut(awb, key);
    }
  }

  private async verify(tms: TmsClient, awb: string, o: Outcome): Promise<boolean> {
    try {
      const s = await tms.request<Shipment>("GET", `/v1/shipments/${encodeURIComponent(awb)}`, { maxRetries: 3 });
      return reflects(o, s);
    } catch {
      return false;
    }
  }

  /** Business rules the TMS does not enforce. Returns a reason to block, or null. */
  private async guard(ctx: WriteContext, o: Outcome, key: string): Promise<string | null> {
    if (o.action === "opt_out") return null;
    const prior = (await this.repo.writebacksForAwb(ctx.tenantId, ctx.awb)).filter((w) => w.idempotency_key !== key);
    const live = prior.filter((w) => w.status === "succeeded" || w.status === "retrying");
    if (live.some((w) => w.action === "rto") && o.action !== "rto") return "shipment already marked for return (RTO)";
    if (o.action === "reattempt" && live.some((w) => w.action === "reattempt")) return "a re-attempt is already booked for this shipment";
    return null;
  }
}
