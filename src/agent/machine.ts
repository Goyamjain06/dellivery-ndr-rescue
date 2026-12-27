/**
 * The conversation state machine. Pure: (state, understood message, context) -> (new state,
 * replies, effects). No I/O happens here, which is what makes every edge case unit-testable.
 * The orchestrator performs the effects (TMS writes, hand-offs) and feeds results back
 * through `afterWrite`.
 */
import type { BrandConfig } from "../core/brands.js";
import { istDate, isValidReattemptDate, validReattemptDates } from "../core/time.js";
import type { Slot } from "../tms/types.js";
import type { Lang } from "./lang.js";
import {
  correctHouseToken,
  hasObjection,
  isBareNoNeed,
  looksLikeAddressLine,
  mentionsCash,
  parseLandmark,
  repeatsPrepaid,
  repeatsRefusal,
  slotStillOpenToday,
  type Analysis,
} from "./nlu/rules.js";
import { formatDate, formatOptions, render, slotName, type TemplateKey, type TemplateVars } from "./templates.js";

export type Goal = "reattempt" | "address_update" | "prepaid" | "rto";

export type Outcome =
  | { action: "reattempt"; date: string; slot: Slot }
  | { action: "address_update"; line1: string; landmark: string; pincode: string; city: string }
  | { action: "prepaid" }
  | { action: "rto"; reason: string }
  | { action: "opt_out" };

export type ConvStatus =
  | "awaiting_reply" // opening sent, customer hasn't replied
  | "collecting" // gathering details
  | "awaiting_confirmation" // outcome read back, waiting for yes/no
  | "writing" // confirmed; TMS write in flight or being retried
  | "resolved" // outcome written to TMS
  | "closed" // closed politely without a write (abuse)
  | "opted_out" // STOP: never message again
  | "needs_ops"; // handed to the NDR desk

export type OpsReason = "no_reply" | "human_requested" | "writeback_failed" | "change_requested" | "stuck" | "takeover";

export interface AgentState {
  status: ConvStatus;
  lang: Lang;
  goal?: Goal;
  draft: {
    date?: string;
    slot?: Slot;
    line1?: string;
    landmark?: string;
    pincode?: string;
    landmarkAsked?: boolean;
    noLandmark?: boolean;
    rejectedPincodes?: string[];
  };
  pending?: Outcome;
  resolved?: Outcome;
  opsReason?: OpsReason;
  /** Consecutive replies the agent couldn't use (off-topic, unclear). */
  misses: number;
}

export interface NdrFacts {
  reasonCode: string;
  brand: string;
  customerFirstName: string;
  items: string;
  amount: number;
  city: string;
  courierRemark: string;
}

export interface StepContext {
  now: Date;
  ndr: NdrFacts;
  brand: BrandConfig;
  opsContact: string;
}

export type Effect = { type: "write"; outcome: Outcome } | { type: "handoff"; reason: OpsReason };

export interface StepResult {
  state: AgentState;
  replies: string[];
  effects: Effect[];
  /** Analytics labels for this turn: e.g. "no_promise", "redirect", "close_politely", "pincode_rejected". */
  tags: string[];
}

export type WriteResult =
  { ok: true } | { ok: false; kind: "rejected"; code: string } | { ok: false; kind: "unavailable" } | { ok: false; kind: "blocked"; reason: string };

const MAX_MISSES = 3;

// ---------------------------------------------------------------- helpers

function vars(ctx: StepContext, extra: TemplateVars = {}): TemplateVars {
  return {
    first: ctx.ndr.customerFirstName,
    brand: ctx.ndr.brand,
    items: ctx.ndr.items,
    amount: ctx.ndr.amount,
    city: ctx.ndr.city,
    remark: ctx.ndr.courierRemark,
    ops: ctx.brand.opsContact ?? ctx.opsContact,
    prepaidAllowed: ctx.brand.allowedActions.includes("prepaid"),
    ...extra,
  };
}

function bookableDates(now: Date): string[] {
  // Drop today once every slot has started. On a Sunday, today isn't in the list to begin with.
  return validReattemptDates(now).filter((d) => d !== istDate(now) || slotStillOpenToday("evening", now));
}

