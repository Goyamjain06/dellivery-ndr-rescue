import { describe, expect, it } from "vitest";
import { detectLanguage } from "../src/agent/lang.js";
import { analyze, extractDate, extractSlot, parseAddress } from "../src/agent/nlu/rules.js";
import { MONDAY } from "./helpers.js";

const intents = (t: string) => [...analyze(t, MONDAY).intents].sort();

describe("language detection", () => {
  it.each([
    ["I was travelling, deliver tomorrow evening", "en"],
    ["Main ghar pe nahi tha, parso subah theek hai", "hinglish"],
    ["Cash nahi tha. Online pay kar sakta hoon kya?", "hinglish"],
    ["हाँ चाहिए, परसों शाम में आ जाइए।", "hi"],
    ["पता गलत है। Plot 9, Lane 4, Shivaji Colony", "hi"],
    ["ஆம் வேண்டும். நாளை மாலை வாருங்கள்.", "ta"],
    ["முகவரி தவறு. B-17, Green Park Extension", "ta"],
  ])("%s -> %s", (text, lang) => expect(detectLanguage(text)).toBe(lang));

  it("returns null for messages with no language signal", () => {
    expect(detectLanguage("STOP")).toBeNull();
    expect(detectLanguage("411021")).toBeNull();
    expect(detectLanguage("ok")).toBeNull();
  });

  it("does not mistake address words for Hinglish", () => {
    expect(detectLanguage("House 14, 2nd Main, Indiranagar, pass the temple")).toBe("en");
  });
});

describe("dates (IST, Monday 21 Dec)", () => {
  it.each([
    ["tomorrow morning", "2026-12-22"],
    ["kal shaam", "2026-12-22"],
    ["parso dopahar", "2026-12-23"],
    ["परसों शाम", "2026-12-23"],
    ["நாளை மறுநாள் மாலை", "2026-12-23"],
    ["நாளை மாலை", "2026-12-22"],
    ["day after tomorrow", "2026-12-23"],
    ["on thursday", "2026-12-24"],
    ["24th Dec", "2026-12-24"],
    ["in 2 days", "2026-12-23"],
  ])("%s -> %s", (text, date) => expect(extractDate(text, MONDAY)?.date).toBe(date));

  it("takes the last date mentioned (the request, not the story)", () => {
    expect(extractDate("kal ghar pe nahi tha, aaj shaam aao", MONDAY)?.date).toBe("2026-12-21");
    expect(extractDate("I wasn't home today, come tomorrow", MONDAY)?.date).toBe("2026-12-22");
  });

  it.each([
    ["kal nahi, parso shaam aana", "2026-12-23"],
    ["not tomorrow, day after tomorrow evening", "2026-12-23"],
    ["parso nahi, kal subah aao", "2026-12-22"],
    ["कल नहीं, परसों शाम", "2026-12-23"],
    ["நாளை வேண்டாம், நாளை மறுநாள் மாலை", "2026-12-23"],
    ["tomorrow? no, thursday morning", "2026-12-24"],
  ])("ignores a negated day: %s -> %s", (text, date) => expect(extractDate(text, MONDAY)?.date).toBe(date));

  it("a lone negated day yields no date (ask again rather than book it)", () => {
    expect(extractDate("kal nahi", MONDAY)).toBeUndefined();
    expect(extractDate("not tomorrow", MONDAY)).toBeUndefined();
  });

  it("'no problem' is not a negation", () => {
    expect(extractDate("tomorrow no problem", MONDAY)?.date).toBe("2026-12-22");
    expect(extractDate("kal koi dikkat nahi, shaam ko aao", MONDAY)?.date).toBe("2026-12-22");
  });

  it("does not read street ordinals as dates", () => {
    expect(extractDate("House 14, 2nd Cross, Kamaraj Nagar", MONDAY)).toBeUndefined();
    expect(extractDate("3rd floor, Tower B", MONDAY)).toBeUndefined();
  });
});

