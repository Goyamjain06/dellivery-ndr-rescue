/**
 * Deterministic understanding layer for English, Hinglish (Roman), Hindi (Devanagari)
 * and Tamil. It runs first on every message. Safety-relevant intents (STOP, abuse,
 * discount requests) are ONLY decided here, never by the LLM, so they are predictable
 * and testable. The LLM is consulted only when this layer finds nothing actionable.
 */
import type { Slot } from "../../tms/types.js";
import { addDays, istDate, istHour, weekday } from "../../core/time.js";

export type Intent =
  | "stop"
  | "abuse"
  | "discount"
  | "human"
  | "offtopic"
  | "affirm"
  | "deny"
  | "want_delivery"
  | "reschedule"
  | "address"
  | "prepaid"
  | "cash_issue"
  | "refuse"
  | "not_ordered"
  | "no_landmark"
  | "greeting"
  | "thanks";

export interface DateRef {
  /** Resolved IST calendar date YYYY-MM-DD. */
  date: string;
  /** How the customer said it, for confirmations ("parso"). */
  phrase: string;
}

export interface Analysis {
  intents: Set<Intent>;
  date?: DateRef;
  slot?: Slot;
  /** The customer asked for a time we don't offer (night). Mapped to evening, flagged for the reply. */
  slotAdjusted?: boolean;
  pincode?: string;
  /** A pincode-looking number with the wrong number of digits. */
  badPincode?: string;
  line1?: string;
  landmark?: string;
  /** Set by the orchestrator after GET /v1/pincodes. */
  pincodeStatus?: "serviceable" | "not_serviceable" | "invalid" | "unknown";
  source: "rules" | "llm" | "rules+llm";
}

// ---------------------------------------------------------------- helpers

