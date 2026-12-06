/**
 * Optimal simulation results: every combination of entry conditions (and their levels) x take profit x stop x max
 * hold (buy at the signal close), ranked on the first 70% of the selected range and shown with what it did on the
 * last 30%, which the ranking never saw. Apply loads a combination into the backtest.
 */
import { useState } from "react";
import { COND_SHORT, sizeText, type CondKey, type StrategyOptions } from "../../strategy/custom";
import {
  OPT_HOLDS, OPT_LEVELS, OPT_MIN_SOLD, OPT_MIN_TRADES, OPT_STOPS, OPT_TARGETS, metric, sameSetup, SEARCH_SHARE,
  type Candidate, type OptimalResult, type PeriodScore, type RankBy,
} from "../../strategy/optimize";
import { cls, Seg, sp, usd } from "./ui";

const BY: [RankBy, string, string][] = [
  ["roi", "ROI on capital used", "profit (sold + still held) / the most money tied up in lots at once"],
  ["profit", "Total profit", "dollars made at every buy's size (sold + still held)"],
  ["avg", "Average return per buy", "every buy, lots still held valued at the period's last close"],
];

/** A condition with its level: "BB (low)", "RSI ≤ 25", "SMA ≤ 0.5 ATR", "VIX +15% / 1 K", "Div (swing 3 K)". */
function condWithLevel(k: CondKey, x: Candidate): string {
  const L = x.levels;
  if (k === "bb") return `BB (${L.bbPrice})`;
  if (k === "rsi") return `RSI ≤ ${L.rsiLevel}`;
  if (k === "sma") return `SMA ≤ ${L.smaGap} ATR${L.smaTrend ? ` + SMA 5 > 10 for ${L.smaTrend} K` : ""}`;
  if (k === "vix") return `VIX +${L.vixRise}% / ${L.vixDays} K`;
  if (k === "div") return `Div (swing ${L.divSwing} K)`;
  return COND_SHORT[k];
}
const condText = (x: Candidate) => x.conds.map((k) => condWithLevel(k, x)).join(x.combine === "all" ? " + " : " or ");
const holdText = (h: number | null) => (h === null ? "Indefinite" : `${h} K`);
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const fmt = (by: RankBy, v: number | null) => (by === "profit" ? usd(v) : sp(v, by === "roi" ? 1 : 2));

function Cells({ s }: { s: PeriodScore }) {
  return (
    <>
      <td title={`${s.closed} sold (${s.wins} won), ${s.held} still held at the period's end`}>{s.buys}<small className="op-sub">{s.closed} sold · {s.held} held</small></td>
      <td className={cls(s.avg_all)}>{sp(s.avg_all)}</td>
      <td className={cls(s.profit)}>{usd(s.profit)}</td>
      <td title={`on ${usd(s.capital, false)} peak capital`}><b className={cls(s.roi)}>{sp(s.roi, 1)}</b></td>
    </>
  );
}

function Row({ x, rank, o, onApply, cur }: { x: Candidate; rank: number | null; o: StrategyOptions; onApply: (x: Candidate) => void; cur?: boolean }) {
  const on = sameSetup(o, x);
  return (
    <tr className={`${on ? "op-on" : ""}${cur ? " op-cur" : ""}`}>
      <td>{rank ?? "—"}</td>
      <td className="l">
        {cur && <small className="op-sub"><b>Your current settings</b>{rank === null ? ` (not ranked: too few sold trades / episodes in the search period)` : ""}</small>}
        {condText(x)}
        {x.conds.length > 1 && <small className="op-sub">{x.combine === "all" ? "all must be met" : "any one"}</small>}
        {x.twins > 0 && <small className="op-sub" title="other condition setups that make exactly the same buys">same buys as {x.twins} other setup{x.twins === 1 ? "" : "s"}</small>}
      </td>
      <td>+{x.target} ATR</td><td>{x.stop === null ? "None" : `${x.stop} ATR`}</td><td>{holdText(x.hold)}</td>
      <Cells s={x.search} />
      <Cells s={x.check} />
      <td>{on ? <span className="op-applied">Applied</span> : <button className="btn btn-ghost op-apply" onClick={() => onApply(x)}>Apply</button>}</td>
    </tr>
  );
}

