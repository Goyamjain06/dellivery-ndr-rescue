/**
 * NDR ingestion. The kick-off call said the webhook drops events, so polling is the source
 * of truth and the webhook is a latency optimisation. Both paths dedupe on ndr_id.
 *
 * Probed feed behaviour: 50 per page (hard cap), new NDRs are appended at the END, and
 * NDRs leave the open feed once rescheduled/returned. So after one full backfill we only
 * read from the last page backwards until a page holds nothing new: ~2 requests per poll
 * instead of 40, leaving the 30 req/min budget for conversations. A full rescan runs every
 * FULL_SCAN_EVERY polls as a safety net.
 */
import type { Logger } from "pino";
import type { Config } from "../config.js";
import type { Repo, Tenant } from "../db/repo.js";
import type { TmsClient } from "../tms/client.js";
import type { NdrEvent } from "../tms/types.js";
import type { EventBus } from "./events.js";
import type { Orchestrator } from "./orchestrator.js";

const FULL_SCAN_EVERY = 15;
const PER_PAGE = 50;

export interface PollReport {
  at: string;
  mode: "full" | "tail";
  pagesRead: number;
  seen: number;
  inserted: number;
  contacted: number;
  error?: string;
}

export class Ingestor {
  private running = false;
  private polls = 0;
  private backfilled = false;
  lastPoll: PollReport | null = null;
  /** The last pass over every open page. Most polls only read the newest page, so `lastPoll.seen` is small. */
  lastFullPoll: PollReport | null = null;
  /** The pass under way. After a restart the full scan takes a few minutes, at the TMS rate limit. */
  current: PollReport | null = null;

  constructor(
    private deps: { repo: Repo; orchestrator: Orchestrator; config: Config; logger: Logger; bus: EventBus },
    readonly tenant: Tenant,
    private tms: TmsClient,
    private pageDelayMs = 2_000,
  ) {}

  async pollOnce(): Promise<PollReport | null> {
    if (this.running) return null;
    this.running = true;
    const firstPass = !this.backfilled;
    const mode: PollReport["mode"] = firstPass || this.polls % FULL_SCAN_EVERY === 0 ? "full" : "tail";
    const report: PollReport = { at: new Date().toISOString(), mode, pagesRead: 0, seen: 0, inserted: 0, contacted: 0 };
    this.current = report;
    this.polls++;
    try {
      const first = await this.tms.listNdrPage("open", 1, PER_PAGE);
      report.pagesRead++;
      const lastPage = Math.max(1, Math.ceil(first.total / PER_PAGE));
      if (mode === "full") {
        await this.consume(first.data, firstPass, report);
        for (let p = 2; p <= lastPage; p++) {
          await sleep(this.pageDelayMs);
          const page = await this.tms.listNdrPage("open", p, PER_PAGE);
          report.pagesRead++;
          await this.consume(page.data, firstPass, report);
          if (page.next_page === null) break;
        }
      } else {
        for (let p = lastPage; p >= 1; p--) {
          const page = p === 1 ? first : await this.tms.listNdrPage("open", p, PER_PAGE);
          if (p !== 1) report.pagesRead++;
          const fresh = await this.consume(page.data, false, report);
          if (fresh === 0) break; // everything at/below this point is already known
          if (p > 1) await sleep(this.pageDelayMs);
        }
      }
      this.backfilled = true;
      if (report.inserted) this.deps.bus.publish({ type: "ndr.ingested", count: report.inserted });
      this.deps.logger.info({ ...report }, "ndr poll complete");
    } catch (err) {
      report.error = (err as Error).message;
      this.deps.logger.error({ err: report.error, seen: report.seen }, "ndr poll failed; will resume next cycle");
    } finally {
      this.lastPoll = report;
      if (mode === "full" && !report.error) this.lastFullPoll = report;
      this.current = null;
      this.running = false;
    }
    return report;
  }

  /** Upsert a page; contact new NDRs unless this is the boot backfill. Returns how many were new. */
  private async consume(ndrs: NdrEvent[], backfill: boolean, report: PollReport): Promise<number> {
    let fresh = 0;
    for (const ndr of ndrs) {
      report.seen++;
      const isNew = await this.deps.repo.upsertNdr(this.tenant.id, ndr, backfill ? "backfill" : "poll");
      if (!isNew) continue;
      fresh++;
      report.inserted++;
      // The backlog that exists at boot goes to the console without messaging anyone (ops can bulk-start it);
      // every NDR that arrives after that is contacted straight away (brief: within 30 minutes).
      if (backfill && this.deps.config.BACKFILL_ON_BOOT) continue;
      if (await this.shouldAutoContact(ndr)) {
        await this.deps.orchestrator.startConversation(this.tenant, ndr, { source: "poll" });
        report.contacted++;
      }
    }
    return fresh;
  }

  /** Webhook path: same dedupe, contacts immediately. */
  async ingestOne(ndr: NdrEvent, source = "webhook"): Promise<{ inserted: boolean; conversationId?: string }> {
    const inserted = await this.deps.repo.upsertNdr(this.tenant.id, ndr, source);
    if (!inserted || !(await this.shouldAutoContact(ndr))) return { inserted };
    const { conversation } = await this.deps.orchestrator.startConversation(this.tenant, ndr, { source });
    this.deps.bus.publish({ type: "ndr.ingested", count: 1 });
    return { inserted, conversationId: conversation.id };
  }

  private async shouldAutoContact(ndr: NdrEvent): Promise<boolean> {
    if (!this.deps.config.AUTO_CONTACT_NEW) return false;
    const brand = await this.deps.orchestrator.brandConfig(ndr.brand);
    return brand.autoContact;
  }
}

const sleep = (ms: number) => new Promise((r) => (ms > 0 ? setTimeout(r, ms) : r(undefined)));
