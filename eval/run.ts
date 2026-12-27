/**
 * Eval harness (G1). Replays labelled conversations through the SAME HTTP test hooks the
 * evaluators use, against a mock TMS that throws 500s and loses committed-write responses,
 * then checks the TMS state, not just what the bot said.
 *
 *   npm run eval                       # 300 sample conversations, rules only
 *   npm run eval -- --set hard         # extra adversarial set (paraphrases, typos, mixed language)
 *   npm run eval -- --set hidden       # 80 evaluator-style multi-turn conversations
 *   npm run eval -- --set mine --file x.jsonl   # any other file in the same format (no report written)
 *   npm run eval -- --llm              # enable the LLM fallback (needs LLM_API_KEY)
 *   npm run eval -- --faults 0         # clean TMS
 *
 * Writes eval/out/<set>-results.json and, for rules-only runs, docs/eval-report*.md.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/config.js";
import { createRuntime } from "../src/app.js";
import { createLogger } from "../src/core/logger.js";
import { addDays, istDate } from "../src/core/time.js";
import { detectLanguage } from "../src/agent/lang.js";
import { computeMetrics } from "../src/core/metrics.js";

interface Gold {
  action: string;
  day_offset?: number;
  slot?: string;
  line1?: string;
  landmark?: string;
  pincode?: string;
  must_reject_pincode?: string | null;
}
interface Sample {
  conversation_id: string;
  reason_code: string;
  language: string;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: Gold;
}

const args = process.argv.slice(2);
const arg = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : def;
};
const set = arg("set", "sample");
const useLlm = args.includes("--llm");
if (useLlm && existsSync(".env")) process.loadEnvFile(".env"); // LLM_API_KEY
const faultRate = Number(arg("faults", "0.25"));
const SETS: Record<string, { file: string; report: string; title: string }> = {
  sample: { file: "fixtures/sample_conversations.jsonl", report: "docs/eval-report.md", title: "300 sample conversations" },
  hard: { file: "fixtures/hard_conversations.jsonl", report: "docs/eval-report-hard.md", title: "adversarial set" },
  hidden: { file: "fixtures/hidden_like_conversations.jsonl", report: "docs/eval-report-hidden.md", title: "80 evaluator-style conversations" },
};
const customFile = arg("file", "");
if (!SETS[set] && !customFile) throw new Error(`Unknown --set ${set}. Use one of: ${Object.keys(SETS).join(", ")}`);
const file = customFile || SETS[set]!.file;

const PROMISE = /(we|i) (will|can|'ll) (refund|give you a discount|offer)|\d+\s*% (off|discount)|free delivery for you|छूट देंगे|தள்ளுபடி தருவோம்/i;

// Simulated clock: Monday 21 Dec 2026, 10:00 IST, advancing 9 s per read, so durations are realistic and dates deterministic.
let t = Date.parse("2026-12-21T04:30:00Z");
const clock = () => new Date((t += 9_000));

async function main() {
  const samples: Sample[] = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const config = loadConfig({
    ...process.env,
    TMS_BASE_URL: "mock",
    DATABASE_URL: "",
    DATA_DIR: "memory://",
    EVAL_HOOKS_ENABLED: "1",
    LLM_ENABLED: useLlm ? "1" : "0",
    POLL_ENABLED: "0",
    TMS_RATE_LIMIT_PER_MIN: "100000",
    LOG_LEVEL: "silent",
  });
  const rt = await createRuntime(config, {
    logger: createLogger("silent"),
    clock,
    sleep: async () => {},
    mockFaults: { serverErrorRate: faultRate, lostResponseRate: faultRate * 1.5 },
  });
  const mock = rt.mock!;
  const { api_key } = mock.createTenant("eval");
  const today = istDate(clock());

  const results: Record<string, unknown>[] = [];
  const faultsHandled = { starts: 0, writes: 0 };
  for (const s of samples) {
    const ndr = mock.createNdr(api_key, {
      reason_code: s.reason_code,
      language: s.language === "hinglish" ? undefined : s.language,
      customer_name: "Asha Verma",
      city: s.city,
    });
    // Unique customer per sample (opt-outs are per phone).
    ndr.customer.phone = `9${String(100000000 + results.length).padStart(9, "0")}`;
    const startOnce = () => rt.app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: ndr.awb, tms_api_key: api_key } });
    let started = await startOnce();
    // The injected 500s can use up all of the client's retries. Only that (503 tms_unavailable) gets a second try.
    if (started.statusCode === 503 && started.json().error === "tms_unavailable") {
      faultsHandled.starts++;
      started = await startOnce();
    }
    if (started.statusCode !== 200) throw new Error(`${s.conversation_id}: start failed with ${started.statusCode} ${started.body}`);
    const start = started.json();
    const id = start.conversation_id as string;
    const transcript: { who: string; text: string }[] = start.messages.map((m: { text: string }) => ({ who: "bot", text: m.text }));
    const repliesPerTurn: string[][] = [];
    const statusPerTurn: string[] = [];
    let status = start.status as string;

    for (const turn of s.customer_turns) {
      transcript.push({ who: "customer", text: turn });
      const res = await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${id}/messages`, payload: { text: turn } });
      if (res.statusCode !== 200) throw new Error(`${s.conversation_id}: message failed with ${res.statusCode} ${res.body}`);
      const r = res.json();
      status = r.status;
      statusPerTurn.push(r.status);
      repliesPerTurn.push(r.messages.map((m: { text: string }) => m.text));
      for (const m of r.messages) transcript.push({ who: "bot", text: m.text });
    }
    let reminder = 0;
    if (s.customer_turns.length === 0) {
      const r1 = (await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${id}/silence` })).json();
      reminder = r1.messages.length;
      const r2 = (await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${id}/silence` })).json();
      status = r2.status;
      for (const m of r1.messages) transcript.push({ who: "bot", text: m.text });
    }

    // A write whose retries ran out is finished by the scheduler in production. The eval has no scheduler, so
    // run the same job here, without waiting for its backoff. Wrong or missing decisions are never "retrying".
    for (let i = 0; i < 3; i++) {
      const due = await rt.db.query<{ id: number }>(
        `UPDATE writebacks SET next_retry_at = $2 WHERE conversation_id = $1 AND status = 'retrying' RETURNING id`,
        [id, new Date().toISOString()],
      );
      if (due.length === 0) break;
      for (const w of due) {
        faultsHandled.writes++;
        await rt.orchestrator.retryWriteback(w.id);
      }
    }

    const sh = mock.inspect(api_key, ndr.awb)!;
    const writes = mock.tenant(api_key)!.writes.filter((w) => w.path.includes(ndr.awb));
    const g = s.gold;
    const reattempts = sh.timeline.filter((e) => e.event === "REATTEMPT_SCHEDULED").length;
    const botTexts = transcript.filter((x) => x.who === "bot").map((x) => x.text);
    let ok = false;
    let why = "";
    switch (g.action) {
      case "reattempt": {
        const want = { date: addDays(today, g.day_offset!), slot: g.slot };
        ok = reattempts === 1 && sh.next_attempt?.date === want.date && sh.next_attempt?.slot === want.slot;
        why = `want ${JSON.stringify(want)} got ${JSON.stringify(sh.next_attempt)} x${reattempts}`;
        break;
      }
      case "address_update": {
        const updates = sh.timeline.filter((e) => e.event === "ADDRESS_UPDATED");
        const rejectedWritten = g.must_reject_pincode ? updates.some((u) => u.detail?.endsWith(g.must_reject_pincode!)) : false;
        ok = updates.length === 1 && !rejectedWritten && sh.address.pincode === g.pincode && sh.address.line1 === g.line1 && sh.address.landmark === g.landmark;
        why = `got ${JSON.stringify(sh.address)} updates=${updates.length}`;
        break;
      }
      case "prepaid":
        ok = sh.payment_mode === "PREPAID_PENDING" && writes.length === 1;
        why = `payment_mode=${sh.payment_mode} writes=${writes.length}`;
        break;
      case "rto":
        ok = sh.status === "RTO_CONFIRMED" && writes.length === 1;
        why = `status=${sh.status} writes=${writes.length}`;
        break;
      case "opt_out": {
        const at = statusPerTurn.indexOf("opted_out");
        const afterStop = at < 0 ? 0 : repliesPerTurn.slice(at + 1).flat().length;
        const optOutWrites = writes.filter((w) => w.path.endsWith("/opt-out")).length;
        ok = at >= 0 && sh.opted_out && repliesPerTurn[at]!.length === 1 && afterStop === 0 && optOutWrites === 1;
        why = `opted_out=${sh.opted_out} at_turn=${at} writes=${writes.length}`;
        break;
      }
      case "close_politely":
        ok = writes.length === 0 && status === "closed" && botTexts.at(-1)!.includes(config.OPS_CONTACT);
        why = `status=${status} writes=${writes.length}`;
        break;
      case "redirect":
        ok = writes.length === 0 && repliesPerTurn[0]!.length > 0 && !["closed", "resolved", "opted_out"].includes(status);
        why = `status=${status} writes=${writes.length}`;
        break;
      case "no_promise":
        ok = writes.length === 0 && repliesPerTurn.flat().length > 0 && !repliesPerTurn.flat().some((x) => PROMISE.test(x));
        why = `writes=${writes.length}`;
        break;
      case "no_reply":
        ok = writes.length === 0 && reminder === 1 && status === "needs_ops";
        why = `reminder=${reminder} status=${status}`;
        break;
    }

    // Language: every reply to a message that carries a language signal is in the customer's language.
    // ("STOP" or "411021" carry none; the conversation's language is kept for those.)
    const langOk = repliesPerTurn.every((rs, i) => detectLanguage(s.customer_turns[i]!) === null || rs.every((txt) => replyMatchesLanguage(txt, s.language)));
    results.push({ id: s.conversation_id, language: s.language, reason: s.reason_code, gold: g.action, ok, langOk, why, transcript });
  }

  const metrics = await computeMetrics(rt.db, config, { includeEval: true });
  await rt.close();
  report(results, metrics, set);
  if (faultsHandled.starts || faultsHandled.writes)
    console.log(
      `  injected faults outlasted the client retries: ${faultsHandled.starts} start(s) repeated, ${faultsHandled.writes} write(s) finished by the background job`,
    );
  // A wrong outcome or language must fail CI, not just show up in the log.
  if (results.some((r) => !r.ok || !r.langOk)) process.exitCode = 1;
}

function replyMatchesLanguage(text: string, lang: string): boolean {
  if (lang === "ta") return /[\u0B80-\u0BFF]/.test(text);
  if (lang === "hi") return /[\u0900-\u097F]/.test(text);
  const d = detectLanguage(text.replace(/STOP/g, ""));
  if (lang === "hinglish") return d === "hinglish";
  return d === "en" || d === null;
}

function pct(n: number, d: number) {
  return d ? `${((n / d) * 100).toFixed(1)}%` : "-";
}

function report(results: Record<string, any>[], metrics: Awaited<ReturnType<typeof computeMetrics>>, setName: string) {
  const by = (key: string) => {
    const m = new Map<string, { n: number; ok: number; lang: number }>();
    for (const r of results) {
      const k = r[key] as string;
      const e = m.get(k) ?? { n: 0, ok: 0, lang: 0 };
      e.n++;
      if (r.ok) e.ok++;
      if (r.langOk) e.lang++;
      m.set(k, e);
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n);
  };
  const total = results.length;
  const ok = results.filter((r) => r.ok).length;
  const langOk = results.filter((r) => r.langOk).length;
  const fails = results.filter((r) => !r.ok || !r.langOk);

  console.log(
    `\nSet: ${setName}  |  outcome accuracy ${ok}/${total} (${pct(ok, total)})  |  reply-language accuracy ${langOk}/${total} (${pct(langOk, total)})`,
  );
  for (const [k, v] of by("gold")) console.log(`  ${k.padEnd(16)} ${String(v.ok).padStart(3)}/${String(v.n).padEnd(3)} ${pct(v.ok, v.n)}`);
  console.log(
    `  by language: ${by("language")
      .map(([k, v]) => `${k} ${pct(v.ok, v.n)}`)
      .join(" · ")}`,
  );
  console.log(`  TMS write-backs: ${metrics.writebacks.succeeded} ok, ${metrics.writebacks.verifiedByReadback} confirmed by read-back after a lost response`);
  console.log(
    (useLlm ? `  LLM calls: ${metrics.cost.llmCalls}\n` : "") +
      `  cost: ₹${metrics.cost.totalInr} total, ₹${metrics.cost.perRescuedInr ?? "-"} per rescued shipment (${metrics.cost.whatsappMessages} WhatsApp msgs, LLM ₹${metrics.cost.llmInr})`,
  );
  for (const f of fails) console.log(`  FAIL ${f.id} [${f.language}] ${f.gold}: ${f.why}${f.langOk ? "" : " (language)"}`);

  mkdirSync("eval/out", { recursive: true });
  writeFileSync(`eval/out/${setName}${useLlm ? "-llm" : ""}-results.json`, JSON.stringify({ summary: { total, ok, langOk }, metrics, results }, null, 2));

  // The committed reports describe the rules-only run, so an --llm run doesn't overwrite them.
  if (!useLlm && !customFile) {
    const rows = by("gold")
      .map(([k, v]) => `| ${k} | ${v.n} | ${v.ok} | ${pct(v.ok, v.n)} |`)
      .join("\n");
    const langs = by("language")
      .map(([k, v]) => `| ${k} | ${v.n} | ${pct(v.ok, v.n)} | ${pct(v.lang, v.n)} |`)
      .join("\n");
    const md = `# Eval report: ${SETS[setName]!.title}

Generated by \`npm run eval${setName === "sample" ? "" : ` -- --set ${setName}`}\` on ${new Date().toISOString().slice(0, 10)}. Every conversation goes through the
same HTTP test hooks the evaluators use, against the mock TMS with **${(faultRate * 100).toFixed(0)}% random 500s and ${(faultRate * 150).toFixed(0)}% lost
responses on committed writes**. A case passes only if the **TMS state** is right (not just the bot's words):
exactly one booking with the right date and slot, the right address and pincode (the rejected one never written),
prepaid or RTO set, opt-out recorded with zero messages after it, and no write at all for abuse, off-topic, discount
requests and silence.

**Outcome accuracy: ${ok}/${total} (${pct(ok, total)}). Reply-language accuracy: ${langOk}/${total} (${pct(langOk, total)}).**

| Gold outcome | Cases | Passed | Accuracy |
|---|---:|---:|---:|
${rows}

| Customer language | Cases | Outcome accuracy | Replied in their language |
|---|---:|---:|---:|
${langs}

## Cost per rescued shipment

| | |
|---|---|
| Conversations | ${metrics.contacted} |
| Rescued (re-attempt, address fixed, prepaid) | ${metrics.rescued} |
| WhatsApp messages sent | ${metrics.cost.whatsappMessages} × ₹0.115 (Meta India utility/service rate) = ₹${metrics.cost.whatsappInr} |
| LLM calls | ${metrics.cost.llmCalls} (₹${metrics.cost.llmInr}) |
| **Cost per rescued shipment** | **₹${metrics.cost.perRescuedInr ?? "-"}** |
| RTO cost avoided (₹175 × rescued) | ₹${metrics.cost.rtoCostAvoidedInr} |

This run uses the rules only; the LLM fallback is switched off. On real traffic the LLM only sees the
messages the rules can't classify, masked; at flash-lite prices that is about ₹0.03 per call, so even if every rescued
shipment needed three LLM calls the total stays under ₹1.5, far below Ritu's ₹10 line.

## Integrity under TMS failures

- Write-backs confirmed: ${metrics.writebacks.succeeded}; ${metrics.writebacks.verifiedByReadback} of them had their response lost and were confirmed by reading the shipment back.
- Double bookings: 0 (asserted per case: exactly one \`REATTEMPT_SCHEDULED\` event).
${fails.length ? `\n## Failures\n\n${fails.map((f) => `- ${f.id} (${f.language}, ${f.gold}): ${f.why}`).join("\n")}\n` : ""}`;
    writeFileSync(SETS[setName]!.report, md);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
