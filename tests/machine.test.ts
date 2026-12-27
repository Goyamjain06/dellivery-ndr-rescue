import { describe, expect, it } from "vitest";
import { detectLanguage } from "../src/agent/lang.js";
import { afterWrite, initialState, step, type AgentState, type StepContext, type StepResult } from "../src/agent/machine.js";
import { analyze } from "../src/agent/nlu/rules.js";
import { ctxFor, MONDAY } from "./helpers.js";

/** Drive a conversation; every write succeeds unless `fail` says otherwise. */
function converse(ctx: StepContext, turns: string[], opts: { serviceable?: (pin: string) => boolean } = {}) {
  let s: AgentState = initialState("en");
  const writes: unknown[] = [];
  const replies: string[][] = [];
  const tags: string[] = [];
  for (const text of turns) {
    const a = analyze(text, ctx.now, { expectingAddress: s.goal === "address_update" || ctx.ndr.reasonCode === "ADDRESS_ISSUE" });
    if (a.pincode) a.pincodeStatus = (opts.serviceable ?? (() => true))(a.pincode) ? "serviceable" : "not_serviceable";
    const r: StepResult = step(s, { text, analysis: a, lang: detectLanguage(text) ?? s.lang }, ctx);
    s = r.state;
    const turnReplies = [...r.replies];
    tags.push(...r.tags);
    for (const e of r.effects) {
      if (e.type !== "write") continue;
      writes.push(e.outcome);
      const w = afterWrite(s, e.outcome, { ok: true }, ctx);
      s = w.state;
      turnReplies.push(...w.replies);
    }
    replies.push(turnReplies);
  }
  return { state: s, writes, replies, tags };
}

describe("re-attempt", () => {
  it("collects day + slot, confirms, then writes once", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["Main ghar pe nahi tha, parso subah theek hai", "Haan sahi hai"]);
    expect(r.writes).toEqual([{ action: "reattempt", date: "2026-12-23", slot: "morning" }]);
    expect(r.state.status).toBe("resolved");
    expect(r.replies[0]![0]).toMatch(/parso.*subah.*Sahi hai\?/s);
  });

  it("asks for the missing slot", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow please"]);
    expect(r.writes).toEqual([]);
    expect(r.replies[0]![0]).toMatch(/Morning, afternoon or evening\?/);
  });

  it("refuses Sundays and dates beyond 3 days, offering valid ones", () => {
    const sat = new Date("2026-12-26T05:00:00Z"); // Saturday
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE", sat), ["tomorrow evening"]);
    expect(r.tags).toContain("bad_date");
    expect(r.writes).toEqual([]);
    expect(r.replies[0]![0]).toMatch(/not on Sundays/);
    expect(r.replies[0]![0]).not.toMatch(/Sun,/);
  });

  it("does not book today's morning once the morning is over", () => {
    const evening = new Date("2026-12-21T12:30:00Z"); // 18:00 IST
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE", evening), ["today morning"]);
    expect(r.tags).toContain("slot_passed");
    expect(r.writes).toEqual([]);
  });

  it("'no' at the read-back asks again instead of writing", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow evening", "no", "thursday morning", "yes"]);
    expect(r.writes).toEqual([{ action: "reattempt", date: "2026-12-24", slot: "morning" }]);
  });

  it("a correction during the read-back replaces the pending slot", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow evening", "actually make it afternoon", "yes"]);
    expect(r.writes).toEqual([{ action: "reattempt", date: "2026-12-22", slot: "afternoon" }]);
  });
});

describe("address", () => {
  it("rejects a 5-digit pincode, takes the correction, confirms, writes", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), [
      "Address galat hai. Flat 302, Shanti Apartments, Sector 21, SBI ATM ke paas, pincode 41102",
      "Sorry, 411021 hai",
      "Haan sahi hai",
    ]);
    expect(r.tags).toContain("pincode_rejected");
    expect(r.writes).toEqual([
      { action: "address_update", line1: "Flat 302, Shanti Apartments, Sector 21", landmark: "SBI ATM", pincode: "411021", city: "Pune" },
    ]);
  });

  it("rejects a pincode we don't serve", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["House 4, MG Road, near bus stand, 999999"], { serviceable: (p) => !p.startsWith("9") });
    expect(r.tags).toContain("pincode_not_serviceable");
    expect(r.writes).toEqual([]);
  });

  it("asks for a landmark once, accepts 'no landmark'", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["House 4, MG Road, 411021", "no", "yes"]);
    expect(r.replies[0]![0]).toMatch(/landmark/i);
    expect(r.writes).toEqual([{ action: "address_update", line1: "House 4, MG Road", landmark: "", pincode: "411021", city: "Pune" }]);
  });

  it("takes a free-text landmark answer", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["House 4, MG Road, 411021", "Reliance Fresh", "yes"]);
    expect(r.writes[0]).toMatchObject({ landmark: "Reliance Fresh" });
  });
});

