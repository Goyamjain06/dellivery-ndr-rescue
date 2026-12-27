import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { createRuntime } from "./app.js";

async function main() {
  // Local runs read .env; variables already set in the environment win.
  if (existsSync(".env")) process.loadEnvFile(".env");
  const config = loadConfig();
  const rt = await createRuntime(config);
  const { logger } = rt;

  await rt.app.listen({ port: config.PORT, host: config.HOST });
  rt.scheduler.start();
  logger.info(
    {
      port: config.PORT,
      db: rt.db.kind,
      tms: config.TMS_BASE_URL === "mock" ? "mock" : "sandbox",
      polling: Boolean(rt.ingestor && config.POLL_ENABLED),
      evalHooks: config.EVAL_HOOKS_ENABLED,
      llm: Boolean(config.LLM_ENABLED && config.LLM_API_KEY),
    },
    "ndr-rescue up",
  );

  // Register the TMS webhook when we have a public URL (polling remains the source of truth).
  if (rt.ingestor && config.PUBLIC_BASE_URL.startsWith("https://")) {
    rt.tms
      .get(config.TMS_API_KEY)
      .registerWebhook(`${config.PUBLIC_BASE_URL.replace(/\/$/, "")}/api/webhooks/tms`)
      .then(() => logger.info("tms webhook registered"))
      .catch((err: Error) => logger.warn({ err: err.message }, "webhook registration failed; polling only"));
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    await rt.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