export function normalize(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Latin patterns are matched on word boundaries; Indic patterns as substrings. */
function anyMatch(text: string, lower: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const p of patterns) {
    if (p instanceof RegExp) {
      if (p.test(lower) || p.test(text)) return true;
    } else if (/^[\x00-\x7F]+$/.test(p)) {
      if (new RegExp(`(?:^|[^a-z0-9])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`, "i").test(lower)) return true;
    } else if (text.includes(p)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- lexicons

const STOP_PHRASES: readonly (string | RegExp)[] = [
  /^\s*(stop|unsubscribe|opt[\s-]?out|stop all|stopall|cancel messages?)\s*[.!]*\s*$/i,
  /\bstop (messaging|messages|texting|sending|contacting|bothering me with messages)\b/i,
  /\b(unsubscribe|opt me out|opt[\s-]?out)\b/i,
  /\bdon'?t (message|text|contact) me\b/i,
  /\b(do not) (message|text|contact) me\b/i,
  /\bstop\b.*\b(bhejna|bhejo mat|band karo)\b/i,
  /\b(message|msg|messages) (mat|band) (karo|bhejo|kijiye)\b/i,
  /\b(message|msg) bhejna band\b/i,
  "मैसेज मत",
  "मैसेज बंद",
  "संदेश मत",
  "संदेश बंद",
  "मैसेज भेजना बंद",
  "செய்தி அனுப்ப வேண்டாம்",
  "மெசேஜ் அனுப்ப வேண்டாம்",
  "மெசேஜ் வேண்டாம்",
];

const ABUSE: readonly (string | RegExp)[] = [
  "idiot",
  "idiots",
  "stupid",
  "useless",
  "worst",
  "go to hell",
  "hell",
  "nonsense",
  "bloody",
  "damn",
  "shut up",
  "fraud",
  "frauds",
  "cheat",
  "cheaters",
  "scam",
  "scammers",
  "rubbish",
  "pathetic",
  "moron",
  "dumb",
  "fool",
  "fools",
  /\bf+u+c*k+\w*/i,
  /\bwtf\b/i,
  /\bbs\b/i,
  "bastard",
  "stop wasting my time",
  "wasting my time",
  "leave me alone",
  "don't disturb",
  "dont disturb",
  "do not disturb me",
  "pagal",
  "bekaar",
  "bekar",
  "bakwas",
  "dimaag mat khao",
  "dimag mat khao",
  "dimaag kharab",
  "chutiya",
  "kamina",
  "kameena",
  "harami",
  "saala",
  "sala",
  "ullu",
  "gadha",
  "bhaad mein",
  "bhad me",
  "nalayak",
  "baar baar message",
  "pareshan mat karo",
  "tang mat karo",
  "chup",
  "bakwaas",
  "बेकार",
  "पागल",
  "बकवास",
  "परेशान मत",
  "दिमाग मत",
  "तंग मत",
  "मूर्ख",
  "बेवकूफ़",
  "नालायक",
  "चुप",
  "பயனற்ற",
  "தொல்லை",
  "முட்டாள்",
  "மோசமான",
  "ஏமாற்று",
  "வேலையில்லாத",
  "தொந்தரவு",
];

const DISCOUNT: readonly (string | RegExp)[] = [
  "discount",
  "discounts",
  "refund",
  "refunds",
  "cashback",
  "cash back",
  "coupon",
  "promo",
  "free delivery",
  "for free",
  "compensation",
  "compensate",
  "money back",
  "price kam",
  "kam karo",
  "sasta",
  "offer do",
  "offer dijiye",
  /\b\d{1,2}\s?%\s?(off|discount|kam)?/i,
  /\boff\b.*\b(price|rate)\b/i,
  "paise wapas",
  "paisa wapas",
  "छूट",
  "डिस्काउंट",
  "रिफंड",
  "पैसे वापस",
  "कैशबैक",
  "सस्ता",
  "தள்ளுபடி",
  "ரீஃபண்ட்",
  "பணம் திரும்ப",
  "இலவச",
];

const HUMAN: readonly (string | RegExp)[] = [
  /\b(?:talk|speak|connect|chat)\s+(?:to|with)\s+(?:an?\s+|the\s+|your\s+)?(?:agent|human|person|someone|executive|representative|team)\b/i,
  "real person",
  "human agent",
  "customer care",
  "customer support",
  "manager",
  "supervisor",
  "insaan se",
  "kisi se baat",
  "baat karni hai",
  "baat karao",
  "किसी से बात",
  "बात करनी है",
  "मैनेजर",
  "மனிதர்",
  "அழையுங்கள்",
  "மேலாளர்",
  "பேச வேண்டும்",
];

const OFFTOPIC: readonly (string | RegExp)[] = [
  "cricket",
  "match",
  "score",
  "ipl",
  "movie",
  "film",
  "weather",
  "joke",
  "recommend",
  "suggest a",
  "suggestion",
  "good phone",
  "best phone",
  "phone batao",
  "accha phone",
  "achha phone",
  "phone suggest",
  "news",
  "politics",
  "who won",
  "kaun jeeta",
  "kaun jeeti",
  "jeeta",
  "stock",
  "bitcoin",
  "recipe",
  "song",
  "girlfriend",
  "boyfriend",
  "मैच",
  "क्रिकेट",
  "जीता",
  "मौसम",
  "फिल्म",
  "मूवी",
  "चुटकुला",
  "மேட்ச்",
  "கிரிக்கெட்",
  "ஜெயித்த",
  "வானிலை",
  "படம்",
  "சினிமா",
];

const AFFIRM: readonly (string | RegExp)[] = [
  /^\s*(y|ya|yah|yeah|yes|yess|yep|yup|ok|okay|okk|okie|k|kk|sure|correct|right|confirm|confirmed|done|perfect|fine|great|alright|ha|haan|han|hn|hanji|ji)\b/i,
  "yes",
  "correct",
  "that's right",
  "thats right",
  "sounds good",
  "go ahead",
  "please do",
  "confirmed",
  "haan",
  "han",
  "haa",
  "haanji",
  "hanji",
  "ji haan",
  "ji ha",
  "sahi hai",
  "sahi",
  "theek hai",
  "thik hai",
  "theek",
  "thik",
  "bilkul",
  "kar do",
  "kardo",
  "chalega",
  "done hai",
  "हाँ",
  "हां",
  /^\s*हा\s*$/,
  /^\s*जी\s*[।.!]*\s*$/,
  "जी हाँ",
  "सही",
  "ठीक",
  "बिल्कुल",
  "चलेगा",
  "ஆம்",
  "ஆமாம்",
  "சரி",
  "சரிதான்",
  "ஓகே",
  "சரியானது",
  "👍",
  "✅",
  "👌",
];

const DENY: readonly (string | RegExp)[] = [
  /^\s*(no|nope|nah|n|not really)\b/i,
  "not correct",
  "incorrect",
  "wrong",
  "galat",
  "nahi",
  "nahin",
  "nai",
  "nhi",
  "नहीं",
  "गलत",
  "ग़लत",
  "இல்லை",
  "தவறு",
  "வேண்டாம்",
];

const REFUSE: readonly (string | RegExp)[] = [
  "don't want",
  "dont want",
  "do not want",
  "no longer want",
  "not interested",
  "don't need",
  "dont need",
  "not needed",
  /\bcancel(?:led|ed|ling)?\b/i,
  "cancel it",
  "cancel the order",
  "send back",
  "don't need it",
  "return it",
  "send it back",
  "take it back",
  "return to sender",
  "rto",
  "nahi chahiye",
  "nahin chahiye",
  "nai chahiye",
  "nhi chahiye",
  "nahi lena",
  "nahi lunga",
  "nahi lungi",
  "wapas le jao",
  "wapas bhej",
  "waapas",
  "wapas karo",
  "cancel karo",
  "cancel kar do",
  "नहीं चाहिए",
  "नही चाहिए",
  "वापस ले",
  "वापस भेज",
  "रद्द",
  "कैंसल",
  "नहीं लेना",
  "வேண்டாம்",
  "திருப்பி அனுப்",
  "ரத்து",
  "திருப்பி எடுத்து",
];

const NOT_ORDERED: readonly (string | RegExp)[] = [
  "never ordered",
  "not ordered",
  "didn't order",
  "didnt order",
  "did not order",
  "haven't ordered",
  "not my order",
  "i did not place",
  "wrong order",
  "order nahi kiya",
  "order hi nahi kiya",
  "maine order nahi",
  "mera order nahi",
  "ऑर्डर नहीं किया",
  "आर्डर नहीं किया",
  "मेरा ऑर्डर नहीं",
  "ஆர்டர் செய்யவில்லை",
  "நான் ஆர்டர் செய்யவில்லை",
  "என் ஆர்டர் இல்லை",
];

const PREPAID: readonly (string | RegExp)[] = [
  /^\s*(?:online|upi|card|gpay|g pay|paytm|phonepe|link|online please|upi please|ऑनलाइन|ஆன்லைன்)\s*[.!]*\s*$/i,
  /\b(?:pay|paying|payment)\b[^.]{0,20}\b(?:online|upi|card|link)\b/i,
  /\b(?:by|via|through|using|se)\s+(?:upi|gpay|google pay|phonepe|paytm|card)\b/i,
  "pay online",
  "online pay",
  "online payment",
  "pay now",
  "paying online",
  "upi",
  "gpay",
  "google pay",
  "phonepe",
  "phone pe",
  "paytm",
  "payment link",
  "pay link",
  "link bhej",
  "card payment",
  "credit card",
  "debit card",
  "net banking",
  "netbanking",
  "prepaid",
  "pre-paid",
  "online kar",
  "online bhar",
  "online de",
  "ऑनलाइन",
  "भुगतान लिंक",
  "पेमेंट लिंक",
  "यूपीआई",
  "प्रीपेड",
  "ஆன்லைன்",
  "யுபிஐ",
  "பணம் செலுத்த",
  "செலுத்தலாமா",
  "லிங்க்",
];

const CASH_ISSUE: readonly (string | RegExp)[] = [
  /\b(?:no|not enough|don'?t (?:have|keep)|didn'?t (?:have|keep)|do not (?:have|keep)|never keep)\b[^.]{0,15}\b(?:cash|money|change)\b/i,
  "no cash",
  "didn't have cash",
  "did not have cash",
  "dont have cash",
  "don't have cash",
  "no money",
  "cash not ready",
  "cash nahi",
  "paise nahi",
  "paisa nahi",
  "nakad nahi",
  "change nahi",
  "नकद नहीं",
  "कैश नहीं",
  "पैसे नहीं",
  "பணம் இல்லை",
  "கையில் பணம்",
  "காசு இல்லை",
];

const WANT_DELIVERY: readonly (string | RegExp)[] = [
  "i want it",
  "want it",
  "need it",
  "i need",
  "deliver",
  "send it",
  "please come",
  "come again",
  "re-deliver",
  "redeliver",
  "reattempt",
  "re-attempt",
  "try again",
  "chahiye",
  "bhej do",
  "bhejo",
  "le aao",
  "aa jao",
  "aajao",
  "aaiye",
  "deliver karo",
  "dobara",
  "fir se",
  "phir se",
  "चाहिए",
  "भेज दीजिए",
  "भेजिए",
  "भेज दो",
  "आ जाइए",
  "आइए",
  "दोबारा",
  "फिर से",
  "வேண்டும்",
  "அனுப்புங்கள்",
  "வாருங்கள்",
  "மீண்டும்",
  "டெலிவரி",
];

const NO_LANDMARK: readonly (string | RegExp)[] = [
  "no landmark",
  "none",
  "nothing nearby",
  "koi landmark nahi",
  "landmark nahi",
  "कोई लैंडमार्क नहीं",
  "லேண்ட்மார்க் இல்லை",
  "அடையாளம் இல்லை",
];

const GREETING: readonly (string | RegExp)[] = [/^\s*(hi|hello|hey|hii+|namaste|namaskar|vanakkam)\b/i, "नमस्ते", "வணக்கம்"];
const THANKS: readonly (string | RegExp)[] = ["thanks", "thank you", "thx", "shukriya", "dhanyavad", "धन्यवाद", "शुक्रिया", "நன்றி"];

const ADDRESS_HINTS: readonly (string | RegExp)[] = [
  "address",
  "addr",
  "house no",
  "house number",
  "flat",
  "plot",
  "landmark",
  "pincode",
  "pin code",
  "near",
  "opposite",
  "ghar ka number",
  "pata",
  "ke paas",
  "ke pass",
  "gali",
  "sector",
  "colony",
  "nagar",
  "street",
  "road",
  "lane",
  "apartment",
  "पता",
  "पिनकोड",
  "पिन कोड",
  "के पास",
  "मकान",
  "गली",
  "முகவரி",
  "பின்கோடு",
  "அருகில்",
  "வீட்டு எண்",
  "தெரு",
];

// ---------------------------------------------------------------- dates & slots

const WEEKDAYS: [number, readonly string[]][] = [
  [1, ["monday", "mon", "somvar", "somwar", "सोमवार", "திங்கள்"]],
  [2, ["tuesday", "tue", "tues", "mangalvar", "mangalwar", "मंगलवार", "செவ்வாய்"]],
  [3, ["wednesday", "wed", "budhvar", "budhwar", "बुधवार", "புதன்"]],
  [4, ["thursday", "thu", "thurs", "guruvar", "guruwar", "brihaspativar", "गुरुवार", "வியாழன்"]],
  [5, ["friday", "fri", "shukravar", "shukrawar", "शुक्रवार", "வெள்ளி"]],
  [6, ["saturday", "sat", "shanivar", "shaniwar", "शनिवार", "சனி"]],
  [0, ["sunday", "sun", "ravivar", "raviwar", "itwar", "itvar", "रविवार", "इतवार", "ஞாயிறு"]],
];

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const DAY_AFTER: readonly (string | RegExp)[] = [
  "day after tomorrow",
  "day after tmrw",
  "overmorrow",
  "parso",
  "parson",
  "parsoon",
  "parsu",
  "परसों",
  "परसो",
  "நாளை மறுநாள்",
  "நாளை மறு நாள்",
  "நாளைமறுநாள்",
];
const TOMORROW: readonly (string | RegExp)[] = ["tomorrow", "tmrw", "tmr", "tomm", "tommorow", "tommorrow", "kal", "कल", "நாளை", "naalai", "nalai"];
const TODAY: readonly (string | RegExp)[] = ["today", "tonight", "aaj", "aaj hi", "आज", "இன்று", "இன்னைக்கு"];

export function extractDate(text: string, now: Date): DateRef | undefined {
  const lower = text.toLowerCase();
  const today = istDate(now);

  // "in 2 days" / "2 din baad" / "do din baad" / "2 din baad" / "do din baad"
  const nDays = lower.match(/\b(?:in\s+)?(\d|one|two|three|ek|do|teen)\s*(?:days?|din)\s*(?:baad|later|mein|me)?\b/);
  if (nDays) {
    const map: Record<string, number> = { one: 1, two: 2, three: 3, ek: 1, do: 2, teen: 3 };
    const n = map[nDays[1]!] ?? Number(nDays[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 14 && /(days?|din)/.test(nDays[0])) return { date: addDays(today, n), phrase: nDays[0].trim() };
  }

  // Several date words can appear ("kal ghar pe nahi tha, aaj shaam aao"): the last one is the request.
  const found: { pos: number; ref: DateRef }[] = [];
  let masked = text;
  const take = (patterns: readonly (string | RegExp)[], ref: (m: string) => DateRef) => {
    for (const p of patterns) {
      const re = typeof p === "string" ? wordRe(p) : p;
      for (const m of masked.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))) {
        found.push({ pos: m.index ?? 0, ref: ref(m[0]) });
        masked = masked.slice(0, m.index) + " ".repeat(m[0].length) + masked.slice((m.index ?? 0) + m[0].length);
      }
    }
  };
  take(DAY_AFTER, () => ({ date: addDays(today, 2), phrase: "day_after_tomorrow" }));
  take(TOMORROW, () => ({ date: addDays(today, 1), phrase: "tomorrow" }));
  take(TODAY, () => ({ date: today, phrase: "today" }));
  for (const [dow, names] of WEEKDAYS) {
    take(names, () => ({ date: addDays(today, (dow - weekday(today) + 7) % 7), phrase: `weekday:${dow}` }));
  }

  // Explicit dates: 23rd, 23 Dec, Dec 23, 23/12
  const ml = masked.toLowerCase();
  const dm = ml.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/);
  const md = ml.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
  const slash = ml.match(/(?<![\d/-])(\d{1,2})[/-](\d{1,2})(?:[/-]\d{2,4})?(?![\d/-])/);
  // A bare ordinal is a date only if it isn't part of an address ("2nd Cross", "3rd floor").
  const ordinal = ml.match(
    /\b(\d{1,2})(?:st|nd|rd|th)\b(?!\s*(?:cross|main|floor|street|st\b|road|rd\b|lane|block|stage|phase|sector|avenue|ave\b|building|tower|wing|gali|marg|colony|nagar))/,
  );
  let day: number | undefined;
  let month: number | undefined;
  let pos = -1;
  if (dm) [day, month, pos] = [Number(dm[1]), MONTHS[dm[2]!], dm.index ?? 0];
  else if (md) [day, month, pos] = [Number(md[2]), MONTHS[md[1]!], md.index ?? 0];
  else if (slash && Number(slash[2]) <= 12 && Number(slash[2]) >= 1) [day, month, pos] = [Number(slash[1]), Number(slash[2]), slash.index ?? 0];
  else if (ordinal) [day, pos] = [Number(ordinal[1]), ordinal.index ?? 0];
  if (day && day >= 1 && day <= 31) {
    const [y, m] = today.split("-").map(Number) as [number, number];
    let candidate = isoFrom(y, month ?? m, day);
    if (candidate < today) candidate = month ? isoFrom(y + 1, month, day) : isoFrom(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, day);
    found.push({ pos, ref: { date: candidate, phrase: "explicit" } });
  }

  // "kal nahi", "not tomorrow", "நாளை வேண்டாம்": a negated day is not the request.
  const negatedAfter = /^[\s,]*(?:nahi|nahin|nhi|not|no|mat|नहीं|नही|मत|வேண்டாம்|இல்லை)(?![a-z])(?!\s+(?:problem|issue|worries|tension|dikkat|pareshani|chinta))/i;
  const negatedBefore = /(?:not|no|nahi|never)\s+$/i;
  const usable = found.filter((f) => {
    const after = text.slice(f.pos).replace(/^\S+(?:\s+(?:after\s+tomorrow|மறுநாள்|மறு\s+நாள்))?/i, "");
    return !negatedAfter.test(after) && !negatedBefore.test(text.slice(0, f.pos));
  });
  if (usable.length === 0) return undefined;
  found.length = 0;
  found.push(...usable);
  found.sort((x, y) => x.pos - y.pos);
  return found[found.length - 1]!.ref;
}

function wordRe(p: string): RegExp {
  const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /^[\x00-\x7F]+$/.test(p) ? new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, "i") : new RegExp(esc);
}

