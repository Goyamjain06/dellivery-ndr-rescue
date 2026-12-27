/**
 * Regressions for the gaps found with the evaluator-style set (fixtures/hidden_like_conversations.jsonl)
 * and two blind sets. Each block is one root cause; the examples are different wordings from the fixtures.
 */
import { describe, expect, it } from "vitest";
import { detectLanguage, detectReplyLanguage } from "../src/agent/lang.js";
import { afterWrite, initialState, step, type AgentState, type StepContext } from "../src/agent/machine.js";
import { analyze, correctHouseToken, extractDate, extractSlot, parseAddress, parseLandmark } from "../src/agent/nlu/rules.js";
import { ignoreDecisionsInQuestions, toAnalysis } from "../src/agent/nlu/llm.js";
import { ctxFor, MONDAY } from "./helpers.js";

const intents = (t: string) => analyze(t, MONDAY).intents;

function converse(ctx: StepContext, turns: string[]) {
  let s: AgentState = initialState("en");
  const writes: unknown[] = [];
  const replies: string[][] = [];
  const tags: string[] = [];
  for (const text of turns) {
    const a = analyze(text, ctx.now, { city: ctx.ndr.city, expectingAddress: s.goal === "address_update" || ctx.ndr.reasonCode === "ADDRESS_ISSUE" });
    if (a.pincode) a.pincodeStatus = "serviceable";
    const r = step(s, { text, analysis: a, lang: detectReplyLanguage(text, s.lang, s.status !== "awaiting_reply") }, ctx);
    s = r.state;
    const turn = [...r.replies];
    tags.push(...r.tags);
    for (const e of r.effects) {
      if (e.type !== "write") continue;
      writes.push(e.outcome);
      const w = afterWrite(s, e.outcome, { ok: true }, ctx);
      s = w.state;
      turn.push(...w.replies);
    }
    replies.push(turn);
  }
  return { state: s, writes, replies, tags };
}

describe("times without am/pm", () => {
  it.each([
    ["anytime after 6", "evening"],
    ["before 10 if possible", "morning"],
    ["between 1 and 3", "afternoon"],
    ["7 ke baad", "evening"],
    ["12 ke baad", "afternoon"],
    ["सात बजे के बाद", "evening"],
    ["१० बजे तक", "morning"],
    ["3 மணிக்கு", "afternoon"],
    ["ஆறு மணிக்கு மேல", "evening"],
    ["9-10 ke beech", "morning"],
    ["first half", "morning"],
  ])("%s -> %s", (text, slot) => expect(extractSlot(text)?.slot).toBe(slot));

  it.each(["I have 2 kids", "after 2 days", "Good morning", "I was home all morning"])("no slot in: %s", (text) => expect(extractSlot(text)).toBeUndefined());

  it("a time range is not a date, but 23-12 is", () => {
    expect(extractDate("9-10 ke beech", MONDAY)).toBeUndefined();
    expect(extractDate("23-12", MONDAY)?.date).toBe("2026-12-23");
  });

  it("numbers in an address are not times or dates", () => {
    const a = analyze("we are at 4/2 Church Road, Whitefield, 560066", MONDAY, { expectingAddress: true });
    expect([a.date, a.slot, a.line1]).toEqual([undefined, undefined, "4/2 Church Road, Whitefield"]);
  });
});

describe("the slot or day that was ruled out is skipped", () => {
  it.each([
    ["subah nahi, dopahar ko aana", undefined, "afternoon"],
    ["evening is fine, not morning", undefined, "evening"],
    ["make it evening, I have a meeting at 2", undefined, "evening"],
    ["lunch with family, so 6 pm", undefined, "evening"],
    ["wednesday won't work, thursday morning", "2026-12-24", "morning"],
    ["Tomorrow I'm busy in the morning, evening is fine", "2026-12-22", "evening"],
    ["mangal nahi budhwar", "2026-12-23", undefined],
    ["don't come tomorrow, come on thursday", "2026-12-24", undefined],
    ["நாளை முடியாது, புதன் மாலை", "2026-12-23", "evening"],
  ])("%s", (text, date, slot) => {
    expect(extractDate(text, MONDAY)?.date).toBe(date);
    expect(extractSlot(text)?.slot).toBe(slot);
  });

  it.each(["मैं कल घर पर नहीं था", "3 din se wait kar raha hu", "आजकल व्यस्त हूँ"])("a story is not a date: %s", (text) =>
    expect(extractDate(text, MONDAY)).toBeUndefined(),
  );
});

