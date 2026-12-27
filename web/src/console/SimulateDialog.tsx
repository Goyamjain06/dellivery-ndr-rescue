import { useState } from "react";
import { api } from "../lib/api";
import { LANGUAGE_NAMES, REASONS } from "../lib/format";

/** Creates a fresh NDR in the TMS sandbox and opens its conversation: the fastest way to demo. */
export function SimulateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string, chatUrl: string) => void }) {
  const [reason, setReason] = useState("CUSTOMER_NOT_REACHABLE");
  const [language, setLanguage] = useState("hinglish");
  const [name, setName] = useState("Priya Nair");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-labelledby="sim-title" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <form
        className="dialog"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const r = await api<{ conversation_id: string; chat_url: string }>("/api/console/demo/ndr", {
              method: "POST",
              body: { reason_code: reason, language: language === "hinglish" ? undefined : language, customer_name: name },
            });
            onCreated(r.conversation_id, r.chat_url);
          } catch (err) {
            setError((err as Error).message);
            setBusy(false);
          }
        }}
      >
        <h2 id="sim-title">Simulate a failed delivery</h2>
        <p className="muted" style={{ margin: 0 }}>
          Creates a new NDR in the TMS sandbox. The agent messages the customer, and you play the customer in a new tab.
        </p>
        <label className="field">
          <span>Why the delivery failed</span>
          <select className="select" value={reason} onChange={(e) => setReason(e.target.value)}>
            {Object.entries(REASONS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Customer's language</span>
          <select className="select" value={language} onChange={(e) => setLanguage(e.target.value)}>
            {Object.entries(LANGUAGE_NAMES).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Customer name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {error && <div className="result err">{error}</div>}
        <div className="actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" disabled={busy || name.trim().length < 2}>
            {busy ? "Creating…" : "Create and open chat"}
          </button>
        </div>
      </form>
    </div>
  );
}
