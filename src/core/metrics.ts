import type { Config } from "../config.js";
import type { Db } from "../db/index.js";

export interface Metrics {
  window: { from: string | null; to: string };
  ndrs: { total: number; uncontacted: number };
  contacted: number;
  replied: number;
  replyRate: number;
  resolved: number;
  rescued: number;
  rescuedPct: number;
  rto: number;
  optedOut: number;
  closedPolitely: number;
  needsOps: number;
  inProgress: number;
  humanTakeovers: number;
  timeToResolve: { medianMin: number | null; p90Min: number | null };
  firstResponse: { medianMin: number | null };
  outcomes: Record<string, number>;
  byReason: { reason: string; contacted: number; rescued: number }[];
  byLanguage: { lang: string; contacted: number; rescued: number }[];
  writebacks: { succeeded: number; retrying: number; rejected: number; blocked: number; failed: number; verifiedByReadback: number };
  cost: {
    llmCalls: number;
    llmUsd: number;
    llmInr: number;
    whatsappMessages: number;
    whatsappInr: number;
    totalInr: number;
    perRescuedInr: number | null;
    rtoCostAvoidedInr: number;
  };
}

const RESCUE_ACTIONS = ["reattempt", "address_update", "prepaid"];

/**
 * Metrics the brief asks for: contacted, resolved, rescued %, time to resolve, and ₹ per
 * rescued shipment. "Rescued" = a reattempt, corrected address or prepaid switch was written
 * to the TMS (the shipment stays on the road instead of returning).
 */
