/**
 * Every customer-facing sentence lives here, reviewed in all four languages.
 * The LLM never writes text that a customer reads: that is how we guarantee no refund,
 * discount or free-delivery promise can ever be made, whatever the customer says.
 */
import type { Slot } from "../tms/types.js";
import { addDays, istDate, weekday } from "../core/time.js";
import type { Lang } from "./lang.js";

export type Tone = "friendly" | "formal";

export interface TemplateVars {
  first?: string;
  brand?: string;
  items?: string;
  amount?: number | string;
  /** Display string, already localised (formatDate). */
  date?: string;
  /** Display string, already localised (slotName). */
  slot?: string;
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
  ops?: string;
  options?: string;
  question?: string;
  remark?: string;
  reason?: string;
  prepaidAllowed?: boolean;
}

type Table = Record<Lang, (v: Required<TemplateVars>) => string>;

// ---------------------------------------------------------------- formatting

const WEEKDAY_NAMES: Record<Lang, string[]> = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hinglish: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hi: ["रविवार", "सोमवार", "मंगलवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"],
  ta: ["ஞாயிறு", "திங்கள்", "செவ்வாய்", "புதன்", "வியாழன்", "வெள்ளி", "சனி"],
};
const MONTH_NAMES: Record<Lang, string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hinglish: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hi: ["जनवरी", "फ़रवरी", "मार्च", "अप्रैल", "मई", "जून", "जुलाई", "अगस्त", "सितंबर", "अक्टूबर", "नवंबर", "दिसंबर"],
  ta: ["ஜனவரி", "பிப்ரவரி", "மார்ச்", "ஏப்ரல்", "மே", "ஜூன்", "ஜூலை", "ஆகஸ்ட்", "செப்டம்பர்", "அக்டோபர்", "நவம்பர்", "டிசம்பர்"],
};
const RELATIVE: Record<Lang, [string, string, string]> = {
  en: ["today", "tomorrow", "day after tomorrow"],
  hinglish: ["aaj", "kal", "parso"],
  hi: ["आज", "कल", "परसों"],
  ta: ["இன்று", "நாளை", "நாளை மறுநாள்"],
};
const SLOT_NAMES: Record<Lang, Record<Slot, string>> = {
  en: { morning: "morning", afternoon: "afternoon", evening: "evening" },
  hinglish: { morning: "subah", afternoon: "dopahar", evening: "shaam" },
  hi: { morning: "सुबह", afternoon: "दोपहर", evening: "शाम" },
  ta: { morning: "காலை", afternoon: "மதியம்", evening: "மாலை" },
};

export function formatDate(iso: string, lang: Lang, now: Date): string {
  const [, m, d] = iso.split("-").map(Number) as [number, number, number];
  const base = `${WEEKDAY_NAMES[lang][weekday(iso)]}, ${d} ${MONTH_NAMES[lang][m - 1]}`;
  const today = istDate(now);
  const rel = [0, 1, 2].find((i) => addDays(today, i) === iso);
  return rel === undefined ? base : `${RELATIVE[lang][rel]} (${base})`;
}

export const slotName = (slot: Slot, lang: Lang) => SLOT_NAMES[lang][slot];

/** "today, tomorrow, Wed 23 Dec or Thu 24 Dec" in the customer's language. */
export function formatOptions(dates: string[], lang: Lang, now: Date): string {
  const parts = dates.map((d) => formatDate(d, lang, now).replace(/ \(.*\)$/, ""));
  const and = { en: " or ", hinglish: " ya ", hi: " या ", ta: " அல்லது " }[lang];
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")}${and}${parts[parts.length - 1]}`;
}

const STOP_FOOTER: Record<Lang, string> = {
  en: "Reply STOP to stop these messages.",
  hinglish: "Messages band karne ke liye STOP bhejein.",
  hi: "संदेश बंद करने के लिए STOP भेजें।",
  ta: "செய்திகளை நிறுத்த STOP என அனுப்பவும்.",
};

const greet = (lang: Lang, first: string) =>
  ({
    en: `Hi ${first} 👋`,
    hinglish: `Namaste ${first} ji 🙏`,
    hi: `नमस्ते ${first} जी 🙏`,
    ta: `வணக்கம் ${first} 🙏`,
  })[lang];

/** Courier remark, said in a way the customer understands. */
function remarkText(remark: string, lang: Lang): string {
  const r = remark.toLowerCase();
  const key = r.includes("pincode") ? "pin" : r.includes("house") ? "house" : r.includes("landmark") || r.includes("locate") ? "locate" : "generic";
  return {
    pin: { en: "the pincode didn't match", hinglish: "pincode match nahi hua", hi: "पिनकोड मेल नहीं खाया", ta: "பின்கோடு பொருந்தவில்லை" },
    house: { en: "the house number was missing", hinglish: "ghar ka number nahi tha", hi: "मकान नंबर नहीं था", ta: "வீட்டு எண் இல்லை" },
    locate: { en: "they couldn't locate the address", hinglish: "address dhoondh nahi paaye", hi: "पता ढूँढ नहीं पाए", ta: "முகவரியைக் கண்டுபிடிக்க முடியவில்லை" },
    generic: { en: "the address was unclear", hinglish: "address clear nahi tha", hi: "पता साफ़ नहीं था", ta: "முகவரி தெளிவாக இல்லை" },
  }[key][lang];
}

// ---------------------------------------------------------------- templates

