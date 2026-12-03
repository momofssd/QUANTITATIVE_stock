/**
 * Optimizer result on the Portfolio Strategy page: the suggested weights for the chosen goal (best over the whole
 * window) next to the current and equal weights, how the suggested, equal and 100% SPY did, the value / drawdown
 * trade-off (each row can be applied), and the holdout check -
 * weights picked on the first 70% of the window, then tested on a fresh start over the last 30% (weekly DCA, or a
 * one-time purchase on the test period's first day - the page's "How you invest").
 */
import type { OptBrief, OptGoal, OptimizeResult, OptWeight } from "../../types/api";

export const GOAL_LABEL: Record<OptGoal, string> = {
  beat_spy: "Beat SPY, limit drawdown", sharpe: "Best risk-adjusted", value: "Highest value", drawdown: "Smallest drawdown",
};
export const GOAL_HINT: Record<OptGoal, string> = {
  beat_spy: "the most money while the worst drop stays within the limit (default: no worse than SPY's own worst drop)",
  sharpe: "highest Sharpe ratio: the most return per unit of day-to-day swings",
  value: "the most money at the end - tends to pile into whichever stock rose most",
  drawdown: "the smallest fall from a peak",
};
const METRIC_LABEL = { sharpe: "Sharpe ratio", value: "final value", max_drawdown_pct: "max drawdown" } as const;

