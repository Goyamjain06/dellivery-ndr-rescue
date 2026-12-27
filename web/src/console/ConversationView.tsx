import { useEffect, useMemo, useRef, useState } from "react";
import { api, session, type ConversationDetail, type Outcome } from "../lib/api";
import { linkTo } from "../lib/router";
import { bookableDates, clock, describeOutcome, formatDay, LANGUAGE_NAMES, OPS_REASONS, REASONS, statusOf, timelineText, timelineTone } from "../lib/format";
import { Barcode } from "./Barcode";

export function ConversationView({ id, refreshKey, backTo, onToast }: { id: string; refreshKey: number; backTo: string; onToast: (s: string) => void }) {
  const [data, setData] = useState<ConversationDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agent, setAgent] = useState(session.agent() || "");
  const [askName, setAskName] = useState<null | (() => void)>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const load = () =>
    api<ConversationDetail>(`/api/console/conversations/${id}`)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    setData(null);
    void load();
  }, [id]);
  useEffect(() => {
    if (refreshKey) void load();
  }, [refreshKey]);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [data?.messages.length]);

  const withAgent = (fn: (name: string) => Promise<void>) => () => {
    if (agent) return void fn(agent);
    setAskName(() => () => fn(session.agent()));
  };

  if (error)
    return (
      <div className="empty">
        <h2>Couldn't load this conversation</h2>
        <p>{error}</p>
      </div>
    );
  if (!data)
    return (
      <div className="empty">
        <p>Loading…</p>
      </div>
    );

  const c = data.conversation;
  const st = statusOf(c);
  const human = c.mode === "human";
  const optedOut = c.status === "opted_out";

  const takeover = withAgent(async (name) => {
    await api(`/api/console/conversations/${id}/takeover`, { method: "POST", body: { agent: name } });
    onToast("You own this chat now. The bot won't reply until you hand it back.");
    await load();
  });
  const release = withAgent(async (name) => {
    await api(`/api/console/conversations/${id}/release`, { method: "POST", body: { agent: name } });
    onToast("Handed back to the bot.");
    await load();
  });

  return (
    <div className="convo">
      <section className="thread" aria-label="Conversation">
        <header className="thread-head">
          <div>
            <a className="btn ghost back-link" {...linkTo(backTo)}>
              Back
            </a>
            <h2>
              <span className="condensed">{c.awb}</span>
              <span className={`stamp ${st.tone}`}>{st.label}</span>
            </h2>
            <div className="sub">
              {c.customer} · {c.brand} · {REASONS[c.reason_code] ?? c.reason_code} · replying in {LANGUAGE_NAMES[c.lang] ?? c.lang}
            </div>
          </div>
          <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
            <a className="btn secondary" href={c.chat_url} target="_blank" rel="noopener">
              Open customer view
            </a>
            {!optedOut &&
              (human ? (
                <button className="btn secondary" onClick={release}>
                  Hand back to bot
                </button>
              ) : (
                <button className="btn" onClick={takeover}>
                  Take over chat
                </button>
              ))}
          </div>
        </header>

        <div>
          {c.status === "needs_ops" && c.ops_reason && !human && (
            <div className="banner attention">
              <b>{OPS_REASONS[c.ops_reason] ?? c.ops_reason}.</b> Take over to reply, or record the outcome on the right once you've spoken to the customer.
            </div>
          )}
          {human && <div className="banner attention">{c.assignee ?? "An agent"} owns this chat. The bot is silent; customer messages wait for you.</div>}
          {optedOut && <div className="banner quiet">The customer opted out. No one can message them about this order.</div>}
          {c.outcome && c.status === "resolved" && <div className="banner quiet">TMS updated: {describeOutcome(c.outcome)}.</div>}
        </div>

        <div className="messages" ref={scroller} aria-live="polite">
          {data.messages.map((m, i) => {
            const prev = data.messages[i - 1];
            const day = new Date(m.at).toDateString();
            const showDay = !prev || new Date(prev.at).toDateString() !== day;
            return (
              <FragmentWithDay
                key={m.id}
                day={showDay ? new Date(m.at).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short" }) : null}
              >
                <div className={`bubble ${m.author}`}>
                  {m.text}
                  <div className="meta">
                    <span className="who">
                      {m.author === "customer"
                        ? "Customer"
                        : m.author === "ops"
                          ? String(m.meta?.agent ?? "Agent")
                          : m.meta?.kind === "reminder"
                            ? "Bot · reminder"
                            : "Bot"}
                    </span>
                    <time dateTime={m.at}>{clock(m.at)}</time>
                  </div>
                </div>
              </FragmentWithDay>
            );
          })}
          {data.messages.length === 0 && (
            <div className="empty">
              <p>No messages. The customer had opted out before we could contact them.</p>
            </div>
          )}
        </div>

        <Composer id={id} human={human} optedOut={optedOut} agent={agent} onSent={load} onTakeover={takeover} />
      </section>

      <aside className="side" aria-label="Shipment">
        {data.shipment && <ShippingLabel s={data.shipment} updated={c.outcome?.action === "address_update" ? c.outcome : null} />}
        {!optedOut && c.status !== "resolved" && data.shipment && (
          <RecordOutcome
            id={id}
            city={data.shipment.address.city}
            agentGate={withAgent}
            onDone={async (msg) => {
              onToast(msg);
              await load();
            }}
          />
        )}
        {data.writebacks.length > 0 && (
          <div>
            <h3>TMS updates</h3>
            <div style={{ display: "grid", gap: "0.4rem" }}>
              {data.writebacks.map((w) => (
                <div key={w.id} className="writeback">
                  <span>
                    <b>{w.action}</b> · {w.status} · {w.attempts} {w.attempts === 1 ? "try" : "tries"} · by {w.actor}
                  </span>
                  {w.last_error && <span>{w.last_error}</span>}
                  <code title="Sent as the Idempotency-Key header on every retry">{w.idempotency_key}</code>
                </div>
              ))}
            </div>
          </div>
        )}
        <div>
          <h3>Shipment timeline</h3>
          <ol className="timeline">
            {data.timeline.map((e) => (
              <li key={e.id} className={timelineTone(e.type)}>
                {timelineText(e.type, e.detail)}
                <time dateTime={e.at}>
                  {new Date(e.at).toLocaleString("en-IN", {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                    hour12: false,
                    timeZone: "Asia/Kolkata",
                  })}
                </time>
              </li>
            ))}
          </ol>
        </div>
      </aside>

      {askName && (
        <AgentNameDialog
          onCancel={() => setAskName(null)}
          onSave={(name) => {
            session.setAgent(name);
            setAgent(name);
            const run = askName;
            setAskName(null);
            run();
          }}
        />
      )}
    </div>
  );
}

