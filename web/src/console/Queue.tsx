import { useEffect, useState } from "react";
import { api, type ConvSummary, type QueueCounts } from "../lib/api";
import { linkTo } from "../lib/router";
import { describeOutcome, LANGUAGE_NAMES, OPS_REASONS, REASONS, statusOf, timeAgo } from "../lib/format";

export type QueueKey = "attention" | "active" | "rescued" | "returned" | "closed" | "optedout" | "all";

export const QUEUES: { key: QueueKey; label: string; countKey: keyof QueueCounts; params: Record<string, string> }[] = [
  { key: "attention", label: "Needs a person", countKey: "needs_ops", params: { status: "needs_ops" } },
  { key: "active", label: "Bot is handling", countKey: "active", params: { status: "active" } },
  { key: "rescued", label: "Rescued", countKey: "rescued", params: { outcome: "rescued" } },
  { key: "returned", label: "Returning to seller", countKey: "rto", params: { outcome: "rto" } },
  { key: "closed", label: "Closed politely", countKey: "closed", params: { status: "closed" } },
  { key: "optedout", label: "Opted out", countKey: "opted_out", params: { status: "opted_out" } },
  { key: "all", label: "All", countKey: "all", params: {} },
];

const PAGE = 50;

export function Queue(props: { queue: QueueKey; selectedId: string | null; includeEval: boolean; refreshKey: number; onCounts: (c: QueueCounts) => void }) {
  const q = QUEUES.find((x) => x.key === props.queue)!;
  const [rows, setRows] = useState<ConvSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState("");
  const [reason, setReason] = useState("");
  const [lang, setLang] = useState("");
  const [brand, setBrand] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [brands, setBrands] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ brands: { brand: string }[] }>("/api/console/brands")
      .then((r) => setBrands(r.brands.map((b) => b.brand)))
      .catch(() => undefined);
  }, []);

  useEffect(() => setLimit(PAGE), [props.queue, search, reason, lang, brand]);

  useEffect(() => {
    const params = new URLSearchParams({ ...q.params, limit: String(limit), include_eval: props.includeEval ? "1" : "0" });
    if (search.trim()) params.set("q", search.trim());
    if (reason) params.set("reason", reason);
    if (lang) params.set("lang", lang);
    if (brand) params.set("brand", brand);
    let cancelled = false;
    const t = setTimeout(
      () => {
        api<{ total: number; counts: QueueCounts; conversations: ConvSummary[] }>(`/api/console/conversations?${params}`)
          .then((r) => {
            if (cancelled) return;
            setRows(r.conversations);
            setTotal(r.total);
            props.onCounts(r.counts);
            setError(null);
          })
          .catch((e: Error) => !cancelled && setError(e.message));
      },
      search ? 250 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [props.queue, props.includeEval, props.refreshKey, search, reason, lang, brand, limit]);

  return (
    <section className="queue" aria-label={q.label}>
      <div className="queue-head">
        <h1>
          {q.label} <small>{rows ? `${total} shipment${total === 1 ? "" : "s"}` : ""}</small>
        </h1>
        <div className="filters">
          <input
            className="input"
            type="search"
            placeholder="Search AWB, NDR id or customer"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search"
          />
          <select className="select" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Failure reason">
            <option value="">Any reason</option>
            {Object.entries(REASONS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <select className="select" value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Language">
            <option value="">Any language</option>
            {Object.entries(LANGUAGE_NAMES).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <select className="select" value={brand} onChange={(e) => setBrand(e.target.value)} aria-label="Brand">
            <option value="">Any brand</option>
            {brands.map((b) => (
              <option key={b}>{b}</option>
            ))}
          </select>
        </div>
      </div>

      <ul className="rows">
        {error && <li className="empty">{error}</li>}
        {rows && rows.length === 0 && (
          <li className="empty">
            <h2>{props.queue === "attention" ? "Nothing needs a person right now" : "No conversations here"}</h2>
            <p>{props.queue === "attention" ? "When the bot hands a customer over, they show up here." : "Try another queue or clear the filters."}</p>
          </li>
        )}
        {rows?.map((c) => {
          const st = statusOf(c);
          const outcome = describeOutcome(c.outcome);
          return (
            <li key={c.id}>
              <a className="row" {...linkTo(`/queue/${props.queue}/${c.id}`)} aria-current={c.id === props.selectedId ? "true" : undefined}>
                <span className="awb">{c.awb}</span>
                <span className="when">{timeAgo(c.updated_at)}</span>
                <span className="who">
                  {c.customer} · {c.brand}
                </span>
                <span />
                <span className="preview">
                  {c.status === "needs_ops" && c.ops_reason ? <b>{OPS_REASONS[c.ops_reason] ?? c.ops_reason}. </b> : outcome ? <b>{outcome}. </b> : null}
                  {c.last_text ? `${c.last_author === "customer" ? "Customer: " : ""}${c.last_text.replace(/\s+/g, " ")}` : ""}
                </span>
                <span className="tags">
                  <span className={`stamp ${st.tone}`}>{st.label}</span>
                  <span className="chip">{REASONS[c.reason_code] ?? c.reason_code}</span>
                  <span className="chip">{LANGUAGE_NAMES[c.lang] ?? c.lang}</span>
                  {c.is_eval && <span className="chip">test</span>}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
      <div className="queue-foot">
        <span>{rows ? `Showing ${rows.length} of ${total}` : "Loading…"}</span>
        {rows && rows.length < total && (
          <button className="btn ghost" onClick={() => setLimit((l) => l + PAGE)}>
            Show more
          </button>
        )}
      </div>
    </section>
  );
}