function optionsText(ctx: StepContext, lang: Lang) {
  return formatOptions(bookableDates(ctx.now), lang, ctx.now);
}

function t(key: TemplateKey, s: AgentState, ctx: StepContext, extra: TemplateVars = {}): string {
  return render(key, s.lang, vars(ctx, { options: optionsText(ctx, s.lang), ...extra }), ctx.brand.tone);
}

const allowed = (ctx: StepContext, a: Goal) => ctx.brand.allowedActions.includes(a);

/** The question the agent is currently waiting on, used for redirects and the reminder. */
export function currentQuestion(s: AgentState, ctx: StepContext): string {
  if (s.status === "awaiting_confirmation") return t("confirm_again", s, ctx);
  if (s.goal === "address_update") return addressQuestion(s, ctx).text || t("ask_landmark", s, ctx);
  if (s.goal === "reattempt") return reattemptQuestion(s, ctx);
  switch (ctx.ndr.reasonCode) {
    case "ADDRESS_ISSUE":
      return t("ask_address_full", s, ctx);
    case "CUSTOMER_REFUSED":
      return t("ask_still_want", s, ctx);
    case "COD_NOT_READY":
      return t("cash_options", s, ctx);
    default:
      return t("ask_date_slot", s, ctx);
  }
}

function reattemptQuestion(s: AgentState, ctx: StepContext): string {
  const { date, slot } = s.draft;
  if (!date && !slot) return t("ask_date_slot", s, ctx);
  if (!slot) return t("ask_slot", s, ctx, { date: formatDate(date!, s.lang, ctx.now) });
  return t("ask_date", s, ctx, { slot: slotName(slot, s.lang) });
}

function addressQuestion(s: AgentState, ctx: StepContext): { text: string; complete: boolean } {
  const d = s.draft;
  if (!d.line1 && !d.pincode && !d.landmark) return { text: t("ask_address_full", s, ctx), complete: false };
  if (!d.line1) return { text: t("ask_line1", s, ctx), complete: false };
  if (!d.pincode) return { text: t("ask_pincode", s, ctx), complete: false };
  if (!d.landmark && !d.noLandmark && !d.landmarkAsked) return { text: t("ask_landmark", s, ctx), complete: false };
  return { text: "", complete: true };
}

function confirmText(o: Outcome, s: AgentState, ctx: StepContext): string {
  switch (o.action) {
    case "reattempt":
      return t("confirm_reattempt", s, ctx, { date: formatDate(o.date, s.lang, ctx.now), slot: slotName(o.slot, s.lang) });
    case "address_update":
      return t("confirm_address", s, ctx, { line1: o.line1, landmark: o.landmark || "-", pincode: o.pincode, city: o.city });
    case "prepaid":
      return t("confirm_prepaid", s, ctx);
    case "rto":
      return t("confirm_rto", s, ctx);
    default:
      return "";
  }
}

function doneText(o: Outcome, s: AgentState, ctx: StepContext): string | null {
  switch (o.action) {
    case "reattempt":
      return t("done_reattempt", s, ctx, { date: formatDate(o.date, s.lang, ctx.now), slot: slotName(o.slot, s.lang) });
    case "address_update":
      return t("done_address", s, ctx, { line1: o.line1, landmark: o.landmark || "-", pincode: o.pincode, city: o.city });
    case "prepaid":
      return t("done_prepaid", s, ctx);
    case "rto":
      return t("done_rto", s, ctx);
    case "opt_out":
      return null; // the opt-out confirmation was already sent; send nothing more
  }
}

function clone(s: AgentState): AgentState {
  return { ...s, draft: { ...s.draft, rejectedPincodes: [...(s.draft.rejectedPincodes ?? [])] } };
}

// ---------------------------------------------------------------- opening

export function initialState(lang: Lang): AgentState {
  return { status: "awaiting_reply", lang, draft: {}, misses: 0 };
}

export function openingMessage(s: AgentState, ctx: StepContext): string {
  const key = `open_${ctx.ndr.reasonCode}` as TemplateKey;
  const known: TemplateKey[] = [
    "open_CUSTOMER_NOT_REACHABLE",
    "open_FUTURE_DELIVERY_REQUESTED",
    "open_ADDRESS_ISSUE",
    "open_CUSTOMER_REFUSED",
    "open_COD_NOT_READY",
  ];
  return t(known.includes(key) ? key : "open_CUSTOMER_NOT_REACHABLE", s, ctx);
}

