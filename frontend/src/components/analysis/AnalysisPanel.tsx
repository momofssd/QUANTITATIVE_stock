/**
 * "BUY Analysis" card: progress, marker legend, current K, the short-term BUY card (model: chart range + model check)
 * and the long-term BUY L card (rule), factor relations, method. The decision logs and backtests (long-term,
 * short-term, both) are on the Backtests page.
 */
import { useEffect, useState } from "react";
import { BLUE, GREEN, PURPLE, RED } from "../../chart/markers";
import type { AnalysisApi } from "../../hooks/useAnalysis";
import { TF_LABEL } from "../../config/timeframes";
import { CurrentKPanel } from "./CurrentKPanel";
import { DayTradeCard } from "./DayTradeCard";
import { FactorRelations } from "./FactorRelations";
import { LongCard } from "./LongCard";
import { ReadingGuide } from "./ReadingGuide";
import { TargetCard } from "./TargetCard";
import { TrainingDates } from "./TrainingDates";

const rangeLabel = (rng: string) => (rng === "CUSTOM" ? "custom range" : `${rng} range`);

export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  return <>{Math.max(0, Math.round((now - since) / 1000))} s</>;
}

interface Props {
  a: AnalysisApi;
  /** How the chart differs from the training: other bars (interval / extended hours) or only another range. */
  mismatch: "bars" | "range" | null;
  /** The chart's range now. */
  chartRange: string;
  onRetrain: () => void;
  /** Live price from the quote stream (the current K line is live). */
  livePrice: number | null;
}

