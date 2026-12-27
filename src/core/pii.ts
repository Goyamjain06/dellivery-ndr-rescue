import { createHash } from "node:crypto";

/**
 * PII masking. Legal requirement from the brief: no customer phone numbers or addresses
 * in third-party AI logs. Everything that leaves the process (LLM prompts, logs) goes
 * through these helpers. Masking is deliberately aggressive: a false positive costs a
 * little LLM accuracy, a false negative is a compliance incident.
 */

export interface PiiContext {
  name?: string | null;
  phone?: string | null;
  addressLine?: string | null;
  city?: string | null;
}

const PHONE = /(?:\+?91[\s-]?)?(?<!\d)[6-9]\d{4}[\s-]?\d{5}(?!\d)/g;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const UPI = /\b[\w.-]{2,}@[a-z]{2,}\b/gi;
const PINCODE = /(?<!\d)\d{6}(?!\d)/g;
const LONG_NUM = /(?<!\d)\d{5,}(?!\d)/g;
const HOUSE_NO = /\b(?:flat|house|h\.?\s?no|plot|door|block|apt|apartment|room|shop|ghar|makaan|मकान|फ्लैट|வீடு)\b\.?\s*(?:no\.?|number|#)?\s*[\w/-]*\d[\w/-]*/gi;
const ALNUM_UNIT = /\b[A-Z]{1,3}-\d{1,4}\b/g;
/** Address-like segments: "Sector 21", "2nd Cross", "Lane 4", "Shivaji Colony", "Green Park Extension". */
const ADDRESS_WORDS =
  /(?:\b[\w-]+\s+)?\b(?:sector|lane|cross|road|street|nagar|colony|extension|enclave|layout|apartments?|society|phase|block|marg|gali|mohalla|chowk|vihar|puram|palayam|salai|stage)\b(?:\s+[\w-]+)?/gi;

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Mask free text from a customer before it is sent to an LLM or written to a log. */
export function maskText(text: string, ctx: PiiContext = {}): string {
  let out = text;
  if (ctx.addressLine && ctx.addressLine.trim().length > 3) {
    out = out.replace(new RegExp(escapeRe(ctx.addressLine.trim()), "gi"), "<ADDRESS>");
  }
  if (ctx.name) {
    for (const part of ctx.name.split(/\s+/).filter((p) => p.length > 2)) {
      out = out.replace(new RegExp(`\\b${escapeRe(part)}\\b`, "gi"), "<NAME>");
    }
  }
  out = out
    .replace(EMAIL, "<EMAIL>")
    .replace(UPI, "<UPI_ID>")
    .replace(PHONE, "<PHONE>")
    .replace(PINCODE, "<PINCODE>")
    .replace(LONG_NUM, "<NUM>")
    .replace(HOUSE_NO, "<HOUSE_NO>")
    .replace(ALNUM_UNIT, "<HOUSE_NO>")
    .replace(ADDRESS_WORDS, " <ADDRESS_PART> ");
  return out.replace(/\s{2,}/g, " ").trim();
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return "";
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 4 ? `xxxxxx${digits.slice(-4)}` : "xxxx";
}

export function maskName(name: string | null | undefined): string {
  if (!name) return "";
  return name
    .split(/\s+/)
    .map((p) => (p ? `${p[0]}${"*".repeat(Math.max(0, p.length - 1))}` : p))
    .join(" ");
}

const SENSITIVE_KEYS = new Set([
  "phone",
  "customer_phone",
  "name",
  "customer_name",
  "line1",
  "landmark",
  "address",
  "text",
  "body",
  "authorization",
  "tms_api_key",
  "api_key",
  "apikey",
  "llm_api_key",
]);

/** Operational fields that never carry PII; logged verbatim so logs stay useful. */
const SAFE_KEYS = new Set([
  "level",
  "time",
  "service",
  "msg",
  "method",
  "path",
  "url",
  "status",
  "statuscode",
  "awb",
  "ndr_id",
  "conversationid",
  "conversation_id",
  "action",
  "failure",
  "reason",
  "code",
  "attempt",
  "attempts",
  "mode",
  "source",
  "signal",
  "port",
  "db",
  "tms",
  "intents",
  "tags",
  "seen",
  "inserted",
  "contacted",
  "pagesread",
  "firstpass",
  "lastpoll",
  "err",
  "stack",
]);

/** Deep-redact an object for logging. Keys known to hold PII or secrets are masked. */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return maskText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactForLog(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (SAFE_KEYS.has(key) && (typeof v !== "object" || v === null || Array.isArray(v))) {
      out[k] = v;
    } else if (SENSITIVE_KEYS.has(key)) {
      if (key.includes("key") || key === "authorization") out[k] = "[secret]";
      else if (key.includes("phone")) out[k] = maskPhone(String(v));
      else if (typeof v === "string") out[k] = `[redacted:${v.length}]`;
      else out[k] = "[redacted]";
    } else {
      out[k] = redactForLog(v, depth + 1);
    }
  }
  return out;
}

/** Stable, non-reversible id for a phone number (opt-out list, metrics) without storing it in logs. */
export function phoneFingerprint(phone: string): string {
  return createHash("sha256")
    .update(`dlv-optout:${phone.replace(/\D/g, "").slice(-10)}`)
    .digest("hex")
    .slice(0, 32);
}
