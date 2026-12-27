/**
 * In-process mock of the Dellivery TMS sandbox. Behaviour was probed against the real
 * sandbox (see docs/tms-contract.md): response shapes, 422 codes, idempotency semantics
 * (same key -> cached first response, even if the body differs), opt-out blocking
 * re-attempts, and the fact that the TMS itself does NOT block a re-attempt after RTO.
 *
 * Fault injection reproduces what the evaluation TMS does: random 500s, 429s, and
 * "lost responses" where the write commits but the client sees a 500.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { addDays, istDate, weekday } from "../core/time.js";
import type { NdrEvent, Shipment, Slot } from "./types.js";

export interface FaultConfig {
  /** Probability a request fails with 500 before doing anything. */
  serverErrorRate: number;
  /** Probability a successful write's response is replaced by a 500 (write committed). */
  lostResponseRate: number;
  /** Enforce 30/min per key with 429 + Retry-After. */
  enforceRateLimit: boolean;
  rateLimitPerMin: number;
}

export const NO_FAULTS: FaultConfig = { serverErrorRate: 0, lostResponseRate: 0, enforceRateLimit: false, rateLimitPerMin: 30 };

interface MockShipment extends Shipment {
  timeline: { at: string; event: string; detail?: string }[];
}

interface Tenant {
  id: string;
  key: string;
  ndrs: NdrEvent[];
  shipments: Map<string, MockShipment>;
  idem: Map<string, { status: number; body: unknown }>;
  hits: number[];
  writes: { path: string; idempotencyKey: string | null; at: string }[];
}

export interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const SLOTS: Slot[] = ["morning", "afternoon", "evening"];

export class MockTms {
  private tenants = new Map<string, Tenant>();
  private seed: NdrEvent[];

  constructor(
    private faults: FaultConfig = NO_FAULTS,
    private now: () => Date = () => new Date(),
    private random: () => number = Math.random,
    seedFile: string = defaultSeedFile(),
  ) {
    this.seed = readFileSync(seedFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as NdrEvent);
  }

  setFaults(f: Partial<FaultConfig>) {
    this.faults = { ...this.faults, ...f };
  }

  /** Create a tenant directly (tests). Mirrors POST /v1/sandbox/tenants. */
  createTenant(name = "test", fixedKey?: string): { tenant_id: string; api_key: string } {
    const id = `t${createHash("sha1")
      .update(name + randomBytes(4).toString("hex"))
      .digest("hex")
      .slice(0, 8)}`;
    const key = fixedKey ?? `tms_${randomBytes(18).toString("hex")}`;
    const prefix = id.slice(1, 5).toUpperCase();
    const baseTime = this.now().getTime();
    const ndrs = this.seed.map((n, i) => ({
      ...structuredClone(n),
      ndr_id: n.ndr_id.replace("SAMPLE", prefix),
      awb: n.awb.replace("SAMPLE", prefix),
      attempted_at: new Date(baseTime - (i % 72) * 3_600_000 - 600_000).toISOString(),
    }));
    const shipments = new Map<string, MockShipment>();
    for (const n of ndrs) shipments.set(n.awb, this.shipmentFromNdr(n));
    this.tenants.set(key, { id, key, ndrs, shipments, idem: new Map(), hits: [], writes: [] });
    return { tenant_id: id, api_key: key };
  }

  /** Test helper: create a fresh NDR (mirrors POST /v1/sandbox/ndr). */
  createNdr(key: string, input: { reason_code: string; language?: string; customer_name?: string; city?: string; pincode?: string }): NdrEvent {
    const t = this.tenant(key)!;
    const tmpl = this.seed.find((s) => s.reason_code === input.reason_code) ?? this.seed[0]!;
    const suffix = randomBytes(4).toString("hex").toUpperCase();
    const ndr: NdrEvent = {
      ...structuredClone(tmpl),
      ndr_id: `NDRS${suffix}`,
      awb: `DLVS${suffix}`,
      reason_code: input.reason_code,
      attempt_no: 1,
      attempted_at: this.now().toISOString(),
      customer: { ...tmpl.customer, name: input.customer_name ?? tmpl.customer.name, preferred_language: input.language ?? null },
      address: { ...tmpl.address, city: input.city ?? tmpl.address.city, pincode: input.pincode ?? tmpl.address.pincode },
    };
    t.ndrs.push(ndr); // the real feed appends new NDRs at the end
    t.shipments.set(ndr.awb, this.shipmentFromNdr(ndr));
    return ndr;
  }