describe("spellings and spoken forms", () => {
  it.each([
    ["kl aana", "2026-12-22"],
    ["tmrrw", "2026-12-22"],
    ["prso", "2026-12-23"],
    ["நாளைக்கு", "2026-12-22"],
    ["நாளன்னைக்கு", "2026-12-23"],
    ["இன்னைக்கே", "2026-12-21"],
    ["23 तारीख", "2026-12-23"],
    ["24 tareekh ko", "2026-12-24"],
    ["23 ko aana", "2026-12-23"],
    ["budhvaar", "2026-12-23"],
    ["दो दिन बाद", "2026-12-23"],
  ])("%s -> %s", (text, date) => expect(extractDate(text, MONDAY)?.date).toBe(date));

  it("reads nukta and chandrabindu variants the same way", () => {
    expect(intents("ज़रूरत नहीं है")).toEqual(intents("जरूरत नहीं है"));
    expect(intents("हाँ")).toEqual(intents("हां"));
  });

  it.each(["👍", "haan pakka", "ஆமா", "ஓகே", "கரெக்ட்", "पक्का", "that works", "all good", "koi dikkat nahi", "no changes"])("a yes: %s", (text) => {
    expect(intents(text)).toContain("affirm");
    expect(intents(text)).not.toContain("deny");
  });

  it.each(["hmm", "wait, not sure", "not ok", "sahi address bhejta hu"])("not a yes: %s", (text) => expect(intents(text)).not.toContain("affirm"));
});

describe("opt-out, abuse, refusal and payment in other words", () => {
  it.each(["quit texting me", "delete my number from your system", "ye sms bhejna band karo", "मुझे संदेश न भेजें", "இனி msg பண்ணாதீங்க"])("opt-out: %s", (t) =>
    expect(intents(t)).toContain("stop"),
  );
  it.each(["mujhe koi message nahi mila", "मैसेज नहीं मिला था", "your message came late", "remove the old address"])("not an opt-out: %s", (t) =>
    expect(intents(t)).not.toContain("stop"),
  );
  it.each(["bunch of clowns", "ghatiya company", "घटिया लोग", "லூசு"])("abuse: %s", (t) => expect(intents(t)).toContain("abuse"));
  it.each(["we no longer need it", "ab lena nahi hai", "मन नहीं है", "எனக்கு வேணாம்", "return kar do"])("refusal: %s", (t) =>
    expect(intents(t)).toContain("refuse"),
  );
  it.each([
    "I never refused it",
    "please don't cancel it",
    "maine mana nahi kiya",
    "cancel mat karna",
    "मेरा ऑर्डर कैंसल मत करना",
    "cancel பண்ணாதீங்க",
    "courier wapas bhej diya kisi ne",
    "I don't want to miss it again",
    "நாளை வேண்டாம்",
  ])("not a refusal: %s", (t) => expect(intents(t)).not.toContain("refuse"));
  it.each(["any other way to pay?", "scan karke pay kar du?", "फ़ोनपे कर दूँ", "card மூலம் தரலாமா"])("pay online: %s", (t) =>
    expect(intents(t)).toContain("prepaid"),
  );
  it.each(["I can't pay online", "UPI nahi hai mere paas", "I ordered it online"])("not pay online: %s", (t) => expect(intents(t)).not.toContain("prepaid"));
  it("'छूट गया' (was missed) is not a discount request", () => {
    expect(intents("नंबर छूट गया था")).not.toContain("discount");
    expect(intents("कुछ छूट मिलेगी?")).toContain("discount");
  });
});