function FragmentWithDay({ day, children }: { day: string | null; children: React.ReactNode }) {
  return (
    <>
      {day && <div className="day">{day}</div>}
      {children}
    </>
  );
}

function ShippingLabel({ s, updated }: { s: NonNullable<ConversationDetail["shipment"]>; updated: Outcome | null }) {
  return (
    <div className="label" aria-label="Shipping label">
      <div className="label-top">
        <strong>{s.brand}</strong>
        <span className="cod">{s.payment_mode === "COD" ? `COD ₹${s.cod_amount}` : s.payment_mode}</span>
      </div>
      <Barcode value={s.awb} />
      <div className="barcode-num">{s.awb}</div>
      <dl>
        <dt>Customer</dt>
        <dd>
          {s.customer.name} · {s.customer.phone}
        </dd>
        <dt>Address</dt>
        <dd>
          <span className={updated ? "struck" : ""}>
            {s.address.line1}
            {s.address.landmark ? `, near ${s.address.landmark}` : ""}, {s.address.city} {s.address.pincode}
          </span>
        </dd>
        {updated && (
          <>
            <dt>New address</dt>
            <dd className="new-address">
              {updated.line1}
              {updated.landmark ? `, near ${updated.landmark}` : ""}, {updated.city} {updated.pincode}
            </dd>
          </>
        )}
        <dt>Items</dt>
        <dd>{s.items.map((i) => `${i.qty} × ${i.name}`).join(", ")}</dd>
        <dt>Attempt</dt>
        <dd>
          {s.attempt_no} ·{" "}
          {new Date(s.attempted_at).toLocaleString("en-IN", {
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
            timeZone: "Asia/Kolkata",
          })}
        </dd>
        <dt>NDR</dt>
        <dd className="condensed">{s.ndr_id}</dd>
      </dl>
      <div className="remark">Courier: “{s.courier_remark}”</div>
    </div>
  );
}

function Composer(props: { id: string; human: boolean; optedOut: boolean; agent: string; onSent: () => Promise<void>; onTakeover: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (props.optedOut)
    return (
      <div className="composer">
        <div className="note">Messaging is blocked for opted-out customers.</div>
      </div>
    );
  if (!props.human)
    return (
      <div className="composer">
        <div className="note">
          <span>The bot is replying. Take over to write to the customer yourself.</span>
          <button className="btn secondary" onClick={props.onTakeover}>
            Take over chat
          </button>
        </div>
      </div>
    );
  return (
    <div className="composer">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!text.trim()) return;
          setBusy(true);
          try {
            await api(`/api/console/conversations/${props.id}/messages`, { method: "POST", body: { agent: props.agent || "NDR desk", text } });
            setText("");
            setError(null);
            await props.onSent();
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="visually-hidden" htmlFor="reply">
          Reply to customer
        </label>
        <textarea
          id="reply"
          className="textarea"
          rows={2}
          placeholder={`Reply as ${props.agent || "NDR desk"}. Don't promise refunds or discounts.`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              (e.currentTarget.form as HTMLFormElement).requestSubmit();
            }
          }}
        />
        <button className="btn carbon" disabled={busy || !text.trim()}>
          Send
        </button>
      </form>
      {error && <div className="result err">{error}</div>}
    </div>
  );
}

