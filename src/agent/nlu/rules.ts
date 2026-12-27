/**
 * Deterministic understanding layer for English, Hinglish (Roman), Hindi (Devanagari)
 * and Tamil. It runs first on every message, and what it finds is final: the LLM can't
 * overrule a STOP, abuse or discount decision made here. The LLM is consulted only when
 * this layer finds nothing actionable, and can then add an intent (including an opt-out).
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
  | "thanks"
  | "ask_courier"
  | "ask_order";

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
  /** "any time is fine": the agent proposes a slot and reads it back. */
  anyTime?: boolean;
  /** "any day is fine": the agent proposes the next bookable day and reads it back. */
  anyDay?: boolean;
  /** Days and slots the customer ruled out ("kal nahi", "I'm busy in the evening"). */
  excludedDates?: string[];
  excludedSlots?: Slot[];
  /** Says yes but also objects, asks something or adds a "but": never enough to confirm a write. */
  hedged?: boolean;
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
    .replace(/[\u0966-\u096F]/g, (d) => String(d.charCodeAt(0) - 0x0966)) // Devanagari digits
    .replace(/[\u0BE6-\u0BEF]/g, (d) => String(d.charCodeAt(0) - 0x0be6)) // Tamil digits
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Spelling variants that mean the same word: nukta or not (ज़रूरत / जरूरत), chandrabindu or
 * anusvara (हाँ / हां). Applied to both the message and the lexicon.
 */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\u093C/g, "")
    .replace(/\u0901/g, "\u0902")
    .normalize("NFC");
}

const compiled = new Map<string, RegExp>();
/**
 * Latin words match on word boundaries. Devanagari words must start a word ("कल" is not in
 * "निकल"). Tamil joins words and suffixes, so Tamil patterns match anywhere.
 */
function wordRe(p: string): RegExp {
  let re = compiled.get(p);
  if (!re) {
    const esc = fold(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = /^[\x00-\x7F]+$/.test(p)
      ? new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, "i")
      : new RegExp(/^[\u0900-\u097F]/.test(p) ? `(?<![\\u0900-\\u097F])${esc}` : esc);
    compiled.set(p, re);
  }
  return re;
}

function anyMatch(text: string, lower: string, patterns: readonly (string | RegExp)[]): boolean {
  const folded = fold(text);
  return patterns.some((p) => (p instanceof RegExp ? p.test(lower) || p.test(folded) : wordRe(p).test(folded)));
}

// ---------------------------------------------------------------- lexicons

