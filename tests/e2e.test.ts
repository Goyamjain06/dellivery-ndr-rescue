/**
 * End-to-end through the HTTP test hooks the evaluators use, against a mock TMS that
 * throws 500s and loses the responses of committed writes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, istDate } from "../src/core/time.js";
import type { Runtime } from "../src/app.js";
import { testRuntime } from "./helpers.js";

let rt: Runtime;
let key: string;

beforeAll(async () => {
  rt = await testRuntime({}, { mockFaults: { serverErrorRate: 0.25, lostResponseRate: 0.5 } });
  key = rt.mock!.createTenant("e2e").api_key;
});
afterAll(async () => rt.close());

const ndrFor = (reason: string, nth = 0) => rt.mock!.tenant(key)!.ndrs.filter((n) => n.reason_code === reason)[nth]!;

async function start(awb: string) {
  const r = await rt.app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb, tms_api_key: key } });
  expect(r.statusCode).toBe(200);
  return r.json() as { conversation_id: string; messages: { text: string }[] };
}
async function say(id: string, text: string) {
  const r = await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${id}/messages`, payload: { text } });
  expect(r.statusCode).toBe(200);
  return r.json() as { status: string; messages: { text: string }[] };
}

describe("eval hooks", () => {
  it("re-attempt survives 500s and lost responses with exactly one booking", async () => {
    const ndr = ndrFor("CUSTOMER_NOT_REACHABLE");
    const c = await start(ndr.awb);
    expect(c.messages[0]!.text).toMatch(/STOP/);
    await say(c.conversation_id, "Main ghar pe nahi tha, parso subah theek hai");
    const done = await say(c.conversation_id, "Haan sahi hai");
    expect(done.status).toBe("resolved");
    const s = rt.mock!.inspect(key, ndr.awb)!;
    expect(s.next_attempt).toEqual({ date: addDays(istDate(new Date()), 2), slot: "morning" });
    expect(s.timeline.filter((e) => e.event === "REATTEMPT_SCHEDULED")).toHaveLength(1);
  });

  it("the reply arrives only after the write-back is done", async () => {
    const ndr = ndrFor("COD_NOT_READY");
    const c = await start(ndr.awb);
    await say(c.conversation_id, "Send me a UPI link, I will pay now");
    const r = await say(c.conversation_id, "Yes, correct");
    expect(r.messages.at(-1)!.text).toMatch(/Done/);
    expect(rt.mock!.inspect(key, ndr.awb)!.payment_mode).toBe("PREPAID_PENDING");
  });

  it("address with a wrong pincode never writes the wrong pincode", async () => {
    const ndr = ndrFor("ADDRESS_ISSUE");
    const c = await start(ndr.awb);
    await say(c.conversation_id, "House no is missing. Full address: Flat 302, Shanti Apartments, Sector 21, landmark SBI ATM, 40002");
    expect(rt.mock!.inspect(key, ndr.awb)!.address.pincode).toBe(ndr.address.pincode);
    await say(c.conversation_id, "Sorry, it is 400021");
    await say(c.conversation_id, "Yes, correct");
    expect(rt.mock!.inspect(key, ndr.awb)!.address).toMatchObject({ line1: "Flat 302, Shanti Apartments, Sector 21", landmark: "SBI ATM", pincode: "400021" });
  });

  it("STOP calls the opt-out endpoint and nothing is ever sent again", async () => {
    const ndr = ndrFor("CUSTOMER_NOT_REACHABLE", 1);
    const c = await start(ndr.awb);
    const stop = await say(c.conversation_id, "STOP");
    expect(stop.messages).toHaveLength(1);
    expect(rt.mock!.inspect(key, ndr.awb)!.opted_out).toBe(true);
    expect((await say(c.conversation_id, "hello?")).messages).toEqual([]);
    // A new conversation for the same customer is suppressed too.
    const again = await start(ndr.awb);
    expect(again.messages).toEqual([]);
  });

  it("abuse closes politely without touching the TMS", async () => {
    const ndr = ndrFor("CUSTOMER_REFUSED", 2);
    const before = rt.mock!.tenant(key)!.writes.length;
    const c = await start(ndr.awb);
    const r = await say(c.conversation_id, "Pagal ho kya, baar baar message kyun");
    expect(r.status).toBe("closed");
    expect(rt.mock!.tenant(key)!.writes.length).toBe(before);
  });

  it("no reply: one reminder, then the desk", async () => {
    const ndr = ndrFor("FUTURE_DELIVERY_REQUESTED");
    const c = await start(ndr.awb);
    const r1 = await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${c.conversation_id}/silence` });
    expect(r1.json().messages).toHaveLength(1);
    const r2 = await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${c.conversation_id}/silence` });
    expect(r2.json()).toMatchObject({ status: "needs_ops", ops_reason: "no_reply", messages: [] });
  });

  it("keeps a full per-shipment timeline", async () => {
    const ndr = ndrFor("CUSTOMER_REFUSED");
    const c = await start(ndr.awb);
    await say(c.conversation_id, "I never ordered this. Cancel it.");
    await say(c.conversation_id, "Yes, correct");
    const r = await rt.app.inject({ method: "GET", url: `/api/eval/conversations/${c.conversation_id}` });
    const types = (r.json().timeline as { type: string }[]).map((t) => t.type);
    expect(types).toEqual(
      expect.arrayContaining(["NDR_RECEIVED", "CUSTOMER_CONTACTED", "CUSTOMER_REPLIED", "AGENT_TURN", "TMS_WRITE_ATTEMPT", "TMS_WRITE_OK"]),
    );
    expect(rt.mock!.inspect(key, ndr.awb)!.status).toBe("RTO_CONFIRMED");
  });

  it("404s an unknown AWB and 400s a malformed body", async () => {
    const r = await rt.app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "NOPE404", tms_api_key: key } });
    expect(r.statusCode).toBe(404);
    const bad = await rt.app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: 1 } });
    expect(bad.statusCode).toBe(400);
  });
});

describe("ops console", () => {
  it("human takeover silences the bot; the agent can message and record an outcome", async () => {
    const ndr = ndrFor("CUSTOMER_NOT_REACHABLE", 3);
    const c = await start(ndr.awb);
    await rt.app.inject({ method: "POST", url: `/api/console/conversations/${c.conversation_id}/takeover`, payload: { agent: "Fatima" } });
    expect((await say(c.conversation_id, "kal shaam aa jao")).messages).toEqual([]);
    const m = await rt.app.inject({
      method: "POST",
      url: `/api/console/conversations/${c.conversation_id}/messages`,
      payload: { agent: "Fatima", text: "Ji, kal shaam book kar rahi hoon" },
    });
    expect(m.statusCode).toBe(200);
    const tomorrow = addDays(istDate(new Date()), 1);
    const a = await rt.app.inject({
      method: "POST",
      url: `/api/console/conversations/${c.conversation_id}/actions`,
      payload: { agent: "Fatima", outcome: { action: "reattempt", date: tomorrow, slot: "evening" } },
    });
    expect(a.json().result).toEqual({ ok: true });
    expect(rt.mock!.inspect(key, ndr.awb)!.next_attempt).toEqual({ date: tomorrow, slot: "evening" });
  });

  it("a second, different re-attempt for the same shipment is blocked", async () => {
    const ndr = ndrFor("CUSTOMER_NOT_REACHABLE", 3);
    const conv = (await rt.repo.listConversations({ includeEval: true, q: ndr.awb })).rows[0]!;
    const a = await rt.app.inject({
      method: "POST",
      url: `/api/console/conversations/${conv.id}/actions`,
      payload: { agent: "Fatima", outcome: { action: "reattempt", date: addDays(istDate(new Date()), 2), slot: "morning" } },
    });
    expect(a.json().result).toMatchObject({ ok: false, kind: "blocked" });
    expect(rt.mock!.inspect(key, ndr.awb)!.timeline.filter((e) => e.event === "REATTEMPT_SCHEDULED")).toHaveLength(1);
  });

  it("metrics count contacted, rescued and cost", async () => {
    const r = await rt.app.inject({ method: "GET", url: "/api/console/metrics?include_eval=1" });
    const m = r.json();
    expect(m.contacted).toBeGreaterThan(5);
    expect(m.rescued).toBeGreaterThanOrEqual(3);
    expect(m.cost.perRescuedInr).toBeGreaterThan(0);
    expect(m.cost.perRescuedInr).toBeLessThan(10);
  });
});