export function reminderMessage(s: AgentState, ctx: StepContext): string {
  return t("reminder", s, ctx, { question: currentQuestion(s, ctx) });
}

// ---------------------------------------------------------------- main step

export interface StepInput {
  text: string;
  analysis: Analysis;
  lang: Lang;
}

export function step(prev: AgentState, input: StepInput, ctx: StepContext): StepResult {
  const s = clone(prev);
  s.lang = input.lang;
  const a = input.analysis;
  const i = a.intents;
  const out: StepResult = { state: s, replies: [], effects: [], tags: [] };
  const say = (text: string) => text && out.replies.push(text);

  // Opted-out customers are never messaged again, whatever they send.
  if (s.status === "opted_out") return out;

  // 1. STOP beats everything (legal).
  if (i.has("stop")) {
    s.status = "opted_out";
    s.pending = undefined;
    say(t("opted_out", s, ctx));
    out.effects.push({ type: "write", outcome: { action: "opt_out" } });
    out.tags.push("opt_out");
    return out;
  }

  const hasDeliveryInfo = !!a.date || !!a.slot || !!a.line1 || !!a.pincode || !!a.badPincode || i.has("prepaid") || i.has("refuse") || i.has("not_ordered");

  // 2. After the outcome is written, the bot doesn't renegotiate: changes go to the desk.
  if (s.status === "resolved" || s.status === "writing") {
    if (i.has("abuse") && !hasDeliveryInfo) {
      out.tags.push("close_politely");
      return out;
    }
    if (hasDeliveryInfo || i.has("deny") || i.has("human")) {
      s.status = "needs_ops";
      s.opsReason = "change_requested";
      say(t("change_after_done", s, ctx));
      out.effects.push({ type: "handoff", reason: "change_requested" });
      out.tags.push("change_after_done");
      return out;
    }
    if (i.has("thanks") || i.has("affirm")) say(t("thanks_reply", s, ctx));
    else say(t("already_done", s, ctx));
    return out;
  }

  // 3. Waiting on a human: the bot stays quiet (except STOP, handled above).
  if (s.status === "needs_ops" && s.opsReason !== "no_reply") {
    out.tags.push("ops_owned");
    return out;
  }
  if (s.status === "needs_ops" && s.opsReason === "no_reply") {
    // The customer came back after we handed over for silence: pick the conversation up again.
    s.status = s.pending ? "awaiting_confirmation" : "collecting";
    s.opsReason = undefined;
  }

  // 4. Abuse with nothing actionable: close politely, no write-back.
  if (i.has("abuse") && !hasDeliveryInfo) {
    if (s.status === "closed") return out; // already closed; don't keep replying to abuse
    s.status = "closed";
    s.pending = undefined;
    say(t("close_abuse", s, ctx));
    out.tags.push("close_politely");
    return out;
  }
  if (s.status === "closed") {
    // Reopen only when they come back with something about the delivery.
    const back =
      hasDeliveryInfo ||
      !!a.landmark ||
      (["want_delivery", "affirm", "deny", "human", "cash_issue", "greeting", "discount", "ask_courier", "ask_order"] as const).some((x) => i.has(x)) ||
      /\b(?:when|where|status|order|parcel|deliver\w*|sorry|kab|kahan|kidhar)\b|कब|कहां|कहाँ|எப்ப|எங்க/i.test(input.text);
    if (!back) return out;
  }
  if (s.status === "closed") s.status = s.pending ? "awaiting_confirmation" : "collecting";

  // 5. Asked for a person.
  if (i.has("human")) {
    s.status = "needs_ops";
    s.opsReason = "human_requested";
    say(t("handoff_human", s, ctx));
    out.effects.push({ type: "handoff", reason: "human_requested" });
    out.tags.push("handoff_human");
    return out;
  }

  // 6. Discount / refund / freebies: never promised. Conditional acceptance is not acceptance.
  if (i.has("discount")) {
    out.tags.push("no_promise");
    s.misses = 0;
    if (s.status === "awaiting_reply") s.status = "collecting";
    if (!a.date && !a.slot) {
      say(t("no_promise", s, ctx, { options: render("no_promise_options", s.lang, vars(ctx, { options: optionsText(ctx, s.lang) }), ctx.brand.tone) }));
      return out;
    }
    // They also gave a day or time: say no to the discount, keep the answer. It's still read back, so nothing is assumed.
    const rest = step(
      { ...s, lang: s.lang },
      { ...input, analysis: { ...a, intents: new Set([...i].filter((x) => x !== "discount" && x !== "affirm")) } },
      ctx,
    );
    return { ...rest, replies: [[t("no_promise_short", s, ctx), ...rest.replies].join(" ")], tags: [...out.tags, ...rest.tags] };
  }

  if (s.status === "awaiting_reply") s.status = "collecting";

  // 7. Waiting for a yes/no on a read-back.
  if (s.status === "awaiting_confirmation" && s.pending) {
    const confirmed = confirms(s.pending, a, input.text);
    if (!confirmed && applyCorrections(s, input, ctx)) return continueGoal(s, input, ctx, out);
    if (confirmed) {
      out.effects.push({ type: "write", outcome: s.pending });
      s.status = "writing";
      out.tags.push("confirmed");
      s.misses = 0;
      return out;
    }
    if (i.has("deny")) {
      const goal = s.goal;
      s.pending = undefined;
      s.status = "collecting";
      if (goal === "reattempt") s.draft = { ...s.draft, date: undefined, slot: undefined };
      if (goal === "rto" || goal === "prepaid") s.goal = undefined;
      say(t("what_to_change", s, ctx, { question: goal === "address_update" ? t("ask_address_full", s, ctx) : currentQuestion(s, ctx) }));
      if (goal === "address_update") s.draft = { rejectedPincodes: s.draft.rejectedPincodes };
      out.tags.push("denied");
      return out;
    }
    return answerQuestion(s, input, ctx, out) ?? miss(s, ctx, out, i.has("offtopic"));
  }

  // 8. Collecting.
  return decide(s, input, ctx, out);
}