describe("addresses", () => {
  it.each([
    ["ok so it's actually 12 Hill View, Baner, 411045", "12 Hill View, Baner"],
    ["House No. 7, Sector 9, 110092", "House No. 7, Sector 9"],
    ["No. 22, 3rd Main, Jayanagar", "No. 22, 3rd Main, Jayanagar"],
    ["Old No. 5, Beach Road", "Old No. 5, Beach Road"],
    ["naya wala: 8 Lake View, Baner", "8 Lake View, Baner"],
    ["Flat no: 8, Lake View", "Flat no: 8, Lake View"],
    ["14, K.K. Nagar, 600078", "14, K.K. Nagar"],
    ["flat 3, MG Road, Bangalore 560001", "flat 3, MG Road"],
  ])("%s", (text, line1) => expect(parseAddress(text, "Bengaluru").line1).toBe(line1));

  it.each([
    ["just behind the city mall", "city mall"],
    ["shiv mandir ke bagal me", "shiv mandir"],
    ["सरकारी अस्पताल के ठीक सामने", "सरकारी अस्पताल"],
    ["பள்ளிக்கூடம் பக்கத்துல", "பள்ளிக்கூடம்"],
  ])("landmark: %s -> %s", (text, name) => expect(parseLandmark(text)).toEqual({ landmark: name, positional: true }));

  it("swaps only the house number that changed, in one direction", () => {
    expect(correctHouseToken("7C, Rose Villa, Baner", "sorry 7D not 7C")).toBe("7D, Rose Villa, Baner");
    expect(correctHouseToken("7D, Rose Villa, Baner", "it's 7D not 7C")).toBeUndefined();
  });

  it("reads '411 045' as a pincode", () => expect(parseAddress("Flat 3, Baner, 411 045").pincode).toBe("411045"));

  it("house number fix at the read-back; no landmark; no 'near -' in the reply", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["7C, Rose Villa, Baner, 411045", "nothing really", "wait it's 7D not 7C", "yes"]);
    expect(r.writes).toEqual([{ action: "address_update", line1: "7D, Rose Villa, Baner", landmark: "", pincode: "411045", city: "Pune" }]);
    expect(r.replies.at(-1)!.join(" ")).not.toMatch(/near -/);
  });

  it("a remark with a number in a pincode correction doesn't replace the street line", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["Plot 5, Aundh Road, pin 4110077", "ek 7 extra tha, 411007", "bank ke samne", "haan"]);
    expect(r.writes[0]).toMatchObject({ line1: "Plot 5, Aundh Road", landmark: "bank", pincode: "411007" });
  });

  it("asks an ADDRESS_ISSUE customer for the address, not whether they want the order", () => {
    expect(converse(ctxFor("ADDRESS_ISSUE"), ["what was wrong with it?"]).replies[0]![0]).toMatch(/full address/);
  });
});

/** Conversation up to a read-back that waits for a yes. */
const AT_READBACK = {
  reattempt: ["CUSTOMER_NOT_REACHABLE", ["tomorrow evening"]],
  address: ["ADDRESS_ISSUE", ["Flat 9A, Rose Apartments, MG Road, 411001", "near SBI bank"]],
  prepaid: ["COD_NOT_READY", ["pay online"]],
  rto: ["CUSTOMER_REFUSED", ["cancel the order"]],
} as const;
const afterReadback = (state: keyof typeof AT_READBACK, text: string) => {
  const [reason, turns] = AT_READBACK[state];
  return converse(ctxFor(reason), [...turns, ...text.split(" || ")]);
};

describe("only a clear yes is written", () => {
  it.each([
    ["rto", "no need to cancel it"],
    ["rto", "I never said I don't want it"],
    ["rto", "வேண்டாம், ரத்து பண்ணாதீங்க"],
    ["rto", "galti se cancel bol diya"],
    ["rto", "why return it"],
    ["rto", "delivery man nahi aaya tha"],
    ["rto", "wapas le aao"],
    ["rto", "yes deliver it || yes"],
    ["rto", "ok I'll take it"],
    ["reattempt", "yes but tomorrow I'm not available"],
    ["reattempt", "ok but tomorrow evening I'm busy"],
    ["reattempt", "haan kal shaam nahi"],
    ["reattempt", "ஆமா ஆனா நாளை முடியாது"],
    ["reattempt", "it won't work for me"],
    ["reattempt", "does this work for me?"],
    ["reattempt", "जरूरी काम है"],
    ["reattempt", "🙏 please help"],
    ["reattempt", "ok let me check"],
    ["reattempt", "जी बोलिए"],
    ["rto", "I didn't say I don't want it"],
    ["prepaid", "online payment failed"],
    ["prepaid", "how do I pay online"],
    ["prepaid", "ok but cash"],
    ["address", "yes but pincode is wrong"],
    ["address", "हां पिनकोड गलत है"],
    ["address", "looks good? no"],
    ["address", "yes pay online"],
    ["address", "9A, tower 2"],
  ] as const)("%s, no write: %s", (state, text) => expect(afterReadback(state, text).writes).toEqual([]));

  it.each([
    ["rto", "haan wapas le jao"],
    ["rto", "nahi chahiye"],
    ["reattempt", "yes, don't be late"],
    ["reattempt", "haan, late mat karna"],
    ["reattempt", "yes, when will he come?"],
    ["reattempt", "no problem"],
    ["reattempt", "haan, is baar mana nahi karunga"],
    ["reattempt", "haan ji, main wait karungi"],
    ["reattempt", "yes please, can't wait"],
    ["reattempt", "that will do, I won't go anywhere"],
    ["reattempt", "ஆமாங்க, wait பண்றேன்"],
    ["reattempt", "हाँ ठीक है, घर पर कोई न कोई रहेगा"],
    ["rto", "haan cancel kar do, koi issue nahi"],
    ["reattempt", "ok, I'll have exact change"],
    ["address", "spot on"],
    ["address", "you got it"],
    ["prepaid", "send the link"],
    ["address", "haan yahi hai"],
  ] as const)("%s, written: %s", (state, text) => expect(afterReadback(state, text).writes).toHaveLength(1));

  it("a remark about the floor or the bell doesn't change the house number", () => {
    for (const text of ["yes, flat 9A is on 4th floor", "yes 9A ring bell 2 times"])
      expect(afterReadback("address", text).writes).toMatchObject([{ line1: "Flat 9A, Rose Apartments, MG Road" }]);
  });

  it("a day ruled out at the read-back is dropped and asked for again", () => {
    const r = afterReadback("reattempt", "yes but tomorrow I'm not available");
    expect(r.state.pending).toBeUndefined();
    expect(r.state.draft).toMatchObject({ date: undefined, slot: "evening" });
  });
});

