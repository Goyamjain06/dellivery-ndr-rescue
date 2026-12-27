import { describe, expect, it } from "vitest";
import { TmsClient, TmsHttpError, TmsUnavailableError } from "../src/tms/client.js";
import { SlidingWindowLimiter } from "../src/tms/rateLimiter.js";
import { MockTms } from "../src/tms/mockTms.js";

function scripted(responses: (number | { status: number; headers?: Record<string, string>; body?: unknown })[]) {
  const calls: { url: string; method: string; headers: Headers; body?: string }[] = [];
  let i = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body as string | undefined });
    const r = responses[Math.min(i++, responses.length - 1)]!;
    const spec = typeof r === "number" ? { status: r } : r;
    return new Response(JSON.stringify(spec.body ?? { ok: true }), { status: spec.status, headers: spec.headers });
  };
  return { fetchImpl, calls };
}

// Fake clock: sleeping advances time, so limiter pauses end without busy-waiting on the real clock.
let clock = 0;
const sleeps: number[] = [];
const client = (fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof TmsClient>[0]> = {}) =>
  new TmsClient({
    baseUrl: "http://tms",
    apiKey: "k",
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    maxRetries: 4,
    ...extra,
  });

describe("TmsClient", () => {
  it("retries 5xx with exponential backoff and succeeds", async () => {
    const { fetchImpl, calls } = scripted([500, 502, { status: 200, body: { awb: "A1", status: "NDR" } }]);
    sleeps.length = 0;
    const s = await client(fetchImpl).getShipment("A1");
    expect(s.awb).toBe("A1");
    expect(calls).toHaveLength(3);
    expect(sleeps[1]!).toBeGreaterThan(sleeps[0]!);
  });

  it("does not retry a 4xx and surfaces the TMS error code", async () => {
    const { fetchImpl, calls } = scripted([{ status: 422, body: { error: { code: "BAD_DATE", message: "nope" } } }]);
    await expect(client(fetchImpl).scheduleReattempt("A1", { date: "2026-12-27", slot: "morning" }, "key-1")).rejects.toMatchObject({
      code: "BAD_DATE",
      status: 422,
    });
    expect(calls).toHaveLength(1);
  });

  it("honours 429 Retry-After by pausing the whole key", async () => {
    const { fetchImpl } = scripted([{ status: 429, headers: { "retry-after": "7" } }, 200]);
    const c = client(fetchImpl);
    const before = clock;
    await c.getShipment("A1");
    expect(c.stats.rateLimited).toBe(1);
    expect(clock - before).toBeGreaterThanOrEqual(7_000);
  });

  it("sends the same Idempotency-Key on every retry of a write", async () => {
    const { fetchImpl, calls } = scripted([500, 500, 200]);
    await client(fetchImpl).scheduleReattempt("A1", { date: "2026-12-22", slot: "evening" }, "dlv:t:n:reattempt:abc");
    expect(calls.map((c) => c.headers.get("idempotency-key"))).toEqual(Array(3).fill("dlv:t:n:reattempt:abc"));
  });

  it("refuses an un-keyed write outright", async () => {
    const { fetchImpl } = scripted([200]);
    await expect(client(fetchImpl).request("POST", "/v1/shipments/A1/rto", { body: {} })).rejects.toThrow(/un-keyed/);
  });

  it("gives up with TmsUnavailableError after max retries", async () => {
    const { fetchImpl, calls } = scripted([503]);
    await expect(client(fetchImpl).getShipment("A1")).rejects.toBeInstanceOf(TmsUnavailableError);
    expect(calls).toHaveLength(5);
  });

  it("treats timeouts as retryable", async () => {
    let n = 0;
    const fetchImpl: typeof fetch = (_i, init) =>
      new Promise((resolve, reject) => {
        if (n++ === 0) init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        else resolve(new Response(JSON.stringify({ awb: "A1" }), { status: 200 }));
      });
    const c = client(fetchImpl, { timeoutMs: 20 });
    expect((await c.getShipment("A1")).awb).toBe("A1");
    expect(c.stats.timeouts).toBe(1);
  });

  it("walks every page of the NDR feed until next_page is null", async () => {
    const mock = new MockTms();
    const { api_key } = mock.createTenant("pages");
    const c = new TmsClient({ baseUrl: "http://mock", apiKey: api_key, fetchImpl: mock.fetch, sleep: async () => {}, rateLimitPerMin: 1000 });
    const ids = new Set<string>();
    for await (const n of c.listNdrs("open")) ids.add(n.ndr_id);
    expect(ids.size).toBe(2000);
  });
});

describe("SlidingWindowLimiter", () => {
  it("never lets more than `limit` requests into any window", async () => {
    let t = 0;
    const l = new SlidingWindowLimiter(
      3,
      1000,
      () => t,
      async (ms) => void (t += ms),
    );
    const stamps: number[] = [];
    for (let i = 0; i < 7; i++) {
      await l.acquire();
      stamps.push(t);
    }
    for (let i = 3; i < stamps.length; i++) expect(stamps[i]! - stamps[i - 3]!).toBeGreaterThanOrEqual(1000);
  });
});

describe("mock TMS fidelity (matches probed sandbox behaviour)", () => {
  const mock = new MockTms(undefined, () => new Date("2026-12-21T06:00:00Z"));
  const { api_key } = mock.createTenant("fidelity");
  const c = new TmsClient({ baseUrl: "http://mock", apiKey: api_key, fetchImpl: mock.fetch, sleep: async () => {}, rateLimitPerMin: 1000 });
  const awb = mock.tenant(api_key)!.ndrs[0]!.awb;

  it("same key -> cached first response, even if the body changed", async () => {
    await c.scheduleReattempt(awb, { date: "2026-12-23", slot: "morning" }, "k1");
    const again = await c.scheduleReattempt(awb, { date: "2026-12-24", slot: "evening" }, "k1");
    expect(again.next_attempt).toEqual({ date: "2026-12-23", slot: "morning" });
    expect(mock.inspect(api_key, awb)!.timeline.filter((e) => e.event === "REATTEMPT_SCHEDULED")).toHaveLength(1);
  });

  it("rejects Sundays and dates beyond 3 days with BAD_DATE", async () => {
    await expect(c.scheduleReattempt(awb, { date: "2026-12-27", slot: "morning" }, "k2")).rejects.toMatchObject({ code: "BAD_DATE" });
    await expect(c.scheduleReattempt(awb, { date: "2026-12-25", slot: "morning" }, "k3")).rejects.toMatchObject({ code: "BAD_DATE" });
  });

  it("validates pincodes like the sandbox", async () => {
    expect(await c.checkPincode("40002")).toEqual({ pincode: "40002", valid: false, serviceable: false });
    expect(await c.checkPincode("999999")).toEqual({ pincode: "999999", valid: true, serviceable: false });
    await expect(c.updateAddress(awb, { line1: "x", landmark: "", city: "Pune", pincode: "999999" }, "k4")).rejects.toBeInstanceOf(TmsHttpError);
  });
});