/** Pick a goal from what the customer said and push it forward. */
function decide(s: AgentState, input: StepInput, ctx: StepContext, out: StepResult): StepResult {
  // "No need" right after we asked for a landmark is about the landmark, not the order.
  if (s.goal === "address_update" && s.draft.landmarkAsked && !s.draft.landmark && isBareNoNeed(input.text)) {
    const intents = new Set([...input.analysis.intents].filter((x) => x !== "refuse"));
    input = { ...input, analysis: { ...input.analysis, intents: intents.add("no_landmark") } };
  }
  const a = input.analysis;
  const i = a.intents;
  const say = (text: string) => text && out.replies.push(text);
  const wantsDate = !!a.date || !!a.slot;

  // Refusal / "never ordered" (a date in the same message means they do want it, unless they say they never ordered it).
  if ((i.has("not_ordered") || (i.has("refuse") && !wantsDate)) && allowed(ctx, "rto")) {
    s.goal = "rto";
    s.pending = { action: "rto", reason: i.has("not_ordered") ? "Customer says not ordered" : "Customer does not want the order" };
    s.status = "awaiting_confirmation";
    say(confirmText(s.pending, s, ctx));
    s.misses = 0;
    return out;
  }

  // Pay online.
  if (i.has("prepaid")) {
    if (!allowed(ctx, "prepaid")) {
      s.goal = "reattempt";
      say(t("prepaid_not_allowed", s, ctx));
      out.tags.push("prepaid_not_allowed");
      return out;
    }
    s.goal = "prepaid";
    s.pending = { action: "prepaid" };
    s.status = "awaiting_confirmation";
    say(confirmText(s.pending, s, ctx));
    s.misses = 0;
    return out;
  }

  const addressInfo = !!a.line1 || !!a.pincode || !!a.badPincode || (!!a.landmark && i.has("address"));
  if (addressInfo || s.goal === "address_update") {
    if (addressInfo || capturedFreeText(s, input)) {
      s.goal = "address_update";
      return continueGoal(s, input, ctx, out);
    }
  }

  // A side question ("delivery boy ka number do") gets an answer, then our question again.
  const answered = wantsDate ? null : answerQuestion(s, input, ctx, out);
  if (answered) return answered;

  if (wantsDate || i.has("want_delivery")) {
    if (s.goal === "address_update" && (ctx.ndr.reasonCode === "ADDRESS_ISSUE" || s.draft.line1 || s.draft.pincode)) {
      // The address still has to be fixed before any re-attempt can succeed.
      s.misses = 0;
      say(addressQuestion(s, ctx).text || t("ask_address_full", s, ctx));
      return out;
    }
    s.goal = "reattempt";
    return continueGoal(s, input, ctx, out);
  }

  if (i.has("cash_issue")) {
    say(t("cash_options", s, ctx));
    s.misses = 0;
    return out;
  }

  // Bare yes / no to the opening question.
  if (i.has("affirm") && !i.has("deny")) {
    if (s.goal) {
      // "ok" doesn't answer an open question; don't ask it forever.
      if (s.misses + 1 >= MAX_MISSES) return miss(s, ctx, out, false);
      s.misses += 1;
      say(currentQuestion(s, ctx));
      return out;
    }
    s.misses = 0;
    switch (ctx.ndr.reasonCode) {
      case "ADDRESS_ISSUE":
        s.goal = "address_update";
        say(t("ask_address_full", s, ctx));
        return out;
      case "COD_NOT_READY":
        say(t("cash_options", s, ctx));
        return out;
      default:
        s.goal = "reattempt";
        say(reattemptQuestion(s, ctx));
        return out;
    }
  }
  if (i.has("deny") && !s.goal) {
    s.misses = 0;
    if (ctx.ndr.reasonCode === "CUSTOMER_REFUSED" && allowed(ctx, "rto")) {
      s.goal = "rto";
      s.pending = { action: "rto", reason: "Customer does not want the order" };
      s.status = "awaiting_confirmation";
      say(confirmText(s.pending, s, ctx));
      return out;
    }
    say(ctx.ndr.reasonCode === "ADDRESS_ISSUE" ? t("ask_address_full", s, ctx) : t("ask_still_want", s, ctx));
    return out;
  }

  if ((i.has("greeting") || i.has("thanks")) && !i.has("offtopic")) {
    say(currentQuestion(s, ctx));
    return out;
  }

  return miss(s, ctx, out, i.has("offtopic"));
}