const ACTIONS: { key: Outcome["action"]; label: string }[] = [
  { key: "reattempt", label: "Re-deliver" },
  { key: "address_update", label: "Fix address" },
  { key: "prepaid", label: "Prepaid" },
  { key: "rto", label: "Return" },
];

function RecordOutcome({
  id,
  city,
  agentGate,
  onDone,
}: {
  id: string;
  city: string;
  agentGate: (fn: (name: string) => Promise<void>) => () => void;
  onDone: (msg: string) => Promise<void>;
}) {
  const dates = useMemo(() => bookableDates(), []);
  const [action, setAction] = useState<Outcome["action"]>("reattempt");
  const [date, setDate] = useState(dates[1] ?? dates[0]!);
  const [slot, setSlot] = useState("morning");
  const [line1, setLine1] = useState("");
  const [landmark, setLandmark] = useState("");
  const [pincode, setPincode] = useState("");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const outcome: Outcome =
    action === "reattempt"
      ? { action, date, slot }
      : action === "address_update"
        ? { action, line1, landmark, pincode, city }
        : action === "rto"
          ? { action, reason: "Confirmed by NDR desk" }
          : { action };
  const valid = action !== "address_update" || (line1.trim().length > 2 && /^\d{6}$/.test(pincode));

  const submit = agentGate(async (name) => {
    setBusy(true);
    try {
      const r = await api<{ result: { ok: boolean; kind?: string; code?: string; reason?: string } }>(`/api/console/conversations/${id}/actions`, {
        method: "POST",
        body: { agent: name, outcome, notify_customer: notify },
      });
      if (r.result.ok) {
        setResult({ ok: true, text: "TMS updated." });
        await onDone(`TMS updated: ${describeOutcome(outcome)}`);
      } else {
        const why =
          r.result.kind === "rejected"
            ? `TMS rejected it (${r.result.code}).`
            : r.result.kind === "blocked"
              ? `Not sent: ${r.result.reason}.`
              : "TMS didn't answer. It will retry with the same key; no double booking.";
        setResult({ ok: false, text: why });
      }
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  });

  return (
    <div className="outcome-card">
      <h3 style={{ margin: 0 }}>Record outcome</h3>
      <div className="segmented" role="group" aria-label="Outcome">
        {ACTIONS.map((a) => (
          <button
            key={a.key}
            type="button"
            aria-pressed={action === a.key}
            onClick={() => {
              setAction(a.key);
              setResult(null);
            }}
          >
            {a.label}
          </button>
        ))}
      </div>
      {action === "reattempt" && (
        <div className="grid2">
          <label className="field">
            <span>Day</span>
            <select className="select" value={date} onChange={(e) => setDate(e.target.value)}>
              {dates.map((d) => (
                <option key={d} value={d}>
                  {formatDay(d)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Slot</span>
            <select className="select" value={slot} onChange={(e) => setSlot(e.target.value)}>
              <option value="morning">Morning</option>
              <option value="afternoon">Afternoon</option>
              <option value="evening">Evening</option>
            </select>
          </label>
        </div>
      )}
      {action === "address_update" && (
        <>
          <label className="field">
            <span>House / flat, street</span>
            <input className="input" value={line1} onChange={(e) => setLine1(e.target.value)} />
          </label>
          <div className="grid2">
            <label className="field">
              <span>Landmark</span>
              <input className="input" value={landmark} onChange={(e) => setLandmark(e.target.value)} />
            </label>
            <label className="field">
              <span>Pincode</span>
              <input className="input" inputMode="numeric" maxLength={6} value={pincode} onChange={(e) => setPincode(e.target.value.replace(/\D/g, ""))} />
            </label>
          </div>
        </>
      )}
      {action === "prepaid" && (
        <p className="muted" style={{ margin: 0, fontSize: "0.85rem" }}>
          The TMS sends the customer a payment link. No discount can be offered.
        </p>
      )}
      {action === "rto" && (
        <p className="muted" style={{ margin: 0, fontSize: "0.85rem" }}>
          The shipment goes back to the brand. Use only when the customer confirms they don't want it.
        </p>
      )}
      <label className="toggle" style={{ display: "flex", gap: "0.4rem", fontSize: "0.85rem", alignItems: "center" }}>
        <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Send the customer a confirmation
      </label>
      <button className={`btn ${action === "rto" ? "danger" : ""}`} disabled={busy || !valid} onClick={submit}>
        {busy ? "Updating TMS…" : action === "rto" ? "Confirm return" : "Update TMS"}
      </button>
      {result && <div className={`result ${result.ok ? "ok" : "err"}`}>{result.text}</div>}
    </div>
  );
}

function AgentNameDialog({ onSave, onCancel }: { onSave: (n: string) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-labelledby="agent-title" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
      <form
        className="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onSave(name.trim());
        }}
      >
        <h2 id="agent-title">Who's on the desk?</h2>
        <p className="muted" style={{ margin: 0 }}>
          Your name is shown on messages you send and on every TMS change you make.
        </p>
        <label className="field">
          <span>Your name</span>
          <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn" disabled={!name.trim()}>
            Continue
          </button>
        </div>
      </form>
    </div>
  );
}