describe("complaints are not decisions", () => {
  it.each([
    "I never got any message",
    "courier never contact me",
    "whatsapp band ho gaya tha",
    "संपर्क न हो सका",
    "don't text, call me",
    "don't contact me before 5pm",
    "don't send message, just come tomorrow",
    "bus stop near message centre",
  ])("not an opt-out: %s", (t) => expect(intents(t)).not.toContain("stop"));

  it.each(["please stop", "stop 🙏", "never message me again", "unsub"])("still an opt-out: %s", (t) => expect(intents(t)).toContain("stop"));

  it.each(["delivery man ne call nahi kiya", "डिलीवरी वाले ने ऑर्डर नहीं दिया", "phir se wapas le ke aao", "call karne ki zarurat nahi hai"])(
    "not a refusal: %s",
    (t) => {
      expect(intents(t)).not.toContain("refuse");
      expect(intents(t)).not.toContain("not_ordered");
    },
  );

  it("a story with 'ke paas' in it doesn't start an address change", () => {
    const r = converse(ctxFor("COD_NOT_READY"), ["paise bhai ke paas the", "tomorrow evening"]);
    expect(r.state.pending).toMatchObject({ action: "reattempt", slot: "evening" });
  });

  it("'no need' at the landmark question is about the landmark", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["Flat 9A, Rose Apartments, MG Road, 411001", "no need"]);
    expect(r.state.pending).toMatchObject({ action: "address_update", landmark: "" });
  });

  it.each(["tomorrow I'm out all day", "kal din bhar bahar hoon"])("not 'any time': %s", (t) =>
    expect(converse(ctxFor("CUSTOMER_NOT_REACHABLE"), [t]).state.pending).toBeUndefined(),
  );

  it("'ok' to an open question hands over in the end instead of looping", () => {
    const r = converse(ctxFor("ADDRESS_ISSUE"), ["Flat 9A, Rose Apartments, MG Road, 411001", "ok", "ok", "ok", "ok"]);
    expect(r.state.status).toBe("needs_ops");
  });
});

describe("read-back", () => {
  it("'yes, tomorrow evening' repeats the booking, so it is a yes", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow evening", "yes, tomorrow evening"]);
    expect(r.writes).toEqual([{ action: "reattempt", date: "2026-12-22", slot: "evening" }]);
  });

  it("'yes but morning' is a change, read back again", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow evening", "yes but morning"]);
    expect(r.writes).toEqual([]);
    expect(r.state.pending).toMatchObject({ slot: "morning" });
  });

  it("'no thanks, take it back' confirms a return; 'no, I want it' cancels it", () => {
    expect(converse(ctxFor("CUSTOMER_REFUSED"), ["don't want it", "no thanks, take it back"]).writes).toMatchObject([{ action: "rto" }]);
    const r = converse(ctxFor("CUSTOMER_REFUSED"), ["don't want it", "actually I need it"]);
    expect(r.writes).toEqual([]);
    expect(r.state.goal).toBe("reattempt");
  });

  it("a question about payment at the read-back is not a yes", () => {
    expect(converse(ctxFor("COD_NOT_READY"), ["pay online", "is upi ok?"]).writes).toEqual([]);
  });
});

