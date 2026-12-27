/**
 * Composition root: wires config -> db -> TMS -> agent -> HTTP. Used by main.ts, the tests
 * and the eval harness, so all three run exactly the same code.
 */
import { llmConfigured, type Config } from "./config.js";
import { createLogger, type Logger } from "./core/logger.js";
import { EventBus } from "./core/events.js";
import { Ingestor } from "./core/ingest.js";
import { Orchestrator } from "./core/orchestrator.js";
import { Scheduler } from "./core/scheduler.js";
import type { Clock } from "./core/time.js";
import { openDb, type Db } from "./db/index.js";
import { Repo } from "./db/repo.js";
import { LlmClassifier } from "./agent/nlu/llm.js";
import { TmsClientRegistry } from "./tms/client.js";
import { MockTms, NO_FAULTS, type FaultConfig } from "./tms/mockTms.js";
import { buildApp } from "./api/server.js";

export interface Runtime {
  config: Config;
  logger: Logger;
  db: Db;
  repo: Repo;
  bus: EventBus;
  tms: TmsClientRegistry;
  mock: MockTms | null;
  orchestrator: Orchestrator;
  ingestor: Ingestor | null;
  scheduler: Scheduler;
  app: Awaited<ReturnType<typeof buildApp>>;
  close(): Promise<void>;
}

export interface RuntimeOptions {
  logger?: Logger;
  clock?: Clock;
  mockFaults?: Partial<FaultConfig>;
  /** Override the TMS transport (tests). */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  llm?: LlmClassifier | null;
  webDist?: string;
  pollPageDelayMs?: number;
}

export async function createRuntime(config: Config, opts: RuntimeOptions = {}): Promise<Runtime> {
  const logger = opts.logger ?? createLogger(config.LOG_LEVEL);
  const db = await openDb({ databaseUrl: config.DATABASE_URL || undefined, dataDir: config.DATA_DIR });
  const repo = new Repo(db);
  const bus = new EventBus();

  // TMS transport: real sandbox, or the in-process mock ("mock") for offline dev / tests.
  let mock: MockTms | null = null;
  let fetchImpl = opts.fetchImpl;
  let baseUrl = config.TMS_BASE_URL;
  if (config.TMS_BASE_URL === "mock") {
    mock = new MockTms({ ...NO_FAULTS, ...opts.mockFaults }, opts.clock);
    const m = mock;
    // Any key is accepted in mock mode: unknown keys get their own seeded tenant.
    fetchImpl = async (input, init) => {
      const key = new Headers(init?.headers).get("authorization")?.replace(/^Bearer\s+/i, "");
      if (key && !m.tenant(key)) m.createTenant("auto", key);
      return m.fetch(input, init);
    };
    baseUrl = "http://mock-tms.local";
  }
  const tms = new TmsClientRegistry({
    baseUrl,
    rateLimitPerMin: config.TMS_RATE_LIMIT_PER_MIN,
    timeoutMs: config.TMS_TIMEOUT_MS,
    maxRetries: config.TMS_MAX_RETRIES,
    logger,
    fetchImpl,
    sleep: opts.sleep,
  });

  const llm =
    opts.llm !== undefined
      ? opts.llm
      : llmConfigured(config)
        ? new LlmClassifier(
            {
              baseUrl: config.LLM_BASE_URL,
              apiKey: config.LLM_API_KEY,
              model: config.LLM_MODEL,
              timeoutMs: config.LLM_TIMEOUT_MS,
              reasoningEffort: config.LLM_REASONING_EFFORT || undefined,
              priceInPerM: config.LLM_PRICE_IN_PER_M,
              priceOutPerM: config.LLM_PRICE_OUT_PER_M,
            },
            logger,
          )
        : null;

  const orchestrator = new Orchestrator({ repo, tms, config, logger, bus, llm, clock: opts.clock });

  let ingestor: Ingestor | null = null;
  if (config.TMS_API_KEY) {
    const tenant = await repo.upsertTenant(config.TMS_API_KEY, "default", true);
    ingestor = new Ingestor({ repo, orchestrator, config, logger, bus }, tenant, tms.get(config.TMS_API_KEY), opts.pollPageDelayMs);
  }
  const scheduler = new Scheduler({ repo, orchestrator, config, logger, ingestor }, opts.clock);
  const app = await buildApp({ config, logger, db, repo, orchestrator, tms, bus, ingestor, scheduler, webDist: opts.webDist });

  return {
    config,
    logger,
    db,
    repo,
    bus,
    tms,
    mock,
    orchestrator,
    ingestor,
    scheduler,
    app,
    async close() {
      scheduler.stop();
      await app.close();
      await db.close();
    },
  };
}
