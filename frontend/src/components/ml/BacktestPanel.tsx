/**
 * Results of the "Backtests" button (src/ml/backtest.ts): the Analysis model run walk-forward over the interval's
 * K lines, entries where P(close >= +X ATR in `horizon` K lines) is at or above the threshold, and the checks that
 * say whether those probabilities were worth anything out of sample.
 */
import { useEffect, useState } from "react";
import { TF_LABEL } from "../../config/timeframes";
import type { BtApi } from "../../hooks/useMlAnalysis";
import { price } from "../../lib/format";
import { AUTO_MARGIN, type BtEval, type WalkForward } from "../../ml/backtest";
import type { Timeframe } from "../../types/api";

export const EVENT_CHOICES = [0.5, 1, 1.5, 2, 2.5, 3];

export interface BtView {
  minAtr: number;
  /** null = auto */
  threshold: number | null;
  showOnChart: boolean;
}

const pct = (v: number | null, d = 0) => (v === null ? "—" : `${(v * 100).toFixed(d)}%`);
function signedPct(v: number | null, d = 2): string {
  if (v === null) return "—";
  const r = Number(v.toFixed(d));
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toFixed(d)}%`;
}
const dir = (v: number | null) => (v === null ? "" : Number(v.toFixed(2)) > 0 ? "up" : Number(v.toFixed(2)) < 0 ? "down" : "");

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  return <>{Math.max(0, Math.round((now - since) / 1000))} s</>;
}

/** Plain-language summary of the out-of-sample checks. */
function Verdict({ e }: { e: BtEval }) {
  const c = e.closed;
  if (c.n < 10) {
    return (
      <div className="ml-check warn">
        <b>Too few trades to judge</b> ({c.n} closed). Lower the threshold or the event size.
      </div>
    );
  }
  const ranks = e.auc !== null && e.auc >= 0.55;
  const hitsMore = e.event_rate_signals !== null && e.event_rate_all !== null && e.event_rate_signals > e.event_rate_all;
  const paysMore = c.avg_pct !== null && e.every.avg_pct !== null && c.avg_pct > e.every.avg_pct;
  const good = ranks && hitsMore && paysMore;
  const parts = [
    `ranking AUC ${e.auc === null ? "—" : e.auc.toFixed(2)} (${ranks ? "useful" : e.auc !== null && e.auc < 0.45 ? "below 0.50: it ranked them backwards" : "0.50 = coin flip"})`,
    `the event followed ${pct(e.event_rate_signals)} of entries vs ${pct(e.event_rate_all)} of all K lines`,
    `average trade ${signedPct(c.avg_pct)} vs ${signedPct(e.every.avg_pct)} for entering at every K line`,
  ];
  return (
    <div className={`ml-check ${good ? "ok" : "warn"}`}>
      <b>{good ? "The probabilities held up out of sample" : (ranks || hitsMore || paysMore)
        ? "Mixed: no clear edge out of sample" : "No edge out of sample"}</b>: {parts.join("; ")}.
      {" "}Before commissions and slippage.{!good && " Treat the entries on the chart as an illustration, not a signal."}
    </div>
  );
}

function Calibration({ e }: { e: BtEval }) {
  return (
    <table className="grid bt-cal">
      <thead><tr><th className="l">Model said</th><th>K lines</th><th>Avg P</th><th>Happened</th></tr></thead>
      <tbody>
        {e.calibration.map((b) => (
          <tr key={b.lo}>
            <td className="l">{(b.lo * 100).toFixed(0)}–{(b.hi * 100).toFixed(0)}%</td>
            <td>{b.n.toLocaleString()}</td><td>{pct(b.avg_prob)}</td>
            <td className={b.n >= 30 ? (b.rate > b.avg_prob + 0.05 ? "bt-more" : b.rate < b.avg_prob - 0.05 ? "bt-less" : "") : ""}>
              {pct(b.rate)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Trades({ e, wf }: { e: BtEval; wf: WalkForward }) {
  const rows = [...e.trades].reverse();
  return (
    <div className="bt-trades">
      <table className="grid">
        <thead>
          <tr>
            <th className="l">Entry</th><th>Entry price</th><th>P</th><th>Threshold</th>
            <th className="l">Exit ({wf.horizon} K later)</th><th>Exit price</th><th>Return</th><th>ATR</th><th>Event</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.i}>
              <td className="l">{t.entry_date}</td><td>{price(t.entry)}</td><td>{pct(t.prob)}</td><td>{pct(t.threshold)}</td>
              <td className="l">{t.exit_date ?? <i>open · last close</i>}</td><td>{price(t.exit)}</td>
              <td className={dir(t.return_pct)}>{signedPct(t.return_pct)}</td>
              <td>{t.move_atr.toFixed(2)}</td>
              <td>{t.hit === null ? "—" : t.hit ? "yes" : "no"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface Props {
  bt: BtApi;
  ev: BtEval | null;
  view: BtView;
  onView: (v: BtView) => void;
  /** The chart now, to flag a result computed for other bars. */
  chart: { symbol: string; timeframe: Timeframe; extended: boolean };
  /** the result's bars are the chart's (markers can be drawn) */
  matches: boolean;
}

export function BacktestPanel({ bt, ev, view, onView, chart, matches }: Props) {
  const wf = bt.result;
  const [custom, setCustom] = useState("60");
  if (!wf && !bt.stage && !bt.error) return null;
  const tf = wf ? TF_LABEL[wf.timeframe as Timeframe] ?? wf.timeframe : "";
  const ev0 = `+${view.minAtr} ATR`;
  return (
    <section className="card ml-card" id="ml-backtest">
      <div className="card-title">
        <h2>
          Backtests · walk-forward{" "}
          {wf && ev && <small>{wf.symbol} · {tf} K lines · out of sample {ev.first} → {ev.last} · {wf.folds.length} models</small>}
        </h2>
        <div className="ct-right">
          <button className="btn btn-ghost" onClick={bt.clear}>Clear</button>
        </div>
      </div>

      {bt.stage && (
        <div className="ml-loading">
          <div className="spinner" />
          {bt.stage === "loading" ? "Loading the K lines and VIX…"
            : bt.progress ? `Training model ${Math.min(bt.progress.done + 1, bt.progress.total)} of ${bt.progress.total} on this device…`
            : "Training on this device…"}{" "}
          {bt.startedAt && <Elapsed since={bt.startedAt} />}
        </div>
      )}
      {bt.error && !bt.stage && <div className="ml-check warn">{bt.error}</div>}

      {wf && ev && !bt.stage && (
        <div className="ml-body">
          {!matches && (
            <div className="ml-check warn">
              Computed on {wf.symbol} {tf} bars{wf.extended ? " (extended hours)" : ""}, not the chart now
              ({chart.symbol} {TF_LABEL[chart.timeframe]}), so the entries are not drawn. Press <b>Backtests</b> again
              for the current chart.
            </div>
          )}

          <div className="bt-controls">
            <label>
              Enter when P(close ≥
              <select value={view.minAtr} onChange={(e) => onView({ ...view, minAtr: Number(e.target.value) })}>
                {EVENT_CHOICES.map((v) => <option key={v} value={v}>+{v} ATR</option>)}
              </select>
              in {wf.horizon} K lines) ≥
              <select value={view.threshold === null ? "auto" : "custom"}
                onChange={(e) => onView({ ...view, threshold: e.target.value === "auto" ? null : Number(custom) / 100 })}>
                <option value="auto">Auto (usual rate + {AUTO_MARGIN * 100} pts)</option>
                <option value="custom">Custom</option>
              </select>
              {view.threshold !== null && (
                <span className="bt-num">
                  <input type="number" min={1} max={99} step={1} value={custom}
                    onChange={(e) => {
                      setCustom(e.target.value);
                      const v = Number(e.target.value);
                      if (v >= 1 && v <= 99) onView({ ...view, threshold: v / 100 });
                    }} />%
                </span>
              )}
            </label>
            <label className="bt-toggle">
              <input type="checkbox" checked={view.showOnChart} disabled={!matches}
                onChange={(e) => onView({ ...view, showOnChart: e.target.checked })} />
              Show entries on chart
            </label>
          </div>

          <Verdict e={ev} />

          <div className="ml-kpis bt-kpis">
            <div>
              <label>Trades</label><b>{ev.closed.n}{ev.trades.length > ev.closed.n ? " + 1 open" : ""}</b>
              <small>{ev.signals.toLocaleString()} K lines over the threshold · one trade at a time</small>
            </div>
            <div>
              <label>Win rate</label><b>{pct(ev.closed.win_rate)}</b>
              <small>every K line: {pct(ev.every.win_rate)}</small>
            </div>
            <div>
              <label>Average trade</label><b className={dir(ev.closed.avg_pct)}>{signedPct(ev.closed.avg_pct)}</b>
              <small>every K line: {signedPct(ev.every.avg_pct)} · median {signedPct(ev.closed.median_pct)}</small>
            </div>
            <div>
              <label>Event ({ev0}) after entries</label><b>{pct(ev.event_rate_signals)}</b>
              <small>all K lines: {pct(ev.event_rate_all)} · model said {pct(ev.avg_prob_signals)}</small>
            </div>
            <div>
              <label>Ranking (AUC)</label><b>{ev.auc === null ? "—" : ev.auc.toFixed(2)}</b>
              <small>0.50 = no better than chance</small>
            </div>
            <div>
              <label>Trades compounded</label><b className={dir(ev.compound_pct)}>{signedPct(ev.compound_pct, 1)}</b>
              <small>buy &amp; hold {signedPct(ev.buy_hold_pct, 1)} · in a trade {pct(ev.exposure)} of the time</small>
            </div>
          </div>

          <div className="ml-grid2">
            <div>
              <div className="ml-section">Calibration: P({ev0}) the model gave vs how often it happened</div>
              <Calibration e={ev} />
              <p className="ml-note">
                Every out-of-sample K line whose result is known. A well-calibrated model's "Happened" sits close to
                its "Avg P"; blue = happened more than 5 points more often than it said, red = more than 5 points less (bins
                with 30+ K lines).
              </p>
            </div>
            <div>
              <div className="ml-section">Trades (newest first)</div>
              <Trades e={ev} wf={wf} />
              <p className="ml-note">
                Best {signedPct(ev.closed.best_pct)} · worst {signedPct(ev.closed.worst_pct)} · profit factor{" "}
                {ev.closed.profit_factor === null ? "—" : ev.closed.profit_factor.toFixed(2)} · average{" "}
                {ev.closed.avg_atr === null ? "—" : ev.closed.avg_atr.toFixed(2)} ATR.
              </p>
            </div>
          </div>

          <details className="ml-table">
            <summary>The {wf.folds.length} walk-forward models</summary>
            <table className="grid">
              <thead>
                <tr><th className="l">Predicted K lines</th><th className="l">Trained on</th><th>Rows</th><th>Usual P({ev0})</th></tr>
              </thead>
              <tbody>
                {wf.folds.map((f, k) => (
                  <tr key={k}>
                    <td className="l">{f.test_start} → {f.test_end}</td>
                    <td className="l">{f.train_start} → {f.train_end}</td>
                    <td>{f.train_rows.toLocaleString()}</td>
                    <td>{pct(f.base.slice(ev.kMin).reduce((a, b) => a + b, 0))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>

          <p className="ml-note">
            Each K line is predicted by a random forest (100 trees, same inputs and labels as Analysis) trained only on
            earlier K lines whose {wf.horizon}-K result was already known, never by the final model, which has seen
            those outcomes. A new model every 250 K lines; the first 40% of the history is training only. Entry at
            the signal K line's close, exit at the close {wf.horizon} K lines later; no new entry while a trade is open.
            Trained in your browser in {(wf.elapsed_ms / 1000).toFixed(1)} s. Statistical research output, not
            investment advice.
          </p>
        </div>
      )}
    </section>
  );
}