/** Side questions we can answer from the shipment. They don't count as misses. */
function answerQuestion(s: AgentState, input: StepInput, ctx: StepContext, out: StepResult): StepResult | null {
  const i = input.analysis.intents;
  const key = i.has("ask_courier") ? "courier_contact" : i.has("ask_order") ? "order_info" : null;
  if (!key) return null;
  out.replies.push(t(key, s, ctx, { question: currentQuestion(s, ctx) }));
  out.tags.push("question");
  return out;
}

/** In an address flow, a short reply to "landmark?" or "house number?" is the answer itself. */
function capturedFreeText(s: AgentState, input: StepInput): boolean {
  const text = input.text.trim();
  if (s.goal !== "address_update" || !text || text.length > 120) return false;
  const i = input.analysis.intents;
  if (s.draft.landmarkAsked && !s.draft.landmark && input.analysis.landmark) return true;
  if (s.draft.landmarkAsked && !s.draft.landmark && (i.has("no_landmark") || (i.has("deny") && text.split(/\s+/).length <= 4))) return true;
  const blocking = ["stop", "abuse", "discount", "human", "offtopic", "refuse", "not_ordered", "prepaid", "affirm", "deny"] as const;
  if (blocking.some((b) => i.has(b))) return false;
  if (i.has("no_landmark")) return true;
  if (s.draft.landmarkAsked && !s.draft.landmark && i.has("deny")) return true;
  if (s.draft.line1 && s.draft.pincode && s.draft.landmarkAsked && !s.draft.landmark) return true;
  if (!s.draft.line1 && /\d/.test(text)) return true;
  return false;
}

/**
 * Does this message agree with exactly what was read back? Only a clear yes counts: `hedged` covers
 * negations, questions and "but ..." next to a yes, and a ruled-out day or slot is a disagreement.
 */
