export type Lang = "en" | "hi" | "hinglish" | "ta";
export const LANGS: readonly Lang[] = ["en", "hi", "hinglish", "ta"] as const;

const TAMIL = /[\u0B80-\u0BFF]/g;
const DEVANAGARI = /[\u0900-\u097F]/g;

/** Roman-script Hindi words that almost never appear in English text. */
const HINGLISH_STRONG = new Set(
  (
    "hai hain haan han haa hanji nahi nahin nai nhi chahiye chaiye kal parso parson aaj abhi kya kyun kyon kaun kaise " +
    "mein mai tha thi theek thik sahi galat ghar pata bhaiya bhai ji accha acha achha lunga lungi lenge karo kariye " +
    "kijiye bhej bhejo bhejna dena dijiye subah subha dopahar dophar shaam sham raat wapas waapas jao jaiye aao aaiye " +
    "pagal bekaar bekar bakwas dimaag dimag khao baar mujhe mera meri mere hum humko aap aapka apna tum tumhara " +
    "paise paisa nakad udhar kar sakta sakti hoon hun raha rahi gaya gayi kiya kahan yahan wahan matlab bilkul " +
    "dikkat pareshan chhod chodo samajh bata batao boliye bolo ke paas liye wala wali waala ruko ruk thoda jaldi"
  ).split(/\s+/),
);
/** Ambiguous with English, count only as weak evidence. */
const HINGLISH_WEAK = new Set(["main", "pass", "do", "to", "toh", "mat", "band", "na", "ho", "se", "ka", "ki", "ko", "par", "pe"]);

/**
 * Detect the language of one customer message. Returns null when the message carries no
 * signal (e.g. "STOP", "ok", "400021"), so the caller keeps the conversation's language.
 */
export function detectLanguage(text: string): Lang | null {
  const tamil = text.match(TAMIL)?.length ?? 0;
  const deva = text.match(DEVANAGARI)?.length ?? 0;
  if (tamil > 0 && tamil >= deva) return "ta";
  if (deva > 0) return "hi";

  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length === 0) return null;
  let strong = 0;
  let weak = 0;
  for (const w of words) {
    if (HINGLISH_STRONG.has(w)) strong++;
    else if (HINGLISH_WEAK.has(w)) weak++;
  }
  if (strong >= 1 && strong + weak >= 1 && (strong >= 2 || strong / words.length >= 0.12)) return "hinglish";
  if (strong >= 1 && weak >= 1) return "hinglish";
  const meaningful = words.filter((w) => w.length > 1);
  if (meaningful.length <= 1 && strong === 0) {
    // One-word replies like "ok", "yes", "stop" don't tell us the language.
    return null;
  }
  return strong >= 1 && meaningful.length <= 3 ? "hinglish" : "en";
}

/** Initial language before the customer has written anything. */
export function initialLanguage(preferred: string | null | undefined, city: string | null | undefined): Lang {
  const p = (preferred ?? "").toLowerCase();
  if (p === "ta" || p === "tamil") return "ta";
  if (p === "hi" || p === "hindi") return "hi";
  if (p === "hinglish") return "hinglish";
  if (p === "en" || p === "english") return "en";
  const c = (city ?? "").toLowerCase();
  if (["chennai", "coimbatore", "madurai", "tiruchirappalli", "trichy", "salem", "tirunelveli", "vellore", "erode"].includes(c)) return "ta";
  if (["patna", "lucknow", "kanpur", "varanasi", "prayagraj", "allahabad", "gaya", "agra", "meerut", "gorakhpur", "bareilly"].includes(c)) return "hi";
  return "en";
}
