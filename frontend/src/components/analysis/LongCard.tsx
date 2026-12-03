/**
 * The long-term BUY card (a rule, no model): [rebound setup AND reward >= 2x risk in points] OR panic selling (daily
 * RSI < 30 AND VIX >= 25), then hold.
 * There is no success label - the lots' unrealized gain / loss at the last close is the result
 * (chart range and model-check window), next to buy & hold.
 */
import { MARK } from "../../chart/markers";
import { price } from "../../lib/format";
import type { AnalysisResult, LongResult, LongSummaryPart } from "../../types/api";
import { dirCls, pct, signedPct } from "./util";

interface Props {
  l: LongResult;
  rangeWindow: AnalysisResult["range_window"];
  window: AnalysisResult["window"];
  showMarkers: boolean;
  onToggle: (on: boolean) => void;
}

function Held({ p, bh }: { p: LongSummaryPart; bh: number | null }) {
  return (
    <div className="ta-stats four">
      <div><label>BUY L decisions</label><b>{p.decisions}</b></div>
      <div title="Lots now above their entry"><label>Now in profit</label>
        <b className={p.up_rate !== null && p.up_rate >= 0.5 ? "up" : ""}>{pct(p.up_rate)}</b></div>
      <div title="Average unrealized return of the lots, each held to the last close"><label>Avg held return</label>
        <b className={dirCls(p.avg_return_pct)}>{signedPct(p.avg_return_pct, 1)}</b></div>
      <div title="Buy & hold from the start of the period to the last close"><label>Buy &amp; hold</label>
        <b className={dirCls(bh)}>{signedPct(bh, 1)}</b></div>
    </div>
  );
}

export function LongCard({ l, rangeWindow, window, showMarkers, onToggle }: Props) {
  const s = l.spec;
  const sm = l.summary;
  const same = rangeWindow.bars >= window.bars;
  return (
    <div className="ta-card">
      <div className="ta-head">
        <h3>{s.label} <span className="mark-chip mark-long">{MARK.long.text}</span></h3>
        <div className="ta-rule">
          <b>Panic selling</b>: the stock's daily RSI(14) &lt; {s.panic_rsi} and VIX ≥ {s.panic_vix} — <b>or</b> a rebound
          setup with reward ≥ {s.min_rr}× risk, in points: reward = the {s.reward_bars}-bar high − close; risk =
          close − the {s.risk_bars}-bar low (at least {s.min_risk_atr} daily ATR)
        </div>
      </div>
      <div className="ta-exit-rule">
        A rule, not a model: there is no success label. Each BUY L buys a lot that is <b>held</b> (no sell rule yet); its
        result is the unrealized gain / loss at the last close. At most one per {s.cooldown} bars.
      </div>

      <div className="ta-section">This chart range · {rangeWindow.start} → {rangeWindow.end}</div>
      <Held p={sm.range} bh={sm.range_buy_hold_pct} />
      {!same && (
        <>
          <div className="ta-section">Model-check window · {window.start} → {window.end}</div>
          <Held p={sm} bh={sm.buy_hold_pct} />
        </>
      )}
      <p className="ta-note">
        {sm.panic_bars.toLocaleString()} panic-selling and {sm.rebound_bars.toLocaleString()} rebound-setup bars in the
        window; {sm.decisions} BUY L decisions (one per cooldown), {sm.panic_decisions} of them into panic selling. {sm.held > 0 && <>{sm.up} of {sm.held} lots are above their entry now; median held return{" "}
        {signedPct(sm.median_return_pct, 1)}. </>}Older BUYs have had longer to gain, so compare with buy &amp; hold over
        the same period, and on the Backtests page with a weekly DCA of the same money.
      </p>
      {l.signals.length > 0 && (
        <p className="ta-note">
          Latest BUY L: {l.signals[l.signals.length - 1].date} at {price(l.signals[l.signals.length - 1].entry)}{" "}
          ({l.signals[l.signals.length - 1].setup === "panic"
            ? `panic selling: RSI ${l.signals[l.signals.length - 1].rsi?.toFixed(1)}, VIX ${l.signals[l.signals.length - 1].vix?.toFixed(1)}`
            : `reward / risk ${l.signals[l.signals.length - 1].rr.toFixed(2)}`}).
        </p>
      )}

      <label className="check ta-toggle">
        <input type="checkbox" checked={showMarkers} onChange={(e) => onToggle(e.target.checked)} />
        Show {MARK.long.text} markers on the chart
      </label>
    </div>
  );
}
