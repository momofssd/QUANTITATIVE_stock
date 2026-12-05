/**
 * On the K-line chart: is the latest completed K line qualified for an entry, getting closer, cooling off, or not
 * qualified - under the Backtest's entry rule (model probability vs its threshold, and / or a setup's conditions).
 */
import { useState } from "react";
import { price } from "../../../lib/format";
import type { EntryStatus } from "../../../ml/signal/backtest";
import { reliability } from "../../../ml/signal/reliability";
import type { TargetResult } from "../../../ml/signal/engine";

const LABEL: Record<EntryStatus["state"], string> = {
  qualified: "Qualified for entry", closer: "Getting closer", cooling: "Cooling off", far: "Not qualified",
};
const pct = (v: number) => `${(v * 100).toFixed(0)}%`;

function Spark({ s }: { s: EntryStatus }) {
  const W = 220, H = 40, P = 4;
  const vals = s.history.map((h) => h.prob).filter((v): v is number => v !== null);
  if (vals.length < 2) return null;
  const lo = Math.min(s.base, s.threshold, ...vals) - 0.02, hi = Math.max(s.threshold, ...vals) + 0.02;
  const x = (i: number) => P + (i / (s.history.length - 1)) * (W - 2 * P);
  const y = (v: number) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const pts = s.history.map((h, i) => (h.prob === null ? null : `${x(i)},${y(h.prob)}`)).filter(Boolean).join(" ");
  return (
    <svg className="eb-spark" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`Probability over the last ${s.history.length} K lines vs the threshold`}>
      <line x1={P} x2={W - P} y1={y(s.threshold)} y2={y(s.threshold)} className="thr" />
      <line x1={P} x2={W - P} y1={y(s.base)} y2={y(s.base)} className="base" />
      <polyline points={pts} />
      {s.history.map((h, i) => h.prob !== null && (
        <circle key={i} cx={x(i)} cy={y(h.prob)} r={i === s.history.length - 1 ? 3.5 : 2.2}
          className={h.prob >= s.threshold ? "on" : ""}>
          <title>{h.date}: {pct(h.prob)}{h.seg === 3 ? " (live model)" : h.seg === 2 ? " (test model)" : ""}</title>
        </circle>
      ))}
    </svg>
  );
}

export function EntryBadge({ s, t, stale, onOpen }: { s: EntryStatus; t: TargetResult; stale: boolean; onOpen: () => void }) {
  const [min, setMin] = useState(false);
  const rel = reliability(t);
  if (min) {
    return (
      <button className={`entry-badge mini st-${s.state}`} onClick={() => setMin(false)} title={s.summary}>
        <i /> {LABEL[s.state]}
      </button>
    );
  }
  return (
    <div className={`entry-badge st-${s.state}`} role="status" aria-live="polite">
      <div className="eb-h">
        <span>Entry check · +{s.mult} ATR · {s.date}</span>
        <button onClick={() => setMin(true)} aria-label="Minimise" title="Minimise">–</button>
      </div>
      <div className="eb-state"><i /> <b>{LABEL[s.state]}</b></div>
      {s.rule !== "setup" && (
        <>
          <div className="eb-row">
            P(+{s.mult} ATR in 10 K) <b>{s.prob === null ? "—" : pct(s.prob)}</b>
            <small> · entry ≥ {pct(s.threshold)} · usual {pct(s.base)}</small>
          </div>
          {s.readiness !== null && (
            <div className="eb-bar" title="0 = usual odds, the mark = the entry threshold">
              <i style={{ width: `${Math.round(s.readiness * 100)}%` }} />
            </div>
          )}
          <Spark s={s} />
          {s.trend !== null && (
            <div className="eb-row"><small>{s.trend >= 0 ? "▲" : "▼"} {Math.abs(s.trend * 100).toFixed(1)} pts over the last 3 K lines</small></div>
          )}
        </>
      )}
      {s.setup && (
        <ul className="eb-setup">
          {s.setup.text.map((c, i) => <li key={i} className={s.setup!.met[i] ? "ok" : ""}>{s.setup!.met[i] ? "✓" : "✗"} {c}</li>)}
        </ul>
      )}
      <div className="eb-row"><small>Target {price(s.target_price)}{s.stop_price !== null ? ` · stop ${price(s.stop_price)}` : ""}</small></div>
      {!rel.ok && <div className="eb-warn">Model {rel.level === "weak" ? "weak" : "not better than chance"} out of sample: treat with caution.</div>}
      {stale && <div className="eb-warn">A newer K line has closed: press Analysis to update.</div>}
      <button className="link eb-more" onClick={onOpen}>Details ↓</button>
    </div>
  );
}
