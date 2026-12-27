import type { Logger } from "pino";
import type { Config } from "../config.js";
import type { Repo } from "../db/repo.js";
import type { Ingestor } from "./ingest.js";
import type { Orchestrator } from "./orchestrator.js";

/**
 * Periodic jobs: one reminder after silence, hand-off to the desk after the reminder,
 * background retries of unconfirmed write-backs, and the NDR poll.
 */
export class Scheduler {
  private timers: NodeJS.Timeout[] = [];
  private ticking = false;

  constructor(
    private deps: { repo: Repo; orchestrator: Orchestrator; config: Config; logger: Logger; ingestor: Ingestor | null },
    private now: () => Date = () => new Date(),
  ) {}

  start() {
    const { config } = this.deps;
    this.timers.push(setInterval(() => void this.tick(), config.SCHEDULER_TICK_SEC * 1000));
    if (this.deps.ingestor && config.POLL_ENABLED) {
      setTimeout(() => void this.deps.ingestor!.pollOnce(), 2_000);
      this.timers.push(setInterval(() => void this.deps.ingestor!.pollOnce(), config.POLL_INTERVAL_SEC * 1000));
    }
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  async tick(): Promise<{ reminders: number; handoffs: number; retries: number }> {
    if (this.ticking) return { reminders: 0, handoffs: 0, retries: 0 };
    this.ticking = true;
    const { repo, orchestrator, config, logger } = this.deps;
    let reminders = 0;
    let handoffs = 0;
    let retries = 0;
    try {
      const now = this.now().getTime();
      for (const c of await repo.conversationsDueForReminder(new Date(now - config.REMINDER_AFTER_MIN * 60_000).toISOString())) {
        await orchestrator.sendReminder(c);
        reminders++;
      }
      for (const c of await repo.conversationsDueForHandoff(new Date(now - config.HANDOFF_AFTER_REMINDER_MIN * 60_000).toISOString())) {
        await orchestrator.handOffForNoReply(c);
        handoffs++;
      }
      for (const w of await repo.writebacksDue(new Date(now).toISOString())) {
        await orchestrator.retryWriteback(w.id);
        retries++;
      }
    } catch (err) {
      logger.error({ err: (err as Error).message }, "scheduler tick failed");
    } finally {
      this.ticking = false;
    }
    return { reminders, handoffs, retries };
  }
}