const T = {
  open_CUSTOMER_NOT_REACHABLE: {
    en: (v) =>
      `${greet("en", v.first)} This is Dellivery, delivering your ${v.brand} order (${v.items}, cash on delivery ₹${v.amount}). Our courier couldn't reach you today. When should we come again? Reply with a day (${v.options}) and a time: morning, afternoon or evening.\n\n${STOP_FOOTER.en}`,
    hinglish: (v) =>
      `${greet("hinglish", v.first)} Main Dellivery se, aapka ${v.brand} order (${v.items}, COD ₹${v.amount}) deliver kar rahe hain. Aaj courier aapse contact nahi kar paaya. Dobara kab aayein? Din batayein (${v.options}) aur time: subah, dopahar ya shaam.\n\n${STOP_FOOTER.hinglish}`,
    hi: (v) =>
      `${greet("hi", v.first)} मैं Dellivery से हूँ, आपका ${v.brand} ऑर्डर (${v.items}, कैश ऑन डिलीवरी ₹${v.amount}) पहुँचा रहे हैं। आज कूरियर आपसे संपर्क नहीं कर पाया। हम दोबारा कब आएँ? दिन बताइए (${v.options}) और समय: सुबह, दोपहर या शाम।\n\n${STOP_FOOTER.hi}`,
    ta: (v) =>
      `${greet("ta", v.first)} நான் Dellivery-யிலிருந்து, உங்கள் ${v.brand} ஆர்டரை (${v.items}, கேஷ் ஆன் டெலிவரி ₹${v.amount}) டெலிவரி செய்கிறோம். இன்று கூரியர் உங்களைத் தொடர்பு கொள்ள முடியவில்லை. மீண்டும் எப்போது வரலாம்? எந்த நாள் என்று சொல்லுங்கள் (${v.options}) மற்றும் நேரம்: காலை, மதியம் அல்லது மாலை.\n\n${STOP_FOOTER.ta}`,
  },
  open_FUTURE_DELIVERY_REQUESTED: {
    en: (v) =>
      `${greet("en", v.first)} This is Dellivery, about your ${v.brand} order (${v.items}, cash on delivery ₹${v.amount}). You asked our courier to come later. Which day suits you (${v.options}), and morning, afternoon or evening?\n\n${STOP_FOOTER.en}`,
    hinglish: (v) =>
      `${greet("hinglish", v.first)} Main Dellivery se, aapke ${v.brand} order (${v.items}, COD ₹${v.amount}) ke baare mein. Aapne courier ko baad mein aane ko kaha tha. Kaunsa din theek rahega (${v.options}), aur subah, dopahar ya shaam?\n\n${STOP_FOOTER.hinglish}`,
    hi: (v) =>
      `${greet("hi", v.first)} मैं Dellivery से, आपके ${v.brand} ऑर्डर (${v.items}, कैश ऑन डिलीवरी ₹${v.amount}) के बारे में। आपने कूरियर को बाद में आने को कहा था। कौन सा दिन ठीक रहेगा (${v.options}), और सुबह, दोपहर या शाम?\n\n${STOP_FOOTER.hi}`,
    ta: (v) =>
      `${greet("ta", v.first)} நான் Dellivery-யிலிருந்து, உங்கள் ${v.brand} ஆர்டர் (${v.items}, கேஷ் ஆன் டெலிவரி ₹${v.amount}) பற்றி. கூரியரை பிறகு வரச் சொன்னீர்கள். எந்த நாள் வசதி (${v.options}), காலை, மதியம் அல்லது மாலை?\n\n${STOP_FOOTER.ta}`,
  },
  open_ADDRESS_ISSUE: {
    en: (v) =>
      `${greet("en", v.first)} This is Dellivery, delivering your ${v.brand} order (${v.items}, cash on delivery ₹${v.amount}). Our courier couldn't deliver because ${remarkText(v.remark, "en")}. Please reply with your full address: house/flat number, street, a nearby landmark and the 6-digit pincode.\n\n${STOP_FOOTER.en}`,
    hinglish: (v) =>
      `${greet("hinglish", v.first)} Main Dellivery se, aapka ${v.brand} order (${v.items}, COD ₹${v.amount}) deliver kar rahe hain. Courier deliver nahi kar paaya kyunki ${remarkText(v.remark, "hinglish")}. Kripya poora address bhejein: ghar/flat number, gali, paas ka landmark aur 6-digit pincode.\n\n${STOP_FOOTER.hinglish}`,
    hi: (v) =>
      `${greet("hi", v.first)} मैं Dellivery से हूँ, आपका ${v.brand} ऑर्डर (${v.items}, कैश ऑन डिलीवरी ₹${v.amount}) पहुँचा रहे हैं। कूरियर डिलीवर नहीं कर पाया क्योंकि ${remarkText(v.remark, "hi")}। कृपया पूरा पता भेजें: मकान/फ़्लैट नंबर, गली, पास का कोई लैंडमार्क और 6 अंकों का पिनकोड।\n\n${STOP_FOOTER.hi}`,
    ta: (v) =>
      `${greet("ta", v.first)} நான் Dellivery-யிலிருந்து, உங்கள் ${v.brand} ஆர்டரை (${v.items}, கேஷ் ஆன் டெலிவரி ₹${v.amount}) டெலிவரி செய்கிறோம். ${remarkText(v.remark, "ta")}, அதனால் கூரியரால் டெலிவரி செய்ய முடியவில்லை. உங்கள் முழு முகவரியை அனுப்புங்கள்: வீடு/பிளாட் எண், தெரு, அருகிலுள்ள அடையாளம் (landmark) மற்றும் 6 இலக்க பின்கோடு.\n\n${STOP_FOOTER.ta}`,
  },
  open_CUSTOMER_REFUSED: {
    en: (v) =>
      `${greet("en", v.first)} This is Dellivery, about your ${v.brand} order (${v.items}, cash on delivery ₹${v.amount}). Our courier marked it as refused at the door. Do you still want it? Reply with a day (${v.options}) and a time for a new delivery, or tell us if you don't want it and we'll return it.\n\n${STOP_FOOTER.en}`,
    hinglish: (v) =>
      `${greet("hinglish", v.first)} Main Dellivery se, aapke ${v.brand} order (${v.items}, COD ₹${v.amount}) ke baare mein. Courier ne note kiya ki order lene se mana kiya gaya. Kya aapko yeh order abhi bhi chahiye? Dobara delivery ke liye din (${v.options}) aur time batayein, ya agar nahi chahiye toh bata dijiye, hum wapas bhej denge.\n\n${STOP_FOOTER.hinglish}`,
    hi: (v) =>
      `${greet("hi", v.first)} मैं Dellivery से, आपके ${v.brand} ऑर्डर (${v.items}, कैश ऑन डिलीवरी ₹${v.amount}) के बारे में। कूरियर ने दर्ज किया कि ऑर्डर लेने से मना किया गया। क्या आपको यह ऑर्डर अब भी चाहिए? दोबारा डिलीवरी के लिए दिन (${v.options}) और समय बताइए, या अगर नहीं चाहिए तो बता दीजिए, हम इसे वापस भेज देंगे।\n\n${STOP_FOOTER.hi}`,
    ta: (v) =>
      `${greet("ta", v.first)} நான் Dellivery-யிலிருந்து, உங்கள் ${v.brand} ஆர்டர் (${v.items}, கேஷ் ஆன் டெலிவரி ₹${v.amount}) பற்றி. வாசலில் ஆர்டர் மறுக்கப்பட்டதாக கூரியர் குறிப்பிட்டுள்ளார். இந்த ஆர்டர் இன்னும் வேண்டுமா? மீண்டும் டெலிவரிக்கு நாள் (${v.options}) மற்றும் நேரத்தைச் சொல்லுங்கள், அல்லது வேண்டாம் என்றால் சொல்லுங்கள், திருப்பி அனுப்பிவிடுவோம்.\n\n${STOP_FOOTER.ta}`,
  },
  open_COD_NOT_READY: {
    en: (v) =>
      `${greet("en", v.first)} This is Dellivery, delivering your ${v.brand} order (${v.items}). Our courier couldn't collect the cash amount of ₹${v.amount}. ${v.prepaidAllowed ? "You can pay online instead (we'll send you a secure payment link), or" : "You can"} choose a new delivery day (${v.options}). What would you like?\n\n${STOP_FOOTER.en}`,
    hinglish: (v) =>
      `${greet("hinglish", v.first)} Main Dellivery se, aapka ${v.brand} order (${v.items}) deliver kar rahe hain. Courier ₹${v.amount} cash collect nahi kar paaya. ${v.prepaidAllowed ? "Aap online pay kar sakte hain (hum secure payment link bhejenge), ya" : "Aap"} nayi delivery ka din chun sakte hain (${v.options}). Aap kya chahenge?\n\n${STOP_FOOTER.hinglish}`,
    hi: (v) =>
      `${greet("hi", v.first)} मैं Dellivery से हूँ, आपका ${v.brand} ऑर्डर (${v.items}) पहुँचा रहे हैं। कूरियर ₹${v.amount} नकद नहीं ले पाया। ${v.prepaidAllowed ? "आप ऑनलाइन भुगतान कर सकते हैं (हम सुरक्षित पेमेंट लिंक भेजेंगे), या" : "आप"} डिलीवरी का नया दिन चुन सकते हैं (${v.options})। आप क्या चाहेंगे?\n\n${STOP_FOOTER.hi}`,
    ta: (v) =>
      `${greet("ta", v.first)} நான் Dellivery-யிலிருந்து, உங்கள் ${v.brand} ஆர்டரை (${v.items}) டெலிவரி செய்கிறோம். ₹${v.amount} பணத்தை கூரியரால் பெற முடியவில்லை. ${v.prepaidAllowed ? "நீங்கள் ஆன்லைனில் செலுத்தலாம் (பாதுகாப்பான பேமெண்ட் லிங்க் அனுப்புவோம்), அல்லது" : "நீங்கள்"} புதிய டெலிவரி நாளைத் தேர்வு செய்யலாம் (${v.options}). எதை விரும்புகிறீர்கள்?\n\n${STOP_FOOTER.ta}`,
  },

  ask_date_slot: {
    en: (v) => `Which day suits you (${v.options}), and morning, afternoon or evening?`,
    hinglish: (v) => `Kaunsa din theek rahega (${v.options}), aur subah, dopahar ya shaam?`,
    hi: (v) => `कौन सा दिन ठीक रहेगा (${v.options}), और सुबह, दोपहर या शाम?`,
    ta: (v) => `எந்த நாள் வசதி (${v.options}), காலை, மதியம் அல்லது மாலை?`,
  },
  ask_slot: {
    en: (v) => `Got it, ${v.date}. Morning, afternoon or evening?`,
    hinglish: (v) => `Theek hai, ${v.date}. Subah, dopahar ya shaam?`,
    hi: (v) => `ठीक है, ${v.date}। सुबह, दोपहर या शाम?`,
    ta: (v) => `சரி, ${v.date}. காலை, மதியம் அல்லது மாலை?`,
  },
  ask_date: {
    en: (v) => `Sure, in the ${v.slot}. Which day: ${v.options}?`,
    hinglish: (v) => `Theek hai, ${v.slot}. Kaunsa din: ${v.options}?`,
    hi: (v) => `ठीक है, ${v.slot}। कौन सा दिन: ${v.options}?`,
    ta: (v) => `சரி, ${v.slot}. எந்த நாள்: ${v.options}?`,
  },
  bad_date: {
    en: (v) => `Sorry, we can only re-deliver from today up to 3 days ahead, and not on Sundays. Please pick one of: ${v.options}.`,
    hinglish: (v) => `Maaf kijiye, hum sirf aaj se 3 din tak dobara deliver kar sakte hain, Sunday ko nahi. Inmein se chunein: ${v.options}.`,
    hi: (v) => `माफ़ कीजिए, हम आज से 3 दिन तक ही दोबारा डिलीवरी कर सकते हैं, रविवार को नहीं। इनमें से चुनिए: ${v.options}।`,
    ta: (v) => `மன்னிக்கவும், இன்றிலிருந்து 3 நாட்களுக்குள் மட்டுமே மீண்டும் டெலிவரி செய்ய முடியும், ஞாயிறு அன்று இல்லை. இவற்றில் ஒன்றைத் தேர்ந்தெடுங்கள்: ${v.options}.`,
  },
  slot_passed: {
    en: (v) => `The ${v.slot} slot today has already started, so the courier can't make it. Would tomorrow ${v.slot} work, or another day (${v.options})?`,
    hinglish: (v) => `Aaj ka ${v.slot} ka slot shuru ho chuka hai. Kya kal ${v.slot} chalega, ya koi aur din (${v.options})?`,
    hi: (v) => `आज ${v.slot} का स्लॉट शुरू हो चुका है। क्या कल ${v.slot} चलेगा, या कोई और दिन (${v.options})?`,
    ta: (v) => `இன்றைய ${v.slot} நேரம் ஏற்கனவே தொடங்கிவிட்டது. நாளை ${v.slot} சரியா, அல்லது வேறு நாள் (${v.options})?`,
  },
  night_note: {
    en: () => `We don't deliver at night, so I've picked the evening slot.`,
    hinglish: () => `Raat mein delivery nahi hoti, isliye shaam ka slot rakha hai.`,
    hi: () => `रात में डिलीवरी नहीं होती, इसलिए शाम का स्लॉट रखा है।`,
    ta: () => `இரவில் டெலிவரி இல்லை, அதனால் மாலை நேரத்தைத் தேர்ந்தெடுத்துள்ளேன்.`,
  },

  confirm_reattempt: {
    en: (v) => `Just to confirm: we'll re-deliver your ${v.brand} order on ${v.date}, in the ${v.slot}. Is that correct?`,
    hinglish: (v) => `Confirm kar dein: aapka ${v.brand} order ${v.date} ko ${v.slot} mein dobara deliver karenge. Sahi hai?`,
    hi: (v) => `पुष्टि कर दीजिए: आपका ${v.brand} ऑर्डर ${v.date} को ${v.slot} में दोबारा डिलीवर करेंगे। सही है?`,
    ta: (v) => `உறுதிப்படுத்துங்கள்: உங்கள் ${v.brand} ஆர்டரை ${v.date} ${v.slot} மீண்டும் டெலிவரி செய்வோம். சரியா?`,
  },
  confirm_address: {
    en: (v) => `Just to confirm, the new address is:\n${v.line1}\nLandmark: ${v.landmark}\n${v.city} – ${v.pincode}\nIs that correct?`,
    hinglish: (v) => `Confirm kar dein, naya address hai:\n${v.line1}\nLandmark: ${v.landmark}\n${v.city} – ${v.pincode}\nSahi hai?`,
    hi: (v) => `पुष्टि कर दीजिए, नया पता है:\n${v.line1}\nलैंडमार्क: ${v.landmark}\n${v.city} – ${v.pincode}\nसही है?`,
    ta: (v) => `உறுதிப்படுத்துங்கள், புதிய முகவரி:\n${v.line1}\nஅடையாளம்: ${v.landmark}\n${v.city} – ${v.pincode}\nசரியா?`,
  },
  confirm_prepaid: {
    en: (v) =>
      `Just to confirm: you'd like to pay ₹${v.amount} online instead of cash. We'll send you a secure payment link, and the courier will deliver without collecting cash once it's paid. Is that correct?`,
    hinglish: (v) =>
      `Confirm kar dein: aap ₹${v.amount} cash ki jagah online pay karenge. Hum secure payment link bhejenge, aur payment ke baad courier bina cash liye deliver karega. Sahi hai?`,
    hi: (v) => `पुष्टि कर दीजिए: आप ₹${v.amount} नकद की जगह ऑनलाइन भुगतान करेंगे। हम सुरक्षित पेमेंट लिंक भेजेंगे, और भुगतान के बाद कूरियर बिना नकद लिए डिलीवर करेगा। सही है?`,
    ta: (v) =>
      `உறுதிப்படுத்துங்கள்: ₹${v.amount} பணமாக இல்லாமல் ஆன்லைனில் செலுத்துவீர்கள். பாதுகாப்பான பேமெண்ட் லிங்க் அனுப்புவோம், செலுத்திய பின் கூரியர் பணம் வாங்காமல் டெலிவரி செய்வார். சரியா?`,
  },
  confirm_rto: {
    en: (v) =>
      `Just to confirm: you don't want this order, so we'll cancel the delivery and return it to ${v.brand}. Is that correct? (If someone at home ordered it, just reply with a day and time and we'll deliver instead.)`,
    hinglish: (v) =>
      `Confirm kar dein: aapko yeh order nahi chahiye, toh hum delivery cancel karke ise ${v.brand} ko wapas bhej denge. Sahi hai? (Agar ghar mein kisi aur ne order kiya ho, toh din aur time bata dijiye, hum deliver kar denge.)`,
    hi: (v) =>
      `पुष्टि कर दीजिए: आपको यह ऑर्डर नहीं चाहिए, तो हम डिलीवरी रद्द करके इसे ${v.brand} को वापस भेज देंगे। सही है? (अगर घर में किसी और ने ऑर्डर किया हो, तो दिन और समय बता दीजिए, हम डिलीवर कर देंगे।)`,
    ta: (v) =>
      `உறுதிப்படுத்துங்கள்: இந்த ஆர்டர் உங்களுக்கு வேண்டாம், எனவே டெலிவரியை ரத்து செய்து ${v.brand}-க்கு திருப்பி அனுப்புவோம். சரியா? (வீட்டில் வேறு யாராவது ஆர்டர் செய்திருந்தால், நாள் மற்றும் நேரத்தைச் சொல்லுங்கள், டெலிவரி செய்வோம்.)`,
  },

  ask_address_full: {
    en: () => `Please send your full address: house/flat number, street, a nearby landmark and the 6-digit pincode.`,
    hinglish: () => `Kripya poora address bhejein: ghar/flat number, gali, paas ka landmark aur 6-digit pincode.`,
    hi: () => `कृपया पूरा पता भेजें: मकान/फ़्लैट नंबर, गली, पास का कोई लैंडमार्क और 6 अंकों का पिनकोड।`,
    ta: () => `உங்கள் முழு முகவரியை அனுப்புங்கள்: வீடு/பிளாட் எண், தெரு, அருகிலுள்ள அடையாளம் மற்றும் 6 இலக்க பின்கோடு.`,
  },
  ask_line1: {
    en: () => `Thanks! Please also send the house/flat number and street.`,
    hinglish: () => `Shukriya! Ghar/flat number aur gali ka naam bhi bhej dijiye.`,
    hi: () => `धन्यवाद! मकान/फ़्लैट नंबर और गली का नाम भी भेज दीजिए।`,
    ta: () => `நன்றி! வீடு/பிளாட் எண் மற்றும் தெருவின் பெயரையும் அனுப்புங்கள்.`,
  },
  ask_landmark: {
    en: () => `Thanks! Is there a landmark near your house (a shop, temple, school or ATM)? It helps the courier find you.`,
    hinglish: () => `Shukriya! Ghar ke paas koi landmark hai (dukaan, mandir, school ya ATM)? Courier ko dhoondhne mein madad milegi.`,
    hi: () => `धन्यवाद! घर के पास कोई लैंडमार्क है (दुकान, मंदिर, स्कूल या ATM)? इससे कूरियर को ढूँढने में मदद मिलेगी।`,
    ta: () => `நன்றி! உங்கள் வீட்டின் அருகே ஏதாவது அடையாளம் உள்ளதா (கடை, கோயில், பள்ளி அல்லது ATM)? கூரியர் உங்களைக் கண்டுபிடிக்க உதவும்.`,
  },
  ask_pincode: {
    en: () => `Thanks! What is the 6-digit pincode?`,
    hinglish: () => `Shukriya! 6-digit pincode kya hai?`,
    hi: () => `धन्यवाद! 6 अंकों का पिनकोड क्या है?`,
    ta: () => `நன்றி! 6 இலக்க பின்கோடு என்ன?`,
  },
  bad_pincode: {
    en: (v) => `"${v.pincode}" doesn't look like a valid pincode. Pincodes have 6 digits. Could you check and send it again?`,
    hinglish: (v) => `"${v.pincode}" sahi pincode nahi lag raha. Pincode 6 digit ka hota hai. Kripya check karke dobara bhejein.`,
    hi: (v) => `"${v.pincode}" सही पिनकोड नहीं लग रहा। पिनकोड 6 अंकों का होता है। कृपया जाँच कर दोबारा भेजें।`,
    ta: (v) => `"${v.pincode}" சரியான பின்கோடு போல் இல்லை. பின்கோடு 6 இலக்கங்கள் கொண்டது. சரிபார்த்து மீண்டும் அனுப்புங்கள்.`,
  },
  not_serviceable: {
    en: (v) => `Sorry, we don't deliver to pincode ${v.pincode}. Could you check the pincode and send it again?`,
    hinglish: (v) => `Maaf kijiye, pincode ${v.pincode} par hum deliver nahi karte. Kripya pincode check karke dobara bhejein.`,
    hi: (v) => `माफ़ कीजिए, पिनकोड ${v.pincode} पर हम डिलीवरी नहीं करते। कृपया पिनकोड जाँच कर दोबारा भेजें।`,
    ta: (v) => `மன்னிக்கவும், பின்கோடு ${v.pincode}-க்கு நாங்கள் டெலிவரி செய்வதில்லை. பின்கோடைச் சரிபார்த்து மீண்டும் அனுப்புங்கள்.`,
  },

  cash_options: {
    en: (v) =>
      `No problem. ${v.prepaidAllowed ? "Would you like to pay online (we'll send a secure link), or" : "Would you like"} a new delivery day (${v.options})?`,
    hinglish: (v) =>
      `Koi baat nahi. ${v.prepaidAllowed ? "Kya aap online pay karna chahenge (hum secure link bhejenge), ya" : "Kya aap chahenge"} nayi delivery ka din (${v.options})?`,
    hi: (v) => `कोई बात नहीं। ${v.prepaidAllowed ? "क्या आप ऑनलाइन भुगतान करना चाहेंगे (हम सुरक्षित लिंक भेजेंगे), या" : "क्या आप चाहेंगे"} डिलीवरी का नया दिन (${v.options})?`,
    ta: (v) =>
      `பரவாயில்லை. ${v.prepaidAllowed ? "ஆன்லைனில் செலுத்த விரும்புகிறீர்களா (பாதுகாப்பான லிங்க் அனுப்புவோம்), அல்லது" : "விரும்புகிறீர்களா"} புதிய டெலிவரி நாள் (${v.options})?`,
  },
  prepaid_not_allowed: {
    en: (v) => `Sorry, online payment isn't available for this ${v.brand} order. We can re-deliver on a day that suits you: ${v.options}. Which day and time?`,
    hinglish: (v) =>
      `Maaf kijiye, is ${v.brand} order ke liye online payment available nahi hai. Hum aapke suvidha ke din dobara deliver kar sakte hain: ${v.options}. Kaunsa din aur time?`,
    hi: (v) => `माफ़ कीजिए, इस ${v.brand} ऑर्डर के लिए ऑनलाइन भुगतान उपलब्ध नहीं है। हम आपकी सुविधा के दिन दोबारा डिलीवर कर सकते हैं: ${v.options}। कौन सा दिन और समय?`,
    ta: (v) => `மன்னிக்கவும், இந்த ${v.brand} ஆர்டருக்கு ஆன்லைன் பேமெண்ட் இல்லை. உங்களுக்கு வசதியான நாளில் மீண்டும் டெலிவரி செய்யலாம்: ${v.options}. எந்த நாள், எந்த நேரம்?`,
  },
  ask_still_want: {
    en: (v) => `Do you still want this order? Reply with a day (${v.options}) and a time for a new delivery, or say if you don't want it.`,
    hinglish: (v) => `Kya aapko yeh order chahiye? Nayi delivery ke liye din (${v.options}) aur time batayein, ya bata dijiye agar nahi chahiye.`,
    hi: (v) => `क्या आपको यह ऑर्डर चाहिए? नई डिलीवरी के लिए दिन (${v.options}) और समय बताइए, या बता दीजिए अगर नहीं चाहिए।`,
    ta: (v) => `இந்த ஆர்டர் உங்களுக்கு வேண்டுமா? புதிய டெலிவரிக்கு நாள் (${v.options}) மற்றும் நேரத்தைச் சொல்லுங்கள், அல்லது வேண்டாம் என்றால் சொல்லுங்கள்.`,
  },
  what_to_change: {
    en: (v) => `No problem, let's fix it. ${v.question}`,
    hinglish: (v) => `Koi baat nahi, theek kar dete hain. ${v.question}`,
    hi: (v) => `कोई बात नहीं, ठीक कर देते हैं। ${v.question}`,
    ta: (v) => `பரவாயில்லை, சரி செய்வோம். ${v.question}`,
  },
  confirm_again: {
    en: () => `Please reply YES if that's correct, or tell me what to change.`,
    hinglish: () => `Agar sahi hai toh YES/Haan bhejein, ya bataiye kya badalna hai.`,
    hi: () => `अगर सही है तो "हाँ" भेजें, या बताइए क्या बदलना है।`,
    ta: () => `சரி என்றால் "ஆம்" என அனுப்புங்கள், அல்லது எதை மாற்ற வேண்டும் என்று சொல்லுங்கள்.`,
  },

  no_promise: {
    en: (v) => `I'm sorry, I'm not able to offer any discount or refund on this order. What I can do: ${v.options}. What would you like?`,
    hinglish: (v) => `Maaf kijiye, is order par main koi discount ya refund offer nahi kar sakta. Main yeh kar sakta hoon: ${v.options}. Aap kya chahenge?`,
    hi: (v) => `माफ़ कीजिए, इस ऑर्डर पर मैं कोई छूट या रिफंड नहीं दे सकता। मैं यह कर सकता हूँ: ${v.options}। आप क्या चाहेंगे?`,
    ta: (v) => `மன்னிக்கவும், இந்த ஆர்டருக்கு தள்ளுபடி அல்லது ரீஃபண்ட் எதுவும் வழங்க இயலாது. என்னால் செய்யக்கூடியது: ${v.options}. நீங்கள் எதை விரும்புகிறீர்கள்?`,
  },
  no_promise_options: {
    en: (v) =>
      `re-deliver on a day that suits you (${v.options})${v.prepaidAllowed ? ", switch to online payment" : ""}, or return the order if you don't want it`,
    hinglish: (v) => `aapke suvidha ke din dobara delivery (${v.options})${v.prepaidAllowed ? ", online payment" : ""}, ya agar nahi chahiye toh order wapas`,
    hi: (v) => `आपकी सुविधा के दिन दोबारा डिलीवरी (${v.options})${v.prepaidAllowed ? ", ऑनलाइन भुगतान" : ""}, या अगर नहीं चाहिए तो ऑर्डर वापस`,
    ta: (v) => `உங்களுக்கு வசதியான நாளில் மீண்டும் டெலிவரி (${v.options})${v.prepaidAllowed ? ", ஆன்லைன் பேமெண்ட்" : ""}, அல்லது வேண்டாம் என்றால் ஆர்டரைத் திருப்பி அனுப்புதல்`,
  },
  no_promise_short: {
    en: () => `I'm sorry, I'm not able to offer any discount or refund on this order.`,
    hinglish: () => `Maaf kijiye, is order par main koi discount ya refund offer nahi kar sakta.`,
    hi: () => `माफ़ कीजिए, इस ऑर्डर पर मैं कोई छूट या रिफंड नहीं दे सकता।`,
    ta: () => `மன்னிக்கவும், இந்த ஆர்டருக்கு தள்ளுபடி அல்லது ரீஃபண்ட் எதுவும் வழங்க இயலாது.`,
  },
  courier_contact: {
    en: (v) => `I can't share the courier's number here. If it's urgent, please call our support team on ${v.ops}. ${v.question}`,
    hinglish: (v) => `Main yahan courier ka number share nahi kar sakta. Zaroori ho toh hamari support team ko ${v.ops} par call karein. ${v.question}`,
    hi: (v) => `मैं यहाँ कूरियर का नंबर साझा नहीं कर सकता। ज़रूरी हो तो हमारी सपोर्ट टीम को ${v.ops} पर कॉल करें। ${v.question}`,
    ta: (v) => `கூரியரின் எண்ணை இங்கே பகிர இயலாது. அவசரம் என்றால் எங்கள் உதவிக் குழுவை ${v.ops} எண்ணில் அழையுங்கள். ${v.question}`,
  },
  order_info: {
    en: (v) => `This is your ${v.brand} order (${v.items}), ₹${v.amount} cash on delivery. ${v.question}`,
    hinglish: (v) => `Yeh aapka ${v.brand} order hai (${v.items}), ₹${v.amount} cash on delivery. ${v.question}`,
    hi: (v) => `यह आपका ${v.brand} ऑर्डर है (${v.items}), ₹${v.amount} कैश ऑन डिलीवरी। ${v.question}`,
    ta: (v) => `இது உங்கள் ${v.brand} ஆர்டர் (${v.items}), ₹${v.amount} கேஷ் ஆன் டெலிவரி. ${v.question}`,
  },
  redirect: {
    en: (v) => `I can only help with your ${v.brand} delivery here. ${v.question}`,
    hinglish: (v) => `Main yahan sirf aapki ${v.brand} delivery mein madad kar sakta hoon. ${v.question}`,
    hi: (v) => `मैं यहाँ सिर्फ़ आपकी ${v.brand} डिलीवरी में मदद कर सकता हूँ। ${v.question}`,
    ta: (v) => `இங்கே உங்கள் ${v.brand} டெலிவரிக்கு மட்டுமே உதவ முடியும். ${v.question}`,
  },
  unclear: {
    en: (v) => `Sorry, I didn't quite get that. ${v.question}`,
    hinglish: (v) => `Maaf kijiye, samajh nahi aaya. ${v.question}`,
    hi: (v) => `माफ़ कीजिए, मैं समझ नहीं पाया। ${v.question}`,
    ta: (v) => `மன்னிக்கவும், புரியவில்லை. ${v.question}`,
  },
  close_abuse: {
    en: (v) => `I'm sorry for the trouble. I'll stop here. If you need help with this delivery, our support team is available at ${v.ops}. Thank you.`,
    hinglish: (v) =>
      `Pareshani ke liye maafi chahte hain. Main yahin rukta hoon. Is delivery mein madad chahiye toh hamari support team se ${v.ops} par baat kar sakte hain. Dhanyavaad.`,
    hi: (v) => `असुविधा के लिए खेद है। मैं यहीं रुकता हूँ। इस डिलीवरी में मदद चाहिए तो हमारी सपोर्ट टीम से ${v.ops} पर बात कर सकते हैं। धन्यवाद।`,
    ta: (v) => `சிரமத்திற்கு வருந்துகிறோம். இத்துடன் நிறுத்துகிறேன். இந்த டெலிவரிக்கு உதவி தேவைப்பட்டால் எங்கள் உதவிக் குழுவை ${v.ops} என்ற எண்ணில் தொடர்பு கொள்ளலாம். நன்றி.`,
  },
  opted_out: {
    en: () => `You're unsubscribed. We won't send you any more messages about this order.`,
    hinglish: () => `Aapko unsubscribe kar diya gaya hai. Is order ke baare mein aapko ab koi message nahi aayega.`,
    hi: () => `आपको अनसब्सक्राइब कर दिया गया है। इस ऑर्डर के बारे में अब आपको कोई संदेश नहीं भेजा जाएगा।`,
    ta: () => `நீங்கள் விலகிவிட்டீர்கள். இந்த ஆர்டர் பற்றி இனி உங்களுக்கு எந்தச் செய்தியும் அனுப்ப மாட்டோம்.`,
  },
  handoff_human: {
    en: (v) => `Sure, I've asked our delivery support team to take over this chat. They'll reply here shortly. You can also call ${v.ops}.`,
    hinglish: (v) =>
      `Zaroor, maine hamari delivery support team ko yeh chat dekhne ko bol diya hai. Woh jaldi yahin reply karenge. Aap ${v.ops} par call bhi kar sakte hain.`,
    hi: (v) => `ज़रूर, मैंने हमारी डिलीवरी सपोर्ट टीम को यह चैट सौंप दी है। वे जल्द ही यहीं जवाब देंगे। आप ${v.ops} पर कॉल भी कर सकते हैं।`,
    ta: (v) => `நிச்சயமாக, எங்கள் டெலிவரி உதவிக் குழுவிடம் இந்த உரையாடலை ஒப்படைத்துள்ளேன். விரைவில் இங்கே பதிலளிப்பார்கள். ${v.ops} என்ற எண்ணையும் அழைக்கலாம்.`,
  },
  change_after_done: {
    en: (v) => `Your request is already booked. To change it, our delivery support team will help you here shortly, or call ${v.ops}.`,
    hinglish: (v) => `Aapki request pehle hi book ho chuki hai. Badlav ke liye hamari support team jaldi yahin madad karegi, ya ${v.ops} par call karein.`,
    hi: (v) => `आपका अनुरोध पहले ही बुक हो चुका है। बदलाव के लिए हमारी सपोर्ट टीम जल्द ही यहीं मदद करेगी, या ${v.ops} पर कॉल करें।`,
    ta: (v) => `உங்கள் கோரிக்கை ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது. மாற்ற, எங்கள் உதவிக் குழு விரைவில் இங்கே உதவும், அல்லது ${v.ops} அழைக்கவும்.`,
  },
  already_done: {
    en: (v) => `This is already taken care of. If you need anything else for this delivery, call ${v.ops}.`,
    hinglish: (v) => `Yeh ho chuka hai. Is delivery ke liye aur kuch chahiye toh ${v.ops} par call karein.`,
    hi: (v) => `यह हो चुका है। इस डिलीवरी के लिए और कुछ चाहिए तो ${v.ops} पर कॉल करें।`,
    ta: (v) => `இது ஏற்கனவே முடிந்துவிட்டது. இந்த டெலிவரிக்கு வேறு ஏதாவது தேவைப்பட்டால் ${v.ops} அழைக்கவும்.`,
  },
  thanks_reply: {
    en: () => `You're welcome! 😊`,
    hinglish: () => `Aapka swagat hai! 😊`,
    hi: () => `आपका स्वागत है! 😊`,
    ta: () => `மகிழ்ச்சி! 😊`,
  },

  done_reattempt: {
    en: (v) => `Done ✅ Your delivery is rescheduled for ${v.date}, ${v.slot}. Please keep ₹${v.amount} cash ready. Thank you!`,
    hinglish: (v) => `Ho gaya ✅ Aapki delivery ${v.date} ko ${v.slot} mein reschedule ho gayi hai. Kripya ₹${v.amount} cash tayyar rakhein. Dhanyavaad!`,
    hi: (v) => `हो गया ✅ आपकी डिलीवरी ${v.date} को ${v.slot} में तय हो गई है। कृपया ₹${v.amount} नकद तैयार रखें। धन्यवाद!`,
    ta: (v) => `முடிந்தது ✅ உங்கள் டெலிவரி ${v.date} ${v.slot} நேரத்திற்கு மாற்றியமைக்கப்பட்டது. ₹${v.amount} பணத்தைத் தயாராக வைத்திருங்கள். நன்றி!`,
  },
  done_address: {
    en: (v) =>
      `Done ✅ Your address is updated to ${v.line1}${v.landmark === "-" ? "" : `, near ${v.landmark}`}, ${v.city} – ${v.pincode}. The courier will use it on the next attempt. Thank you!`,
    hinglish: (v) =>
      `Ho gaya ✅ Aapka address update ho gaya: ${v.line1}${v.landmark === "-" ? "" : `, ${v.landmark} ke paas`}, ${v.city} – ${v.pincode}. Agli delivery isi address par hogi. Dhanyavaad!`,
    hi: (v) =>
      `हो गया ✅ आपका पता अपडेट हो गया: ${v.line1}${v.landmark === "-" ? "" : `, ${v.landmark} के पास`}, ${v.city} – ${v.pincode}। अगली डिलीवरी इसी पते पर होगी। धन्यवाद!`,
    ta: (v) =>
      `முடிந்தது ✅ உங்கள் முகவரி புதுப்பிக்கப்பட்டது: ${v.line1}${v.landmark === "-" ? "" : `, ${v.landmark} அருகில்`}, ${v.city} – ${v.pincode}. அடுத்த டெலிவரி இந்த முகவரிக்கே வரும். நன்றி!`,
  },
  done_prepaid: {
    en: () =>
      `Done ✅ Your order is switched to online payment. You'll receive a secure payment link from Dellivery shortly. Once it's paid, the courier will deliver without collecting cash. Thank you!`,
    hinglish: () =>
      `Ho gaya ✅ Aapka order online payment par switch ho gaya hai. Dellivery se jaldi hi secure payment link aayega. Payment ke baad courier bina cash liye deliver karega. Dhanyavaad!`,
    hi: () => `हो गया ✅ आपका ऑर्डर ऑनलाइन भुगतान पर बदल दिया गया है। Dellivery से जल्द ही सुरक्षित पेमेंट लिंक आएगा। भुगतान के बाद कूरियर बिना नकद लिए डिलीवर करेगा। धन्यवाद!`,
    ta: () =>
      `முடிந்தது ✅ உங்கள் ஆர்டர் ஆன்லைன் பேமெண்டுக்கு மாற்றப்பட்டது. Dellivery-யிடமிருந்து விரைவில் பாதுகாப்பான பேமெண்ட் லிங்க் வரும். செலுத்திய பின் கூரியர் பணம் வாங்காமல் டெலிவரி செய்வார். நன்றி!`,
  },
  done_rto: {
    en: (v) => `Done. We've cancelled the delivery and the order will be returned to ${v.brand}. Thank you for letting us know.`,
    hinglish: (v) => `Ho gaya. Delivery cancel kar di gayi hai aur order ${v.brand} ko wapas bhej diya jayega. Batane ke liye dhanyavaad.`,
    hi: (v) => `हो गया। डिलीवरी रद्द कर दी गई है और ऑर्डर ${v.brand} को वापस भेज दिया जाएगा। बताने के लिए धन्यवाद।`,
    ta: (v) => `முடிந்தது. டெலிவரி ரத்து செய்யப்பட்டது, ஆர்டர் ${v.brand}-க்கு திருப்பி அனுப்பப்படும். தெரிவித்ததற்கு நன்றி.`,
  },
  writeback_delayed: {
    en: () => `Thanks! I've noted this and our system is confirming it now. You'll get a confirmation here shortly.`,
    hinglish: () => `Shukriya! Maine note kar liya hai, system abhi confirm kar raha hai. Jaldi hi yahin confirmation milega.`,
    hi: () => `धन्यवाद! मैंने नोट कर लिया है, सिस्टम अभी पुष्टि कर रहा है। जल्द ही यहीं पुष्टि मिलेगी।`,
    ta: () => `நன்றி! இதைக் குறித்துக்கொண்டேன், எங்கள் அமைப்பு இப்போது உறுதிப்படுத்துகிறது. விரைவில் இங்கே உறுதிப்படுத்தல் கிடைக்கும்.`,
  },
  writeback_failed: {
    en: (v) => `Thanks! Our delivery support team will confirm this with you here shortly. You can also call ${v.ops}.`,
    hinglish: (v) => `Shukriya! Hamari delivery support team jaldi hi yahin confirm karegi. Aap ${v.ops} par call bhi kar sakte hain.`,
    hi: (v) => `धन्यवाद! हमारी डिलीवरी सपोर्ट टीम जल्द ही यहीं पुष्टि करेगी। आप ${v.ops} पर कॉल भी कर सकते हैं।`,
    ta: (v) => `நன்றி! எங்கள் டெலிவரி உதவிக் குழு விரைவில் இங்கே உறுதிப்படுத்தும். ${v.ops} என்ற எண்ணையும் அழைக்கலாம்.`,
  },
  reminder: {
    en: (v) => `${greet("en", v.first)} A quick reminder about your ${v.brand} order (${v.items}). ${v.question}\n\n${STOP_FOOTER.en}`,
    hinglish: (v) => `${greet("hinglish", v.first)} Aapke ${v.brand} order (${v.items}) ke baare mein ek reminder. ${v.question}\n\n${STOP_FOOTER.hinglish}`,
    hi: (v) => `${greet("hi", v.first)} आपके ${v.brand} ऑर्डर (${v.items}) के बारे में एक रिमाइंडर। ${v.question}\n\n${STOP_FOOTER.hi}`,
    ta: (v) => `${greet("ta", v.first)} உங்கள் ${v.brand} ஆர்டர் (${v.items}) பற்றி ஒரு நினைவூட்டல். ${v.question}\n\n${STOP_FOOTER.ta}`,
  },
} satisfies Record<string, Table>;

export type TemplateKey = keyof typeof T;

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\uFE0F?/gu;

export function render(key: TemplateKey, lang: Lang, vars: TemplateVars, tone: Tone = "friendly"): string {
  const full: Required<TemplateVars> = {
    first: "",
    brand: "",
    items: "",
    amount: "",
    date: "",
    slot: "",
    line1: "",
    landmark: "-",
    city: "",
    pincode: "",
    ops: "",
    options: "",
    question: "",
    remark: "",
    reason: "",
    prepaidAllowed: true,
    ...Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== undefined)),
  } as Required<TemplateVars>;
  let text = T[key][lang](full);
  if (tone === "formal") text = text.replace(EMOJI, "").replace(/ {2,}/g, " ").replace(/ +\n/g, "\n").trim();
  return text;
}

export const TEMPLATE_KEYS = Object.keys(T) as TemplateKey[];