  tenant(key: string): Tenant | undefined {
    return this.tenants.get(key);
  }

  /** Test helper: raw shipment state, bypassing faults. */
  inspect(key: string, awb: string): MockShipment | undefined {
    return this.tenants.get(key)?.shipments.get(awb);
  }

  /** fetch-compatible adapter so TmsClient can talk to the mock without a socket. */
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const res = this.handle(init?.method ?? "GET", url.pathname + url.search, Object.fromEntries(headers.entries()), body);
    return new Response(res.status === 204 ? null : JSON.stringify(res.body), {
      status: res.status,
      headers: { "content-type": "application/json", ...res.headers },
    });
  };

  handle(method: string, pathWithQuery: string, headers: Record<string, string>, body: any): MockResponse {
    const url = new URL(pathWithQuery, "http://mock");
    const path = url.pathname;

    if (method === "POST" && path === "/v1/sandbox/tenants") {
      return ok(this.createTenant(String(body?.name ?? "tenant")), 201);
    }

    const auth = headers["authorization"] ?? "";
    const key = auth.replace(/^Bearer\s+/i, "");
    const t = this.tenants.get(key);
    if (!t) return err(401, "UNAUTHORIZED", "Missing or invalid API key");

    // Rate limit
    const nowMs = this.now().getTime();
    t.hits = t.hits.filter((h) => nowMs - h < 60_000);
    if (this.faults.enforceRateLimit && t.hits.length >= this.faults.rateLimitPerMin) {
      const retryAfter = Math.ceil((60_000 - (nowMs - t.hits[0]!)) / 1000);
      return { ...err(429, "RATE_LIMITED", "Too many requests"), headers: { "retry-after": String(retryAfter) } };
    }
    t.hits.push(nowMs);

    if (this.random() < this.faults.serverErrorRate) return err(500, "INTERNAL", "Internal error");

    if (method === "GET" && path === "/v1/ndr") return this.listNdr(t, url.searchParams);
    if (method === "POST" && path === "/v1/sandbox/ndr") return ok(this.createNdr(key, body ?? {}), 201);
    if (method === "POST" && path === "/v1/webhooks") return ok({ url: body?.url, events: ["ndr.created"] }, 201);

    const pin = path.match(/^\/v1\/pincodes\/([^/]+)$/);
    if (method === "GET" && pin) return ok(pincodeInfo(decodeURIComponent(pin[1]!)));

    const m = path.match(/^\/v1\/shipments\/([^/]+)(?:\/([a-z-]+))?$/);
    if (!m) return err(404, "NOT_FOUND", "No such route");
    const awb = decodeURIComponent(m[1]!);
    const action = m[2];
    const s = t.shipments.get(awb);
    if (!s) return err(404, "NOT_FOUND", "No such shipment");
    if (method === "GET" && !action) return ok(s);
    if (method !== "POST" || !action) return err(405, "METHOD_NOT_ALLOWED", "Method not allowed");

    const idemKey = headers["idempotency-key"] ?? null;
    if (idemKey && t.idem.has(idemKey)) {
      const cached = t.idem.get(idemKey)!;
      return { status: cached.status, headers: {}, body: cached.body };
    }
    const res = this.write(s, action, body ?? {});
    if (res.status < 300) t.writes.push({ path, idempotencyKey: idemKey, at: this.now().toISOString() });
    if (idemKey && res.status < 500) t.idem.set(idemKey, { status: res.status, body: res.body });
    if (res.status < 300 && this.random() < this.faults.lostResponseRate) {
      return err(500, "INTERNAL", "Internal error"); // committed, but the caller never learns it
    }
    return res;
  }

  private listNdr(t: Tenant, q: URLSearchParams): MockResponse {
    const awb = q.get("awb");
    if (awb) {
      const data = t.ndrs.filter((n) => n.awb === awb);
      return ok({ data, page: 1, per_page: 50, total: data.length, next_page: null });
    }
    const status = q.get("status") ?? "open";
    const page = Math.max(1, Number(q.get("page") ?? 1));
    const perPage = Math.min(50, Math.max(1, Number(q.get("per_page") ?? 50))); // real TMS caps at 50
    const filtered = t.ndrs.filter((n) => {
      const s = t.shipments.get(n.awb)!;
      const closed = ["REATTEMPT_SCHEDULED", "RTO_CONFIRMED", "DELIVERED"].includes(s.status);
      return status === "closed" ? closed : !closed;
    });
    const data = filtered.slice((page - 1) * perPage, page * perPage);
    const next = page * perPage < filtered.length ? page + 1 : null;
    return ok({ data, page, per_page: perPage, total: filtered.length, next_page: next });
  }

  private write(s: MockShipment, action: string, body: any): MockResponse {
    const at = this.now().toISOString();
    switch (action) {
      case "reattempt": {
        if (s.opted_out) return err(409, "OPTED_OUT", "Customer opted out of messages");
        const today = istDate(this.now());
        const last = addDays(today, 3);
        const date = String(body.date ?? "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > last || weekday(date) === 0) {
          return err(422, "BAD_DATE", `date must be between ${today} and ${last}`);
        }
        if (!SLOTS.includes(body.slot)) return err(422, "BAD_SLOT", "slot must be morning, afternoon or evening");
        s.status = "REATTEMPT_SCHEDULED";
        s.next_attempt = { date, slot: body.slot };
        s.timeline.push({ at, event: "REATTEMPT_SCHEDULED", detail: `${date} ${body.slot}${body.note ? `: ${body.note}` : ""}` });
        return ok(view(s));
      }
      case "address": {
        const pincode = String(body.pincode ?? "");
        if (!/^\d{6}$/.test(pincode)) return err(422, "BAD_PINCODE", "pincode must be 6 digits");
        if (!pincodeInfo(pincode).serviceable) return err(422, "NOT_SERVICEABLE", "We do not deliver to this pincode");
        s.address = { line1: String(body.line1 ?? ""), landmark: String(body.landmark ?? ""), city: String(body.city ?? s.address.city), pincode };
        s.timeline.push({ at, event: "ADDRESS_UPDATED", detail: `${s.address.line1}, ${s.address.pincode}` });
        return ok(view(s));
      }
      case "payment-mode": {
        if (body.mode !== "prepaid") return err(422, "BAD_MODE", "mode must be prepaid");
        s.payment_mode = "PREPAID_PENDING";
        s.payment_link = `https://pay.dellivery.example/${s.awb}`;
        s.timeline.push({ at, event: "PAYMENT_MODE_CHANGED", detail: "prepaid link sent" });
        return ok(view(s));
      }
      case "rto": {
        s.status = "RTO_CONFIRMED";
        s.next_attempt = null;
        s.timeline.push({ at, event: "RTO_CONFIRMED", detail: String(body.reason ?? "") });
        return ok(view(s));
      }
      case "opt-out": {
        s.opted_out = true;
        s.timeline.push({ at, event: "OPTED_OUT" });
        return ok(view(s));
      }
      default:
        return err(404, "NOT_FOUND", "No such route");
    }
  }

  private shipmentFromNdr(n: NdrEvent): MockShipment {
    return {
      awb: n.awb,
      brand: n.brand,
      status: "NDR",
      payment_mode: n.payment_mode,
      payment_link: null,
      cod_amount: n.cod_amount,
      address: { ...n.address },
      next_attempt: null,
      opted_out: false,
      timeline: [{ at: n.attempted_at, event: "DELIVERY_FAILED", detail: n.reason_code }],
    };
  }
}

/** fixtures/ lives at the repo root; works from src/ (tsx) and from dist/src/ (compiled). */
function defaultSeedFile(): string {
  const candidates = [
    resolve(process.cwd(), "fixtures/ndr_events.jsonl"),
    new URL("../../fixtures/ndr_events.jsonl", import.meta.url).pathname,
    new URL("../../../fixtures/ndr_events.jsonl", import.meta.url).pathname,
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

/** Mock serviceability: 6 digits, not starting with 0; the 9xxxxx Army Postal series is not served. */
export function pincodeInfo(pincode: string) {
  const valid = /^[1-9]\d{5}$/.test(pincode);
  return { pincode, valid, serviceable: valid && !pincode.startsWith("9") };
}

function view(s: MockShipment) {
  const { timeline: _t, brand: _b, cod_amount: _c, ...rest } = s;
  return rest;
}
function ok(body: unknown, status = 200): MockResponse {
  return { status, headers: {}, body };
}
function err(status: number, code: string, message: string): MockResponse {
  return { status, headers: {}, body: { error: { code, message } } };
}