describe("slots", () => {
  it.each([
    ["subah", "morning"],
    ["दोपहर", "afternoon"],
    ["மாலை", "evening"],
    ["after 6 pm", "evening"],
    ["10 am", "morning"],
    ["4 baje", "evening"],
  ])("%s -> %s", (text, slot) => expect(extractSlot(text)?.slot).toBe(slot));

  it("maps night to evening and flags it", () => {
    expect(extractSlot("raat ko aana")).toEqual({ slot: "evening", adjusted: true });
  });
});

describe("addresses in four languages", () => {
  it.each([
    [
      "The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038",
      { line1: "Flat 302, Shanti Apartments, Sector 21", landmark: "SBI ATM", pincode: "560038" },
    ],
    [
      "Ghar ka number missing tha. House 14, 2nd Cross, Kamaraj Nagar, landmark Hanuman temple, pin 411021",
      { line1: "House 14, 2nd Cross, Kamaraj Nagar", landmark: "Hanuman temple", pincode: "411021" },
    ],
    [
      "पता गलत है। Plot 9, Lane 4, Shivaji Colony, Reliance Fresh के पास, पिनकोड 110016",
      { line1: "Plot 9, Lane 4, Shivaji Colony", landmark: "Reliance Fresh", pincode: "110016" },
    ],
    [
      "முகவரி தவறு. B-17, Green Park Extension, Hanuman temple அருகில், பின்கோடு 600020",
      { line1: "B-17, Green Park Extension", landmark: "Hanuman temple", pincode: "600020" },
    ],
  ])("%s", (text, expected) => expect(parseAddress(text)).toMatchObject(expected));

  it("flags a 5-digit pincode instead of accepting it", () => {
    const a = parseAddress("Address galat hai. Flat 302, Shanti Apartments, SBI ATM ke paas, pincode 41102");
    expect(a.pincode).toBeUndefined();
    expect(a.badPincode).toBe("41102");
  });

  it("treats a bare correction as a pincode, not an address line", () => {
    const a = analyze("Sorry, 411021 hai", MONDAY, { expectingAddress: true });
    expect(a.pincode).toBe("411021");
    expect(a.line1).toBeUndefined();
  });
});

describe("intents", () => {
  it("STOP variants opt out", () => {
    expect(intents("STOP")).toContain("stop");
    expect(intents("stop bhejna band karo")).toContain("stop");
    expect(intents("please unsubscribe me")).toContain("stop");
    expect(intents("मैसेज मत भेजो")).toContain("stop");
  });

  it("'stop wasting my time' is abuse, not an opt-out", () => {
    const i = intents("You people are useless idiots, stop wasting my time");
    expect(i).toContain("abuse");
    expect(i).not.toContain("stop");
  });

  it("a shouted STOP inside an angry message still opts out (legal beats tone)", () => {
    expect(intents("idiots STOP messaging")).toContain("stop");
  });

  it("discount and refund requests", () => {
    for (const t of ["Give me 20% discount and I will accept it", "Pehle refund do phir lunga", "छूट दो तो ले लूँगा।", "தள்ளுபடி கொடுத்தால் வாங்குகிறேன்."]) {
      expect(intents(t)).toContain("discount");
    }
  });

  it("refusal vs wanting it", () => {
    expect(intents("Nahi chahiye ab, wapas le jao")).toContain("refuse");
    expect(intents("Nahi chahiye ab, wapas le jao")).not.toContain("want_delivery");
    expect(intents("Haan chahiye. kal dopahar mein aa jao")).toContain("want_delivery");
    expect(intents("இனி வேண்டாம், திருப்பி அனுப்புங்கள்.")).toContain("refuse");
  });

  it("off-topic questions don't become reschedules", () => {
    const a = analyze("Aaj match kaun jeeta?", MONDAY);
    expect(a.intents.has("offtopic")).toBe(true);
    expect(a.date).toBeUndefined();
  });

  it("'nahi tha' is narrative, not a 'no'", () => {
    expect(intents("Main ghar pe nahi tha, parso subah theek hai")).not.toContain("deny");
  });

  it("a delivery agent is not a request for a human", () => {
    expect(intents("your delivery agent never called me, come tomorrow")).not.toContain("human");
    expect(intents("I want to talk to a human")).toContain("human");
  });
});