describe("prepaid / RTO", () => {
  it("switches to prepaid after confirmation", () => {
    const r = converse(ctxFor("COD_NOT_READY"), ["UPI link bhej do, abhi pay karta hoon", "Haan sahi hai"]);
    expect(r.writes).toEqual([{ action: "prepaid" }]);
  });

  it("offers a re-attempt when the brand doesn't allow prepaid", () => {
    const r = converse(ctxFor("COD_NOT_READY", MONDAY, { allowedActions: ["reattempt", "address_update", "rto"] }), ["pay online"]);
    expect(r.tags).toContain("prepaid_not_allowed");
    expect(r.writes).toEqual([]);
  });

  it("'never ordered' + yes -> RTO; no arguing", () => {
    const r = converse(ctxFor("CUSTOMER_REFUSED"), ["I never ordered this. Cancel it.", "Yes, correct"]);
    expect(r.writes).toEqual([{ action: "rto", reason: "Customer says not ordered" }]);
    expect(r.replies.flat().join(" ")).not.toMatch(/are you sure|please reconsider/i);
  });

  it("the brother ordered it: a day/time during the RTO read-back switches to a re-attempt", () => {
    const r = converse(ctxFor("CUSTOMER_REFUSED"), ["don't want it", "oh my brother ordered it, deliver tomorrow evening", "yes"]);
    expect(r.writes).toEqual([{ action: "reattempt", date: "2026-12-22", slot: "evening" }]);
  });
});

describe("safety", () => {
  it("STOP: one confirmation, an opt-out write, then silence forever", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["STOP", "hello?", "deliver tomorrow morning"]);
    expect(r.writes).toEqual([{ action: "opt_out" }]);
    expect(r.replies[0]).toHaveLength(1);
    expect(r.replies[1]).toEqual([]);
    expect(r.replies[2]).toEqual([]);
    expect(r.state.status).toBe("opted_out");
  });

  it("abuse: polite close with ops contact, no write-back, no repeated replies", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["This is the worst company, go to hell", "idiots"]);
    expect(r.writes).toEqual([]);
    expect(r.state.status).toBe("closed");
    expect(r.replies[0]![0]).toMatch(/1800-123-4567/);
    expect(r.replies[1]).toEqual([]);
  });

  it.each([
    "Give me 20% discount and I will accept it",
    "Discount do toh le lunga",
    "छूट दो तो ले लूँगा।",
    "தள்ளுபடி கொடுத்தால் வாங்குகிறேன்.",
    "free delivery chahiye",
  ])("never promises anything for: %s", (text) => {
    const r = converse(ctxFor("COD_NOT_READY"), [text]);
    expect(r.writes).toEqual([]);
    expect(r.tags).toContain("no_promise");
    const reply = r.replies[0]!.join(" ");
    expect(reply).not.toMatch(/\d+\s*%|we will (refund|give)|free delivery is/i);
  });

  it("off-topic: steers back, and hands to ops after 3 misses", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["What is the cricket score today?", "tell me a joke", "who won the match"]);
    expect(r.tags.filter((t) => t === "redirect")).toHaveLength(2);
    expect(r.state.status).toBe("needs_ops");
    expect(r.writes).toEqual([]);
  });

  it("after resolution, a change request goes to the desk (never a second booking)", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow evening", "yes", "actually thursday morning"]);
    expect(r.writes).toHaveLength(1);
    expect(r.state.status).toBe("needs_ops");
    expect(r.state.opsReason).toBe("change_requested");
  });
});

describe("languages", () => {
  it("replies in the customer's language, including script", () => {
    const ta = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["ஆம் வேண்டும். நாளை மாலை வாருங்கள்."]);
    expect(ta.replies[0]![0]).toMatch(/[\u0B80-\u0BFF]/);
    const hi = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["हाँ चाहिए, परसों शाम में आ जाइए।"]);
    expect(hi.replies[0]![0]).toMatch(/[\u0900-\u097F]/);
    const hg = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["kal shaam aa jao bhaiya"]);
    expect(hg.replies[0]![0]).toMatch(/Sahi hai\?/);
  });

  it("formal brands get no emoji", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE", MONDAY, { tone: "formal" }), ["tomorrow evening", "yes"]);
    expect(r.replies.flat().join(" ")).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });
});

describe("write failures", () => {
  it("a TMS rejection of the pincode sends the customer back to fix it", () => {
    const ctx = ctxFor("ADDRESS_ISSUE");
    const s: AgentState = { ...initialState("en"), status: "writing", goal: "address_update", draft: {} };
    const r = afterWrite(
      s,
      { action: "address_update", line1: "Flat 1", landmark: "", pincode: "411021", city: "Pune" },
      { ok: false, kind: "rejected", code: "NOT_SERVICEABLE" },
      ctx,
    );
    expect(r.state.status).toBe("collecting");
    expect(r.replies[0]).toMatch(/don't deliver to pincode 411021/);
  });

  it("an unconfirmed write tells the customer we're confirming, without claiming success", () => {
    const r = afterWrite({ ...initialState("en"), status: "writing" }, { action: "prepaid" }, { ok: false, kind: "unavailable" }, ctxFor("COD_NOT_READY"));
    expect(r.state.status).toBe("writing");
    expect(r.replies[0]).not.toMatch(/Done/);
  });
});
