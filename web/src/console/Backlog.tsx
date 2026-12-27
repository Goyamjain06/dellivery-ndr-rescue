import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { REASONS, timeAgo } from "../lib/format";

interface Row {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: string;
  attempted_at: string;
  city: string;
}

export function Backlog({ refreshKey, onToast }: { refreshKey: number; onToast: (s: string) => void }) {
  const [data, setData] = useState<{ total: number; uncontacted: number; ndrs: Row[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api<typeof data>("/api/console/ndrs?limit=100")
      .then(setData)
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, [refreshKey]);

  const start = async (body: { count?: number; ndr_ids?: string[] }) => {
    setBusy(true);
    try {
      const r = await api<{ started: number }>("/api/console/ndrs/start", { method: "POST", body });
      onToast(`Messaged ${r.started} customer${r.started === 1 ? "" : "s"}.`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-inner">
        <div>
          <h1>Not yet contacted</h1>
          <p className="lede">
            NDRs that were already open when the agent started. New failures are messaged automatically within a poll cycle; this backlog waits for the desk so
            nobody gets an unexpected message about an old delivery.
          </p>
        </div>
        {error && <div className="result err">{error}</div>}
        {data && (
          <>
            <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap" }}>
              <span className="muted">
                {data.uncontacted} of {data.total} NDRs not contacted.
              </span>
              <button className="btn" disabled={busy || !data.uncontacted} onClick={() => start({ count: 20 })}>
                Message the next 20
              </button>
              <button className="btn secondary" disabled={busy || !data.uncontacted} onClick={() => start({ count: 100 })}>
                Message the next 100
              </button>
            </div>
            {data.ndrs.length === 0 ? (
              <div className="empty">
                <h2>Backlog cleared</h2>
                <p>Every open NDR has a conversation.</p>
              </div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>AWB</th>
                    <th>Brand</th>
                    <th>Reason</th>
                    <th>City</th>
                    <th>Failed</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.ndrs.map((n) => (
                    <tr key={n.ndr_id}>
                      <td className="condensed">
                        <b>{n.awb}</b>
                      </td>
                      <td>{n.brand}</td>
                      <td>{REASONS[n.reason_code] ?? n.reason_code}</td>
                      <td>{n.city}</td>
                      <td>{timeAgo(n.attempted_at)}</td>
                      <td style={{ textAlign: "right" }}>
                        <button className="btn ghost" disabled={busy} onClick={() => start({ ndr_ids: [n.ndr_id] })}>
                          Message
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </div>
  );
}