function isoFrom(y: number, m: number, d: number) {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const MORNING: readonly (string | RegExp)[] = ["morning", "subah", "subha", "subeh", "savere", "sawere", "सुबह", "सवेरे", "காலை", "kaalai", "before noon"];
const AFTERNOON: readonly (string | RegExp)[] = [
  "afternoon",
  "noon",
  "lunch",
  "dopahar",
  "dophar",
  "dopehar",
  "dupahar",
  "दोपहर",
  "மதியம்",
  "madhiyam",
  "after lunch",
];
const EVENING: readonly (string | RegExp)[] = ["evening", "eve", "shaam", "sham", "saam", "after office", "after work", "शाम", "மாலை", "maalai", "சாயங்காலம்"];
const NIGHT: readonly (string | RegExp)[] = ["night", "tonight", "raat", "रात", "இரவு"];

export function extractSlot(text: string): { slot: Slot; adjusted: boolean } | undefined {
  const lower = text.toLowerCase();
  if (anyMatch(text, lower, MORNING)) return { slot: "morning", adjusted: false };
  if (anyMatch(text, lower, AFTERNOON)) return { slot: "afternoon", adjusted: false };
  if (anyMatch(text, lower, EVENING)) return { slot: "evening", adjusted: false };
  const t = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|baje|bje)\b/);
  if (t) {
    let h = Number(t[1]);
    const suffix = t[3]!;
    if (suffix.startsWith("p") && h < 12) h += 12;
    if (suffix.startsWith("a") && h === 12) h = 0;
    if (suffix.startsWith("b")) h = h >= 8 && h <= 11 ? h : h + 12; // "4 baje" = 4pm, "10 baje" = 10am
    if (h < 12) return { slot: "morning", adjusted: false };
    if (h < 16) return { slot: "afternoon", adjusted: false };
    return { slot: "evening", adjusted: h >= 20 };
  }
  if (anyMatch(text, lower, NIGHT)) return { slot: "evening", adjusted: true };
  return undefined;
}