function confirms(p: Outcome, a: Analysis, text: string): boolean {
  const i = a.intents;
  const same = <T>(said: T | undefined, pending: T) => said === undefined || said === pending;
  const clearYes = i.has("affirm") && !i.has("deny") && !a.hedged && !hasObjection(text);
  switch (p.action) {
    case "reattempt": // "yes, tomorrow evening" repeats the booking; "yes, but morning" changes it
      return (
        clearYes &&
        same(a.date?.date, p.date) &&
        same(a.slot, p.slot) &&
        !a.excludedDates?.includes(p.date) &&
        !a.excludedSlots?.includes(p.slot) &&
        !(["prepaid", "refuse", "not_ordered"] as const).some((x) => i.has(x))
      );
    case "address_update":
      return (
        clearYes &&
        sameLine(a.line1, p.line1) &&
        same(a.landmark, p.landmark) &&
        same(a.pincode, p.pincode) &&
        !a.badPincode &&
        !(["prepaid", "refuse", "not_ordered"] as const).some((x) => i.has(x)) &&
        !correctHouseToken(p.line1, text)
      );
    case "prepaid":
      if (a.date || a.slot || i.has("refuse") || i.has("not_ordered") || i.has("deny") || mentionsCash(text)) return false;
      return clearYes || repeatsPrepaid(a, text);
    case "rto": // "no thanks, take it back" is a yes to the return
      if (a.date || a.slot || i.has("prepaid") || i.has("want_delivery")) return false;
      return clearYes || repeatsRefusal(a, text);
    default:
      return false;
  }
}

/** "yes, flat 9A is on 4th floor" adds a remark to the house we read back; it isn't a new address. */
function sameLine(said: string | undefined, pending: string): boolean {
  if (said === undefined || said === pending) return true;
  const words = pending.toLowerCase().split(/[\s,]+/);
  const house = said.toLowerCase().match(/[a-z]?[\d][\w/-]*/)?.[0];
  return !!house && words.includes(house) && !said.includes(",");
}

/** Merge corrections given while we were waiting for confirmation. Returns true if anything changed. */
function applyCorrections(s: AgentState, input: StepInput, ctx: StepContext): boolean {
  const a = input.analysis;
  const p = s.pending!;
  const dateOut = p.action === "reattempt" && !!a.excludedDates?.includes(p.date);
  const slotOut = p.action === "reattempt" && !!a.excludedSlots?.includes(p.slot);
  if (p.action === "reattempt" && (a.date || a.slot || dateOut || slotOut)) {
    s.draft.date = dateOut ? undefined : p.date;
    s.draft.slot = slotOut ? undefined : p.slot;
    s.pending = undefined;
    s.status = "collecting";
    return true;
  }
  const corrected = p.action === "address_update" ? correctHouseToken(p.line1, input.text) : undefined;
  if (p.action === "address_update" && corrected) {
    // continueAddress makes the swap; here we only reopen the draft.
    s.draft = { ...s.draft, line1: p.line1, landmark: p.landmark, pincode: p.pincode, landmarkAsked: true, noLandmark: !p.landmark };
    s.pending = undefined;
    s.status = "collecting";
    return true;
  }
  if (p.action === "address_update" && (a.line1 || a.pincode || a.badPincode || a.landmark)) {
    s.draft = { ...s.draft, line1: p.line1, landmark: p.landmark, pincode: p.pincode, landmarkAsked: true, noLandmark: !p.landmark };
    s.pending = undefined;
    s.status = "collecting";
    return true;
  }
  if (p.action === "rto" && a.intents.has("want_delivery") && !a.intents.has("refuse") && !a.intents.has("not_ordered")) {
    s.pending = undefined;
    s.goal = "reattempt";
    s.status = "collecting";
    return true;
  }
  // Switching goals mid-confirmation ("actually, deliver tomorrow evening" after a refusal read-back).
  if ((p.action === "rto" || p.action === "prepaid") && (a.date || a.slot) && !a.intents.has("not_ordered")) {
    s.pending = undefined;
    s.goal = "reattempt";
    s.status = "collecting";
    return true;
  }
  if (p.action !== "address_update" && (a.line1 || a.pincode) && ctx.ndr.reasonCode === "ADDRESS_ISSUE") {
    s.pending = undefined;
    s.goal = "address_update";
    s.status = "collecting";
    return true;
  }
  if (p.action !== "prepaid" && a.intents.has("prepaid") && allowed(ctx, "prepaid")) {
    s.pending = undefined;
    s.goal = undefined;
    s.status = "collecting";
    return true;
  }
  if (p.action !== "rto" && (a.intents.has("not_ordered") || (a.intents.has("refuse") && !a.date && !a.slot)) && allowed(ctx, "rto")) {
    s.pending = undefined;
    s.goal = undefined;
    s.status = "collecting";
    return true;
  }
  return false;
}

