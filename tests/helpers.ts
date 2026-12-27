import { loadConfig } from "../src/config.js";
import { createRuntime, type RuntimeOptions } from "../src/app.js";
import { createLogger } from "../src/core/logger.js";
import { resolveBrandConfig } from "../src/core/brands.js";
import type { StepContext } from "../src/agent/machine.js";

/** Monday 21 Dec 2026, 11:30 IST. */
export const MONDAY = new Date("2026-12-21T06:00:00Z");

export function ctxFor(reasonCode: string, now = MONDAY, overrides: Partial<StepContext["brand"]> = {}): StepContext {
  return {
    now,
    ndr: { reasonCode, brand: "boAt", customerFirstName: "Asha", items: "Trimmer", amount: 649, city: "Pune", courierRemark: "Pincode mismatch" },
    brand: { ...resolveBrandConfig("boAt", undefined), ...overrides },
    opsContact: "1800-123-4567",
  };
}

export async function testRuntime(env: Record<string, string> = {}, opts: RuntimeOptions = {}) {
  const config = loadConfig({
    TMS_BASE_URL: "mock",
    DATA_DIR: "memory://",
    EVAL_HOOKS_ENABLED: "1",
    LLM_ENABLED: "0",
    POLL_ENABLED: "0",
    LOG_LEVEL: "silent",
    // Tests replace sleep() with a no-op, so the real 28/min window would never drain.
    TMS_RATE_LIMIT_PER_MIN: "100000",
    ...env,
  } as NodeJS.ProcessEnv);
  return createRuntime(config, { logger: createLogger("silent"), sleep: async () => {}, pollPageDelayMs: 0, ...opts });
}