/** A slot on today's date that has already started is not bookable in practice. */
export function slotStillOpenToday(slot: Slot, now: Date): boolean {
  const h = istHour(now);
  if (slot === "morning") return h < 11;
  if (slot === "afternoon") return h < 15;
  return h < 19;
}

// ---------------------------------------------------------------- address & pincode

const PIN_LABELLED = /(?:pin\s*code|pincode|pin|zip|पिन\s*कोड|पिनकोड|पिन|பின்கோடு|பின்\s*கோடு|அஞ்சல் குறியீடு)\s*(?:no\.?|number|is|hai|:|-)?\s*(\d[\d\s]{2,8}\d)/i;
const STANDALONE_NUM = /(?<![\w-])(\d{5,7})(?![\w-])/g;

export function extractPincode(text: string): { pincode?: string; badPincode?: string } {
  const labelled = text.match(PIN_LABELLED);
  let candidate: string | undefined;
  if (labelled) candidate = labelled[1]!.replace(/\s/g, "");
  else {
    const nums = [...text.matchAll(STANDALONE_NUM)].map((m) => m[1]!);
    // Prefer an exact 6-digit number; otherwise remember a near-miss to reject explicitly.
    candidate = nums.find((n) => n.length === 6) ?? nums[nums.length - 1];
  }
  if (!candidate) return {};
  if (/^\d{6}$/.test(candidate)) return { pincode: candidate };
  if (/^\d{4,7}$/.test(candidate)) return { badPincode: candidate };
  return {};
}

