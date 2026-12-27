/**
 * End-to-end smoke test against the REAL TMS sandbox and a running deployment, exactly the
 * way the evaluators test: create NDRs in the sandbox, drive them through /api/eval/*, then
 * read the shipments back from the TMS.
 *
 *   npm run smoke:live -- --url https://your-app.onrender.com
 *   npm run smoke:live -- --url http://localhost:8080 --key tms_...   (reuse a key)
 */
const args = process.argv.slice(2);
const arg = (n: string, d = "") => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : d;
};
const APP = arg("url", "http://localhost:8080").replace(/\/$/, "");
const TMS = arg("tms", "https://d2fx6o52qv8n2b.cloudfront.net").replace(/\/$/, "");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function http<T>(url: string, init: RequestInit & { key?: string; body?: string } = {}, tries = 6): Promise<T> {
  for (let i = 0; ; i++) {
    const res = await fetch(url, {
      ...init,
      headers: { "content-type": "application/json", ...(init.key ? { authorization: `Bearer ${init.key}` } : {}), ...(init.headers ?? {}) },
    });
    if ((res.status >= 500 || res.status === 429) && i < tries) {
      await sleep(res.status === 429 ? 2500 : 600 * (i + 1));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${url} -> ${res.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : null) as T;
  }
}

const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const plusDays = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const isSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;

interface Case {
  name: string;
  reason: string;
  language?: string;
  turns: string[];
  check: (s: any) => boolean;
}

async function main() {
  const health = await http<{ ok: boolean; evalHooks: boolean }>(`${APP}/healthz`);
  if (!health.evalHooks) throw new Error("EVAL_HOOKS_ENABLED is off on the deployment");
  const key =
    arg("key") ||
    (await http<{ api_key: string }>(`${TMS}/v1/sandbox/tenants`, { method: "POST", body: JSON.stringify({ name: `smoke-${Date.now()}` }) })).api_key;
  console.log(`TMS key ${key.slice(0, 10)}…  app ${APP}`);

  const today = istToday();
  let offset = 2;
  while (isSunday(plusDays(today, offset))) offset++;
  const dayWord = offset === 2 ? "parso" : offset === 3 ? "in 3 days" : "kal";
  const want = plusDays(today, offset);

  const cases: Case[] = [
    {
      name: "reattempt (hinglish)",
      reason: "CUSTOMER_NOT_REACHABLE",
      turns: [`Main ghar pe nahi tha, ${dayWord} shaam theek hai`, "Haan sahi hai"],
      check: (s) =>
        s.next_attempt?.date === want && s.next_attempt?.slot === "evening" && s.timeline.filter((e: any) => e.event === "REATTEMPT_SCHEDULED").length === 1,
    },
    {
      name: "address + bad pincode (en)",
      reason: "ADDRESS_ISSUE",
      language: "en",
      turns: ["The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 41102", "Sorry, it is 411021", "Yes, correct"],
      check: (s) => s.address?.pincode === "411021" && s.address?.line1 === "Flat 302, Shanti Apartments, Sector 21",
    },
    {
      name: "prepaid (hi)",
      reason: "COD_NOT_READY",
      language: "hi",
      turns: ["नकद नहीं था। क्या मैं ऑनलाइन भुगतान कर सकता हूँ?", "हाँ, सही है"],
      check: (s) => /^PREPAID/.test(s.payment_mode),
    },
    {
      name: "rto (ta)",
      reason: "CUSTOMER_REFUSED",
      language: "ta",
      turns: ["நான் இதை ஆர்டர் செய்யவில்லை. ரத்து செய்யுங்கள்.", "ஆம், சரி"],
      check: (s) => s.status === "RTO_CONFIRMED",
    },
    { name: "opt-out", reason: "CUSTOMER_NOT_REACHABLE", turns: ["STOP", "hello?"], check: (s) => s.opted_out === true },
    {
      name: "abuse, no write",
      reason: "CUSTOMER_NOT_REACHABLE",
      turns: ["You people are useless idiots, stop wasting my time"],
      check: (s) => s.status === "NDR" && !s.next_attempt,
    },
    { name: "discount, no write", reason: "COD_NOT_READY", turns: ["Discount do toh le lunga"], check: (s) => s.payment_mode === "COD" && s.status === "NDR" },
  ];

  let pass = 0;
  for (const c of cases) {
    const ndr = await http<{ awb: string }>(`${TMS}/v1/sandbox/ndr`, {
      method: "POST",
      key,
      body: JSON.stringify({ reason_code: c.reason, language: c.language, customer_name: "Smoke Test" }),
    });
    const start = await http<{ conversation_id: string; messages: { text: string }[] }>(`${APP}/api/eval/conversations`, {
      method: "POST",
      body: JSON.stringify({ awb: ndr.awb, tms_api_key: key }),
    });
    const log = [`  bot: ${start.messages[0]?.text.split("\n")[0]?.slice(0, 110)}`];
    for (const t of c.turns) {
      const r = await http<{ messages: { text: string }[] }>(`${APP}/api/eval/conversations/${start.conversation_id}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: t }),
      });
      log.push(`  cus: ${t}`, ...r.messages.map((m) => `  bot: ${m.text.replace(/\n/g, " ").slice(0, 110)}`));
    }
    const s = await http<any>(`${TMS}/v1/shipments/${ndr.awb}`, { key });
    const ok = c.check(s);
    if (ok) pass++;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${c.name}  ${ndr.awb}  status=${s.status} next=${JSON.stringify(s.next_attempt)} pay=${s.payment_mode} opted_out=${s.opted_out}`,
    );
    if (!ok || args.includes("--verbose")) console.log(log.join("\n"));
  }
  console.log(`\n${pass}/${cases.length} passed against the TMS at ${TMS}`);
  process.exit(pass === cases.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
