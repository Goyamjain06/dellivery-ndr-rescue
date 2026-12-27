import type { ConvSummary, Outcome } from "./api";

export const REASONS: Record<string, string> = {
  CUSTOMER_NOT_REACHABLE: "Not reachable",
  ADDRESS_ISSUE: "Address issue",
  FUTURE_DELIVERY_REQUESTED: "Asked to come later",
  CUSTOMER_REFUSED: "Refused at door",
  COD_NOT_READY: "Cash not ready",
};

export const LANGUAGES: Record<string, string> = { en: "English", hi: "हिन्दी", hinglish: "Hinglish", ta: "தமிழ்" };
export const LANGUAGE_NAMES: Record<string, string> = { en: "English", hi: "Hindi", hinglish: "Hinglish", ta: "Tamil" };

export const OPS_REASONS: Record<string, string> = {
  no_reply: "No reply after reminder",
  human_requested: "Asked for a person",
  writeback_failed: "TMS update failed",
  change_requested: "Wants to change a booking",
  stuck: "Bot couldn't understand",
  takeover: "Taken over",
};

const RESCUE = new Set(["reattempt", "address_update", "prepaid"]);

export type Tone = "rescued" | "returned" | "attention" | "active" | "quiet";

export function statusOf(c: Pick<ConvSummary, "status" | "outcome" | "mode" | "ops_reason">): { label: string; tone: Tone } {
  if (c.mode === "human" && c.status !== "resolved" && c.status !== "opted_out") return { label: "With an agent", tone: "attention" };
  switch (c.status) {
    case "awaiting_reply":
      return { label: "Waiting for customer", tone: "active" };
    case "collecting":
      return { label: "In conversation", tone: "active" };
    case "awaiting_confirmation":
      return { label: "Confirming details", tone: "active" };
    case "writing":
      return { label: "Updating TMS", tone: "active" };
    case "resolved":
      return c.outcome && RESCUE.has(c.outcome.action) ? { label: "Rescued", tone: "rescued" } : { label: "Return confirmed", tone: "returned" };
    case "closed":
      return { label: "Closed politely", tone: "quiet" };
    case "opted_out":
      return { label: "Opted out", tone: "quiet" };
    case "needs_ops":
      return { label: "Needs a person", tone: "attention" };
    default:
      return { label: c.status, tone: "quiet" };
  }
}

export function describeOutcome(o: Outcome | null | undefined): string {
  if (!o) return "";
  switch (o.action) {
    case "reattempt":
      return `Re-delivery ${formatDay(o.date!)}, ${o.slot}`;
    case "address_update":
      return `Address updated, ${o.pincode}`;
    case "prepaid":
      return "Switched to online payment";
    case "rto":
      return "Return to seller";
    case "opt_out":
      return "Opted out";
  }
}

export function formatDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
}

export function minutes(n: number | null | undefined): string {
  if (n == null) return "–";
  if (n < 1) return "< 1 min";
  if (n < 90) return `${Math.round(n)} min`;
  return `${(n / 60).toFixed(1)} h`;
}

export const rupees = (n: number | null | undefined) => (n == null ? "–" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);

/** Next bookable re-attempt dates in IST (today + 3, no Sundays). */
export function bookableDates(now = new Date()): string[] {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const out: string[] = [];
  for (let i = 0; i <= 3; i++) {
    const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + i));
    if (d.getUTCDay() !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const TIMELINE_TEXT: Record<string, (d: Record<string, any>) => string> = {
  NDR_RECEIVED: (d) => `Delivery failed: ${REASONS[d.reason_code] ?? d.reason_code} (attempt ${d.attempt_no ?? "?"})`,
  CUSTOMER_CONTACTED: (d) => `First message sent in ${LANGUAGE_NAMES[d.lang] ?? d.lang}`,
  CONTACT_SUPPRESSED: () => "Not contacted: customer had opted out",
  CUSTOMER_REPLIED: () => "Customer replied",
  AGENT_TURN: (d) =>
    `Bot read: ${(d.intents ?? []).join(", ") || "nothing actionable"}${d.date ? ` · ${formatDay(d.date)}` : ""}${d.slot ? ` ${d.slot}` : ""}${d.pincode_status ? ` · pincode ${d.pincode_status.replace("_", " ")}` : ""}`,
  LLM_CLASSIFIED: (d) => `Asked the language model (masked): ${d.ok ? (d.intents ?? []).join(", ") : "no answer"}`,
  LLM_RATE_LIMITED: (d) => `Language model busy (${d.status}): ${d.recovered ? "answered on the retry" : "no answer, so the bot carried on without it"}`,
  TMS_WRITE_ATTEMPT: (d) => `TMS update sent: ${d.action} (try ${d.attempt})`,
  TMS_WRITE_OK: (d) => `TMS updated: ${d.action}${d.verified_by_readback ? " (confirmed by reading it back)" : ""}`,
  TMS_WRITE_REJECTED: (d) => `TMS rejected ${d.action}: ${d.code}`,
  TMS_WRITE_RETRY_SCHEDULED: (d) => `TMS didn't answer; retrying ${d.action} with the same key`,
  TMS_WRITE_FAILED: (d) => `TMS update gave up: ${d.action}`,
  TMS_WRITE_BLOCKED: (d) => `Update blocked: ${d.reason}`,
  REMINDER_SENT: () => "Reminder sent",
  HANDED_TO_OPS: (d) => `Handed to the desk: ${OPS_REASONS[d.reason] ?? d.reason}`,
  HUMAN_TAKEOVER: (d) => `${d.agent} took over`,
  RETURNED_TO_BOT: (d) => `${d.agent} handed back to the bot`,
  AGENT_MESSAGE: (d) => `${d.agent} replied`,
  AGENT_ACTION: (d) => `${d.agent} recorded ${d.action}`,
  AWAITING_AGENT: () => "Customer wrote while an agent owns the chat",
  OPTED_OUT: () => "Customer opted out (STOP)",
  MESSAGE_IGNORED: () => "Message after opt-out: not answered",
};

export function timelineText(type: string, detail: Record<string, any> | null): string {
  const f = TIMELINE_TEXT[type];
  return f ? f(detail ?? {}) : type.replace(/_/g, " ").toLowerCase();
}

export function timelineTone(type: string): Tone {
  if (type === "TMS_WRITE_OK") return "rescued";
  if (/REJECTED|FAILED|BLOCKED|HANDED_TO_OPS|OPTED_OUT/.test(type)) return "attention";
  if (/TMS_|REMINDER/.test(type)) return "active";
  return "quiet";
}
