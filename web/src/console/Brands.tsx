import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { LANGUAGE_NAMES } from "../lib/format";

interface BrandCfg {
  brand: string;
  tone: "friendly" | "formal";
  allowedActions: string[];
  languages: string[];
  opsContact?: string;
  autoContact: boolean;
}

const ACTION_LABELS: Record<string, string> = {
  reattempt: "Re-deliver",
  address_update: "Fix address",
  prepaid: "Switch to prepaid",
  rto: "Return on request",
};

export function Brands({ onToast }: { onToast: (s: string) => void }) {
  const [brands, setBrands] = useState<BrandCfg[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ brands: BrandCfg[] }>("/api/console/brands")
      .then((r) => setBrands(r.brands))
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="page">
      <div className="page-inner">
        <div>
          <h1>Brand settings</h1>
          <p className="lede">How the agent speaks and what it may do for each brand. Changes apply to the next message the agent sends.</p>
        </div>
        {error && <div className="result err">{error}</div>}
        {brands?.length === 0 && (
          <div className="empty">
            <h2>No brands yet</h2>
            <p>Brands appear here once their first NDR arrives.</p>
          </div>
        )}
        <div className="card-list">
          {brands?.map((b) => (
            <BrandRow key={b.brand} initial={b} onSaved={() => onToast(`Saved ${b.brand}.`)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function BrandRow({ initial, onSaved }: { initial: BrandCfg; onSaved: () => void }) {
  const [cfg, setCfg] = useState(initial);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<BrandCfg>) => {
    setCfg({ ...cfg, ...patch });
    setDirty(true);
  };
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  return (
    <div className="brand-row">
      <div>
        <h3>{cfg.brand}</h3>
        <label className="checks" style={{ marginTop: "0.5rem" }}>
          <label>
            <input type="checkbox" checked={cfg.autoContact} onChange={(e) => set({ autoContact: e.target.checked })} /> Message new NDRs automatically
          </label>
        </label>
      </div>
      <label className="field">
        <span>Tone</span>
        <select className="select" value={cfg.tone} onChange={(e) => set({ tone: e.target.value as BrandCfg["tone"] })}>
          <option value="friendly">Friendly, with emoji</option>
          <option value="formal">Formal, no emoji</option>
        </select>
        <span style={{ marginTop: "0.4rem" }}>Support number shown to customers</span>
        <input
          className="input"
          placeholder="Default desk number"
          value={cfg.opsContact ?? ""}
          onChange={(e) => set({ opsContact: e.target.value || undefined })}
        />
      </label>
      <fieldset className="checks" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="muted" style={{ fontSize: "0.8125rem", marginBottom: "0.25rem" }}>
          Agent may
        </legend>
        {Object.entries(ACTION_LABELS).map(([k, v]) => (
          <label key={k}>
            <input type="checkbox" checked={cfg.allowedActions.includes(k)} onChange={() => set({ allowedActions: toggle(cfg.allowedActions, k) })} /> {v}
          </label>
        ))}
      </fieldset>
      <fieldset className="checks" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="muted" style={{ fontSize: "0.8125rem", marginBottom: "0.25rem" }}>
          Languages
        </legend>
        {Object.entries(LANGUAGE_NAMES).map(([k, v]) => (
          <label key={k}>
            <input type="checkbox" checked={cfg.languages.includes(k)} onChange={() => set({ languages: toggle(cfg.languages, k) })} /> {v}
          </label>
        ))}
      </fieldset>
      <div style={{ display: "grid", gap: "0.4rem", justifyItems: "end" }}>
        <button
          className="btn"
          disabled={!dirty || cfg.allowedActions.length === 0 || cfg.languages.length === 0}
          onClick={async () => {
            try {
              const { brand: _b, ...body } = cfg;
              await api(`/api/console/brands/${encodeURIComponent(cfg.brand)}`, { method: "PUT", body });
              setDirty(false);
              setError(null);
              onSaved();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          Save
        </button>
        {error && <span className="result err">{error}</span>}
      </div>
    </div>
  );
}