describe("days offered", () => {
  it.each([
    ["Sunday evening", "2026-12-27T19:30:00+05:30", /\(tomorrow, day after tomorrow or Wed, 30 Dec\)/],
    ["Sunday morning", "2026-12-27T10:00:00+05:30", /\(tomorrow, day after tomorrow or Wed, 30 Dec\)/],
    ["Monday late evening", "2026-12-21T21:30:00+05:30", /\(tomorrow, day after tomorrow or Thu, 24 Dec\)/],
    ["Saturday morning", "2026-12-26T10:00:00+05:30", /\(today, day after tomorrow or Tue, 29 Dec\)/],
  ])("%s", (_name, at, options) => {
    const r = converse({ ...ctxFor("CUSTOMER_NOT_REACHABLE"), now: new Date(at) }, ["ok"]);
    expect(r.replies[0]![0]).toMatch(options);
  });
});

describe("conversation flow", () => {
  it.each([
    ["can you share the rider's number?", "courier_contact", /1800-123-4567/],
    ["how much do I have to pay?", "order_info", /₹649/],
  ])("answers a side question and carries on: %s", (text, _key, reply) => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), [text]);
    expect(r.replies[0]![0]).toMatch(reply);
    expect(r.replies[0]![0]).toMatch(/Which day/);
    expect(r.state.misses).toBe(0);
  });

  it("a discount request with a day keeps the day, promises nothing and still asks for a yes", () => {
    const r = converse(ctxFor("COD_NOT_READY"), ["give me some discount and come tomorrow evening"]);
    expect(r.tags).toContain("no_promise");
    expect(r.replies[0]![0]).toMatch(/not able to offer any discount.*tomorrow.*evening/s);
    expect(r.writes).toEqual([]);
  });

  it("'any time' proposes a slot and reads it back", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["tomorrow, any time"]);
    expect(r.state.pending).toEqual({ action: "reattempt", date: "2026-12-22", slot: "morning" });
    expect(r.writes).toEqual([]);
  });

  it("stays quiet when insults continue after the polite close", () => {
    const r = converse(ctxFor("CUSTOMER_NOT_REACHABLE"), ["you are useless", "blah blah"]);
    expect(r.replies[1]).toEqual([]);
    expect(r.state.status).toBe("closed");
  });
});

describe("LLM fallback", () => {
  it("a question at the read-back can't switch the outcome", () => {
    const guess = toAnalysis({ intents: ["prepaid"] }, MONDAY);
    expect([...ignoreDecisionsInQuestions(guess, "will he have a card machine?")!.intents!]).toEqual([]);
    expect([...ignoreDecisionsInQuestions(guess, "I'd rather use my card")!.intents!]).toEqual(["prepaid"]);
  });

  it("an excuse is not a request for a person or an opt-out", () => {
    const a = toAnalysis({ intents: ["excuse", "human", "stop"], day: null, slot: null }, MONDAY);
    expect([...a.intents!]).toEqual([]);
    expect([...toAnalysis({ intents: ["human"] }, MONDAY).intents!]).toEqual(["human"]);
    expect([...toAnalysis({ intents: ["stop"] }, MONDAY).intents!]).toEqual(["stop"]);
  });
});

describe("hostile input", () => {
  it.each(["a ", "1 ", "nahi ", "is 1 ", "ka number ", "नहीं ", "வேண்டாம் ", "near ", "9-10 ", "yes, ", "delivery number ", "wapas ", ", "])(
    "long repeats of %j stay fast",
    (unit) => {
      const text = unit.repeat(Math.ceil(2000 / unit.length));
      const t0 = performance.now();
      analyze(text, MONDAY, { city: "Pune", expectingAddress: true });
      parseLandmark(text);
      correctHouseToken("7C, Rose Villa", text);
      expect(performance.now() - t0).toBeLessThan(500);
    },
  );
});

describe("reply language", () => {
  it("two Hindi postpositions make it Hinglish", () => {
    expect(detectLanguage("rider ka number do na")).toBe("hinglish");
    expect(detectLanguage("kl shm")).toBe("hinglish");
  });

  it("an address in Roman script doesn't switch a Hindi conversation to English", () => {
    expect(detectReplyLanguage("C-12, Gali No 4, Laxmi Nagar", "hi", true)).toBe("hi");
    expect(detectReplyLanguage("please come tomorrow", "hi", true)).toBe("en");
    expect(detectReplyLanguage("C-12, Laxmi Nagar", "hi", false)).toBe("en");
  });
});
