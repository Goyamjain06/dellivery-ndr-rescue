/**
 * Fill a running deployment with realistic conversations, using only the public HTTP API
 * (works against localhost or the deployed URL):
 *
 *   npm run seed:demo -- --url http://localhost:8080 --count 60 [--token <CONSOLE_TOKEN>]
 *
 * Each conversation creates a fresh NDR in the TMS sandbox, then plays the customer's
 * turns from the labelled sample set. About a fifth stop early so the desk has live work.
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (n: string, d: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : d;
};
const base = arg("url", "http://localhost:8080").replace(/\/$/, "");
const count = Number(arg("count", "40"));
const token = arg("token", process.env.CONSOLE_TOKEN ?? "");

const NAMES = [
  "Priya Nair",
  "Rahul Verma",
  "Kavya Sharma",
  "Arjun Reddy",
  "Meena Iyer",
  "Imran Khan",
  "Sneha Yadav",
  "Karthik Pillai",
  "Pooja Gupta",
  "Vikram Singh",
  "Lakshmi Raman",
  "Aman Joshi",
];

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token ? { "x-console-token": token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function main() {
  const samples = readFileSync(new URL("../fixtures/sample_conversations.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { reason_code: string; language: string; customer_turns: string[] });
  // Spread across outcomes and languages.
  const picked = samples.filter((_, i) => i % Math.max(1, Math.floor(samples.length / count)) === 0).slice(0, count);
  let done = 0;
  for (const [i, s] of picked.entries()) {
    const { chat_url } = await call<{ chat_url: string }>("/api/console/demo/ndr", {
      reason_code: s.reason_code,
      language: s.language === "hinglish" ? undefined : s.language,
      customer_name: NAMES[i % NAMES.length],
    });
    const chatToken = chat_url.split("/").pop()!;
    const stopEarly = i % 5 === 4 && s.customer_turns.length > 1;
    const turns = stopEarly ? s.customer_turns.slice(0, 1) : s.customer_turns;
    for (const text of turns) await call(`/api/chat/${chatToken}/messages`, { text });
    done++;
    process.stdout.write(`\r${done}/${picked.length} conversations`);
  }
  console.log(`\nSeeded ${done} conversations on ${base}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