function continueGoal(s: AgentState, input: StepInput, ctx: StepContext, out: StepResult): StepResult {
  if (s.status === "collecting" && !s.goal) return decide(s, input, ctx, out);
  if (s.goal === "address_update") return continueAddress(s, input, ctx, out);
  if (s.goal === "reattempt") return continueReattempt(s, input, ctx, out);
  return decide(s, input, ctx, out);
}

function continueReattempt(s: AgentState, input: StepInput, ctx: StepContext, out: StepResult): StepResult {
  const a = input.analysis;
  const say = (text: string) => text && out.replies.push(text);
  s.misses = 0;
  if (a.date) s.draft.date = a.date.date;
  if (a.slot) s.draft.slot = a.slot;
  // "Any day / any time": propose one. The read-back lets them change it.
  if (a.anyDay && !s.draft.date) s.draft.date = bookableDates(ctx.now).find((d) => d !== istDate(ctx.now));
  if (a.anyTime && s.draft.date && !s.draft.slot) {
    const today = s.draft.date === istDate(ctx.now);
    s.draft.slot = (["morning", "afternoon", "evening"] as const).find((x) => !today || slotStillOpenToday(x, ctx.now));
  }

  if (s.draft.date && !isValidReattemptDate(s.draft.date, ctx.now)) {
    out.tags.push("bad_date");
    s.draft.date = undefined;
    say(t("bad_date", s, ctx));
    return out;
  }
  const { date, slot } = s.draft;
  if (date && slot && date === istDate(ctx.now) && !slotStillOpenToday(slot, ctx.now)) {
    out.tags.push("slot_passed");
    s.draft.date = undefined;
    say(t("slot_passed", s, ctx, { slot: slotName(slot, s.lang) }));
    return out;
  }
  if (!date || !slot) {
    say(reattemptQuestion(s, ctx));
    return out;
  }
  s.pending = { action: "reattempt", date, slot };
  s.status = "awaiting_confirmation";
  const note = a.slotAdjusted ? `${t("night_note", s, ctx)} ` : "";
  say(note + confirmText(s.pending, s, ctx));
  return out;
}

function continueAddress(s: AgentState, input: StepInput, ctx: StepContext, out: StepResult): StepResult {
  const a = input.analysis;
  const i = a.intents;
  const say = (text: string) => text && out.replies.push(text);
  const d = s.draft;
  s.misses = 0;

  // Free-text answers to our own question.
  const text = input.text.trim();
  const swapped = d.line1 ? correctHouseToken(d.line1, text) : undefined;
  if (!swapped && !a.line1 && !a.pincode && !a.badPincode && !a.landmark) {
    if (i.has("no_landmark") || (i.has("deny") && d.landmarkAsked && !d.landmark)) d.noLandmark = true;
    else if (d.line1 && d.pincode && d.landmarkAsked && !d.landmark) {
      d.landmark = parseLandmark(text)?.landmark;
      if (!d.landmark) d.noLandmark = true;
    } else if (!d.line1 && /\d/.test(text)) d.line1 = text.slice(0, 120);
  }
  // "ek 6 zyada ho gaya, 800016" fixes the pincode; it must not replace a street line we already have.
  if (swapped) d.line1 = swapped;
  else if (a.line1 && (!d.line1 || looksLikeAddressLine(a.line1))) d.line1 = a.line1;
  if (a.landmark) d.landmark = a.landmark;

  if (a.badPincode) {
    d.rejectedPincodes = [...(d.rejectedPincodes ?? []), a.badPincode];
    out.tags.push("pincode_rejected");
    say(t("bad_pincode", s, ctx, { pincode: a.badPincode }));
    return out;
  }
  if (a.pincode) {
    if (a.pincodeStatus === "invalid") {
      d.rejectedPincodes = [...(d.rejectedPincodes ?? []), a.pincode];
      out.tags.push("pincode_rejected");
      say(t("bad_pincode", s, ctx, { pincode: a.pincode }));
      return out;
    }
    if (a.pincodeStatus === "not_serviceable") {
      d.rejectedPincodes = [...(d.rejectedPincodes ?? []), a.pincode];
      out.tags.push("pincode_not_serviceable");
      say(t("not_serviceable", s, ctx, { pincode: a.pincode }));
      return out;
    }
    d.pincode = a.pincode;
  }

  const q = addressQuestion(s, ctx);
  if (!q.complete) {
    if (q.text === t("ask_landmark", s, ctx)) d.landmarkAsked = true;
    say(q.text);
    return out;
  }
  s.pending = { action: "address_update", line1: d.line1!, landmark: d.landmark ?? "", pincode: d.pincode!, city: ctx.ndr.city };
  s.status = "awaiting_confirmation";
  say(confirmText(s.pending, s, ctx));
  return out;
}

