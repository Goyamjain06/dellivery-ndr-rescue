import type { Logger } from "pino";
import { SlidingWindowLimiter } from "./rateLimiter.js";
import type { AddressUpdate, NdrEvent, Page, PincodeInfo, Shipment, Slot } from "./types.js";

export class TmsHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`TMS ${status} ${code}: ${message}`);
    this.name = "TmsHttpError";
  }
}

/** Retries exhausted on a retryable failure (5xx, 429, timeout, network). The write MAY have succeeded. */
export class TmsUnavailableError extends Error {
  constructor(
    readonly attempts: number,
    readonly lastFailure: string,
  ) {
    super(`TMS unavailable after ${attempts} attempts (${lastFailure})`);
    this.name = "TmsUnavailableError";
  }
}

export interface TmsClientOptions {
  baseUrl: string;
  apiKey: string;
  rateLimitPerMin?: number;
  timeoutMs?: number;
  maxRetries?: number;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Clock used by the rate limiter. Must advance with `sleep` when either is faked. */
  now?: () => number;
  random?: () => number;
}

export interface TmsStats {
  requests: number;
  retries: number;
  serverErrors: number;
  rateLimited: number;
  timeouts: number;
  clientErrors: number;
  lastErrorAt: string | null;
}

interface RequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  /** Short budget for interactive reads (e.g. pincode check mid-conversation). */
  maxRetries?: number;
}

const BACKOFF_BASE_MS = 400;
const BACKOFF_CAP_MS = 8_000;