const money = (v: number) => `${v < 0 ? "−" : ""}$${Math.abs(Math.round(v)).toLocaleString("en-US")}`;
const pctS = (v: number | null | undefined) =>
  v === null || v === undefined ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`;
const dir = (v: number | null | undefined) => (v === null || v === undefined || v === 0 ? "" : v > 0 ? "up" : "down");
const wText = (ws: OptWeight[]) => ws.map((w) => `${w.symbol} ${w.weight}%`).join(" · ");

/** A brief's drop under the measure (negative %), and the words for it. */
const dropOf = (b: OptBrief, year: boolean) => (year ? b.worst_year?.return_pct ?? null : b.max_drawdown_pct);
const dropWord = (year: boolean) => (year ? "worst-year loss" : "worst drop");

const METRICS: { label: string; title?: string; cell: (b: OptBrief) => JSX.Element | string }[] = [
  { label: "Value now", cell: (b) => <b>{money(b.value)}</b> },
  { label: "Return on money put in", cell: (b) => <span className={dir(b.return_pct)}>{pctS(b.return_pct)}</span> },
  { label: "Average annual return", title: "Average of the full calendar years' returns",
    cell: (b) => <span className={dir(b.avg_annual_pct)}>{pctS(b.avg_annual_pct)}</span> },
  { label: "Worst year", title: "The worst calendar-year return (full years)",
    cell: (b) => (b.worst_year
      ? <span><span className={dir(b.worst_year.return_pct)}>{pctS(b.worst_year.return_pct)}</span> <small>{b.worst_year.year}</small></span>
      : "—") },
  { label: "Max drawdown", title: "The largest fall from a peak at any time",
    cell: (b) => <span className="down">{pctS(b.max_drawdown_pct)}</span> },
  { label: "Sharpe ratio", title: "Annualized mean / std of the mix's daily returns (no risk-free rate); higher = smoother gains",
    cell: (b) => b.sharpe.toFixed(2) },
];

export function OptimizerPanel({ o, current, stale, busy, onApply }: {
  o: OptimizeResult;
  current: Record<string, string>;       // symbol -> the weight in the editor now
  stale: boolean;                        // the editor's stocks / settings differ from the optimized ones
  busy: boolean;
  onApply: (w: OptWeight[]) => void;
}) {
  const h = o.holdout;
  const yr = o.measure === "year";
  const eq = Object.fromEntries(o.equal.weights.map((w) => [w.symbol, w.weight]));
  return (
    <div className="pf-opt">
      <div className="pf-opt-head">
        <h3>Optimizer · {GOAL_LABEL[o.params.goal]}</h3>
        <span className="note">
          {o.tried.toLocaleString()} mixes tried ({o.how}) · {o.window.start} → {o.window.end}
        </span>
      </div>
      {o.limit && (o.limit.met ? (
        <p className="pf-limit">
          Limit: {dropWord(yr)} at most <b>{o.limit.max_dd.toFixed(1)}%</b>
          {o.limit.from_spy ? ` (SPY's own ${dropWord(yr)} over these years)` : ""}. The suggestion is the mix with the most
          money among those that stayed within it: <b className={dir(o.best.value - o.spy.value)}>
            {o.best.value >= o.spy.value ? "+" : "−"}{money(Math.abs(o.best.value - o.spy.value))}</b> vs 100% SPY with a{" "}
          {dropWord(yr)} of {pctS(dropOf(o.best, yr))}.
        </p>
      ) : (
        <p className="bt-pool warn">
          No mix of these stocks kept its {dropWord(yr)} within {o.limit.max_dd.toFixed(1)}% — the smallest possible was{" "}
          {pctS(dropOf(o.best, yr))}, so that one is suggested. Loosen the limit or add steadier stocks (bonds, low-volatility
          funds) to go lower.
        </p>
      ))}
      {stale && <p className="bt-pool warn">This was optimized for {o.params.symbols.join(", ")} with other settings — it
        re-runs for the current ones once they are valid (at least two different stocks).</p>}

      <div className="pf-opt-grid">
        <div>
          <table className="grid pf-opt-w">
            <thead><tr><th className="l">Stock</th><th>Now</th><th>Suggested</th><th>Equal</th></tr></thead>
            <tbody>
              {o.best.weights.map((w) => (
                <tr key={w.symbol}>
                  <td className="l">{w.symbol}</td>
                  <td>{current[w.symbol] !== undefined ? `${current[w.symbol]}%` : "—"}</td>
                  <td><b>{w.weight}%</b></td>
                  <td>{eq[w.symbol]}%</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="btn btn-primary pf-apply" disabled={busy} onClick={() => onApply(o.best.weights)}>
            Apply these weights
          </button>
        </div>
        <table className="grid pf-opt-m">
          <thead><tr><th className="l">{o.window.start} → {o.window.end}</th><th>Suggested</th><th>Equal weights</th>
            <th>100% SPY</th></tr></thead>
          <tbody>
            {METRICS.map((m) => (
              <tr key={m.label}>
                <td className="l" title={m.title}>{m.label}</td>
                <td>{m.cell(o.best)}</td><td>{m.cell(o.equal)}</td><td>{m.cell(o.spy)}</td>
              </tr>
            ))}
            <tr>
              <td className="l" title="Value now minus 100% SPY's, bought the same way">vs 100% SPY</td>
              {[o.best, o.equal].map((b, i) => {
                const d = b.value - o.spy.value;
                return <td key={i}><b className={dir(d)}>{d >= 0 ? "+" : "−"}{money(Math.abs(d))}</b></td>;
              })}
              <td>—</td>
            </tr>
          </tbody>
        </table>
      </div>

      {o.frontier.length > 1 && (
        <div className="pf-frontier">
          <h4>Trade-off: the most money at each level of {dropWord(yr)} <small>{o.frontier.length} mixes no other mix beats on both</small></h4>
          <div className="table-scroll">
            <table className="grid">
              <thead><tr>
                <th title="The worst calendar-year return">{yr ? <b>Worst year</b> : "Worst year"}</th>
                <th title="The largest fall from any peak">{yr ? "Max drawdown" : <b>Max drawdown</b>}</th>
                <th>Value now</th><th>vs 100% SPY</th><th>Sharpe</th><th className="l">Mix</th><th />
              </tr></thead>
              <tbody>
                {o.frontier.map((f) => {
                  const isBest = wText(f.weights) === wText(o.best.weights);
                  const fDrop = yr ? (f.worst_year_pct ?? 0) : f.max_drawdown_pct;
                  const within = !o.limit || fDrop >= -o.limit.max_dd - 1e-9;
                  const overTag = !within && <small className="ta-out-tag pf-over-tag"
                    title={`Worse than the ${o.limit!.max_dd.toFixed(1)}% limit`}>over limit</small>;
                  const inUse = f.weights.every((w) => Number(current[w.symbol]) === w.weight);
                  const pick = () => { if (!busy && !inUse) onApply(f.weights); };
                  return (
                    <tr key={wText(f.weights)} className={`pf-row ${isBest ? "pf-picked" : ""} ${inUse ? "pf-inuse" : ""}`}
                      onClick={pick} tabIndex={0} role="button" aria-pressed={inUse}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } }}
                      title={inUse ? "This mix is in the editor" : "Click to use this mix (puts the weights in the editor and runs it)"}>
                      <td className={dir(f.worst_year_pct)}>{yr ? <b>{pctS(f.worst_year_pct)}</b> : pctS(f.worst_year_pct)}{yr && overTag}</td>
                      <td className="down">{yr ? pctS(f.max_drawdown_pct) : <b>{pctS(f.max_drawdown_pct)}</b>}{!yr && overTag}</td>
                      <td><b>{money(f.value)}</b></td>
                      <td className={dir(f.vs_spy)}>{f.vs_spy >= 0 ? "+" : "−"}{money(Math.abs(f.vs_spy))}</td>
                      <td>{f.sharpe.toFixed(2)}</td>
                      <td className="l">{wText(f.weights)}
                        {isBest && <small className="ta-out-tag">suggested</small>}
                        {inUse && <small className="ta-out-tag pf-inuse-tag">in use</small>}</td>
                      <td>
                        <button className="btn btn-ghost pf-apply-sm" disabled={busy || inUse}
                          onClick={(e) => { e.stopPropagation(); pick(); }}>{inUse ? "In use" : "Use"}</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="ta-note">Click any row to use that mix - going down the table buys more money with a deeper{" "}
            {dropWord(yr)}.{o.limit ? " Rows marked \"over limit\" fall further than your limit, but you can still pick them." : ""}{" "}
            100% SPY: worst year {pctS(o.spy.worst_year?.return_pct)}, max drawdown {pctS(o.spy.max_drawdown_pct)}.</p>
        </div>
      )}

      {h ? (
        <div className="pf-holdout">
          <h4>Would it have worked? <small>holdout check</small></h4>
          <p className="pf-holdout-p">
            Weights picked using only {h.train.start} → {h.train.end} (<b>{wText(h.picked)}</b>), then{" "}
            {o.params.mode === "once"
              ? <>a fresh one-time purchase of {money(o.params.amount)} on {h.test.start}, held to {h.test.end} - years it never saw:</>
              : <>a fresh {money(o.params.amount)}/week DCA over the {h.test.start} → {h.test.end} it never saw:</>}
          </p>
          <div className="table-scroll">
            <table className="grid pf-holdout-t">
              <thead>
                <tr><th className="l">Test period</th>{METRICS.filter((m) => m.label !== "Average annual return")
                  .map((m) => <th key={m.label}>{m.label}</th>)}</tr>
              </thead>
              <tbody>
                {h.results.map((r) => (
                  <tr key={r.key} className={r.key === "picked" ? "pf-picked" : ""}>
                    <td className="l">{r.label}</td>
                    {METRICS.filter((m) => m.label !== "Average annual return").map((m) => <td key={m.label}>{m.cell(r)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {o.params.goal === "beat_spy" ? (
            <p className={`pf-verdict ${h.beat_spy_value && h.beat_spy_drawdown ? "ok" : "warn"}`}>
              In the years it never saw, the picked mix {h.beat_spy_value ? <b>made more than SPY</b> : <b>made less than SPY</b>}
              {" "}and {h.beat_spy_drawdown ? <b>{yr ? "lost no more than SPY in its worst year" : "fell no more than SPY"}</b>
                : <b>{yr ? "lost more than SPY in its worst year" : "fell more than SPY"}</b>}
              {h.limit !== null && <> (it was picked with a {h.limit.toFixed(1)}% limit)</>}.
              {" "}One test period is a single sample, not proof.
            </p>
          ) : (
          <p className={`pf-verdict ${h.beat_equal ? "ok" : "warn"}`}>
            {h.beat_equal
              ? <>The picked weights <b>beat equal weights</b> on {METRIC_LABEL[h.metric]} in the years they never saw.</>
              : <>The picked weights <b>did not beat equal weights</b> on {METRIC_LABEL[h.metric]} in the years they never
                saw — the "best" mix mostly describes the past, so treat the suggestion with caution.</>}
            {" "}One test period is a single sample, not proof.
          </p>
          )}
        </div>
      ) : (
        <p className="ta-note">The window is too short for a holdout check (it needs about 6 months in its last 30%).</p>
      )}
      <p className="ta-note">
        Suggested = the best of the mixes tried for “{GOAL_LABEL[o.params.goal]}” ({GOAL_HINT[o.params.goal]}) over the whole
        window, with every stock kept at 5% or more. It is fitted to the past, so the holdout check above is the honest test.
      </p>
    </div>
  );
}
