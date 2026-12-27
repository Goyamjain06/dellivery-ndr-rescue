import type { Metrics } from "../lib/api";
import { LANGUAGE_NAMES, minutes, REASONS, rupees } from "../lib/format";

/** Pilot report against the success criteria in Ritu's brief. */
export function Report({ metrics: m }: { metrics: Metrics | null }) {
  if (!m)
    return (
      <div className="page">
        <p>Loading…</p>
      </div>
    );
  const ttrMet = m.timeToResolve.medianMin != null && m.timeToResolve.medianMin <= 120;
  const costMet = m.cost.perRescuedInr != null && m.cost.perRescuedInr <= 10;
  const rtoShare = m.contacted ? Math.round((m.rto / m.contacted) * 1000) / 10 : 0;
  const funnel = [
    { label: "Contacted", n: m.contacted, cls: "carbon" },
    { label: "Replied", n: m.replied, cls: "carbon" },
    { label: "Outcome reached", n: m.resolved, cls: "" },
    { label: "Rescued", n: m.rescued, cls: "rescued" },
  ];
  const top = Math.max(1, ...funnel.map((f) => f.n));

  return (
    <div className="page">
      <div className="page-inner">
        <div>
          <h1>Pilot report</h1>
          <p className="lede">
            Measured against the four-week goals in the brief. A shipment counts as rescued when a re-attempt, a corrected address or a switch to prepaid has
            been written to the TMS.
          </p>
        </div>

        <div className="targets">
          <div className={`target ${m.rescued ? "met" : ""}`}>
            <span className="k">Rescued</span>
            <span className="v">{m.rescuedPct}%</span>
            <span className="goal">
              {m.rescued} of {m.contacted} contacted. Every rescue avoids ₹150–200 of RTO freight.
            </span>
          </div>
          <div className={`target ${ttrMet ? "met" : "miss"}`}>
            <span className="k">Median time to resolve</span>
            <span className="v">{minutes(m.timeToResolve.medianMin)}</span>
            <span className="goal">Goal: under 2 h. 90th percentile {minutes(m.timeToResolve.p90Min)}.</span>
          </div>
          <div className={`target ${costMet ? "met" : m.cost.perRescuedInr == null ? "" : "miss"}`}>
            <span className="k">Cost per rescued shipment</span>
            <span className="v">{rupees(m.cost.perRescuedInr)}</span>
            <span className="goal">
              Finance line: ₹10. WhatsApp {rupees(m.cost.whatsappInr)} + LLM {rupees(m.cost.llmInr)}.
            </span>
          </div>
          <div className="target">
            <span className="k">Returned on request</span>
            <span className="v">{rtoShare}%</span>
            <span className="goal">
              Of contacted. The pilot RTO goal (31% → under 24%) needs courier delivery outcomes, which the sandbox doesn't send yet.
            </span>
          </div>
        </div>

        <section className="section">
          <h2>Funnel</h2>
          <p className="muted" style={{ margin: "-0.4rem 0 0.8rem", fontSize: "0.85rem" }}>
            From first message to TMS update.{" "}
            {m.ndrs.uncontacted ? `${m.ndrs.uncontacted} older NDRs from before go-live are waiting in "Not yet contacted".` : ""}
          </p>
          <div className="funnel">
            {funnel.map((f) => (
              <div key={f.label} className="funnel-row">
                <span>{f.label}</span>
                <div className={`bar ${f.cls}`}>
                  <i style={{ width: `${(f.n / top) * 100}%` }} />
                </div>
                <b>{f.n}</b>
              </div>
            ))}
          </div>
        </section>

        <div className="two">
          <section className="section">
            <h2>By failure reason</h2>
            <table className="table">
              <thead>
                <tr>
                  <th>Reason</th>
                  <th className="num">Contacted</th>
                  <th className="num">Rescued</th>
                  <th className="num">Rate</th>
                </tr>
              </thead>
              <tbody>
                {m.byReason.map((r) => (
                  <tr key={r.reason}>
                    <td>{REASONS[r.reason] ?? r.reason}</td>
                    <td className="num">{r.contacted}</td>
                    <td className="num">{r.rescued}</td>
                    <td className="num">{r.contacted ? Math.round((r.rescued / r.contacted) * 100) : 0}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="section">
            <h2>By language</h2>
            <table className="table">
              <thead>
                <tr>
                  <th>Language</th>
                  <th className="num">Contacted</th>
                  <th className="num">Rescued</th>
                  <th className="num">Rate</th>
                </tr>
              </thead>
              <tbody>
                {m.byLanguage.map((r) => (
                  <tr key={r.lang}>
                    <td>{LANGUAGE_NAMES[r.lang] ?? r.lang}</td>
                    <td className="num">{r.contacted}</td>
                    <td className="num">{r.rescued}</td>
                    <td className="num">{r.contacted ? Math.round((r.rescued / r.contacted) * 100) : 0}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>

        <div className="two">
          <section className="section">
            <h2>Where conversations ended</h2>
            <table className="table">
              <tbody>
                <tr>
                  <td>Re-delivery booked</td>
                  <td className="num">{m.outcomes.reattempt ?? 0}</td>
                </tr>
                <tr>
                  <td>Address corrected</td>
                  <td className="num">{m.outcomes.address_update ?? 0}</td>
                </tr>
                <tr>
                  <td>Switched to online payment</td>
                  <td className="num">{m.outcomes.prepaid ?? 0}</td>
                </tr>
                <tr>
                  <td>Return confirmed by customer</td>
                  <td className="num">{m.outcomes.rto ?? 0}</td>
                </tr>
                <tr>
                  <td>Opted out (STOP)</td>
                  <td className="num">{m.optedOut}</td>
                </tr>
                <tr>
                  <td>Closed politely (abuse)</td>
                  <td className="num">{m.closedPolitely}</td>
                </tr>
                <tr>
                  <td>With the desk now</td>
                  <td className="num">{m.needsOps}</td>
                </tr>
                <tr>
                  <td>Bot still talking</td>
                  <td className="num">{m.inProgress}</td>
                </tr>
              </tbody>
            </table>
          </section>
          <section className="section">
            <h2>TMS integration health</h2>
            <table className="table">
              <tbody>
                <tr>
                  <td>Updates confirmed</td>
                  <td className="num">{m.writebacks.succeeded}</td>
                </tr>
                <tr>
                  <td>Lost responses confirmed by read-back</td>
                  <td className="num">{m.writebacks.verifiedByReadback}</td>
                </tr>
                <tr>
                  <td>Retrying in the background</td>
                  <td className="num">{m.writebacks.retrying}</td>
                </tr>
                <tr>
                  <td>Rejected by the TMS (e.g. pincode)</td>
                  <td className="num">{m.writebacks.rejected}</td>
                </tr>
                <tr>
                  <td>Blocked by our guards (double booking, after RTO)</td>
                  <td className="num">{m.writebacks.blocked}</td>
                </tr>
                <tr>
                  <td>Gave up, sent to desk</td>
                  <td className="num">{m.writebacks.failed}</td>
                </tr>
              </tbody>
            </table>
          </section>
        </div>
      </div>
    </div>
  );
}
