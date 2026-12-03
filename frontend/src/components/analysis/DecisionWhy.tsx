/**
 * What supported one BUY decision (shown when its row in a decision table is expanded):
 *   short-term (model)  its probability vs its threshold, the setup conditions on that bar, how much each factor group
 *                       moved the probability (real values vs typical values), and key indicator values
 *   long-term (rule)    reward vs risk in points or panic selling, the panic / rebound conditions on that bar and key
 *                       indicator values
 */
import { SETUP_LABEL } from "../../chart/markers";
import { price } from "../../lib/format";
import type { DecisionWhy as Why, EntrySignal, LongSignal, SetupExplain, SetupName } from "../../types/api";
import { pct } from "./util";

const SETUP_TITLE: Record<string, string> = {
  rebound: "Rebound (falling momentum easing)",
  trend: "Trend (clear bullish trend)",
  top: "Interim top (bullish momentum easing)",
  panic: "Panic selling (oversold while the market is afraid)",
};

function Checks({ name, s, fired }: { name: string; s: SetupExplain; fired: boolean }) {
  return (
    <div className={`why-setup ${s.active ? "on" : ""} ${fired ? "fired" : ""}`}>
      <div className="why-setup-h">
        <b>{SETUP_TITLE[name] ?? name}</b> {s.active ? "✓ in setup" : "not in setup"}
        {fired && <span className="why-tag">this decision</span>}
      </div>
      <ul>{s.checks.map((c) => <li key={c.label} className={c.ok ? "ok" : ""}>{c.ok ? "✓" : "✗"} {c.label}</li>)}</ul>
    </div>
  );
}

/** Changes / distances get a sign ("+1.2%", "-0.4 ATR"); levels do not ("4.03%", "16.6"). */
const fmt = (v: { value: number; unit: string; digits: number; signed: boolean }) =>
  `${v.signed && v.value > 0 ? "+" : ""}${v.value.toFixed(v.digits)}${v.unit === "ATR" ? " ATR" : v.unit}`;

function SetupsAndValues({ w, setup, barWord }: { w: Why; setup: SetupName; barWord: string }) {
  return (
    <>
      <div className="why-col">
        <h4>Setup conditions on that {barWord}</h4>
        {Object.entries(w.setups).map(([k, s]) => s && <Checks key={k} name={k} s={s} fired={k === setup} />)}
      </div>
      <div className="why-col">
        <h4>Key values on that {barWord}</h4>
        <table className="why-values">
          <tbody>
            {w.values.map((v) => (
              <tr key={v.label}><th>{v.label}</th><td>{fmt(v)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function DecisionWhy({ e, barWord }: { e: EntrySignal; barWord: string }) {
  const w = e.why;
  if (!w) return <p className="ta-note">No details for this decision.</p>;
  const maxAbs = Math.max(1, ...w.factors.map((f) => Math.abs(f.delta)));
  const edge = e.prob - e.threshold;
  return (
    <div className="why">
      <div className="why-col">
        <h4>Decision</h4>
        <p className="why-p">
          Model P(profit-take first) <b>{pct(e.prob)}</b> vs threshold <b>{pct(e.threshold)}</b> ({edge >= 0 ? "+" : ""}
          {(edge * 100).toFixed(0)} pts) · training base rate {pct(w.base_rate)}.
          {e.setup && <> Setup: <b>{SETUP_LABEL[e.setup as Exclude<typeof e.setup, "">]}</b>.</>}
        </p>
        <p className="why-p">
          Entry {price(e.entry)} · profit-take <b className="up">{price(e.target)}</b> ({e.target_basis}) · stop-loss{" "}
          <b className="down">{price(e.stop)}</b> ({e.stop_basis}).
        </p>
        <h4>What moved the model</h4>
        <p className="ta-note why-sub">
          Points of P from each factor group's values on that {barWord}, compared with typical values. Green pushed
          towards the BUY, red against it.
        </p>
        <div className="why-factors">
          {w.factors.map((f) => (
            <div key={f.group} className="why-f">
              <span className="why-f-name">{f.group}</span>
              <div className="why-f-bar">
                <i className={f.delta >= 0 ? "pos" : "neg"} style={{ width: `${(Math.abs(f.delta) / maxAbs) * 50}%` }} />
              </div>
              <b className={f.delta > 0 ? "up" : f.delta < 0 ? "down" : ""}>{f.delta > 0 ? "+" : ""}{f.delta.toFixed(1)}</b>
            </div>
          ))}
        </div>
      </div>
      <SetupsAndValues w={w} setup={e.setup} barWord={barWord} />
    </div>
  );
}

export function LongWhy({ e, minRr, barWord }: { e: LongSignal; minRr: number; barWord: string }) {
  const w = e.why;
  if (!w) return <p className="ta-note">No details for this decision.</p>;
  return (
    <div className="why">
      <div className="why-col">
        <h4>Decision (rule)</h4>
        {e.setup === "panic" ? (
          <p className="why-p">
            <b>Panic selling</b>: the stock's daily RSI(14) <b className="down">{e.rsi?.toFixed(1) ?? "—"}</b> (oversold)
            while VIX was <b className="down">{e.vix?.toFixed(1) ?? "—"}</b> (market fear) — bought into the sell-off
            without waiting for a turn. Reward / risk at that bar {e.rr.toFixed(2)} (+{e.reward.toFixed(2)} pts to the
            recent high {price(e.target)}, −{e.risk.toFixed(2)} pts to the recent low {price(e.stop)}).
          </p>
        ) : (
          <p className="why-p">
            Reward <b className="up">+{e.reward.toFixed(2)}</b> pts (up to the recent high {price(e.target)}) vs risk{" "}
            <b className="down">−{e.risk.toFixed(2)}</b> pts (down to the recent low {price(e.stop)}): reward / risk{" "}
            <b>{e.rr.toFixed(2)}</b> ≥ {minRr}, in the rebound setup.
          </p>
        )}
        <p className="why-p">
          Entry {price(e.entry)} · held to the last close {price(e.held.price)}:{" "}
          <b className={e.held.return_pct >= 0 ? "up" : "down"}>{e.held.return_pct > 0 ? "+" : ""}{e.held.return_pct.toFixed(2)}%</b>{" "}
          (unrealized).
        </p>
      </div>
      <SetupsAndValues w={w} setup={e.setup} barWord={barWord} />
    </div>
  );
}