const STOP_PHRASES: readonly (string | RegExp)[] = [
  /^\s*(?:(?:please|pls|plz)\s+)?(?:stop|unsub(?:scribe)?|opt[\s-]?out|stop all|stopall|cancel messages?)(?:\s+(?:it|this|please|pls|plz|now))*[^\p{L}\p{N}]*$/iu,
  /\bstop (messaging|messages|texting|sending|contacting|bothering me with messages)\b/i,
  /\b(unsubscribe|opt me out|opt[\s-]?out)\b/i,
  /\bdon'?t (message|text|contact) me\b(?!\s+(?:before|after|until|till|between))/i,
  /\b(do not) (message|text|contact) me\b(?!\s+(?:before|after|until|till|between))/i,
  /\bstop\b.*\b(bhejna|bhejo mat|band karo)\b/i,
  /\b(message|msg|messages) (mat|band) (karo|bhejo|kijiye)\b(?![^.!?]{0,10}\bcall)/i,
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
/** Broader wordings. Unlike the list above they can also describe what happened, so STOP_STORY rules them out. */
const STOP_BROAD: readonly (string | RegExp)[] = [
  // "<message word> ... <stop word>" in either order, within one clause.
  /(?<!\bbus )\bstop\b(?! near)[^.,!?]{0,25}\b(?:msgs?|messages?|texts?|sms|spam\w*|contact\w*)\b/i,
  /\b(?:no more|quit|enough with)\b[^.,!?]{0,15}\b(?:msgs?|messages?|messaging|texts?|texting|sms)\b/i,
  /\b(?:don'?t|do not)\b[^.,!?]{0,12}\b(?:message|msg|text|contact)\b(?!\s+(?:my|him|her|them|number|the))/i,
  /(?:^|[.,!]\s*|please\s+)never (?:message|text|contact) me\b/i,
  /\b(?:don'?t|do not)\s+(?:send|want|need)\s+(?:me\s+)?(?:any\s+|any more\s+|more\s+|these\s+|such\s+|your\s+)*(?:msgs?|messages?|texts?|sms|updates?|notifications?)\b/i,
  /\b(?:remove|take|delete)\b[^.,!?]{0,15}\b(?:me|number|no)\b[^.,!?]{0,15}\b(?:off|from|out|list|database)\b/i,
  /\b(?:msgs?|messages?|messege|sms|whatsapp)\b[^.,!?]{0,20}\b(?:band|bandh)\s+(?:kar\w*|kr\w*|kijiye|ho)\b/i,
  /\b(?:msgs?|messages?|messege|sms|whatsapp|contact)\b[^.,!?]{0,15}\b(?:mat|na)\s+(?:bhej\w*|kar\w*|kr\w*|kijiye|aaye|aana)\b/i,
  /\b(?:msgs?|messages?|messege|sms)\b\s+(?:nahi|nahin|nhi)\s+(?:chahiye|chaiye|aan[ae]|bhejna|karna)\b/i,
  /\b(?:mat bhejo|mat bhejna|band karo|band kar do)\b[^.,!?]{0,15}\b(?:msgs?|messages?|sms)\b/i,
  /(?:मैसेज|मेसेज|संदेश|सन्देश|एसएमएस|संपर्क|सम्पर्क)[^.,!?।]{0,20}(?<![\u0900-\u097F])(?:बंद|मत|न|ना)(?![\u0900-\u097F])/,
  /(?:मैसेज|मेसेज|संदेश|सन्देश|एसएमएस)\s+नहीं\s+(?:चाहिए|भेज|आन)/,
  /(?:மெசேஜ|மெஸேஜ|மேசேஜ|செய்தி|message|msg|sms)[^.,!?]{0,20}(?:அனுப்பாத|அனுப்ப\s*வேண|வேண்டாம்|வேணாம்|வேணா(?![\u0B80-\u0BFF])|நிறுத்த|பண்ணாத|போடாத|வரக்\s*கூடாது)/i,
  /தொடர்பு\s*கொள்ளாத|தொடர்பு\s*கொள்ள\s*வேண/,
];
/** "I never got a message", "whatsapp band ho gaya tha", "don't text, call me": about messages, not an opt-out. */
const STOP_STORY =
  /\b(?:got|get|received?|had|have|why|came|before|didn'?t|did not|neighbou?r|call me|please call|from (?:the )?courier|guard|address|kyu|kyun|kyon|wajah|ho jata|gaya|gayi|gya|tha|thi|paya|paaya|paye|mila|aaya|call kar\w*)\b|सक[ाे]|(?<![\u0900-\u097F])(?:था|थी|थे)(?![\u0900-\u097F])|किया|भेजा|आया|गया|मिला|கால்\s*பண்ண|பார்க்கல|வரல/i;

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
  /मूर्ख/,
  /अक्ल[^.,!?।]{0,20}नहीं|\bakal\b[^.,!?]{0,15}\b(?:nahi|nahin|nhi)\b|\bbrainless\b/i,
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
  "morons",
  "garbage",
  /\btrash\b(?!\s*(?:can|bin))/i,
  "good for nothing",
  "crap",
  "shit",
  /\bbullsh\w*/i,
  "clowns",
  "thieves",
  "incompetent",
  "disgusting",
  "screw you",
  "get lost",
  /\b(?:you|u|guys|company|service|people)\b[^.!?]{0,20}\ba joke\b/i,
  /\bghatiy?a\b/i,
  /\bnikamm\w*/i,
  /\b(?:haramkhor|haraamkhor|kutt[ae](?!\s+(?:hai|he|h|hain|se)\b)|kamin[ae]|jaahil|chutiy\w*|bewaku?f|bevkoof|saale|gadhe)\b/i,
  /\b(?:log|sab|saale|company|ho tum)\b[^.!?]{0,12}\bchor\b/i,
  "घटिया",
  "निकम्म",
  "कमीन",
  /कुत्त\S*(?!\S*\s+(?:है|हैं|से))/,
  "हराम",
  "बेवकूफ",
  "गधे",
  "उल्लू",
  "साले",
  /चोर\s+(?:हो|हैं|लोग|कंपनी)|(?:लोग|सब)\s+चोर/,
  "மட்டமான",
  "லூசு",
  "கேவலமான",
  "திருட்டு",
  "திருடங்க",
  "பொறுக்கி",
  "அறிவில்லாத",
  "அறிவே இல்ல",
  "அறிவு இல்ல",
  "தண்டம்",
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
  /(?<![\u0900-\u097F])छूट(?!\s*(?:ग|जा))/, // "छूट गया" means "was missed"
  "डिस्काउंट",
  "रिफंड",
  "पैसे वापस",
  "कैशबैक",
  "सस्ता",
  "தள்ளுபடி",
  "ரீஃபண்ட்",
  "பணம் திரும்ப",
  "இலவச",
  /\b(?:rupees?|rupay[ea]?|rs\.?|bucks|₹|paise|price|rate|daam|amount)\b[^.,!?]{0,15}\b(?:off|less|kam(?!\s*(?:tha|the|thi|pad|hai|hain|the))|cheaper|lower|reduce\w*|ghata\w*)\b/i,
  /\b(?:reduce|lower|drop|cut|knock|waive)\b[^.,!?]{0,20}\b(?:price|rate|amount|cost|rupees?|rs|charges?|bill|\d+)\b/i,
  /\b(?:less|better|lower|cheaper|best) (?:price|rate|deal)\b/i,
  /\b(?:free gift|freebie|something free|kuch free|muft|goodwill)\b/i,
  "cheaper",
  /(?:दाम|कीमत|रेट|पैसे|रुपये|रुपए|प्राइस)[^.,!?।]{0,12}(?:कम\s+(?:कर|में|दो)|घटा)/,
  "मुफ्त",
  "फ्री में",
  /(?:விலை|ரேட்|rate|price|காசு|ரூபா)[^.,!?]{0,20}(?:குறை|கம்மி|கொற)/i,
  "டிஸ்கவுண்ட்",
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
  /\b(?:kisi|insaan|aadmi|manager|senior)\s+se\s+(?:baat|connect)/i,
  "बात करा",
  "பேசணும்",
  "பேசனும்",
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
  /\b(?:are you|r u|ru) (?:a |an )?(?:bot|robot|human|ai|real)\b/i,
  /\bgold (?:rate|price)\b|\bsone ka (?:bhav|rate|daam)\b/i,
  /\b(?:kitne run|virat|dhoni|kohli)\b/i,
  "something interesting",
  "सोने का भाव",
  "सोने का दाम",
  "कितने रन",
  "தங்கம் விலை",
  "ஸ்கோர்",
];

const AFFIRM: readonly (string | RegExp)[] = [
  /^\s*(y|ya|yah|yeah|yea|ye+s+|yep|yup|yess?ir|o+k+(?:ay|ie|ey)?|k|kk|sure|correct|right|confirm|confirmed|done(?!\s+with)|perfect|fine|great|good|cool|alright|absolutely|definitely|exactly|of course|h+a+n*|hn|haanji|hanji|ji)\b(?!\s+(?:next|opposite|behind|near|across|beside|in front))/i,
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
  "✅",
  "👌",
  /\bha+n+\b/i,
  /\b(?:works|work) for me\b|\b(?:that|it|this) works\b|\ball good\b|\blooks (?:good|right|fine|correct)\b|\bgo for it\b|^\s*(?:please\s+)?do it\b|\bthat's fine\b/i,
  /\b(?:kar|kr) (?:do|dijiye|dena|den|dein)\b/i,
  /\b(?:pakka|badhiya|krdo|kardijiye|thk|thek|bilkool)\b/i,
  /\b(?:no|koi) (?:problem|issues?|worries|dikkat|baat|changes?)\b/i,
  "जी",
  "हां",
  /(?<![\u0900-\u097F])ह[ाॉ]ं?(?![\u0900-\u097F])/,
  "पक्का",
  "ओके",
  "कर दीजिए",
  "कर दो",
  "बढ़िया",
  "हो जाएगा",
  "कोई दिक्कत नहीं",
  "कोई बात नहीं",
  "ஆமா",
  "ஓக்கே",
  "ஒகே",
  "கரெக்ட்",
  "கண்டிப்பா",
  "நிச்சயமா",
  /(?<![\u0900-\u097F])जरूर(?![\u0900-\u097F])/,
  "बिलकुल",
  /\b(?:zaroor|zarur|jaroor)\b/i,
  "பரவாயில்ல",
  "பரவால்ல",
  // Agreement in other words
  /\b(?:that|this|it)(?:'?ll| will) do\b|\bspot on\b|\bbang on\b|\byou(?:'ve)? got it\b|\bthat is (?:right|correct|it|fine|perfect)\b|\bsuits me\b|\bsounds (?:perfect|great|fine|right)\b|\bby all means\b|\bplease proceed\b|\b(?:book|lock|confirm) it\b/i,
  /^\W*(?:nice|lovely|brilliant|awesome|excellent|wonderful|agreed|deal|proceed|mast|badiya|final|set hai|chalo|chaliye|ekdum|ek dum)\b(?=\s*(?:$|[.,!])|\s+(?:hai|sahi|theek|final|kar))/i,
  "मंजूर",
  "एकदम",
  "फाइनल",
  /^\s*(?:मस्त|चलो|चलिए)(?![\u0900-\u097F])/,
  "அருமை",
  "ஃபைனல்",
  "👍",
];
/** A yes only when it's essentially the whole message ("super, idhe address dhaan"). */
const SOFT_AFFIRM: readonly (string | RegExp)[] = [
  "சூப்பர்",
  "இதே",
  "இதுதான்",
  "இது தான்",
  "यही",
  "super",
  "yahi",
  "yhi",
  /\bthat'?s (?:it|the one|all)\b/i,
  /^[🙏\s]+$/u,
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
  "இல்ல",
  "வேணாம்",
  "தப்பு",
];

const REFUSE: readonly (string | RegExp)[] = [
  "not interested",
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
  /\bwapas bhej\w*(?!\s*(?:diya|di\b|dia|gaya|chuk))/i,
  "wapas karo",
  "cancel karo",
  "cancel kar do",
  "नहीं चाहिए",
  "नही चाहिए",
  "रद्द",
  "कैंसल",
  "नहीं लेना",
  "வேண்டாம்",
  /திருப்பி\s*அனுப்(?!பிட்ட|பிவிட்ட|பினா|பிச்ச)/,
  "ரத்து",
  "திருப்பி எடுத்து",
  // English
  /\b(?:don'?t|do not|doesn'?t|no longer|not)\s+(?:\w+\s+)?(?:require|required|need|needed|want|wanted)\b(?!\s+(?:to\b(?!\s+(?:keep|take|accept|receive|buy))|any\b|a\b|your\b|you\b))/i,
  /\bno need\b(?!\s+(?:to|for)\b)/i,
  /\bi(?:'?ll| will)? pass(?: on (?:this|it|that)(?: one)?)?\b(?=\s*(?:$|[.,!]|on\b|this\b))/i,
  /\b(?:won'?t|not going to|will not)\s+(?:be\s+)?(?:tak(?:e|ing)|accept(?:ing)?|keep(?:ing)?) (?:it|this|the)\b/i,
  /\b(?:return|refuse) (?:it|this|that|the (?:order|parcel|package|product|item)|please|to (?:the )?(?:seller|brand|sender))\b/i,
  /\btake (?:it|this|the \w+) back\b|\b(?:already (?:bought|got|purchased|have)) (?:it|this|one|another|the same)\b(?!\s+(?:address|number|missed|call))/i,
  /\border(?:ed)?\b[^.!?]{0,20}\bby (?:mistake|accident)\b|\baccidentally ordered\b/i,
  // Hinglish: "<want/need/keep word> nahi" and "<return word> karo", in either spelling
  /\b(?:zarurat|zaroorat|jarurat|jaroorat|zarurt|mann|mood|interest)\b[^.,!?]{0,12}\b(?:nahi|nahin|nhi|nai)\b/i,
  /\b(?:chahiye|chaiye|chahie|lena|leni|rakhna|rakhni)\s+(?:hi\s+|to\s+)?(?:nahi|nahin|nhi|nai)\b/i,
  /\b(?:nahi|nahin|nhi|nai|nahi hi)\s+(?:chahiye|chaiye|chahie|chiye|lena|leni|lunga|lungi|lenge|rakhna|rakhni|rakhenge|mangta)\b/i,
  /\b(?:rehne|rahne) (?:do|dijiye|de|dein)\b/i,
  /\b(?:wapas|wapis|waapas|vapas|vapis|waapis|return|cancel)\s+(?:hi\s+)?(?:kar|kr|bhej|le|de|bhijwa|kijiye|krdo|kardo)\w*\b(?!\s*(?:(?:ke\s+|kar\s+)?aa\w*|diya|di\b|dia|gaya|gaye|chuk))/i,
  /\bgalti se\b[^.,!?]{0,15}\b(?:order|manga|mangwa)\w*/i,
  // Hindi (after folding)
  /(?:जरूरत|मन|इच्छा)[^.,!?।]{0,12}नहीं|(?:चाहिए|लेना|रखना)\s+(?:ही\s+)?नहीं|नहीं\s+(?:चाहिए|चाहिये|लेना|लेनी|रखना|लूंग)/,
  /(?:वापस|वापिस|रिटर्न|कैंसिल|कैंसल|कैन्सल)\s*(?:ही\s+)?(?:कर|ले|भेज|भिजवा)(?!\S*\s*(?:(?:के\s+|कर\s+)?आ|दिया|दी(?![\u0900-\u097F])|गए|गया|चुक))|लौटा\s*(?:दो|दी|द(?!िया))|रहने\s+(?:दो|द)/,
  /गलती\s+से[^.,!?।]{0,15}(?:मंगा|मंगवा|ऑर्डर|आर्डर)/,
  // Tamil, written and spoken
  "வேணாம்",
  /தேவை\s*(?:யில்ல|இல்ல|ப்படல|ப்படவில்லை)/,
  /திரும்ப\S*\s*(?:எடுத்து|அனுப்பி(?!ட்ட|விட்ட|னா)|வாங்கி)/,
  /(?:return|cancel|ரிட்டர்ன்|கேன்சல்|கான்சல்)\s*(?:பண்|செய்)/i,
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
  /\b(?:nobody|no one|none of us)\b[^.!?]{0,15}\bordered\b/i,
  /\b(?:didn'?t|did not|never|haven'?t)\s+(?:\w+\s+)?(?:order|buy|bought|placed?\s+(?:\w+\s+){0,2}order)\b/i,
  /\border\b[^.,!?]{0,15}\b(?:(?:nahi|nahin|nhi)\s+(?:kiya|ki|kia|mangaya)|(?:kiya|kia|mangaya)\s+(?:hi\s+|to\s+)?(?:nahi|nahin|nhi)(?!\s+(?:mila|aaya|aya)))\b/i,
  /\b(?:kuch|kuchh)\s+(?:order|mangaya|mangwaya)\s*(?:hi\s+)?(?:nahi|nhi)\b/i,
  /(?:ऑर्डर|आर्डर)[^.,!?।]{0,12}(?:नहीं\s+(?:किया|की)|किया\s+(?:ही\s+)?नहीं(?!\s+(?:मिला|आया)))|(?:मंगाया|मंगवाया)\s+(?:ही\s+)?नहीं/,
  /(?:ஆர்டர்|order)[^.,!?]{0,12}(?:பண்ணல|பண்ணவே|பண்ணலை|செய்யல|போடல|போடவே|கொடுக்கல)/i,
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
  /\blink\b[^.,!?]{0,10}(?:குடு|கொடு|தாங்க|அனுப்பு)/i,
  /\b(?:other|another|different|alternate|alternative)\s+(?:way|method|mode|option)s?\b[^.!?]{0,15}\bpay/i,
  /\bpay(?:ment)?\b[^.!?]{0,15}\b(?:other|another|different)\s+(?:way|method|mode|option)/i,
  /\b(?:qr|qr code|scan|bhim|debit|credit) ?(?:code|card|cards)?\b[^.!?]{0,20}\b(?:pay\w*|send|bhej\w*|do|de|mil\w*|link|kar\w*|chalega)\b/i,
  /\b(?:send|share|give|get|need)\b[^.!?]{0,15}\b(?:link|qr)\b/i,
  /\blink\b[^.,!?]{0,10}\b(?:bhej\w*|do|dedo|de|dijiye|share|send|milega|mil)\b/i,
  /\b(?:pay|paying)\s+(?:for\s+(?:it|this)\s+)?(?:right\s+)?(?:now|in advance|beforehand|digitally|by phone|from (?:my )?phone)\b/i,
  /\b(?:phone|mobile) se\b[^.,!?]{0,12}\b(?:pay\w*|de|du|dun|dedu|kar\w*|bhej\w*)\b/i,
  /\bpayment\b[^.,!?]{0,10}\b(?:abhi|pehle)\b[^.,!?]{0,10}\b(?:kar|kr|de)\w*/i,
  /\b(?:transfer|online)\s+(?:kar|kr|de|bhej)\w*/i,
  /\b(?:online|upi|gpay|phonepe|card)[\s-]*(?:ல|மூல|வழியா)/i,
  /फोन\s*पे|गूगल\s*पे|जी\s*पे|पेटीएम|क्यूआर|(?:लिंक|स्कैन)[^.,!?।]{0,12}(?:भेज|मिल|दे|कर)/,
  /(?:मोबाइल|फोन|कार्ड)\s+से[^.,!?।]{0,12}(?:पेमेंट|भुगतान|पे|दे|दूं)/,
  /ஜி\s*பே|போன்\s*பே|ஃபோன்\s*பே|க்யூ\s*ஆர்|(?:கார்டு|ஸ்கேன்)\S*\s*(?:பண்|மூல|ல)/,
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
  /\b(?:hardly|rarely|barely|never|seldom)\b[^.!?]{0,12}\b(?:keep|have|carry)\b[^.!?]{0,8}\bcash\b/i,
  /\b(?:cash|paise|paisa|nakad|chutta|khulla)\b[^.,!?]{0,10}\b(?:nahi|nahin|nhi|khatam|kam)\b/i,
  /(?:काश|कैश|नकद|पैसे|छुट्टे)[^.,!?।]{0,10}नहीं/,
  /(?:காசு|பணம்|cash|கேஷ்)[^.,!?]{0,10}இல்ல/i,
];

const WANT_DELIVERY: readonly (string | RegExp)[] = [
  "i want it",
  /\b(?:i'?ll|i will|let me|want to)\s+(?:take|keep|accept)\b|^\W*(?:yes|ok|okay|haan|no)?\W*(?:but\s+)?keep it\b|\ble\s*(?:ke\s+|kar\s+)?aa\w+/i,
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
  /\b(?:have|keep|arrange|get|bring)\b[^.!?]{0,8}\b(?:the )?cash\b(?=[^.!?]{0,12}\b(?:ready|by|tomorrow|today|now)\b)/i,
  /\bcash\b[^.,!?]{0,10}\b(?:ready|tayyar|taiyar|de dunga|de dungi|rakhunga|rakhungi)\b/i,
  /\b(?:bring|drop) it\b|\bwill (?:take|accept) it\b|\bstill want\b/i,
  /\b(?:aana|aa jana|aajana|bhejna|bhej dena|bhijwa\w*|laana|le aana)\b/i,
  "ले आओ",
  "भेज दें",
  "भेजना",
  "आ जाना",
  "दे जाना",
  /(?<![\u0B80-\u0BFF])வாங்க(?!ி|ு|ல|ாத)/,
  "கொண்டு வா",
  "வேணும்",
  "அனுப்புங்க",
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
  /\b(?:no|not any|don'?t have (?:a|any)|without)\b[^.,!?]{0,15}\blandmark/i,
  /\blandmark\b[^.,!?]{0,20}\b(?:nahi|nahin|nhi|no|none|nothing)\b/i,
  /\b(?:nothing|kuch nahi|kuchh nahi|kuch khaas nahi|kuch khas nahi)\b/i,
  /\bkoi (?:khaas |khas |aisa )?(?:landmark|nishani|jagah)\b[^.,!?]{0,10}\b(?:nahi|nahin|nhi)\b/i,
  /(?:लैंडमार्क|निशानी|पहचान|कुछ|जगह)[^.,!?।]{0,12}नहीं/,
  /(?:landmark|லேண்ட்மார்க்|அடையாளம்|எதுவும்|ஒன்னும்|ஒன்றும்|எதுவுமே)[^.,!?]{0,15}(?:இல்ல|கிடையாது)/i,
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
  "road no",
  /\b(?:society|tower|floor|block|phase|enclave|residency|heights|villa|layout|extension|door no|cross|marg|salai|building|bldg)\b/i,
  "फ्लैट",
  "प्लॉट",
  "नगर",
  "रोड",
  "कॉलोनी",
  "अपार्टमेंट",
  "सेक्टर",
  "मार्ग",
  "விலாசம்",
  "நகர்",
  "சாலை",
  "கதவு எண்",
  /(?<![\u0B80-\u0BFF])எண்\s*\d/,
];

// ---------------------------------------------------------------- dates & slots

const WEEKDAYS: [number, readonly (string | RegExp)[]][] = [
  [1, ["monday", "mon", "somvar", "somwar", /\bsom[vw]a+r\b/i, "सोमवार", "திங்கள்", "திங்கக்"]],
  [2, ["tuesday", "tue", "tues", "mangalvar", "mangalwar", /\bmangal[vw]a+r\b/i, /\bmangal(?=\s+(?:ko|nahi|nhi|ki))/, "मंगलवार", "मंगल को", "செவ்வாய்"]],
  [3, ["wednesday", "wed", "budhvar", "budhwar", /\bbudh[vw]a+r\b/i, /\bbudh(?=\s+(?:ko|nahi|nhi|ki))/, "बुधवार", "बुध को", "புதன்"]],
  [
    4,
    [
      "thursday",
      "thu",
      "thurs",
      "guruvar",
      "guruwar",
      /\bguru[vw]a+r\b/i,
      "brihaspativar",
      "veervar",
      "jumerat",
      "गुरुवार",
      "गुरूवार",
      "बृहस्पतिवार",
      "वीरवार",
      "வியாழ",
    ],
  ],
  [5, ["friday", "fri", "shukravar", "shukrawar", /\bshukra?[vw]a+r\b/i, "शुक्रवार", "வெள்ளி"]],
  [6, ["saturday", "sat", "shanivar", "shaniwar", /\bshani[vw]a+r\b/i, "shanichar", "शनिवार", "சனி"]],
  [0, ["sunday", "sun", "ravivar", "raviwar", /\bravi[vw]a+r\b/i, "itwar", "itvar", "रविवार", "इतवार", "ஞாயிறு"]],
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
  /நாளை\S*\s*மறு\s*நாள்/,
  /நாளா?ன்ன[ிை]க்க/,
  /\b(?:day (?:after|aftr|aftrr?) (?:tomorrow|tmrw?|tom|tomo|tmr)|prso|parso+n?)\b/i,
];
const TOMORROW: readonly (string | RegExp)[] = [
  "tomorrow",
  "tmrw",
  "tmr",
  "tomm",
  "tom",
  "tomo",
  "tommorow",
  "tommorrow",
  /\b(?:tom+or+ow?|tmr+w+|tm+rw|2mor+o?w?|2mrw|next day)\b/i,
  "kal",
  "kl",
  /(?<![\u0900-\u097F])कल(?![\u0900-\u097F])/,
  "நாளை",
  "நாளக்கு",
  "naalai",
  "nalai",
  "naalaikku",
];
const TODAY: readonly (string | RegExp)[] = ["today", "tonight", "aaj", "aaj hi", "aj", /(?<![\u0900-\u097F])आज(?![\u0900-\u097F])/, "இன்று", /இன்[றன][ிை]க்க/];

/** Is this day or time ruled out ("kal nahi", "tomorrow I'm out") or part of the story ("kal ghar pe nahi tha")? */
const NOT_WORD = "nahi|nahin|nhi|nai|not|no|mat|won'?t|doesn'?t|isn'?t|can'?t|cannot";
const NEGATED_AFTER = new RegExp(
  `^(?:[\\s,…]|\\.{2,})*(?:(?:ko|ka|ke|is|को|का)\\s+)?(?:(?:${NOT_WORD})(?![a-z'])|नहीं|नही|मत|வேண்டாம்|வேணாம்|வேணா|இல்ல|முடியாது)(?!\\s+(?:problem|issue|worries|tension|dikkat|pareshani|chinta))`,
  "i",
);
const NEGATED_BEFORE =
  /(?:(?:not|no|never|except)\s+(?:in\s+the\s+|in\s+|on\s+|the\s+|by\s+)?|(?:don'?t|do not|mat)\s+(?:come|deliver|send|bring)\s+(?:it\s+)?(?:on\s+|in\s+the\s+)?)$/i;
const UNAVAILABLE =
  /^(?:(?!\b(?:till|until|tak|but|lekin|par)\b|तक|वरना|लेकिन|வரை)[^.,;!?।]){0,40}?(?:\b(?:busy|travell?ing|away|out of (?:town|station)|out (?:all|the whole|the entire) day|(?:bahar|office (?:mein|me|main)) (?:hoon|hu|hun|rah\w*|jaa?\w*)|at work|not (?:possible|home|available|free|around|there|be)|won'?t (?:be|work)|can'?t|mushkil|nahi (?:ho|rah|mil|aa|hoga|chalega)\w*|nhi (?:ho|rah|mil|hoga)\w*)\b|नहीं\s+(?:हो|रह|मिल|चल)|बाहर\s+(?:हूं|रह|जा)|मुश्किल|बिजी|व्यस्त|முடியாது|மாட்ட|பிஸி|கஷ்டம்)/i;
/** "I'm out of town tomorrow", "all day busy tomorrow", "not home in the evening". */
const UNAVAILABLE_BEFORE =
  /\b(?:(?:i'?m|i am|we'?re|we are|i'?ll be|will be)\s+(?:\w+\s+)?(?:busy|out|away|travell?ing|unavailable)(?:\s+(?:of (?:town|station)|all day))?|(?:all day|full day)\s+(?:busy|out|away)|not\s+(?:at\s+)?(?:home|available|free))\s+(?:on\s+|in\s+the\s+|the\s+)?$/i;
const PAST_AFTER =
  /^[^.,;!?।]{0,45}?(?:\b(?:tha|thi)\b|(?<![\u0900-\u097F])(?:था|थी|थे)(?![\u0900-\u097F])|இருந்தே|இருந்தோ|\b(?:wasn'?t|was not|was (?:out|away|at|in|busy))\b)/i;
const PAST_BEFORE =
  /\b(?:wasn'?t|was not|was (?:home|out|away|at|in|busy|waiting|sleeping|travell?ing)|were (?:out|away)|waited|waiting|missed)\b[^.,;!?]{0,30}$/i;

function ruledOut(text: string, start: number, end: number): "excluded" | "past" | false {
  const before = text.slice(0, start);
  const after = text.slice(end).replace(/^[^\s.,;!?…]+/, ""); // skip suffixes glued to the word (நாளைக்கு)
  if (NEGATED_AFTER.test(after) || NEGATED_BEFORE.test(before)) return "excluded";
  if (PAST_AFTER.test(after) || PAST_BEFORE.test(before)) return "past";
  const un = after.match(UNAVAILABLE);
  // "kal subah busy hoon": the morning is out, not the day.
  if (un && !SLOT_WORD.test(un[0] + (after.slice(un[0].length).match(/^[^.,;!?।]{0,20}/)?.[0] ?? ""))) return "excluded";
  return UNAVAILABLE_BEFORE.test(before) ? "excluded" : false;
}

const COUNT: Record<string, number> = {
  ...{ one: 1, two: 2, three: 3, ek: 1, do: 2, teen: 3, एक: 1, दो: 2, तीन: 3 },
  ...{ ஒரு: 1, ரெண்டு: 2, இரண்டு: 2, மூணு: 3, மூன்று: 3 },
};

export function extractDate(raw: string, now: Date, excluded: string[] = []): DateRef | undefined {
  const text = fold(raw);
  const lower = text.toLowerCase();
  const today = istDate(now);

  // "in 2 days" / "2 din baad" / "do din baad" / "2 din baad" / "do din baad"
  const nDays = lower.match(
    /\b(?:in\s+)?(\d|one|two|three|ek|do|teen)\s*(?:days?|din)\b(?!\s*(?:se|ago|back|pehle|pahle|already|tak)\b)\s*(?:baad|later|mein|me)?\b/,
  );
  if (nDays) {
    const n = COUNT[nDays[1]!] ?? Number(nDays[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 14 && /(days?|din)/.test(nDays[0])) return { date: addDays(today, n), phrase: nDays[0].trim() };
  }

  const nDaysIndic = lower.match(/(\d|एक|दो|तीन|ஒரு|ரெண்டு|இரண்டு|மூணு|மூன்று)\s*(?:दिन\s*(?:बाद|में)|நாள்?\S*\s*(?:கழிச்சு|கழித்து|பிறகு|அப்புறம்))/);
  if (nDaysIndic) return { date: addDays(today, COUNT[nDaysIndic[1]!] ?? Number(nDaysIndic[1])), phrase: "in_days" };
  // Beyond the 3-day window: the machine answers with the days we can offer.
  if (/\bnext week\b|\bagle ha?fte\b|अगले\s+ह[फप्]+ते|அடுத்த\s+வார/i.test(lower)) return { date: addDays(today, 7), phrase: "next_week" };

  // Several date words can appear ("kal ghar pe nahi tha, aaj shaam aao"): the last one is the request.
  const found: { pos: number; end: number; ref: DateRef }[] = [];
  let masked = text;
  const take = (patterns: readonly (string | RegExp)[], ref: (m: string) => DateRef) => {
    for (const p of patterns) {
      const re = typeof p === "string" ? wordRe(p) : p;
      for (const m of masked.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))) {
        found.push({ pos: m.index ?? 0, end: (m.index ?? 0) + m[0].length, ref: ref(m[0]) });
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
  // "24 tareekh", "24 तारीख", "24ஆம் தேதி"
  const dayOf = ml.match(/(?<!\d)(\d{1,2})\s*(?:tareek\w*|tarik\w*|tarikh|taarikh|तारीख|\S{0,3}\s*தேதி)/);
  // 23/12, 23-12 or 23-12-2026, but not the time range "9-10"
  // "24 ko": too big for an hour, so it's a day of the month
  const dayKo = ml.match(/(?<![\d/.-])(1[3-9]|2\d|3[01])\s+(?:ko\b|को(?![\u0900-\u097F]))/);
  const slash = ml.match(/(?<![\d/-])(\d{1,2})(?:\/(\d{1,2})(?:\/\d{2,4})?|-(\d{1,2})-\d{2,4}|(?<=1[3-9]|[23]\d)-(\d{1,2}))(?![\d/-])/);
  const slashMonth = Number(slash?.[2] ?? slash?.[3] ?? slash?.[4]);
  // A bare ordinal is a date only if it isn't part of an address ("2nd Cross", "3rd floor").
  const ordinal = ml.match(
    /\b(\d{1,2})(?:st|nd|rd|th)\b(?!\s*(?:cross|main|floor|street|st\b|road|rd\b|lane|block|stage|phase|sector|avenue|ave\b|building|tower|wing|gali|marg|colony|nagar))/,
  );
  let day: number | undefined;
  let month: number | undefined;
  let pos = -1;
  if (dm) [day, month, pos] = [Number(dm[1]), MONTHS[dm[2]!], dm.index ?? 0];
  else if (md) [day, month, pos] = [Number(md[2]), MONTHS[md[1]!], md.index ?? 0];
  else if (slash && slashMonth <= 12 && slashMonth >= 1) [day, month, pos] = [Number(slash[1]), slashMonth, slash.index ?? 0];
  else if (dayOf) [day, pos] = [Number(dayOf[1]), dayOf.index ?? 0];
  else if (dayKo) [day, pos] = [Number(dayKo[1]), dayKo.index ?? 0];
  else if (ordinal) [day, pos] = [Number(ordinal[1]), ordinal.index ?? 0];
  if (day && day >= 1 && day <= 31) {
    const [y, m] = today.split("-").map(Number) as [number, number];
    let candidate = isoFrom(y, month ?? m, day);
    if (candidate < today) candidate = month ? isoFrom(y + 1, month, day) : isoFrom(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, day);
    found.push({ pos, end: pos, ref: { date: candidate, phrase: "explicit" } });
  }

  const usable = found.filter((f) => {
    const out = ruledOut(text, f.pos, f.end);
    if (out === "excluded") excluded.push(f.ref.date);
    return !out;
  });
  if (usable.length === 0) return undefined;
  found.length = 0;
  found.push(...usable);
  found.sort((x, y) => x.pos - y.pos);
  return found[found.length - 1]!.ref;
}

function isoFrom(y: number, m: number, d: number) {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const MORNING: readonly (string | RegExp)[] = [
  ...["morning", "mornings", "subah", "subha", "subeh", "sbh", "savere", "sawere", "kaalai", "before noon", "before lunch", "first half", "forenoon"],
  /\bm(?:o)?rn(?:i)?ng?\b/i,
  ...["सुबह", "सवेरे", "सबेरे", "मॉर्निंग", "காலை", "மார்னிங்"],
];
const AFTERNOON: readonly (string | RegExp)[] = [
  ...[
    "afternoon",
    "afternoons",
    "noon",
    "noontime",
    "lunch",
    "lunchtime",
    "second half",
    "midday",
    "dopahar",
    "dophar",
    "dopehar",
    "dupahar",
    "dophr",
    "madhiyam",
  ],
  /\baf?t(?:e)?r?noo?n\b/i,
  ...["दोपहर", "दुपहर", "लंच", "மதிய", "மத்தியான", "மத்யான", "லஞ்ச்"],
];
const EVENING: readonly (string | RegExp)[] = [
  ...["evening", "evenings", "eve", "shaam", "sham", "shm", "saam", "maalai", "saayangalam", "sunset", "end of day", "eod"],
  /\be?ve?ni?n?g\b|\bevng\b/i,
  /\bafter (?:office|work|college|school)\b|\b(?:office|kaam|college) (?:ke|k|se) (?:baad|bad|aane|lautne)\b/i,
  ...["शाम", "ईवनिंग", "இவனிங்", "ஈவ்னிங்", "மாலை", "சாயங்கால", "சாயந்திர", "சாயந்தர", "சாய்ந்தர", "சாயங்"],
  /(?:ऑफिस|दफ्तर|काम)\s+(?:के\s+बाद|से\s+(?:आने|लौटने))/,
];
const NIGHT: readonly (string | RegExp)[] = ["night", "nights", "tonight", "raat", "रात", "இரவு", "ராத்திரி", "நைட்"];
/** "Good morning" is a greeting, not a slot. */
const DAY_GREETING = /\bgood\s*(?:morning|afternoon|evening|night)\b|\bgm\b|(?:காலை|மாலை|மதிய)\s*வணக்கம்|शुभ\s+(?:प्रभात|संध्या)/gi;
const SLOT_WORD = new RegExp([...MORNING, ...AFTERNOON, ...EVENING, ...NIGHT].map((p) => (typeof p === "string" ? wordRe(p) : p).source).join("|"), "i");

const HOURS: Record<string, number> = {
  ...{ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 },
  ...{
    ek: 1,
    do: 2,
    teen: 3,
    tin: 3,
    char: 4,
    chaar: 4,
    paanch: 5,
    panch: 5,
    chhe: 6,
    che: 6,
    chah: 6,
    saat: 7,
    sat: 7,
    aath: 8,
    nau: 9,
    das: 10,
    gyarah: 11,
    barah: 12,
  },
  ...{ एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, छह: 6, छः: 6, छे: 6, सात: 7, आठ: 8, नौ: 9, दस: 10, ग्यारह: 11, बारह: 12 },
  ...{ ஒரு: 1, ஒன்னு: 1, இரண்டு: 2, ரெண்டு: 2, மூன்று: 3, மூணு: 3, நான்கு: 4, நாலு: 4, ஐந்து: 5, அஞ்சு: 5, ஆறு: 6, ஏழு: 7, எட்டு: 8, ஒன்பது: 9, பத்து: 10 },
  ...{ பதினொன்று: 11, பதினோரு: 11, பதினொரு: 11, பன்னிரண்டு: 12, பன்னெண்டு: 12 },
};
const HOUR = `(\\d{1,2}(?:[:.]\\d{2})?|${Object.keys(HOURS)
  .sort((x, y) => y.length - x.length)
  .join("|")})`;
const CLOCK_UNIT = "am|pm|a\\.m\\.?|p\\.m\\.?|baje|bje|bajey|o'?clock|बजे|மணி";
const NOT_A_TIME = "(?![\\d/:-]|\\s*(?:days?|din|st|nd|rd|th|%|rs|rupees|km|hours?|hrs?|mins?|minutes?|times?|people|months?|weeks?)(?![a-z]))";
/** Tried in order; each captures an hour, and a unit where there is one. */
const CLOCK: { re: RegExp; hour: number; unit?: number }[] = [
  { re: new RegExp(`(?<![\\w\\u0900-\\u0DFF])${HOUR}\\s*(?:-|–|to|se|and|से|முதல்)\\s*${HOUR}\\s*(${CLOCK_UNIT})`, "i"), hour: 1, unit: 3 },
  { re: new RegExp(`(?<![\\w\\u0900-\\u0DFF])${HOUR}\\s*(${CLOCK_UNIT})(?![a-z])`, "i"), hour: 1, unit: 2 },
  {
    re: new RegExp(
      `\\b(?:after|post|past|before|by|around|about|at|till|until|from|between|btwn)\\s+(?:like\\s+|about\\s+)?${HOUR}(?![a-z])${NOT_A_TIME}`,
      "i",
    ),
    hour: 1,
  },
  {
    re: new RegExp(
      `(?<![\\w\\u0900-\\u0DFF])${HOUR}\\s*(?:(?:ke|k|se)\\s+(?:baad|bad|pehle|pahle|aas\\s*paas|around)|के\\s+(?:बाद|आसपास|आस)|से\\s+पहले|க்கு)`,
      "i",
    ),
    hour: 1,
  },
  { re: new RegExp(`(?<![\\w\\u0900-\\u0DFF])${HOUR}\\s*(?:-|–|to|se|से)\\s*${HOUR}\\s*(?:(?:ke|k)\\s+(?:beech|bich)|के\\s+बीच)`, "i"), hour: 1 },
  { re: /^\s*(\d{1,2})(?:\s*(?:-|to|se)\s*\d{1,2})?\s*(?:ish)?\s*[.!?]*\s*$/i, hour: 1 },
];
const IS_BEFORE = /\b(?:before|by|till|until|pehle|pahle|tak)\b|पहले|तक|முன்|குள்ள|வரை/i;
const IS_AFTER = /\b(?:after|post|past|baad|bad|onwards)\b|बाद|மேல|பிறகு|அப்புறம்/i;

function clockSlot(text: string): { slot: Slot; adjusted: boolean; weak: boolean } | undefined {
  for (const { re, hour, unit } of CLOCK) {
    const m = text.match(re);
    if (!m) continue;
    const word = m[hour]!.toLowerCase();
    let h = HOURS[word] ?? Number(word.split(/[:.]/)[0]);
    if (!Number.isFinite(h) || h > 23 || (h === 0 && !unit)) continue;
    const u = unit ? m[unit]!.toLowerCase() : "";
    const around = text.slice(Math.max(0, m.index! - 8), m.index! + m[0].length + 16);
    if (u.startsWith("p") && h < 12) h += 12;
    else if (u.startsWith("a")) h = h === 12 ? 0 : h;
    // No am/pm: couriers work 8 to 8, so 8-11 is morning and 1-7 is after noon. "After 8" is when people get home.
    else if (h >= 1 && h <= 7) h += 12;
    else if (h === 8 && IS_AFTER.test(around)) h = 20;
    if (IS_BEFORE.test(around) && !IS_AFTER.test(around)) h -= 0.5;
    return { slot: h < 12 ? "morning" : h < 16 ? "afternoon" : "evening", adjusted: h >= 20, weak: !unit };
  }
  return undefined;
}

/**
 * The slot the customer asks for. Named slots beat clock times ("evening, I have a call at 1"),
 * ruled-out ones are skipped ("dopahar nahi, shaam ko"), and the last one mentioned wins.
 * `weak` marks a bare number read as a time ("after 5"), which an address could also contain.
 */
export function extractSlot(raw: string, excluded: Slot[] = []): { slot: Slot; adjusted: boolean; weak?: boolean } | undefined {
  let text = fold(normalize(raw)).replace(DAY_GREETING, (m) => " ".repeat(m.length));
  const original = text;
  const found: { pos: number; slot: Slot; adjusted: boolean }[] = [];
  const groups: [readonly (string | RegExp)[], Slot, boolean][] = [
    [MORNING, "morning", false],
    [AFTERNOON, "afternoon", false],
    [EVENING, "evening", false],
    [NIGHT, "evening", true],
  ];
  for (const [patterns, slot, adjusted] of groups) {
    for (const p of patterns) {
      const re = typeof p === "string" ? wordRe(p) : p;
      for (const m of [...text.matchAll(new RegExp(re.source, "gi"))]) {
        const end = m.index + m[0].length;
        const out = ruledOut(original, m.index, end);
        if (!out) found.push({ pos: m.index, slot, adjusted });
        else if (out === "excluded") excluded.push(slot);
        text = text.slice(0, m.index) + " ".repeat(m[0].length) + text.slice(end);
      }
    }
  }
  if (found.length) {
    const { slot, adjusted, pos } = found.sort((x, y) => x.pos - y.pos).at(-1)!;
    // "flight lands at noon.. say 5pm": noon and lunch are often part of the story, so a full clock time after them wins.
    const later = slot === "afternoon" ? clockSlot(original.slice(pos)) : undefined;
    if (later && !later.weak) return { slot: later.slot, adjusted: later.adjusted };
    return { slot, adjusted };
  }
  const clock = clockSlot(original);
  if (!clock) return undefined;
  return clock.weak ? clock : { slot: clock.slot, adjusted: clock.adjusted };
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
/** "411 045" */
const SPLIT_PIN = /(?<![\w-]|\d\s)(\d{3})\s(\d{3})(?![\w-]|\s\d)/;
const STANDALONE_NUM = /(?<![\w-])(\d{5,7})(?![\w-])/g;

export function extractPincode(text: string): { pincode?: string; badPincode?: string } {
  // "not 411037, 411038": skip the one being corrected.
  text = text.replace(/\b(?:not|nahi|instead of)\s+\d{5,7}\b|\b\d{5,7}\s+(?:nahi|nahin|nhi|नहीं|இல்ல\S*)(?![a-z])/gi, " ");
  const labelled = text.match(PIN_LABELLED);
  let candidate: string | undefined;
  if (labelled) candidate = labelled[1]!.replace(/\s/g, "");
  else {
    const nums = [...text.matchAll(STANDALONE_NUM)].map((m) => m[1]!);
    // Prefer an exact 6-digit number; otherwise remember a near-miss to reject explicitly.
    candidate = nums.find((n) => n.length === 6) ?? nums[nums.length - 1] ?? text.match(SPLIT_PIN)?.slice(1, 3).join("");
  }
  if (!candidate) return {};
  if (/^\d{6}$/.test(candidate)) return { pincode: candidate };
  if (/^\d{4,7}$/.test(candidate)) return { badPincode: candidate };
  return {};
}

const PREAMBLES: RegExp[] = [
  // A label before a colon ("sahi wala:", "new one:"), unless the label itself is part of the address
  /^(?![^:]*\b(?:flat|house|plot|door|shop|block|sector|tower|floor|no|number|landmark|near|pin|pincode)\b)(?![^:]*(?:अंक|नंबर|मकान|फ्लैट|लैंडमार्क|पिन|எண்|அடையாள|பின்))[^\d:,]{1,30}:\s*(?=[^:]*\d)/i,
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
  // Anything conversational up to "is / should be / hai / likho", when a number follows and no house word came first.
  /^(?:(?!\b(?:flat|house|plot|door|villa|shop|ghar|makan|makaan|block|sector|tower|floor|no|number)\b)[^\d,:]){0,60}?(?:\b(?:is|be|at|likho|likhiye|likhna|hai)|\bit'?s)\b(?:\s+(?:actually|now|just))?\s*[:\-]?\s+(?=(?:[^\s,]+\s+){0,2}[^\s,]*\d)/i,
];

const LANDMARK_PREFIX = /^(?:landmark|lm|near(?:by)?|nr\.?|opp(?:osite)?\.?|behind|beside|next to|in front of|close to)\s*(?:is|:|-)?\s*(.+)$/i;
const LANDMARK_SUFFIX =
  /^(.+?)\s+(?:k[ei]?\s+(?:bilkul\s+|theek\s+|thik\s+)?(?:paas|pass|pas|samne|saamne|saamane|peeche|piche|pichhe|bagal|nazdeek|najdik|baju|side)(?:\s+(?:me|mein|hi|wala|wali))*|के\s+(?:बिल्कुल\s+|ठीक\s+)?(?:पास|सामने|पीछे|बगल|नजदीक|नज़दीक|करीब)(?:\s+(?:में|ही))*|அருகில்?|அருகே|அருகாமையில்|எதிரில்?|எதிரே|எதிர்ல|எதிர்த்தாப்ல|பக்கத்தில்?|பக்கத்துல|பக்கம்|பின்னால்?|பின்னாடி|முன்னால்?|முன்னாடி|கிட்ட)(?:\s+(?:hai|he|h|है|தான்|இருக்கு|இருக்கிறது))?\s*[.!।]*\s*$/i;
const LANDMARK_POSITION =
  /^(?:(?:it'?s|its|there(?:'s| is)|we(?:'re| are)|just|right|exactly|bang|directly|located|yes|yeah|ok|haan|ji|हाँ|हां|जी|ஆமா|ஆம்)[\s,]+(?:an?\s+)?)*(?:near(?:by)?(?:\s+to)?|nr\.?|opp(?:osite)?\.?(?:\s+to)?|behind|beside|besides|next to|in front of|close to|across(?: from)?|adjacent to|adj\.?|diagonally opposite|landmark(?:\s+is)?\s*[:\-]?)\s+(?:to\s+)?(.+)$/i;
const LANDMARK_LEAD = /^(?:(?:yes|yeah|ok|okay|haan|ji|hmm|landmark|हाँ|हां|जी|ஆமா|ஆம்)[\s,:]+|(?:it'?s|there(?:'s| is)|we have)\s+(?:an?\s+)?)/i;
const LANDMARK_TAIL = /\s+(?:is\s+)?(?:nearby|close by|hai|he|है|இருக்கு|இருக்கிறது|there)\s*[.!।]*$/i;

/**
 * A landmark given on its own ("right next to the Decathlon store", "जैन मंदिर के सामने").
 * `positional` means it was phrased as a place, so it can't be a plain yes or no.
 */
export function parseLandmark(raw: string): { landmark: string; positional: boolean } | undefined {
  const text = normalize(raw).replace(/[\s.!।,]+$/, "");
  const place = text.match(LANDMARK_POSITION)?.[1] ?? text.match(LANDMARK_SUFFIX)?.[1];
  let name = place ?? text;
  for (let i = 0; i < 3; i++) name = name.replace(LANDMARK_LEAD, "").replace(LANDMARK_TAIL, "");
  name = cleanLandmark(name.replace(LANDMARK_SUFFIX, "$1"));
  if (!/\p{L}/u.test(name) || WRONG.test(name) || /^(?:my|mera|mere|our)?\s*(?:ghar|house|home|घर|வீடு|வீட்டு)$/i.test(name)) return undefined;
  return { landmark: name.slice(0, 80), positional: place !== undefined };
}

const HOUSE_TOKEN = /[\p{L}\d]*\d[\p{L}\d]*(?:[/-][\p{L}\d]+)*/gu;
/** "it's 9B not 9A": swap the one house token that changed and keep the rest of the line. */
export function correctHouseToken(line1: string, message: string): string | undefined {
  const inLine = (tok: string) =>
    line1
      .toLowerCase()
      .split(/[\s,]+/)
      .includes(tok.toLowerCase());
  const msg = normalize(message);
  // Floors, towers, times and counts are not house numbers.
  const isOther = (m: RegExpMatchArray) =>
    /^\d{5,}$|^\d+(?:st|nd|rd|th|am|pm)$/i.test(m[0]) ||
    /^\s*(?:am|pm|baje|bje|o'?clock|floor|times?|days?|din|min\w*|hours?|rings?|बजे|மணி)(?![a-z])/i.test(msg.slice(m.index! + m[0].length)) ||
    /\b(?:tower|block|floor|wing|gate|after|before|by|at|till|ring)\s+$/i.test(msg.slice(0, m.index));
  const tokens = [...new Set([...msg.matchAll(HOUSE_TOKEN)].filter((m) => !isOther(m)).map((m) => m[0]))];
  const old = tokens.filter(inLine);
  const fresh = tokens.filter((tok) => !inLine(tok));
  if (old.length !== 1 || fresh.length !== 1) return undefined;
  const cue = /\b(?:not|nahi|nahin|nhi|instead|should be|wrong|galat|sorry|actually|ki jagah)\b|नहीं|गलत|की\s+जगह|இல்ல|தப்பு/i.test(msg);
  if (!cue) return undefined;
  // "it is 9B, not 9A" said about a line that already has 9B: nothing to change.
  if (new RegExp(`(?:\\bnot|\\bnahi)\\s+${fresh[0]}(?![\\w])|${fresh[0]}\\s+(?:nahi|nahin|nhi|नहीं|இல்ல)`, "i").test(message)) return undefined;
  return line1
    .split(/([\s,]+)/)
    .map((part) => (part.toLowerCase() === old[0]!.toLowerCase() ? fresh[0]! : part))
    .join("");
}

/** Does this look like a house or street, rather than a remark that happens to contain a number? */
export function looksLikeAddressLine(line: string): boolean {
  return anyMatch(line, line.toLowerCase(), ADDRESS_HINTS) || /^(?:[\p{L}]{0,2}[-/]?|[A-Z] )\d/u.test(line.trim());
}

const CITY_NAMES: readonly (readonly string[])[] = [
  ["bengaluru", "bangalore", "blr", "बेंगलुरु", "बैंगलोर", "பெங்களூர்", "பெங்களூரு"],
  ["mumbai", "bombay", "मुंबई"],
  ["delhi", "new delhi", "दिल्ली", "नई दिल्ली"],
  ["chennai", "madras", "சென்னை"],
  ["coimbatore", "kovai", "கோயம்புத்தூர்", "கோவை"],
  ["pune", "पुणे"],
  ["jaipur", "जयपुर"],
  ["lucknow", "लखनऊ"],
  ["patna", "पटना"],
  ["hyderabad", "हैदराबाद"],
];
const isCity = (seg: string, city: string) => {
  const [a, b] = [seg.toLowerCase().trim(), city.toLowerCase()];
  return a === b || CITY_NAMES.some((names) => names.includes(a) && names.includes(b));
};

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
  text = text
    .replace(PIN_LABELLED, " ")
    .replace(/(?<![\w-])\d{5,7}(?![\w-])/g, " ")
    .replace(SPLIT_PIN, " ");

  // Strip conversational preambles, repeatedly ("The address is wrong. It is ...").
  for (let i = 0; i < 4; i++) {
    const before = text;
    for (const re of PREAMBLES) text = text.replace(re, "").trim();
    // Drop a leading sentence that has no digits and no address words ("Sorry for the trouble.")
    const firstSentence = text.match(/^([^.।!?:]{0,80})[.।!?:]\s+/);
    if (
      firstSentence &&
      !/\b(?:no|nr)$/i.test(firstSentence[1]!) &&
      !/\d/.test(firstSentence[1]!) &&
      !anyMatch(firstSentence[1]!, firstSentence[1]!.toLowerCase(), ADDRESS_HINTS)
    ) {
      text = text.slice(firstSentence[0].length);
    }
    if (text === before) break;
  }

  // "ghar ka number 22 hai" / "house number is 22" -> "House 22"
  text = text.replace(
    /\b(?:(?:ghar|makaan|makan|house)\s+ka\s+(?:number|no\.?|num)|house\s+(?:number|no\.?|num)\s+is)\s+([\w/-]*\d[\w/-]*)\s*(?:hai|h|है)?/gi,
    "House $1",
  );

  // Drop sentences that carry no address content ("The pincode is wrong, correct one is .")
  const sentences = text.split(/(?<=[.।!?])(?<!\b(?:no|nr|opp|st|rd|dr|mr|mrs|apt|bldg|blk|sec|h|f)\.)(?<![\s.,]\p{L}\p{M}*\.)\s+/iu); // not after "No." or initials ("K.K. Nagar")
  if (sentences.length > 1) {
    const useful = sentences.filter((snt) => /\d/.test(snt) || anyMatch(snt, snt.toLowerCase(), ADDRESS_WORDS_FOR_LINE) || LANDMARK_HINT.test(snt));
    if (useful.length) text = useful.join(" ");
    for (let i = 0; i < 2; i++) for (const re of PREAMBLES) text = text.replace(re, "").trim();
  }

  const segments = text
    .split(/[,;\n]+/)
    .map((s) =>
      s
        .replace(/^[\s.:\-।]+|[\s.:\-।]+$/g, "")
        .replace(/\s+(?:hai|है)$/i, "")
        .trim(),
    )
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
    if (knownCity && isCity(seg, knownCity)) continue;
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
const LANDMARK_HINT = /\b(?:next to|near|opposite|opp|behind|beside|landmark)\b|ke\s+(?:paas|pass|saamne|samne)|के\s+(?:पास|सामने)|அருகில்|எதிரில்/i;
const APOLOGY_ONLY = /^(?:sorry|maaf|माफ़|மன்னிக்கவும்)[\s,]*(?:it is|hai|है)?$/i;

function cleanLandmark(s: string) {
  return s
    .replace(/^(?:the\s+)?/i, "")
    .replace(/\s*(?:hai|है|ஆகும்)\s*$/i, "")
    .replace(/[.।!]+$/, "")
    .trim();
}

// ---------------------------------------------------------------- phrases that change the meaning of others

const NOT_REFUSED: RegExp[] = [
  /\b(?:didn'?t|did not|never|haven'?t|have not|don'?t|do not)\s+(?:\w+\s+){0,2}?(?:refus|reject|cancel|den(?:y|ied)|return)\w*(?:\s+(?:it|this|anything|the \w+))?/gi,
  /\b(?:mana|refuse|reject|cancel|return)\s+(?:to\s+)?(?:thodi|thode|nahi|nahin|nhi|kab)\b(?:\s+(?:hi\s+)?(?:kiya|kia|kara|karo|karna|bola)\b)?/gi,
  /\bno need to\s+(?:cancel|return|refuse|send it back|take it back)\w*(?:\s+it)?/gi,
  /\b(?:don'?t|do not|not|never|no)\s+(?:\w+\s+){0,2}?(?:send|take)\s+(?:it\s+|this\s+)?back\b/gi,
  /\b(?:not|no)\s+(?:to\s+)?(?:cancel|return)\w*(?:\s+it)?/gi,
  // "I never said I don't want it", "maine nahi bola ki nahi chahiye"
  /\b(?:never|didn'?t|did not)\s+(?:say|said|tell|told)\b.*$/gi,
  /\b(?:nahi|nahin|nhi|kab|kisne)\s+(?:bola|kaha|bolaa)\b.*$/gi,
  /(?:रद्द|कैंसल|कैंसिल|वापस)\s+(?:नहीं\s+कर|न\s+कर)\S*/g,
  /(?:ரத்து|கேன்சல்|cancel|return|ரிட்டர்ன்)\s*(?:வேண்டாம்|வேணாம்)/gi,
  // Cancelled by mistake is the opposite of ordered by mistake
  /\b(?:cancel|refus|return|reject)\w*\b.{0,15}\b(?:mistake|galti)\b|\bgalti se\s+(?:cancel|refuse|return|mana)\b.*$/gi,
  // "No need" about something else: a call, an OTP, a landmark
  /\b(?:call|phone|otp|landmark|message|cash)\b[^.,!?]{0,15}\b(?:zarurat|zaroorat|jarurat|rakhna|rehne)\b(?:\s+(?:nahi|nahin|nhi|do))?/gi,
  /(?:फोन|कॉल|ओटीपी|लैंडमार्क)[^.,!?।]{0,12}जरूरत\s+नहीं/g,
  /\bghar (?:pe|par) rehne d\w+/gi,
  /\b(?:nahi|nahin|nhi)\s+(?:mana|refuse|reject|cancel)\s+(?:kiya|kia|kara)\b/gi,
  // "cancel mat karna": asking us not to
  /\b(?:cancel|return|refuse|wapas|wapis)\s+(?:mat|na)\s+\w+/gi,
  /(?:कैंसल|कैंसिल|रद्द|वापस|रिटर्न)\s+(?:मत|न)\s+\S+/g,
  /(?:cancel|return|கேன்சல்|கான்சல்|ரத்து|ரிட்டர்ன்)\s*(?:பண்ண|செய்ய)\s*(?:ாத|வேண்டாம்|வேணாம்)\S*/gi,
  // "நாளை வேண்டாம்" turns down a day, not the order
  /(?:நாளை|நாளைக்கு|இன்று|இன்னைக்கு|மறுநாள்|காலை|காலைல|மதியம்|மாலை|சாயங்காலம்|திங்கள்|செவ்வாய்|புதன்|வியாழன்|வெள்ளி|சனி|ஞாயிறு)(?:க்?\s*கிழமை)?\s*(?:வேண்டாம்|வேணாம்)/g,
  /(?:मना|रिफ्यूज|रिजेक्ट|कैंसल|कैंसिल|रद्द)\s+(?:तो\s+)?(?:नहीं|कब|थोड़े)(?:\s+(?:किया|की|करना))?/g,
  /(?:வேண்டாம்|வேணாம்|refuse|reject|cancel|மறுக்க)\S*\s*(?:னு\s*|என்று\s*)?(?:சொல்லவே|சொல்லல|சொல்லவில்லை|பண்ணல|பண்ணவே|செய்யல|செய்யவில்லை)(?:\s*இல்ல\S*)?|மறுக்கவில்லை|மறுக்கல/gi,
];
const CANT_PAY_ONLINE =
  /\b(?:online|upi|gpay|paytm|phonepe|card)\b[^.,!?]{0,15}\b(?:down|fail\w*|band)\s+(?:tha|thi|was)\b|\b(?:can'?t|cannot|don'?t|do not|won'?t|not)\s+(?:\w+\s+){0,2}?(?:online|upi|gpay|paytm|phonepe|card)\b|(?:\b(?:online|upi|gpay|paytm|phonepe|card)\b|ऑनलाइन|यूपीआई|ஆன்லைன்)[^.,!?।]{0,18}(?:\b(?:nahi|nahin|nhi|not)\b|नहीं|இல்ல|வேண்டாம்|வேணாம்|தெரியாது)/i;
const EXCEPT = /\b(?:except|but not|other than|chhod|chod|chhodkar|ke alawa|ke siva)\b|छोड़|के\s+(?:अलावा|सिवा)|தவிர/i;
const WRONG = /\b(?:wrong|incorrect|galat|galt)\b|गलत|தப்பு|தவறு/i;
/** Harmless extras after a yes: "don't be late", "late mat karna", "yes, when will he come?" */
const BENIGN = [
  /\b(?:please\s+)?(?:don'?t|do not)\s+(?:be late|worry|forget|delay|miss)\b[^.,!?]*/gi,
  /\b(?:late|der|miss|bhool\w*)\s+(?:mat|na)\b[^.,!?]*/gi,
  /\bno need to call\b/gi,
  /\b(?:can'?t|cannot) wait\b/gi,
  /\bwait\s+(?:kar|kr)\w*|\b(?:i'?ll|i will|will|we'?ll) wait\b|wait\s*பண்\S*/gi, // "I'll wait for him" is not "wait"
  /\bmana\s+(?:nahi|nahin|nhi)\s+kar\w*/gi,
  /\bkoi\s+na\s+koi\b/gi,
  /कोई\s+न\s+कोई/g,
  /\b(?:won'?t|will not|not)\s+(?:be\s+)?(?:go(?:ing)?|step(?:ping)?|leav\w+)\s+(?:out|anywhere|home)\w*/gi,
  /\b(?:kahin|bahar)\s+(?:nahi|nahin|nhi)\s+ja\w+(?:\s+(?:raha|rahi))?|कहीं\s+नहीं\s+जा\S*/gi,
  /\b(?:no|without)\s+(?:more\s+)?(?:mistakes?|delays?|excuses)\b/gi,
  /(?:देर|लेट|मिस|भूल\S*)\s+(?:मत|न)[^.,!?।]*/g,
  /(?:லேட்|தாமத|மறக்க|மிஸ்)\S*\s*(?:பண்ணாத\S*|வேண்டாம்)?/g,
  /(?<=^\W*(?:yes|yeah|yep|ok|okay|sure|haan|ha|ji|theek hai|हां|जी|ठीक है|ஆமா|ஆம்|சரி)\s*[,.!]+\s*(?:\w+\s+){0,2})(?:when|what time|kab|kitne baje|कब|कितने बजे|எப்ப\S*|எத்தனை மணி\S*)[^?]*\?*$/gi,
];
/**
 * Anything next to a yes that means "not quite": a negation, a question, "but", "if", something wrong,
 * or wanting to wait. A write needs a clear yes, and asking once more is cheaper than a wrong write.
 */
const OBJECTION = new RegExp(
  [
    "\\?",
    "\\b(?:not|no|never|cannot|\\w+n't|(?:do|ca|wo|does|did|is|was|could|should|are)nt|nahi|nahin|nhi|nai|mat)\\b",
    "नहीं|नही|(?<![\\u0900-\\u097F])(?:मत|न)(?![\\u0900-\\u097F])|இல்ல|வேண்டாம்|வேணாம்|முடியாது|முடியல|மாட்ட",
    "\\b(?:but|however|except|unless|if|instead|lekin|magar|agar)\\b|(?:^|\\b(?:yes|ok|okay|haan|ha|ji|theek|hai)\\s*,?\\s*)\\bpar\\b|लेकिन|मगर|अगर|हां\\s*,?\\s*पर(?![\\u0900-\\u097F])|ஆனா|தவிர",
    "\\b(?:wrong|incorrect|galat|galt|different|mistake|problem|dikkat|busy|unavailable)\\b|गलत|दिक्कत|தப்பு|தவறு",
    "\\b(?:wait|hold on|hang on|let me (?:check|think|see|know)|let you know|later|not sure|(?<!\\b(?:exact|loose|keep|have|the) )change(?!\\s+(?:ready|rakh))|correct (?:is|the)|ruko|rukiye|ek min(?:ute)?|one (?:sec|second|min|minute)|bata\\w*|bol(?:o|iye|na)|dekho|slow)\\b|रुको|रुकिए|बता|बोल|ठीक\\s+कर",
    "\\b(?:why|who|how|kyu|kyun|kyon|kaun|kisne|kaise|kya)\\b|क्या|क्यों|कौन|कैसे|ஏன்|யார்|எப்படி",
  ].join("|"),
  "i",
);
function withoutBenign(text: string): string {
  return BENIGN.reduce((acc, re) => acc.replace(re, " "), text);
}
/** Does this text contain anything that stops a yes from being a clear yes? */
export function hasObjection(raw: string): boolean {
  const text = withoutBenign(fold(normalize(raw)));
  return OBJECTION.test(text.replace(new RegExp(NO_PROBLEM.source, "gi"), " "));
}

const REFUSAL_QUESTION = /\?|\b(?:why|when|who|how|what|is it|will you|kyu|kyun|kyon|kab|kisne|kaun|kya)\b|क्यों|कब|किसने|क्या|ஏன்|எப்ப|யார்/i;
/** While we wait for a yes to a return: "no thanks, take it back" repeats the refusal; a question about it doesn't. */
export function repeatsRefusal(a: Analysis, raw: string): boolean {
  return (
    (a.intents.has("refuse") || a.intents.has("not_ordered")) &&
    !REFUSAL_QUESTION.test(fold(normalize(raw))) &&
    NOT_REFUSED.every((re) => fold(normalize(raw)).search(re) === -1) && // "don't want..., don't cancel": contradictory, so ask
    !/\b(?:changed my mind|i want it|i need it|cancelled it|wrong order number)\b|(?<!don'?t )(?<!do not )\bwant it\b/i.test(raw)
  );
}

const PAY_PROBLEM =
  /\?|\b(?:how|when|which|can i|kab|kaise|kya|kyun|why|cash|cod|fail\w*|down|limit|khatam|band|not|never|no|nahi|nahin|nhi|problem|issue|error|expire\w*|kho|bhool|dar|safe|scam|later)\b|नकद|कैश|नहीं|कैसे|कब|बंद|பணமா|கேஷ்|இல்ல|எப்படி/i;
/** "send the link", "upi": repeats the choice to pay online. Questions and payment trouble don't. */
export function repeatsPrepaid(a: Analysis, raw: string): boolean {
  return a.intents.has("prepaid") && !PAY_PROBLEM.test(fold(normalize(raw)));
}
export function mentionsCash(raw: string): boolean {
  return /\b(?:cash|cod)\b|नकद|कैश|கேஷ்/i.test(fold(normalize(raw)));
}

/** "No need", "rehne do" with nothing else: at the landmark question it answers that question. */
export function isBareNoNeed(raw: string): boolean {
  return /^\W*(?:(?:no|nahi|koi|landmark|ki|the)\s+)*(?:need|needed|not (?:needed|required)|(?:zarurat|zaroorat|jarurat)\s+(?:nahi|nahin|nhi)|rehne d\w+)(?:\s+hai)?\W*$|^\s*(?:कोई\s+)?जरूरत\s+नहीं(?:\s+है)?\s*$|^\s*रहने\s+दो\s*$|^\s*தேவை\s*(?:யில்ல|இல்ல)\S*\s*$/i.test(
    fold(normalize(raw)),
  );
}

const NARRATIVE_NEGATION =
  /\b(?:nahi|nahin|nhi|nai)\s+(?:tha|thi|the|aaya|aya|aaye|aayi|aai|kiya|mila|mile|mili|uthaya|utha|hua|hui|pata|bola|bataya|laya|dekha|ho paya|paya)\b|\b(?:aaya|aya|kiya|mila|hua|pata)\s+(?:hi\s+)?(?:nahi|nahin|nhi)\b|\bpata nahi\b|नहीं\s+(?:था|थी|थे|आया|आए|आई|किया|मिला|उठा|हुआ|बताया|पता)|வரவே?\s*(?:யி)?ல்ல|வரல|(?:எடுக்க|பார்க்க|இருக்க)\S*\s*(?:முடியல|ல்ல)/i;
const NO_PROBLEM =
  /\b(?:no|koi) (?:problem|issues?|worries|dikkat|baat|changes?|corrections?)\b(?:\s+(?:nahi|nahin|nhi))?|कोई\s+(?:दिक्कत|बात|समस्या|परेशानी)\s+नहीं|பிரச்ச?ன\S*\s*இல்ல|பரவா\S*ல்ல/i;
const CORRECT_AS_ADJECTIVE =
  /\b(?:sahi|correct|right|theek)\s+(?:wala\s+|wali\s+)?(?:address|pata|pin|pincode|pin code|number|naam|one)\b|सही\s+(?:पता|पिन|पिनकोड|नंबर)|சரியான/gi;
const HOLD_ON = /\b(?:wait|hold on|hang on|ruko|rukiye|ek min(?:ute)?|one (?:sec|second|min|minute))\b|रुको|रुकिए/i;
const ANY_TIME =
  /\b(?:any ?time|whenever|any slot|kabhi bhi|kabhi v|kisi bhi (?:time|samay|waqt)|koi bhi (?:time|slot|samay)|jab (?:bhi )?(?:marzi|chaho|man)|(?:all|whole|poora|pura) (?:day|din)|din bhar)\b|कभी\s+भी|किसी\s+भी\s+(?:समय|वक्त|टाइम)|(?:पूरे|सारे)\s+दिन|दिन\s+भर|எப்ப\S*\s*(?:வேணா|வேண்டுமா|வந்தா)|எந்த\s*(?:நேர|டைம்|time)|நாள்\s*(?:முழுக்க|முழுவதும்|பூரா)/i;
const ANY_DAY = /\b(?:any ?day|koi bhi din|kisi bhi din)\b|(?:किसी|कोई)\s+भी\s+दिन|எந்த\s*நாள/i;
const COURIER = "(?:delivery|courier|rider|driver|डिलीवरी|कूरियर|டெலிவரி|கூரியர்)";
const PHONE = "(?:\\bnumber|\\bno\\b|\\bcontact|\\bnum\\b|नंबर|नम्बर|நம்பர்|எண்)";
const ASKING =
  "(?:\\b(?:get|give|share|send|have|what|do|dedo|dijiye|de|milega|mil|bhej\\w*|chahiye|batao|bata)\\b|दे|मिल|भेज|बता|चाहिए|குடு|கொடு|தாங்க|அனுப்பு|சொல்லு|கிடைக்கு|வேணு|\\?)";
const ASK_COURIER = new RegExp(`(?=.*${ASKING})(?:${COURIER}[^.!?।]{0,25}${PHONE}|${PHONE}[^.!?।]{0,20}${COURIER})`, "i");
const ASK_ORDER =
  /\b(?:how much|what(?:'?s| is) the (?:amount|price|total)|which (?:order|parcel|item)|what (?:order|parcel|item|product|did i order)|what(?:'?s| is) (?:in )?(?:it|this|the (?:parcel|package|order))|kitna (?:paisa|dena|amount|hai|hua)|kitne (?:paise|rupaye|rupay|ka|ki)|kaun ?sa (?:order|parcel)|konsa (?:order|parcel)|kya (?:order|saman|samaan) (?:hai|tha))\b|कितने\s+(?:पैसे|रुपये|का)|कितना\s+(?:पैसा|देना)|कौन\s*सा\s+(?:ऑर्डर|आर्डर|सामान|पार्सल)|(?:என்ன|எந்த)\s*(?:ஆர்டர்|order|பார்சல்|parcel)|எவ்வளவு\s*(?:பணம்|காசு|ரூபா|தர|கொடுக்க|amount)/i;

// ---------------------------------------------------------------- main entry

export function analyze(raw: string, now: Date, ctx: { city?: string; expectingAddress?: boolean } = {}): Analysis {
  const text = normalize(raw);
  const lower = text.toLowerCase();
  const intents = new Set<Intent>();
  const a: Analysis = { intents, source: "rules" };

  if (anyMatch(text, lower, STOP_PHRASES)) intents.add("stop");
  // An opt-out is permanent, so a loose match doesn't count when they're telling a story or asking for delivery.
  else if (anyMatch(text, lower, STOP_BROAD) && !STOP_STORY.test(fold(text)) && !extractDate(text, now)) intents.add("stop");
  // A capitalised standalone STOP inside a longer angry message is still an opt-out (legal > tone).
  if (/(?:^|[^A-Za-z])STOP(?:$|[^A-Za-z])/.test(text)) intents.add("stop");
  if (anyMatch(text, lower, ABUSE)) intents.add("abuse");
  if (anyMatch(text, lower, DISCOUNT)) intents.add("discount");
  if (anyMatch(text, lower, HUMAN)) intents.add("human");

  if (anyMatch(text, lower, NOT_ORDERED)) intents.add("not_ordered");
  // "I never refused it", "maine mana nahi kiya": the opposite of a refusal.
  const withoutDenial = NOT_REFUSED.reduce((acc, re) => acc.replace(re, " "), fold(text));
  const deniesRefusal = withoutDenial !== fold(text) && !/(?:வேண்டாம்|வேணாம்)\s*(?:$|[.,!])/.test(fold(text));
  const aboutLandmark = anyMatch(text, lower, NO_LANDMARK) && /landmark|लैंडमार्क|லேண்ட்மார்க்|அடையாளம்/i.test(text);
  if (!aboutLandmark && anyMatch(withoutDenial, withoutDenial.toLowerCase(), REFUSE)) intents.add("refuse");
  if (deniesRefusal && !intents.has("refuse") && !intents.has("not_ordered")) intents.add("want_delivery");
  if (anyMatch(text, lower, PREPAID) && !CANT_PAY_ONLINE.test(fold(text))) intents.add("prepaid");
  if (anyMatch(text, lower, CASH_ISSUE)) intents.add("cash_issue");
  if (anyMatch(text, lower, NO_LANDMARK)) intents.add("no_landmark");
  if (anyMatch(text, lower, GREETING)) intents.add("greeting");
  if (anyMatch(text, lower, THANKS)) intents.add("thanks");

  // "nahi chahiye" contains "chahiye"; "வேண்டாம்" is not "வேண்டும்".
  if (!intents.has("refuse") && !intents.has("not_ordered") && anyMatch(text, lower, WANT_DELIVERY)) intents.add("want_delivery");

  if (ASK_COURIER.test(fold(text))) intents.add("ask_courier");
  if (ASK_ORDER.test(fold(text))) intents.add("ask_order");

  const excludedDates: string[] = [];
  const excludedSlots: Slot[] = [];
  const date = extractDate(text, now, excludedDates);
  let slot = extractSlot(text, excludedSlots);

  // Address: explicit hints, or we asked for it and got something address-shaped.
  const pin = extractPincode(text);
  const addressy = anyMatch(text, lower, ADDRESS_HINTS) || (ctx.expectingAddress && /\d/.test(text) && text.includes(","));
  if (addressy) {
    const parsed = parseAddress(text, ctx.city);
    if (parsed.line1) a.line1 = parsed.line1;
    if (parsed.landmark) a.landmark = parsed.landmark;
    if (parsed.line1 || parsed.landmark || pin.pincode || pin.badPincode) intents.add("address");
  }
  if (intents.has("no_landmark"))
    delete a.landmark; // "landmark nothing"
  else if (ctx.expectingAddress && !a.landmark) {
    const place = parseLandmark(text);
    if (place?.positional && !/\d{3,}|,/.test(place.landmark)) {
      a.landmark = place.landmark;
      intents.add("address");
    }
  }
  // "chaabi patni ke paas thi": a bare "near X" is an address only when an address is being discussed.
  if (!ctx.expectingAddress && a.landmark && !a.line1 && !pin.pincode && !pin.badPincode) {
    delete a.landmark;
    intents.delete("address");
  }
  // Numbers inside an address ("17/2 Wheeler Road", "at 4 MG Road") are not dates or times.
  if (slot?.weak && (a.line1 || ctx.expectingAddress)) slot = undefined;
  if (date && !(a.line1 && date.phrase === "explicit")) a.date = date;
  if (slot) {
    a.slot = slot.slot;
    if (slot.adjusted) a.slotAdjusted = true;
  }
  if (excludedDates.length) a.excludedDates = excludedDates;
  if (excludedSlots.length) a.excludedSlots = excludedSlots;
  // "out all day" and "any time except evening" are limits, not a free choice.
  const limited = !!a.excludedSlots || UNAVAILABLE.test(fold(text)) || EXCEPT.test(fold(text));
  if (!slot && ANY_TIME.test(fold(text)) && !limited) a.anyTime = true;
  if (!a.date && ANY_DAY.test(fold(text)) && !a.excludedDates && !EXCEPT.test(fold(text))) a.anyDay = true;
  if ((a.anyTime || a.anyDay) && !intents.has("refuse") && !intents.has("not_ordered")) intents.add("want_delivery");
  if (pin.pincode) a.pincode = pin.pincode;
  if (pin.badPincode && !pin.pincode) a.badPincode = pin.badPincode;

  // Off-topic only when nothing delivery-related was said ("aaj match kaun jeeta" mentions "aaj").
  const deliveryish =
    intents.has("address") ||
    intents.has("prepaid") ||
    intents.has("refuse") ||
    intents.has("not_ordered") ||
    intents.has("want_delivery") ||
    !!slot ||
    (!!date && date.phrase !== "today");
  if (anyMatch(text, lower, OFFTOPIC) && !deliveryish) {
    intents.add("offtopic");
    delete a.date;
  }

  if (a.date || a.slot) intents.add("reschedule");

  // Yes/No only matter as answers. Describing the address ("sahi pata ...") or the past
  // ("ghar pe nahi tha", "koi aaya hi nahi") is neither, and "no problem" is a yes.
  const answer = withoutDenial.replace(CORRECT_AS_ADJECTIVE, " ");
  const noProblem = NO_PROBLEM.test(answer);
  const laughing = /^\W*(?:ha\s*){2,}\W*$/i.test(answer);
  const soft = answer.trim().split(/\s+/).length <= 4 && !hasObjection(answer) && anyMatch(answer, answer.toLowerCase(), SOFT_AFFIRM);
  const hasAffirm = !laughing && (soft || anyMatch(answer, answer.toLowerCase(), AFFIRM));
  const hasDeny = anyMatch(answer, answer.toLowerCase(), DENY) && !NARRATIVE_NEGATION.test(answer) && !noProblem;
  if (hasAffirm && !HOLD_ON.test(withoutBenign(answer))) intents.add("affirm");
  if (hasDeny && !(hasAffirm && /^\s*(?:yes|yeah|haan|han|ha|हां|ஆம்|ஆமா)/i.test(answer))) intents.add("deny");
  if (
    /\b(?:not|nahi|nahin)\s+(?:correct|sahi|right|ok|okay|good|fine)\b|\b(?:sahi|theek|thik|ok)\s+(?:nahi|nahin|nhi)\b|(?:सही|ठीक)\s+नहीं|சரி\s*இல்ல|சரியில்ல/i.test(
      answer,
    ) &&
    !noProblem
  ) {
    intents.delete("affirm");
    intents.add("deny");
  }
  if (WRONG.test(answer)) {
    intents.delete("affirm");
    intents.add("deny");
  }
  if (intents.has("affirm") && hasObjection(text)) a.hedged = true;
  // "right next to the store" is a place, not "right".
  if (a.landmark && !/^\s*(?:yes|yeah|ok|haan|हां|ஆம)/i.test(answer) && parseLandmark(text)?.positional) intents.delete("affirm");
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
    "ask_courier",
    "ask_order",
  ];
  // "ok but the address is different": let the fallback have a look before we ask again.
  if (a.hedged && [...a.intents].every((i) => i === "affirm")) return false;
  return actionable.some((i) => a.intents.has(i)) || !!a.pincode || !!a.badPincode;
}
