import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, consoleStreamUrl, session, useEventStream, type ConvSummary, type Metrics, type QueueCounts } from "../lib/api";
import { linkTo, navigate } from "../lib/router";
import { minutes, rupees } from "../lib/format";
import { Queue, QUEUES, type QueueKey } from "./Queue";
import { ConversationView } from "./ConversationView";
import { Report } from "./Report";
import { Backlog } from "./Backlog";
import { Brands } from "./Brands";
import { SimulateDialog } from "./SimulateDialog";

type View = { kind: "queue"; queue: QueueKey; id: string | null } | { kind: "report" } | { kind: "backlog" } | { kind: "brands" };

function parse(path: string): View {
  const p = path.split("?")[0]!;
  if (p.startsWith("/report")) return { kind: "report" };
  if (p.startsWith("/backlog")) return { kind: "backlog" };
  if (p.startsWith("/brands")) return { kind: "brands" };
  const m = p.match(/^\/queue\/([\w-]+)(?:\/([\w-]+))?/);
  const queue = (m?.[1] as QueueKey) ?? "attention";
  return { kind: "queue", queue: QUEUES.some((q) => q.key === queue) ? queue : "attention", id: m?.[2] ?? null };
}

export function ConsoleApp({ path }: { path: string }) {
  const [auth, setAuth] = useState<"checking" | "ok" | "needed">("checking");
  const [showTests, setShowTests] = useState(true);
  const [counts, setCounts] = useState<QueueCounts | null>(null);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [backlog, setBacklog] = useState<number>(0);
  const [live, setLive] = useState(false);
  const [tick, setTick] = useState(0);
  const [simOpen, setSimOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const view = parse(path);

  useEffect(() => {
    api("/api/console/session")
      .then(() => setAuth("ok"))
      .catch((e) => setAuth(e instanceof ApiError && e.status === 401 ? "needed" : "ok"));
  }, []);

  const loadShift = useCallback(async () => {
    const [m, b, q] = await Promise.all([
      api<Metrics>(`/api/console/metrics?include_eval=${showTests ? 1 : 0}`),
      api<{ uncontacted: number }>(`/api/console/ndrs?limit=1`).catch(() => ({ uncontacted: 0 })),
      api<{ counts: QueueCounts }>(`/api/console/conversations?limit=1&include_eval=${showTests ? 1 : 0}`).catch(() => null),
    ]);
    setMetrics(m);
    setBacklog(b.uncontacted);
    if (q) setCounts(q.counts);
  }, [showTests]);

  useEffect(() => {
    if (auth === "ok") void loadShift();
  }, [auth, loadShift, tick]);

  // Live updates: coalesce bursts of events into one refresh.
  const pending = useRef<number | null>(null);
  useEventStream(
    auth === "ok" ? consoleStreamUrl() : null,
    () => {
      if (pending.current) return;
      pending.current = window.setTimeout(() => {
        pending.current = null;
        setTick((t) => t + 1);
      }, 400);
    },
    setLive,
  );

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  if (auth === "checking") return null;
  if (auth === "needed") return <Login onDone={() => setAuth("ok")} />;

  const goodTtr = metrics?.timeToResolve.medianMin != null && metrics.timeToResolve.medianMin <= 120;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brandmark">
          <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
            <g fill="currentColor">
              <rect x="5" y="6" width="2" height="20" />
              <rect x="9" y="6" width="1" height="20" />
              <rect x="12" y="6" width="3" height="20" />
              <rect x="17" y="6" width="1" height="20" />
              <rect x="20" y="6" width="3" height="20" />
              <rect x="25" y="6" width="2" height="20" />
            </g>
          </svg>
          <div>
            <strong>Dellivery</strong> <span>NDR desk</span>
          </div>
        </div>
        <div className="shift" aria-label="Shift summary">
          <div title="Customers we messaged">
            <b>{metrics?.contacted ?? "–"}</b>
            <small>contacted</small>
          </div>
          <div title="Share who wrote back">
            <b>{metrics ? `${metrics.replyRate}%` : "–"}</b>
            <small>replied</small>
          </div>
          <div className="good" title="Re-attempt booked, address fixed or switched to prepaid, as a share of contacted">
            <b>{metrics ? `${metrics.rescuedPct}%` : "–"}</b>
            <small>rescued ({metrics?.rescued ?? 0})</small>
          </div>
          <div className={goodTtr ? "good" : ""} title="Median time from first message to outcome in the TMS. Target: under 2 hours">
            <b>{minutes(metrics?.timeToResolve.medianMin)}</b>
            <small>median time to resolve</small>
          </div>
          <div title="WhatsApp messages + LLM, divided by rescued shipments. Finance line: ₹10">
            <b>{rupees(metrics?.cost.perRescuedInr)}</b>
            <small>cost per rescue</small>
          </div>
        </div>
        <div className="topbar-actions">
          <span
            className={`live-dot ${live ? "" : "off"}`}
            title={live ? "Live updates on" : "Reconnecting to live updates…"}
            role="img"
            aria-label={live ? "Live" : "Offline"}
          />
          <button className="btn secondary" onClick={() => setSimOpen(true)}>
            Simulate a failed delivery
          </button>
        </div>
      </header>

      <div className={`desk ${view.kind === "queue" ? "" : "wide"} ${view.kind === "queue" && view.id ? "has-selection" : ""}`}>
        <aside className="rail">
          <div>
            <h2>Conversations</h2>
            <nav aria-label="Queues">
              {QUEUES.map((q) => {
                const n = counts?.[q.countKey];
                const current = view.kind === "queue" && view.queue === q.key;
                return (
                  <a
                    key={q.key}
                    {...linkTo(`/queue/${q.key}`)}
                    aria-current={current ? "page" : undefined}
                    className={q.key === "attention" && n ? "urgent" : ""}
                  >
                    {q.label}
                    <span className="count">{n ?? ""}</span>
                  </a>
                );
              })}
            </nav>
          </div>
          <div>
            <h2>Desk</h2>
            <nav aria-label="Desk">
              <a {...linkTo("/report")} aria-current={view.kind === "report" ? "page" : undefined}>
                Pilot report
              </a>
              <a {...linkTo("/backlog")} aria-current={view.kind === "backlog" ? "page" : undefined}>
                Not yet contacted <span className="count">{backlog || ""}</span>
              </a>
              <a {...linkTo("/brands")} aria-current={view.kind === "brands" ? "page" : undefined}>
                Brand settings
              </a>
            </nav>
          </div>
          <label className="toggle">
            <input type="checkbox" checked={showTests} onChange={(e) => setShowTests(e.target.checked)} />
            Include test conversations
          </label>
        </aside>

        {view.kind === "queue" && (
          <>
            <Queue queue={view.queue} selectedId={view.id} includeEval={showTests} refreshKey={tick} onCounts={setCounts} />
            <main className="detail">
              {view.id ? (
                <ConversationView id={view.id} refreshKey={tick} backTo={`/queue/${view.queue}`} onToast={setToast} />
              ) : (
                <div className="empty">
                  <h2>Pick a conversation</h2>
                  <p>Conversations that need a person sit at the top of "Needs a person". Everything else the bot is handling.</p>
                </div>
              )}
            </main>
          </>
        )}
        {view.kind === "report" && <Report metrics={metrics} />}
        {view.kind === "backlog" && <Backlog refreshKey={tick} onToast={setToast} />}
        {view.kind === "brands" && <Brands onToast={setToast} />}
      </div>

      {simOpen && (
        <SimulateDialog
          onClose={() => setSimOpen(false)}
          onCreated={(id, chatUrl) => {
            setSimOpen(false);
            window.open(chatUrl, "_blank", "noopener");
            navigate(`/queue/active/${id}`);
            setToast("Customer chat opened in a new tab. Reply there as the customer.");
          }}
        />
      )}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="login">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          session.setToken(token.trim());
          try {
            await api("/api/console/session");
            onDone();
          } catch {
            setError("That access code didn't work. Check it with your team lead.");
          }
        }}
      >
        <h1>NDR desk</h1>
        <label className="field">
          <span>Desk access code</span>
          <input className="input" type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} />
        </label>
        {error && <div className="result err">{error}</div>}
        <button className="btn" type="submit" disabled={!token.trim()}>
          Open the desk
        </button>
      </form>
    </div>
  );
}

export type { ConvSummary };
