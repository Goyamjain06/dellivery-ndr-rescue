import { z } from "zod";

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const num = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : Number(v)))
    .pipe(z.number().finite());

const schema = z.object({
  PORT: num(8080),
  HOST: z.string().default("0.0.0.0"),
  NODE_ENV: z.string().default("development"),
  LOG_LEVEL: z.string().default("info"),
  /** Public URL of this deployment (Render sets RENDER_EXTERNAL_URL automatically). */
  PUBLIC_BASE_URL: z.string().default(process.env.RENDER_EXTERNAL_URL ?? "http://localhost:8080"),

  /** Postgres URL. Empty = embedded Postgres (PGlite) stored in DATA_DIR. */
  DATABASE_URL: z.string().default(""),
  DATA_DIR: z.string().default("./data/pglite"),

  /** TMS sandbox. Use "mock" to run against the built-in mock TMS (dev/tests). */
  TMS_BASE_URL: z.string().default("https://d2fx6o52qv8n2b.cloudfront.net"),
  TMS_API_KEY: z.string().default(""),
  TMS_RATE_LIMIT_PER_MIN: num(28),
  TMS_TIMEOUT_MS: num(10_000),
  TMS_MAX_RETRIES: num(6),

  /** Ingestion: poll the NDR feed (the webhook is known to drop events). */
  POLL_ENABLED: bool(true),
  POLL_INTERVAL_SEC: num(120),
  /** Start conversations automatically for NDRs that arrive after boot. */
  AUTO_CONTACT_NEW: bool(true),
  /** Backfill NDRs already open at boot into the console without messaging them. */
  BACKFILL_ON_BOOT: bool(true),

  /** Follow-up policy. Brief: one reminder, then hand to the ops desk. */
  REMINDER_AFTER_MIN: num(30),
  HANDOFF_AFTER_REMINDER_MIN: num(60),
  SCHEDULER_TICK_SEC: num(15),

  /** Test hooks used by the automated evaluation. */
  EVAL_HOOKS_ENABLED: bool(false),

  /** LLM fallback for messages the rules engine cannot classify. OpenAI-compatible. */
  LLM_ENABLED: bool(true),
  LLM_BASE_URL: z.string().default("https://generativelanguage.googleapis.com/v1beta/openai"),
  LLM_API_KEY: z.string().default(""),
  LLM_MODEL: z.string().default("gemini-3.5-flash-lite"),
  /** Sent as reasoning_effort when set (Gemini 3 models always think; keep it low for a classifier). */
  LLM_REASONING_EFFORT: z.string().default("low"),
  LLM_TIMEOUT_MS: num(8_000),
  /** USD per 1M tokens, for cost reporting. Defaults approximate a flash-lite class model. */
  LLM_PRICE_IN_PER_M: num(0.1),
  LLM_PRICE_OUT_PER_M: num(0.4),
  USD_INR: num(86),
  /** Meta rate card, India, per delivered utility/service message (INR). */
  WHATSAPP_INR_PER_MESSAGE: num(0.115),

  /** Ops console auth. Empty = open (local dev only). */
  CONSOLE_TOKEN: z.string().default(""),
  OPS_CONTACT: z.string().default("1800-123-4567"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // The in-process mock has no real rate limit unless faults enable one; don't throttle local dev.
  if (env.TMS_BASE_URL === "mock" && !env.TMS_RATE_LIMIT_PER_MIN) env = { ...env, TMS_RATE_LIMIT_PER_MIN: "600" };
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}

export const llmConfigured = (c: Config) => c.LLM_ENABLED && c.LLM_API_KEY.length > 0;
