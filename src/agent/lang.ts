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
    "dikkat pareshan chhod chodo samajh bata batao boliye bolo ke paas liye wala wali waala ruko ruk thoda jaldi " +
    "yaar aur koi kuch kuchh kabhi phir lekin magar arre arey pehle baje aana jana lena leni rehne rehna rehta rehti " +
    "karna karta karti karunga karungi krdo krna dunga dungi denge milega milunga milungi chalega aaya aayi hua hui " +
    "chuka chuki rakhna pakka dobara zarurat zaroorat mangwaya bhejiye dijiyega wahi yahi idhar udhar unko usko isko likho likhiye likhna wale dedo kl prso shm sbh subha dophar bje"
  ).split(/\s+/),
);
/** Hindi postpositions: one could be a typo, two in a message are Hinglish ("delivery boy ka number do na"). */
const HINGLISH_PARTICLES = new Set(["ka", "ki", "ko", "toh", "pe", "na", "mat", "se", "ho", "ab", "kr", "bhi", "hi", "ye", "yeh", "wo", "woh"]);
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
  const particles = new Set(words.filter((w) => HINGLISH_PARTICLES.has(w))).size;
  for (const w of words) {
    if (HINGLISH_STRONG.has(w)) strong++;
    else if (HINGLISH_WEAK.has(w)) weak++;
  }
  if (strong >= 1 && strong + weak >= 1 && (strong >= 2 || strong / words.length >= 0.12)) return "hinglish";
  if (strong >= 1 && weak >= 1) return "hinglish";
  if (particles >= 2 || (particles >= 1 && strong >= 1)) return "hinglish";
  const meaningful = words.filter((w) => w.length > 1);
  if (meaningful.length <= 1 && strong === 0) {
    // One-word replies like "ok", "yes", "stop" don't tell us the language.
    return null;
  }
  return strong >= 1 && meaningful.length <= 3 ? "hinglish" : "en";
}

const ENGLISH_EVIDENCE = new Set(
  (
    "the is are was were am it its this that there my i we you your he they please can could will would want need " +
    "don't dont not no yes right sorry thanks what when why how who and for of with after before come send deliver " +
    "tomorrow today morning evening afternoon have has do does if but so just any all should be been get got"
  ).split(" "),
);

/**
 * Detection for a message inside a conversation. An address or a place name in Roman script
 * ("C-702, Nilgiri Heights, Kothrud") says nothing about the language, so a customer who has
 * been writing Hindi, Hinglish or Tamil keeps getting it.
 */
export function detectReplyLanguage(text: string, current: Lang, customerHasWritten: boolean): Lang {
  const detected = detectLanguage(text);
  if (!detected) return current;
  if (detected === "en" && current !== "en" && customerHasWritten) {
    const words =
      text
        .toLowerCase()
        .replace(/\bno(?:\.|\s*(?=\d))/g, "")
        .match(/[a-z']+/g) ?? []; // "Gali No 3"
    if (!words.some((w) => ENGLISH_EVIDENCE.has(w))) return current;
  }
  return detected;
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