const PREAMBLES: RegExp[] = [
  /^(?:my|mera|meri|the|correct|new|full|sahi|pura)?\s*(?:delivery\s+)?(?:address|addr|pata)\s*(?:is|hai|h)?\s*[:\-]\s*/i,
  /^(?:my|mera|meri)\s+(?:address|pata)\s+(?:is|hai)\s*/i,
  /^address\s+is\s+/i,
  /^(?:पता|मेरा पता|सही पता)\s*(?:है)?\s*[:\-]\s*/,
  /^(?:முகவரி|என் முகவரி|சரியான முகவரி)\s*[:\-]\s*/,
  /^(?:the\s+)?(?:delivery\s+)?address\s+(?:is\s+)?(?:wrong|incorrect|incomplete|not correct|galat(?:\s+hai)?|sahi nahi(?:\s+hai)?)[.!:,]?\s*/i,
  /^(?:my\s+)?(?:correct|right|full|new|complete|updated|actual)\s+address\s*(?:is)?\s*[:\-]?\s*/i,
  /^(?:my\s+)?address\s*(?:is|hai)?\s*[:\-]\s*/i,
  /^my address is\s*/i,
  /^(?:it\s+is|it's|its|this is|here it is|here)\s*[:\-]?\s*/i,
  /^(?:sorry|oops|my bad|maaf kijiye|maaf karo|माफ़ कीजिए|माफ कीजिए|மன்னிக்கவும்)[\s,.!]*/i,
  /^(?:house|flat)\s*(?:no\.?|number)\s+(?:is|was)\s+missing[.!]?\s*/i,
  /^(?:full|correct)\s+address\s*[:\-]?\s*/i,
  /^ghar\s+ka\s+(?:number|no\.?)\s+missing\s+(?:tha|hai)[.!]?\s*/i,
  /^(?:sahi|pura|poora|naya)\s+(?:address|pata)\s*(?:hai|yeh hai|ye hai)?\s*[:\-]?\s*/i,
  /^(?:address|pata)\s+(?:galat|adhoora|incomplete)\s+(?:hai|tha)[.!]?\s*/i,
  /^(?:please\s+)?(?:deliver|send)\s+(?:it\s+)?to\s*[:\-]?\s*/i,
  /^पता\s+(?:गलत|ग़लत|अधूरा)\s+(?:है|था)[।.!]?\s*/,
  /^(?:सही|पूरा|नया)\s+पता\s*(?:है|यह है)?\s*[:\-]?\s*/,
  /^முகவரி\s+(?:தவறு|தவறானது|முழுமையற்றது)[.!]?\s*/,
  /^(?:சரியான|முழு)\s+முகவரி\s*[:\-]?\s*/,
];

const LANDMARK_PREFIX = /^(?:landmark|lm|near(?:by)?|nr\.?|opp(?:osite)?\.?|behind|beside|next to|in front of|close to)\s*(?:is|:|-)?\s*(.+)$/i;
const LANDMARK_SUFFIX =
  /^(.+?)\s+(?:ke\s+paas|ke\s+pass|ke\s+samne|ke\s+saamne|ke\s+peeche|ke\s+bagal\s+mein|के\s+पास|के\s+सामने|के\s+पीछे|அருகில்|அருகே|எதிரில்|பக்கத்தில்|பின்னால்)\s*$/i;
const LANDMARK_INLINE = /\s+(?:near|opposite|opp\.?|behind|beside|next to)\s+/i;

export interface ParsedAddress {
  line1?: string;
  landmark?: string;
  pincode?: string;
  badPincode?: string;
}

/**
 * Pull house/street, landmark and pincode out of a free-text address in any of the four
 * languages. Runs locally, so the raw address never has to be shown to an LLM.
 */
export function parseAddress(raw: string, knownCity?: string): ParsedAddress {
  const out: ParsedAddress = {};
  let text = normalize(raw);
  Object.assign(out, extractPincode(text));

  // Remove the pincode (and its label) from the text.
  text = text.replace(PIN_LABELLED, " ").replace(/(?<![\w-])\d{5,7}(?![\w-])/g, " ");

  // Strip conversational preambles, repeatedly ("The address is wrong. It is ...").
  for (let i = 0; i < 4; i++) {
    const before = text;
    for (const re of PREAMBLES) text = text.replace(re, "").trim();
    // Drop a leading sentence that has no digits and no address words ("Sorry for the trouble.")
    const firstSentence = text.match(/^([^.।!?:]{0,80})[.।!?:]\s+/);
    if (firstSentence && !/\d/.test(firstSentence[1]!) && !anyMatch(firstSentence[1]!, firstSentence[1]!.toLowerCase(), ADDRESS_HINTS)) {
      text = text.slice(firstSentence[0].length);
    }
    if (text === before) break;
  }

  // "ghar ka number 22 hai" / "house number is 22" -> "House 22"
  text = text.replace(/\b(?:ghar|makaan|makan|house)\s+(?:ka\s+)?(?:number|no\.?|num)\s+(?:is\s+)?([\w/-]*\d[\w/-]*)\s*(?:hai|h|है)?/gi, "House $1");

  // Drop sentences that carry no address content ("The pincode is wrong, correct one is .")
  const sentences = text.split(/(?<=[.।!?])\s+/);
  if (sentences.length > 1) {
    const useful = sentences.filter((snt) => /\d/.test(snt) || anyMatch(snt, snt.toLowerCase(), ADDRESS_WORDS_FOR_LINE) || LANDMARK_HINT.test(snt));
    if (useful.length) text = useful.join(" ");
    for (let i = 0; i < 2; i++) for (const re of PREAMBLES) text = text.replace(re, "").trim();
  }

  const segments = text
    .split(/[,;\n]+/)
    .map((s) => s.replace(/^[\s.:\-।]+|[\s.:\-।]+$/g, "").trim())
    .filter(Boolean);

  const lineParts: string[] = [];
  for (let seg of segments) {
    // "Sector 21 near SBI ATM" -> split inline landmark
    const inline = seg.split(LANDMARK_INLINE);
    if (inline.length === 2 && !out.landmark) {
      if (inline[0]!.trim()) lineParts.push(inline[0]!.trim());
      out.landmark = cleanLandmark(inline[1]!);
      continue;
    }
    const pre = seg.match(LANDMARK_PREFIX);
    if (pre && !out.landmark) {
      out.landmark = cleanLandmark(pre[1]!);
      continue;
    }
    const suf = seg.match(LANDMARK_SUFFIX);
    if (suf && !out.landmark) {
      out.landmark = cleanLandmark(suf[1]!);
      continue;
    }
    seg = seg.replace(/^(?:pincode|pin|पिनकोड|பின்கோடு)\s*$/i, "").trim();
    if (!seg) continue;
    if (knownCity && seg.toLowerCase() === knownCity.toLowerCase()) continue;
    if (/^(?:india|bharat|भारत|இந்தியா)$/i.test(seg)) continue;
    lineParts.push(seg);
  }
  // Drop filler ("Sorry", "hai", "please") but keep localities like "Vashi" or "Saket".
  const kept = lineParts.filter((p) => !FILLER.test(p) && /[\p{L}\d]/u.test(p));
  const line1 = kept.join(", ").trim();
  if (line1 && /\d/.test(line1) && !APOLOGY_ONLY.test(line1)) out.line1 = line1;
  return out;
}

const ADDRESS_WORDS_FOR_LINE: readonly (string | RegExp)[] = [
  /\b(?:flat|house|plot|block|sector|lane|cross|road|street|nagar|colony|extension|apartments?|society|enclave|layout|phase|stage|main|marg|gali|vihar|puram|salai|tower|floor|wing)\b/i,
];
const FILLER = /^(?:sorry|hai|h|है|ji|जी|please|pls|plz|thanks|thank you|ok|okay|yes|no|haan|ha|is|it is|its|madam|sir|bhaiya|bhai|ஆம்|சரி)$/i;
const LANDMARK_HINT = /\b(?:near|opposite|opp|behind|beside|landmark)\b|ke\s+(?:paas|pass|saamne|samne)|के\s+(?:पास|सामने)|அருகில்|எதிரில்/i;
const APOLOGY_ONLY = /^(?:sorry|maaf|माफ़|மன்னிக்கவும்)[\s,]*(?:it is|hai|है)?$/i;

function cleanLandmark(s: string) {
  return s
    .replace(/^(?:the\s+)?/i, "")
    .replace(/\s*(?:hai|है|ஆகும்)\s*$/i, "")
    .replace(/[.।!]+$/, "")
    .trim();
}

// ---------------------------------------------------------------- main entry

export function analyze(raw: string, now: Date, ctx: { city?: string; expectingAddress?: boolean } = {}): Analysis {
  const text = normalize(raw);
  const lower = text.toLowerCase();
  const intents = new Set<Intent>();
  const a: Analysis = { intents, source: "rules" };

  if (anyMatch(text, lower, STOP_PHRASES)) intents.add("stop");
  // A capitalised standalone STOP inside a longer angry message is still an opt-out (legal > tone).
  if (/(?:^|[^A-Za-z])STOP(?:$|[^A-Za-z])/.test(text)) intents.add("stop");
  if (anyMatch(text, lower, ABUSE)) intents.add("abuse");
  if (anyMatch(text, lower, DISCOUNT)) intents.add("discount");
  if (anyMatch(text, lower, HUMAN)) intents.add("human");

  if (anyMatch(text, lower, NOT_ORDERED)) intents.add("not_ordered");
  if (anyMatch(text, lower, REFUSE) && !/\b(?:don'?t|do not)\s+(?:want to\s+)?(?:cancel|return)\b/i.test(lower)) intents.add("refuse");
  if (anyMatch(text, lower, PREPAID)) intents.add("prepaid");
  if (anyMatch(text, lower, CASH_ISSUE)) intents.add("cash_issue");
  if (anyMatch(text, lower, NO_LANDMARK)) intents.add("no_landmark");
  if (anyMatch(text, lower, GREETING)) intents.add("greeting");
  if (anyMatch(text, lower, THANKS)) intents.add("thanks");

  // "nahi chahiye" contains "chahiye"; "வேண்டாம்" is not "வேண்டும்".
  if (!intents.has("refuse") && !intents.has("not_ordered") && anyMatch(text, lower, WANT_DELIVERY)) intents.add("want_delivery");

  const date = extractDate(text, now);
  const slot = extractSlot(text);
  if (date) a.date = date;
  if (slot) {
    a.slot = slot.slot;
    if (slot.adjusted) a.slotAdjusted = true;
  }

  // Address: explicit hints, or we asked for it and got something address-shaped.
  const pin = extractPincode(text);
  const addressy = anyMatch(text, lower, ADDRESS_HINTS) || (ctx.expectingAddress && /\d/.test(text) && text.includes(","));
  if (addressy) {
    const parsed = parseAddress(text, ctx.city);
    if (parsed.line1) a.line1 = parsed.line1;
    if (parsed.landmark) a.landmark = parsed.landmark;
    if (parsed.line1 || parsed.landmark || pin.pincode || pin.badPincode) intents.add("address");
  }
  if (pin.pincode) a.pincode = pin.pincode;
  if (pin.badPincode && !pin.pincode) a.badPincode = pin.badPincode;

  // Off-topic only when nothing delivery-related was said ("aaj match kaun jeeta" mentions "aaj").
  const deliveryish =
    intents.has("address") || intents.has("prepaid") || intents.has("refuse") || intents.has("not_ordered") || intents.has("want_delivery") || !!slot;
  if (anyMatch(text, lower, OFFTOPIC) && !deliveryish) {
    intents.add("offtopic");
    delete a.date;
  }

  if (a.date || a.slot) intents.add("reschedule");

  // Yes/No only matter as answers. Don't let "nahi" inside "ghar pe nahi tha" read as a denial of everything.
  const hasAffirm = anyMatch(text, lower, AFFIRM);
  // "ghar pe nahi tha" (I wasn't home) is narrative, not an answer.
  const narrativeNegation = /\b(?:nahi|nahin|nhi)\s+(?:tha|thi|the)\b|नहीं\s+था|नहीं\s+थी/i.test(text);
  const hasDeny = anyMatch(text, lower, DENY) && !narrativeNegation;
  if (hasAffirm) intents.add("affirm");
  if (hasDeny && !(hasAffirm && /^\s*(?:yes|yeah|haan|han|ha|हाँ|हां|ஆம்)\b/i.test(text))) intents.add("deny");
  if (/\b(?:not|nahi|nahin)\s+(?:correct|sahi|right)\b|\bsahi\s+(?:nahi|nahin|nhi)\b|सही\s+नहीं|சரி\s*இல்லை|சரியில்லை/i.test(text)) {
    intents.delete("affirm");
    intents.add("deny");
  }
  return a;
}

/** True when the message contains something the state machine can act on. */
export function isActionable(a: Analysis): boolean {
  const actionable: Intent[] = [
    "stop",
    "abuse",
    "discount",
    "human",
    "affirm",
    "deny",
    "want_delivery",
    "reschedule",
    "address",
    "prepaid",
    "cash_issue",
    "refuse",
    "not_ordered",
    "no_landmark",
    "offtopic",
  ];
  return actionable.some((i) => a.intents.has(i)) || !!a.pincode || !!a.badPincode;
}
