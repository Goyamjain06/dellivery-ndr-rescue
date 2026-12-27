import { describe, expect, it } from "vitest";
import { LlmClassifier, mergeAnalysis } from "../src/agent/nlu/llm.js";
import { analyze } from "../src/agent/nlu/rules.js";
import { TEMPLATE_KEYS, render } from "../src/agent/templates.js";
import { LANGS } from "../src/agent/lang.js";
import { createLogger } from "../src/core/logger.js";
import { maskText, redactForLog } from "../src/core/pii.js";
import { MONDAY, testRuntime } from "./helpers.js";

describe("PII masking", () => {
  it("removes phones, pincodes, house numbers, address parts and names", () => {
    const out = maskText("Kavya here. Flat 302, Shanti Apartments, Sector 21, pincode 560038, call +91 98765 43210", { name: "Kavya Sharma" });
    for (const leaked of ["Kavya", "302", "560038", "98765", "Shanti Apartments", "Sector 21"]) expect(out).not.toContain(leaked);
  });

  it("redacts PII and secrets in structured logs but keeps operational fields", () => {
    const out = redactForLog({
      awb: "DLV1",
      method: "POST",
      phone: "9876543210",
      customer: { name: "Kavya", line1: "Flat 2" },
      tms_api_key: "tms_x",
      text: "call 9876543210",
    }) as Record<string, any>;
    expect(out.awb).toBe("DLV1");
    expect(out.method).toBe("POST");
    expect(out.phone).toBe("xxxxxx3210");
    expect(JSON.stringify(out)).not.toMatch(/Kavya|Flat 2|tms_x|9876543210/);
  });
});

describe("LLM fallback", () => {
  it("sends only masked text, and its output can't add an address", async () => {
    let sent = "";
    const fetchImpl: typeof fetch = async (_u, init) => {
      sent = String(init?.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"intents":["reschedule","address"],"day":"tomorrow","slot":"evening"}' } }],
          usage: { prompt_tokens: 300, completion_tokens: 20 },
        }),
      );
    };
    const llm = new LlmClassifier(
      { baseUrl: "http://llm", apiKey: "x", model: "m", timeoutMs: 1000, priceInPerM: 0.1, priceOutPerM: 0.4 },
      createLogger("silent"),
      fetchImpl,
    );
    const text = "Ravi bol raha hoon, 9876543210, Flat 9 Lake View Road 411021, kal sham ko bhejna yaar";
    const { analysis, usage } = await llm.classify(text, { name: "Ravi Kumar", phone: "9876543210" }, { reasonCode: "CUSTOMER_NOT_REACHABLE" }, MONDAY);
    expect(sent).not.toMatch(/Ravi|9876543210|411021|Flat 9|Lake View/);
    expect(analysis!.intents!.has("address")).toBe(false);
    expect(analysis!.date!.date).toBe("2026-12-22");
    expect(usage.cost_usd).toBeGreaterThan(0);
    const merged = mergeAnalysis(analyze("kuch samajh nahi aaya", MONDAY), analysis);
    expect(merged.slot).toBe("evening");
  });

  it("is never consulted for messages the rules understood (cost + predictability)", async () => {
    let called = 0;
    const llm = new LlmClassifier(
      { baseUrl: "http://llm", apiKey: "x", model: "m", timeoutMs: 1000, priceInPerM: 0, priceOutPerM: 0 },
      createLogger("silent"),
      async () => {
        called++;
        return new Response("{}");
      },
    );
    const rt = await testRuntime({}, { llm });
    const key = rt.mock!.createTenant("llm").api_key;
    const awb = rt.mock!.tenant(key)!.ndrs[0]!.awb;
    const c = (await rt.app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb, tms_api_key: key } })).json();
    await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${c.conversation_id}/messages`, payload: { text: "tomorrow evening please" } });
    expect(called).toBe(0);
    await rt.app.inject({ method: "POST", url: `/api/eval/conversations/${c.conversation_id}/messages`, payload: { text: "hmm" } });
    expect(called).toBe(1);
    await rt.close();
  });
});

describe("templates", () => {
  it("no template, in any language, promises refunds, discounts or free delivery", () => {
    const promise =
      /(we|i) (will|can|'ll) (refund|give you a discount|offer free)|\d+\s*% (off|discount)|free delivery for you|पैसे वापस कर देंगे|छूट देंगे|தள்ளுபடி தருவோம்/i;
    for (const key of TEMPLATE_KEYS) {
      for (const lang of LANGS) {
        const text = render(key, lang, { first: "A", brand: "B", items: "I", amount: 1, date: "D", slot: "S", options: "O", question: "Q", ops: "1800" });
        expect(text, `${key}/${lang}`).not.toMatch(promise);
        expect(text.length, `${key}/${lang}`).toBeGreaterThan(0);
      }
    }
  });
});
