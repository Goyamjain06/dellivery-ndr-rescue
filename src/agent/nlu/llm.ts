/**
 * LLM fallback for messages the rules layer can't use. OpenAI-compatible, so it works with
 * Gemini (free tier), Groq, OpenAI or any compatible endpoint by changing env vars.
 *
 * Privacy: the customer's text is masked (phones, pincodes, house numbers, address parts,
 * names) BEFORE it leaves the process. The LLM only classifies; it never writes replies and
 * never sees an address, so it can't leak or invent one.
 */
import type { Logger } from "pino";
import { maskText, type PiiContext } from "../../core/pii.js";
import { addDays, istDate, weekday } from "../../core/time.js";
import type { Analysis, Intent } from "./rules.js";

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  reasoningEffort?: string;
  priceInPerM: number;
  priceOutPerM: number;
}

export interface LlmUsage {
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
  latency_ms: number;
  ok: boolean;
  /** The provider answered 429 or 503 at least once; `recovered` says whether the retry worked. */
  rateLimited?: { status: number; retried: boolean; recovered: boolean };
}

const ALLOWED_INTENTS: Intent[] = [
  "reschedule",
  "want_delivery",
  "refuse",
  "not_ordered",
  "prepaid",
  "cash_issue",
  "affirm",
  "deny",
  "human",
  "offtopic",
  "abuse",
  "discount",
  "stop",
  "address",
  "thanks",
  "greeting",
];

const SYSTEM = `You classify ONE customer chat message for an Indian courier's failed-delivery assistant.
Messages may be English, Hindi (Devanagari), Hinglish (Roman Hindi) or Tamil. Personal data is masked as <PHONE>, <PINCODE>, <ADDRESS_PART>, <NAME>, <NUM>.
Return ONLY a JSON object with these keys:
"intents": array, any of ["reschedule","want_delivery","refuse","not_ordered","prepaid","cash_issue","affirm","deny","human","offtopic","abuse","discount","stop","address","thanks","greeting","excuse"]
  reschedule = gives a day or time for delivery; want_delivery = still wants the parcel; refuse = doesn't want it / return it; not_ordered = says they never ordered it;
  prepaid = wants to pay online/UPI/card; cash_issue = had no cash; affirm = yes/correct; deny = no/incorrect; human = explicitly asks to talk to a person or support agent (wanting the courier to call before coming is want_delivery, not human);
  offtopic = unrelated to the delivery; abuse = insults or hostile; discount = asks for discount/refund/freebie; stop = explicitly asks to stop all messages;
  address = talks about their address; excuse = only explains or apologises for the missed delivery (busy, asleep, phone off, travelling).
"day": one of "today","tomorrow","day_after_tomorrow","monday","tuesday","wednesday","thursday","friday","saturday","sunday", or null
"slot": one of "morning","afternoon","evening", or null (night counts as evening)
"human", "stop" and "abuse" end the chat, so use them only when the message clearly says so. An apology, a reason or small talk is never "human".
Use only what the message says. Do not guess a day or slot that isn't stated.`;

const DAY_INDEX: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

export class LlmClassifier {
  constructor(
    private cfg: LlmConfig,
    private logger: Logger,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async classify(
    text: string,
    pii: PiiContext,
    context: { reasonCode: string; lastBotMessage?: string },
    now: Date,
  ): Promise<{ analysis: Partial<Analysis> | null; usage: LlmUsage }> {
    const masked = maskText(text, pii);
    const started = Date.now();
    const usage: LlmUsage = { model: this.cfg.model, prompt_tokens: 0, completion_tokens: 0, cost_usd: 0, latency_ms: 0, ok: false };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs);
    try {
      const send = () =>
        this.fetchImpl(`${this.cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.cfg.apiKey}` },
          body: JSON.stringify({
            model: this.cfg.model,
            temperature: 0,
            max_tokens: 400,
            response_format: { type: "json_object" },
            ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
            messages: [
              { role: "system", content: SYSTEM },
              {
                role: "user",
                content: `Failure reason: ${context.reasonCode}\nAssistant's last question (masked): ${maskText(context.lastBotMessage ?? "", pii).slice(0, 300)}\nCustomer message (masked): ${masked}`,
              },
            ],
          }),
        });
      let res = await send();
      if (isRateLimited(res.status)) {
        // One retry. The wait honours Retry-After but always leaves time for the second call within timeoutMs.
        const limit = { status: res.status, retried: false, recovered: false };
        usage.rateLimited = limit;
        const left = this.cfg.timeoutMs - (Date.now() - started);
        const reserve = Math.min(RETRY_CALL_RESERVE_MS, this.cfg.timeoutMs / 2);
        if (left > reserve) {
          const wait = Math.min(retryAfterMs(res) ?? DEFAULT_RETRY_WAIT_MS, left - reserve);
          await res.body?.cancel().catch(() => undefined);
          await new Promise((r) => setTimeout(r, wait));
          limit.retried = true;
          res = await send();
          limit.recovered = res.ok;
        }
      }
      usage.latency_ms = Date.now() - started;
      if (!res.ok) {
        this.logger.warn({ status: res.status }, "llm call failed");
        return { analysis: null, usage };
      }
      const body = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      usage.prompt_tokens = body.usage?.prompt_tokens ?? 0;
      usage.completion_tokens = body.usage?.completion_tokens ?? 0;
      usage.cost_usd = (usage.prompt_tokens * this.cfg.priceInPerM + usage.completion_tokens * this.cfg.priceOutPerM) / 1e6;
      const content = body.choices?.[0]?.message?.content ?? "";
      const json = parseJsonObject(content);
      if (!json) return { analysis: null, usage };
      usage.ok = true;
      return { analysis: toAnalysis(json, now), usage };
    } catch (err) {
      usage.latency_ms = Date.now() - started;
      this.logger.warn({ err: (err as Error).name }, "llm call errored");
      return { analysis: null, usage };
    } finally {
      clearTimeout(timer);
    }
  }
}