export async function computeMetrics(db: Db, config: Config, opts: { includeEval?: boolean; sinceIso?: string | null } = {}): Promise<Metrics> {
  const evalFilter = opts.includeEval ? "TRUE" : "NOT c.is_eval";
  const since = opts.sinceIso ?? null;
  const conv = `FROM conversations c WHERE ${evalFilter} AND ($1::timestamptz IS NULL OR c.created_at >= $1)`;

  const [base] = await db.query<Record<string, number>>(
    `SELECT
       count(*) FILTER (WHERE first_contact_at IS NOT NULL)::int AS contacted,
       count(*) FILTER (WHERE first_reply_at IS NOT NULL AND first_contact_at IS NOT NULL)::int AS replied,
       count(*) FILTER (WHERE status IN ('resolved','closed','opted_out') AND first_contact_at IS NOT NULL)::int AS resolved,
       count(*) FILTER (WHERE status='resolved' AND outcome->>'action' = ANY($2))::int AS rescued,
       count(*) FILTER (WHERE status='resolved' AND outcome->>'action'='rto')::int AS rto,
       count(*) FILTER (WHERE status='opted_out' AND first_contact_at IS NOT NULL)::int AS opted_out,
       count(*) FILTER (WHERE status='closed')::int AS closed,
       count(*) FILTER (WHERE status='needs_ops')::int AS needs_ops,
       count(*) FILTER (WHERE status IN ('awaiting_reply','collecting','awaiting_confirmation','writing'))::int AS in_progress,
       count(*) FILTER (WHERE mode='human' OR assignee IS NOT NULL)::int AS takeovers,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (resolved_at - first_contact_at))/60) FILTER (WHERE resolved_at IS NOT NULL AND first_contact_at IS NOT NULL) AS ttr_median,
       percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (resolved_at - first_contact_at))/60) FILTER (WHERE resolved_at IS NOT NULL AND first_contact_at IS NOT NULL) AS ttr_p90,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_contact_at - created_at))/60) FILTER (WHERE first_contact_at IS NOT NULL) AS first_contact_median
     ${conv}`,
    [since, RESCUE_ACTIONS],
  );
  const b = base ?? {};
  const outcomesRows = await db.query<{ action: string; n: number }>(
    `SELECT outcome->>'action' AS action, count(*)::int AS n ${conv} AND outcome IS NOT NULL GROUP BY 1`,
    [since],
  );
  const byReason = await db.query<{ reason: string; contacted: number; rescued: number }>(
    `SELECT reason_code AS reason, count(*) FILTER (WHERE first_contact_at IS NOT NULL)::int AS contacted,
            count(*) FILTER (WHERE status='resolved' AND outcome->>'action' = ANY($2))::int AS rescued
       ${conv} GROUP BY 1 ORDER BY 2 DESC`,
    [since, RESCUE_ACTIONS],
  );
  const byLanguage = await db.query<{ lang: string; contacted: number; rescued: number }>(
    `SELECT lang, count(*) FILTER (WHERE first_contact_at IS NOT NULL)::int AS contacted,
            count(*) FILTER (WHERE status='resolved' AND outcome->>'action' = ANY($2))::int AS rescued
       ${conv} GROUP BY 1 ORDER BY 2 DESC`,
    [since, RESCUE_ACTIONS],
  );
  const [wb] = await db.query<Record<string, number>>(
    `SELECT count(*) FILTER (WHERE w.status='succeeded')::int AS succeeded,
            count(*) FILTER (WHERE w.status='retrying')::int AS retrying,
            count(*) FILTER (WHERE w.status='rejected')::int AS rejected,
            count(*) FILTER (WHERE w.status='blocked')::int AS blocked,
            count(*) FILTER (WHERE w.status='failed')::int AS failed,
            count(*) FILTER (WHERE w.last_error LIKE 'response lost%')::int AS verified
       FROM writebacks w JOIN conversations c ON c.id = w.conversation_id
      WHERE ${evalFilter} AND ($1::timestamptz IS NULL OR c.created_at >= $1)`,
    [since],
  );
  const [llm] = await db.query<{ calls: number; usd: number }>(
    `SELECT count(*)::int AS calls, COALESCE(sum(l.cost_usd),0)::float AS usd
       FROM llm_calls l JOIN conversations c ON c.id = l.conversation_id
      WHERE ${evalFilter} AND ($1::timestamptz IS NULL OR c.created_at >= $1)`,
    [since],
  );
  const [msgs] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.direction='out' AND ${evalFilter} AND ($1::timestamptz IS NULL OR c.created_at >= $1)`,
    [since],
  );
  const [ndrs] = await db.query<{ total: number; uncontacted: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.tenant_id=n.tenant_id AND c.ndr_id=n.ndr_id))::int AS uncontacted
       FROM ndrs n WHERE n.source <> 'eval'`,
  );

  const contacted = Number(b.contacted ?? 0);
  const rescued = Number(b.rescued ?? 0);
  const llmUsd = Number(llm?.usd ?? 0);
  const llmInr = llmUsd * config.USD_INR;
  const whatsappMessages = Number(msgs?.n ?? 0);
  const whatsappInr = whatsappMessages * config.WHATSAPP_INR_PER_MESSAGE;
  const totalInr = llmInr + whatsappInr;
  const round = (n: number | null | undefined, d = 1) => (n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) * 10 ** d) / 10 ** d);

  return {
    window: { from: since, to: new Date().toISOString() },
    ndrs: { total: ndrs?.total ?? 0, uncontacted: ndrs?.uncontacted ?? 0 },
    contacted,
    replied: Number(b.replied ?? 0),
    replyRate: contacted ? round((Number(b.replied) / contacted) * 100)! : 0,
    resolved: Number(b.resolved ?? 0),
    rescued,
    rescuedPct: contacted ? round((rescued / contacted) * 100)! : 0,
    rto: Number(b.rto ?? 0),
    optedOut: Number(b.opted_out ?? 0),
    closedPolitely: Number(b.closed ?? 0),
    needsOps: Number(b.needs_ops ?? 0),
    inProgress: Number(b.in_progress ?? 0),
    humanTakeovers: Number(b.takeovers ?? 0),
    timeToResolve: { medianMin: round(b.ttr_median), p90Min: round(b.ttr_p90) },
    firstResponse: { medianMin: round(b.first_contact_median) },
    outcomes: Object.fromEntries(outcomesRows.map((r) => [r.action, r.n])),
    byReason,
    byLanguage,
    writebacks: {
      succeeded: wb?.succeeded ?? 0,
      retrying: wb?.retrying ?? 0,
      rejected: wb?.rejected ?? 0,
      blocked: wb?.blocked ?? 0,
      failed: wb?.failed ?? 0,
      verifiedByReadback: wb?.verified ?? 0,
    },
    cost: {
      llmCalls: llm?.calls ?? 0,
      llmUsd: round(llmUsd, 4)!,
      llmInr: round(llmInr, 2)!,
      whatsappMessages,
      whatsappInr: round(whatsappInr, 2)!,
      totalInr: round(totalInr, 2)!,
      perRescuedInr: rescued ? round(totalInr / rescued, 2) : null,
      // Brief: each RTO costs the brand ₹150–200; use the midpoint.
      rtoCostAvoidedInr: rescued * 175,
    },
  };
}