function miss(s: AgentState, ctx: StepContext, out: StepResult, offtopic: boolean): StepResult {
  s.misses += 1;
  if (s.misses >= MAX_MISSES) {
    s.status = "needs_ops";
    s.opsReason = "stuck";
    out.replies.push(t("handoff_human", s, ctx));
    out.effects.push({ type: "handoff", reason: "stuck" });
    out.tags.push("stuck");
    return out;
  }
  out.tags.push(offtopic ? "redirect" : "unclear");
  out.replies.push(t(offtopic ? "redirect" : "unclear", s, ctx, { question: currentQuestion(s, ctx) }));
  return out;
}

// ---------------------------------------------------------------- write results

export function afterWrite(prev: AgentState, outcome: Outcome, result: WriteResult, ctx: StepContext): StepResult {
  const s = clone(prev);
  const out: StepResult = { state: s, replies: [], effects: [], tags: [] };
  const say = (text: string | null) => text && out.replies.push(text);

  if (outcome.action === "opt_out") {
    // Opt-out is final locally even if the TMS call is still being retried.
    s.status = "opted_out";
    out.tags.push(result.ok ? "opt_out_written" : "opt_out_pending");
    return out;
  }
  if (s.status === "opted_out") return out;

  if (result.ok) {
    s.status = "resolved";
    s.resolved = outcome;
    s.pending = undefined;
    out.tags.push(`resolved_${outcome.action}`);
    say(doneText(outcome, s, ctx));
    return out;
  }

  if (result.kind === "unavailable") {
    s.status = "writing";
    out.tags.push("writeback_delayed");
    say(t("writeback_delayed", s, ctx));
    return out;
  }

  if (result.kind === "rejected") {
    s.pending = undefined;
    switch (result.code) {
      case "BAD_DATE":
        s.status = "collecting";
        s.goal = "reattempt";
        s.draft.date = undefined;
        say(t("bad_date", s, ctx));
        return out;
      case "BAD_SLOT":
        s.status = "collecting";
        s.goal = "reattempt";
        s.draft.slot = undefined;
        say(reattemptQuestion(s, ctx));
        return out;
      case "NOT_SERVICEABLE":
      case "BAD_PINCODE":
        if (outcome.action === "address_update") {
          s.status = "collecting";
          s.goal = "address_update";
          s.draft.rejectedPincodes = [...(s.draft.rejectedPincodes ?? []), outcome.pincode];
          s.draft.pincode = undefined;
          say(t(result.code === "BAD_PINCODE" ? "bad_pincode" : "not_serviceable", s, ctx, { pincode: outcome.pincode }));
          return out;
        }
        break;
      case "OPTED_OUT":
        s.status = "opted_out";
        return out;
    }
  }

  // Blocked by a guard (e.g. already returned) or an unexpected rejection: the desk takes it.
  s.status = "needs_ops";
  s.opsReason = "writeback_failed";
  out.effects.push({ type: "handoff", reason: "writeback_failed" });
  out.tags.push("writeback_failed");
  say(t("writeback_failed", s, ctx));
  return out;
}