export function AnalysisPanel({ a, mismatch, chartRange, onRetrain, livePrice }: Props) {
  const r = a.result;
  if (!r && !a.loading) return null;
  const shortCard = () => (r!.daytrade ? (
    <DayTradeCard d={r!.daytrade} showMarkers={a.visible.short} onToggle={(on) => a.toggle("short", on)} />
  ) : r!.targets.short && (
    <TargetCard
      t={r!.targets.short} barUnit={r!.bar_unit} rangeWindow={r!.range_window} window={r!.window}
      showMarkers={a.visible.short} onToggle={(on) => a.toggle("short", on)}
      bracket={{
        value: a.bracket,
        used: { tp: r!.params.tp_atr, sl: r!.params.sl_atr },
        ranges: { tp: r!.params.tp_range, sl: r!.params.sl_range },
        onChange: a.setBracket, onRetrain, busy: a.loading,
      }}
    />
  ));

  return (
    <section className="card analysis-card" id="analysis">
      <div className="card-title">
        <h2>
          BUY Analysis · short-term &amp; long-term{" "}
          <small>
            {r ? `${r.symbol} · ${rangeLabel(r.range)} · ${TF_LABEL[r.timeframe]} K-lines · chart range ${r.range_window.start} → ${r.range_window.end} (${r.range_window.bars.toLocaleString()} bars) · as of ${r.asof}` : ""}
          </small>
        </h2>
        <div className="ct-right">
          {r && (
            <>
              <button className="btn btn-ghost" onClick={onRetrain} disabled={a.loading}>Retrain</button>
              <button className="btn btn-ghost" onClick={a.clear}>Clear</button>
            </>
          )}
        </div>
      </div>

      {a.loading && (
        <div className="ta-loading">
          <div className="spinner" />
          Retraining the short-term model walk-forward on this chart's K-lines + Yahoo factors…{" "}
          {a.startedAt && <Elapsed since={a.startedAt} />}
          <small>Usually 5–30 seconds depending on the interval.</small>
        </div>
      )}

      {r && !a.loading && (
        <>
          <div className="ta-legend">
            Chart:
            {r.daytrade ? (
              <span><b className="mark-chip mark-short">BUY D</b> ▲ / <b className="mark-chip mark-dshort">SHORT D</b> ▼
                day trade (flat by the close)</span>
            ) : (
              <span><b className="mark-chip mark-short">BUY</b> short-term (profit-take / stop-loss) ▲ below the bar</span>
            )}
            <span><b className="mark-chip mark-long">BUY L</b> long-term (held) ▲ <i className="dot-o" style={{ background: PURPLE }} /></span>
            <span><i className="dot-o" style={{ background: GREEN }} />{r.daytrade ? "gained" : "BUY: profit-take first"}</span>
            <span><i className="dot-o" style={{ background: RED }} />{r.daytrade ? "lost" : "stop-loss first / not reached"}</span>
            <span><i className="dot-o" style={{ background: BLUE }} />still open</span>
            <label className="check">
              <input type="checkbox" checked={a.visible.exits} onChange={(e) => a.toggle("exits", e.target.checked)} />
              trade exits (● with return)
            </label>
          </div>
          {mismatch === "bars" && (
            <div className="ta-stale">
              These results were trained on <b>{TF_LABEL[r.timeframe]}</b> bars{r.extended ? " (extended hours)" : ""},
              not the bars on the chart now, so their markers are hidden.
              <button className="link" onClick={onRetrain}>Retrain for the current chart</button>
            </div>
          )}
          {mismatch === "range" && (
            <div className="ta-stale soft">
              Trained on the <b>{rangeLabel(r.range)}</b>; the chart now shows the <b>{rangeLabel(chartRange)}</b>. Same{" "}
              {TF_LABEL[r.timeframe]} bars, so the markers and the current K decision still apply (drawn for the new view).
              The "This chart range" figures and highlighted rows are for the {rangeLabel(r.range)}.
              <button className="link" onClick={onRetrain}>Retrain for this range</button>
            </div>
          )}
          <TrainingDates r={r} />
          <CurrentKPanel r={r} intraday={a.intraday} livePrice={livePrice} />
          <ReadingGuide horizon={r.targets.short?.spec.horizon ?? null} minRr={r.long.spec.min_rr} />
          <div className="ta-group">Strategies</div>
          <div className="ta-grid">
            {shortCard()}
            <LongCard l={r.long} rangeWindow={r.range_window} window={r.window}
              showMarkers={a.visible.long} onToggle={(on) => a.toggle("long", on)} />
          </div>
          <p className="ta-moved">
            Decision logs (the most recent BUY and BUY L decisions) and the backtests (long-term, short-term and both
            together) are on the <a href="#/backtests">Backtests</a> page.
          </p>
          <FactorRelations relations={r.relations} years={r.window.years} />
          <details className="ta-method">
            <summary>Method</summary>
            <ul>
              <li><b>Data:</b> {r.sources.stock} ({TF_LABEL[r.timeframe]}) for {r.symbol}; {r.sources.factors} for{" "}
                {Object.values(r.sources.factor_tickers).join(", ")} (^IRX, the 13-week T-bill yield, stands in for the Fed rate).
                Factors are daily; each bar uses {r.method.factor_alignment}.</li>
              {r.targets.short ? (
                <li><b>Short-term label:</b> {r.method.atr}. A BUY at a bar's close succeeds if price reaches the profit-take
                  before the stop-loss within {r.targets.short.spec.horizon} trading sessions; a bar touching both counts as a
                  stop. The long-term BUY L has no label (a rule).</li>
              ) : r.daytrade?.available && (
                <li><b>Day-trade label:</b> a BUY D / SHORT D at a bar's close succeeds if price reaches the profit-take
                  (+{r.daytrade.spec.tp_atr}× the previous day's daily ATR) before the stop-loss (−{r.daytrade.spec.sl_atr}×)
                  and before the session's close; a bar touching both counts as a stop. {r.daytrade.features} features
                  (time of day, VWAP, opening range, previous-day levels, intraday momentum, setups, previous-day market
                  factors); one gradient-boosted model per side, walk-forward. The long-term BUY L has no label (a rule).</li>
              )}
              <li><b>Model:</b> {r.method.model}; {r.method.features} features (stock trend, momentum, volatility, and its
                relation to SPY, QQQ, VIX, oil, gasoline and rates).</li>
              <li><b>Validation:</b> {r.method.training}</li>
              <li><b>Signals:</b> {r.method.signal_rule}</li>
              <li>A model is called reliable only if its AUC is at least 0.53 and its hit rate beats the base rate.</li>
            </ul>
            <p className="ta-note">Statistical research output, not investment advice. Past results do not guarantee future results.</p>
          </details>
        </>
      )}
    </section>
  );
}