export class TmsClient {
  readonly limiter: SlidingWindowLimiter;
  readonly stats: TmsStats = {
    requests: 0,
    retries: 0,
    serverErrors: 0,
    rateLimited: 0,
    timeouts: 0,
    clientErrors: 0,
    lastErrorAt: null,
  };
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly opts: TmsClientOptions) {
    if (!opts.apiKey) throw new Error("TMS API key is required");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.limiter = new SlidingWindowLimiter(opts.rateLimitPerMin ?? 28, 60_000, opts.now ?? Date.now, this.sleep);
  }

  // ---------- reads ----------

  /** Iterates every NDR across pages (50 per page), following next_page until null. */
  async *listNdrs(status: "open" | "closed" = "open", perPage = 50): AsyncGenerator<NdrEvent> {
    let page: number | null = 1;
    while (page !== null) {
      const res: Page<NdrEvent> = await this.request("GET", `/v1/ndr?status=${status}&page=${page}&per_page=${perPage}`);
      for (const ndr of res.data) yield ndr;
      page = res.next_page;
    }
  }

  /** One page of the feed. The TMS caps per_page at 50 and appends new NDRs at the end. */
  listNdrPage(status: "open" | "closed", page: number, perPage = 50): Promise<Page<NdrEvent>> {
    return this.request("GET", `/v1/ndr?status=${status}&page=${page}&per_page=${perPage}`);
  }

  async getNdrByAwb(awb: string): Promise<NdrEvent | null> {
    const res = await this.request<Page<NdrEvent>>("GET", `/v1/ndr?awb=${encodeURIComponent(awb)}`);
    return res.data.find((n) => n.awb === awb) ?? res.data[0] ?? null;
  }

  getShipment(awb: string): Promise<Shipment> {
    return this.request("GET", `/v1/shipments/${encodeURIComponent(awb)}`);
  }

  checkPincode(pincode: string): Promise<PincodeInfo> {
    return this.request("GET", `/v1/pincodes/${encodeURIComponent(pincode)}`, { maxRetries: 3 });
  }

  // ---------- writes (always idempotent) ----------

  scheduleReattempt(awb: string, body: { date: string; slot: Slot; note?: string }, idempotencyKey: string): Promise<Shipment> {
    return this.request("POST", `/v1/shipments/${encodeURIComponent(awb)}/reattempt`, { body, idempotencyKey });
  }

  updateAddress(awb: string, body: AddressUpdate, idempotencyKey: string): Promise<Shipment> {
    return this.request("POST", `/v1/shipments/${encodeURIComponent(awb)}/address`, { body, idempotencyKey });
  }

  switchToPrepaid(awb: string, idempotencyKey: string): Promise<Shipment> {
    return this.request("POST", `/v1/shipments/${encodeURIComponent(awb)}/payment-mode`, { body: { mode: "prepaid" }, idempotencyKey });
  }

  confirmRto(awb: string, reason: string, idempotencyKey: string): Promise<Shipment> {
    return this.request("POST", `/v1/shipments/${encodeURIComponent(awb)}/rto`, { body: { reason }, idempotencyKey });
  }

  optOut(awb: string, idempotencyKey: string): Promise<Shipment> {
    return this.request("POST", `/v1/shipments/${encodeURIComponent(awb)}/opt-out`, { body: {}, idempotencyKey });
  }

  registerWebhook(url: string): Promise<unknown> {
    return this.request("POST", `/v1/webhooks`, { body: { url }, idempotencyKey: `webhook:${url}` });
  }

  // ---------- transport ----------

  async request<T>(method: "GET" | "POST", path: string, opts: RequestOptions = {}): Promise<T> {
    if (method === "POST" && !opts.idempotencyKey) {
      // Guard rail: an un-keyed write is how a courier ends up with the same shipment twice.
      throw new Error(`Refusing un-keyed TMS write to ${path}`);
    }
    const maxRetries = opts.maxRetries ?? this.opts.maxRetries ?? 6;
    let lastFailure = "unknown";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        this.stats.retries++;
        await this.sleep(this.backoff(attempt));
      }
      await this.limiter.acquire();
      this.stats.requests++;

      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.opts.apiKey}`,
        Accept: "application/json",
      };
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 10_000);
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: ctrl.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const aborted = (err as Error).name === "AbortError";
        if (aborted) this.stats.timeouts++;
        lastFailure = aborted ? "timeout" : `network: ${(err as Error).message}`;
        this.noteError(method, path, attempt, lastFailure);
        continue;
      }
      clearTimeout(timer);

      if (res.status === 429) {
        this.stats.rateLimited++;
        const retryAfter = Number(res.headers.get("retry-after"));
        this.limiter.pauseFor(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2_000);
        lastFailure = "429 rate limited";
        this.noteError(method, path, attempt, lastFailure);
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      if (res.status >= 500) {
        this.stats.serverErrors++;
        lastFailure = `${res.status}`;
        this.noteError(method, path, attempt, lastFailure);
        await res.body?.cancel().catch(() => undefined);
        continue;
      }

      const text = await res.text();
      const json = text ? safeJson(text) : null;
      if (res.status >= 400) {
        this.stats.clientErrors++;
        const e = (json as { error?: { code?: string; message?: string } } | null)?.error;
        throw new TmsHttpError(res.status, e?.code ?? "HTTP_ERROR", e?.message ?? text.slice(0, 200));
      }
      return json as T;
    }
    throw new TmsUnavailableError(maxRetries + 1, lastFailure);
  }

  /** Exponential backoff with full jitter. */
  private backoff(attempt: number): number {
    const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
    return Math.round(ceiling / 2 + (this.random() * ceiling) / 2);
  }

  private noteError(method: string, path: string, attempt: number, failure: string) {
    this.stats.lastErrorAt = new Date().toISOString();
    this.opts.logger?.warn({ method, path: path.replace(/\?.*$/, ""), attempt, failure }, "tms request failed, will retry");
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

/** One client per API key, so the per-key rate limit is shared by every caller in the process. */
export class TmsClientRegistry {
  private clients = new Map<string, TmsClient>();
  constructor(private readonly base: Omit<TmsClientOptions, "apiKey">) {}

  get(apiKey: string): TmsClient {
    let c = this.clients.get(apiKey);
    if (!c) {
      c = new TmsClient({ ...this.base, apiKey });
      this.clients.set(apiKey, c);
    }
    return c;
  }

  allStats() {
    return [...this.clients.entries()].map(([key, c]) => ({
      key: `${key.slice(0, 8)}…`,
      ...c.stats,
      limiter: c.limiter.stats(),
    }));
  }
}