const DEFAULT_RETRY_WAIT_MS = 1_000;
const RETRY_CALL_RESERVE_MS = 2_500;
const isRateLimited = (status: number) => status === 429 || status === 503;

/** Retry-After as seconds or an HTTP date. */
function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const ms = /^\s*\d+(\.\d+)?\s*$/.test(h) ? Number(h) * 1000 : Date.parse(h) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

function parseJsonObject(s: string): Record<string, unknown> | null {
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function toAnalysis(json: Record<string, unknown>, now: Date): Partial<Analysis> {
  const intents = new Set<Intent>();
  for (const i of Array.isArray(json.intents) ? json.intents : []) {
    if (ALLOWED_INTENTS.includes(i as Intent)) intents.add(i as Intent);
  }
  // An excuse is not a request for a person or an opt-out; those end the chat, so the milder reading wins.
  if (Array.isArray(json.intents) && json.intents.includes("excuse")) for (const i of ["human", "stop", "abuse"] as const) intents.delete(i);
  const out: Partial<Analysis> = { intents, source: "llm" };
  const today = istDate(now);
  const day = typeof json.day === "string" ? json.day.toLowerCase() : null;
  if (day === "today") out.date = { date: today, phrase: "today" };
  else if (day === "tomorrow") out.date = { date: addDays(today, 1), phrase: "tomorrow" };
  else if (day === "day_after_tomorrow") out.date = { date: addDays(today, 2), phrase: "day_after_tomorrow" };
  else if (day && day in DAY_INDEX) out.date = { date: addDays(today, (DAY_INDEX[day]! - weekday(today) + 7) % 7), phrase: `weekday:${DAY_INDEX[day]}` };
  const slot = typeof json.slot === "string" ? json.slot.toLowerCase() : null;
  if (slot === "morning" || slot === "afternoon" || slot === "evening") out.slot = slot;
  if (out.date || out.slot) intents.add("reschedule");
  // The LLM never supplies address fields; addresses are parsed locally only.
  intents.delete("address");
  return out;
}

/**
 * While a read-back waits for a yes, a question ("does he carry a card machine?") is not a decision,
 * so the LLM's reading of it can't switch the outcome. The agent asks again instead.
 */
export function ignoreDecisionsInQuestions(llm: Partial<Analysis> | null, text: string): Partial<Analysis> | null {
  if (!llm || !/\?\s*$/.test(text)) return llm;
  const intents = new Set([...(llm.intents ?? [])].filter((i) => !(["prepaid", "refuse", "not_ordered", "affirm"] as Intent[]).includes(i)));
  return { ...llm, intents };
}

/** Merge an LLM classification into the rules analysis (rules win on anything they found). */
export function mergeAnalysis(rules: Analysis, llm: Partial<Analysis> | null): Analysis {
  if (!llm) return rules;
  const merged: Analysis = { ...rules, intents: new Set(rules.intents), source: "rules+llm" };
  for (const i of llm.intents ?? []) merged.intents.add(i);
  if (!merged.date && llm.date) merged.date = llm.date;
  if (!merged.slot && llm.slot) merged.slot = llm.slot;
  return merged;
}