interface Props {
  r: OptimalResult;
  o: StrategyOptions;
  timeframe: string;
  /** the "all" window, the max lots held, the size of each buy or the selling order changed since the search */
  stale: boolean;
  onApply: (x: Candidate) => void;
  onClose: () => void;
}

export function OptimalPanel({ r, o, timeframe, stale, onApply, onClose }: Props) {
  const [by, setBy] = useState<RankBy>("roi");
  const [min, setMin] = useState(30);
  const [more, setMore] = useState(false);
  const view = r.views.find((v) => v.min === min) ?? r.views[0];
  const list = view.top[by];
  const shown = list.slice(0, more ? 30 : 10);
  const top10 = list.slice(0, 10).map((x) => metric(x.check, by)).filter((v): v is number => v !== null);
  const topMean = mean(top10), med = view.median[by];
  const cur = r.current && sameSetup(o, r.current) ? r.current : null;   // only while they are still the settings
  const curShown = cur && shown.some((x) => sameSetup(o, x));
  const L = OPT_LEVELS;
  const exits = OPT_TARGETS.length * OPT_STOPS.length * OPT_HOLDS.length;

  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimal simulation</b>
        <span className="op-meta">{r.tested.toLocaleString()} combinations: {r.setups.toLocaleString()} condition setups × {exits} exits ({OPT_TARGETS.length} take profits × {OPT_STOPS.length} stops × {OPT_HOLDS.length} max holds) · buy at the signal close · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimal simulation">Close ✕</button>
      </div>
      <p className="op-note">
        Uses the whole loaded {timeframe} history (not the chart's date range): {r.search.start} → {r.check.end}, {(r.search.k + r.check.k).toLocaleString()} K lines.
        Ranked on the <b>search period</b> {r.search.start} → {r.search.end} (first {Math.round(SEARCH_SHARE * 100)}%, {r.search.k.toLocaleString()} K lines)
        and checked on the <b>check period</b> {r.check.start} → {r.check.end} ({r.check.k.toLocaleString()} K lines), which the ranking never saw.
        Condition setups: every subset of the conditions, "all must be met" and "any one", at every level: band break by the
        {" "}{L.bbPrice.join(" / ")}; RSI ≤ {L.rsiLevel.join(" / ")}; SMA 5/10 gap ≤ {L.smaGap.join(" / ")} ATR, SMA 5 above SMA 10 any / for the last 20 K lines; VIX +{L.vixRise.join(" / ")}% over
        {" "}{L.vixDays.join(" / ")} K lines. Your settings, not searched: "all" within <b>{r.fixed.window === 1 ? "the same K line" : `the last ${r.fixed.window} K lines`}</b>,
        max lots held <b>{r.fixed.maxLots === null ? "no limit" : r.fixed.maxLots}</b>, each buy <b>{sizeText(r.fixed)}</b>, selling <b>{r.fixed.sellOrder === "fifo" ? "first in, first out" : r.fixed.sellOrder === "all" ? "everything held at the first level hit" : "each lot by its own levels"}</b>.
        {" "}{r.scored.toLocaleString()} combinations made distinct buys (setups with exactly the same buys are scored once);
        {" "}{view.ranked.toLocaleString()} had at least {view.min} sold trades (in at least {OPT_MIN_TRADES} separate episodes) in the search period and are ranked.
      </p>
      {stale && <div className="ml-check warn">The "all" window, the max lots held, the size of each buy or the selling order changed since this search: press Optimal simulation again.</div>}
      <div className="op-by">
        <span>Rank by</span>
        <Seg label="Rank by" value={by} onChange={setBy} options={BY} />
        <span className="op-by-gap">At least</span>
        <Seg label="Minimum sold trades in the search period" value={min} onChange={setMin}
          options={OPT_MIN_SOLD.map((m) => [m, String(m), `rank only combinations with at least ${m} sold trades in the search period (${r.views.find((v) => v.min === m)!.ranked.toLocaleString()} combinations)`] as [number, string, string])} />
        <span>sold trades in the search period</span>
      </div>
      <p className="op-hint">ROI on capital favours setups that rarely buy: few lots tie up little money, so a handful of good
        trades gives a high ROI - and a handful of trades is mostly luck. Require more trades for setups that trade often.</p>
      {list.length === 0 ? (
        <p className="bt-summary">No combination had {view.min} sold trades in {OPT_MIN_TRADES} separate episodes in the search period. Require fewer trades or select a longer date range.</p>
      ) : (
        <>
          <div className="table-scroll">
            <table className="grid sg-small op-table">
              <thead>
                <tr>
                  <th rowSpan={2}>Rank</th><th rowSpan={2} className="l">Entry conditions</th><th rowSpan={2}>Take profit</th><th rowSpan={2}>Stop</th><th rowSpan={2}>Max hold</th>
                  <th colSpan={4} className="op-grp">Search period (ranked)</th>
                  <th colSpan={4} className="op-grp op-chk">Check period (unseen)</th>
                  <th rowSpan={2} />
                </tr>
                <tr>
                  <th>Buys</th><th>Avg / buy</th><th>Profit</th><th>ROI</th>
                  <th className="op-chk">Buys</th><th>Avg / buy</th><th>Profit</th><th>ROI</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((x, q) => <Row key={x.id} x={x} rank={q + 1} o={o} onApply={onApply} />)}
                {cur && !curShown && <Row x={cur} rank={view.rank[by]} o={o} onApply={onApply} cur />}
              </tbody>
            </table>
          </div>
          {list.length > 10 && <button className="link sg-mt" onClick={() => setMore(!more)}>{more ? "Show the top 10" : `Show the top ${list.length}`}</button>}
          <p className="bt-summary">
            Check period, {BY.find(([k]) => k === by)![1]}: the top {top10.length} averaged <b className={cls(topMean)}>{fmt(by, topMean)}</b>
            {" "}({top10.filter((v) => v > 0).length} of {top10.length} positive) vs <b className={cls(med)}>{fmt(by, med)}</b> for the median of all {view.ranked.toLocaleString()} ranked combinations.
            {topMean !== null && med !== null && (topMean > med
              ? " The search's best also did better than a typical combination on K lines it never saw."
              : " The search's best did no better than a typical combination on K lines it never saw: their search result was mostly luck.")}
            {cur && view.rank[by] !== null ? ` Your current settings rank ${view.rank[by]!.toLocaleString()} of ${view.ranked.toLocaleString()} in the search period.` : ""}
          </p>
          <p className="ml-note">
            Apply sets the conditions, their levels, take profit, stop and max hold, and Buy at = Signal close; the backtest
            above then shows the chart's selected date range. Each period is simulated as if it ended at its own last K line: lots
            still held then are valued at that close (Avg / buy and Profit include them, so a setup without a stop cannot hide
            its losers by never selling). ROI = profit / the most money tied up in lots at once. With {r.tested.toLocaleString()} combinations
            tried, the best search result is always flattering - judge a combination by its check period. Without trading
            costs; past results on one symbol, not advice.
          </p>
        </>
      )}
    </div>
  );
}

/** What the search depends on besides the loaded history: the settings it keeps. */
export const searchSig = (o: StrategyOptions) => JSON.stringify([o.window, o.divSwing, o.maxLots, o.sizeBy, o.sizeBy === "dollars" ? o.dollars : o.shares, o.sellOrder]);
