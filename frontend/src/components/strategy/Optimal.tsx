/**
 * Optimization results: entry conditions and exits searched together, ranked on the first 70% of the chart's selected
 * range by average return per trade, ROI on capital used and total profit (weighted equally), and shown with what each
 * did on the last 30%, which the search never saw. Apply loads a combination into the backtest.
 */
import { COND_KEYS, macdSetLabel, type StrategyOptions } from "../../strategy/custom";
import {
  exitsGrid, MIN_BUYS, OPT_WINDOWS, sameSearched, searchedOf, SEARCH_SHARE, STAGE_KEEP,
  type Candidate, type OptimalResult, type Score,
} from "../../strategy/optimize";
import { cls, sp, usd } from "./ui";

const holdText = (h: number | null) => (h === null ? "no max hold" : `max hold ${h} K`);
const stopText = (s: number | null) => (s === null ? "no stop" : `stop ${s} ATR`);
const tpText = (t: number | null) => (t === null ? "no take profit" : `take profit +${t} ATR`);
export const exitText = (o: StrategyOptions) => `${tpText(o.target)} · ${stopText(o.stop)} · ${holdText(o.hold)}`;

/** "BB 2.5 SD (close) or RSI ≤ 20" / "all within 3 K: ..." */
export function entryText(o: StrategyOptions): string {
  const parts = COND_KEYS.filter((k) => o.conds[k]).map((k) => (
    k === "bb" ? `BB ${o.bbK} SD (${o.bbPrice})` : k === "rsi" ? `RSI ≤ ${o.rsiLevel}`
      : k === "macd" ? `MACD ${macdSetLabel(o.macdSet)} P${o.macdPct}` : `VIX +${o.vixRise}% vs ${o.vixDays} K`));
  if (parts.length < 2) return parts[0] ?? "none";
  return o.combine === "any" ? parts.join(" or ") : `all ${o.window === 1 ? "on one K line" : `within ${o.window} K`}: ${parts.join(" + ")}`;
}

function Cells({ s, check }: { s: Score; check?: boolean }) {
  return (
    <>
      <td className={check ? "op-chk" : undefined} title={`${s.sold} sold, ${s.held} still held at the period's end`}>
        {s.buys}<small className="op-sub">{s.sold} sold · {s.held} held</small>
      </td>
      <td><b className={cls(s.avg)}>{s.avg === null ? "—" : sp(s.avg, 2)}</b></td>
      <td className={cls(s.profit)}>{usd(s.profit)}</td>
      <td><b className={cls(s.roi)}>{s.roi === null ? "—" : sp(s.roi, 1)}</b></td>
    </>
  );
}

function Row({ x, rank, o, note, onApply }: { x: Candidate; rank: number | null; o: StrategyOptions; note?: string; onApply: (x: StrategyOptions) => void }) {
  const on = sameSearched(o, x.o);
  return (
    <tr className={`${on ? "op-on" : ""}${note ? " op-cur" : ""}`}>
      <td>{rank ?? "—"}</td>
      <td className="l">{entryText(x.o)}{note && <small className="op-sub">{note}</small>}</td>
      <td className="l op-exit">{exitText(x.o)}</td>
      <Cells s={x.search} />
      <Cells s={x.check} check />
      <td>{on ? <span className="op-applied">Applied</span> : <button className="btn btn-ghost op-apply" onClick={() => onApply(x.o)}>Apply</button>}</td>
    </tr>
  );
}

interface Props {
  r: OptimalResult;
  o: StrategyOptions;
  /** a setting the search keeps, or the chart's date range, changed since the search */
  stale: boolean;
  onApply: (x: StrategyOptions) => void;
  onClose: () => void;
}

const LIST = 10;

export function OptimalPanel({ r, o, stale, onApply, onClose }: Props) {
  const n = r.ranked.length, pick = r.ranked[0] && r.ranked[0].score >= 0 ? r.ranked[0] : null;
  const list = r.ranked.slice(0, LIST);
  const curIn = list.some((x) => sameSearched(x.o, r.current.o));
  const third = Math.ceil(n / 3);
  const noExit = pick && pick.o.target === null && pick.o.hold === null;

  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization</b>
        <span className="op-meta">entry conditions, their levels and {exitsGrid().length} exits searched together · {r.tried.toLocaleString()} simulations · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: the best <b>average return per trade</b>, <b>ROI on capital used</b> and <b>total profit</b> (sold + still held),
        weighted equally (each candidate's average rank on the three). Searched on the <b>search period</b> {r.search.start} → {r.search.end}
        {" "}(first {Math.round(SEARCH_SHARE * 100)}% of the chart's selected range, {r.search.k.toLocaleString()} K lines) and checked on
        the <b>check period</b> {r.check.start} → {r.check.end} ({r.check.k.toLocaleString()} K lines), which the search never saw.
      </p>
      {stale && <div className="ml-check warn">A kept setting or the chart's date range changed since this search: press Optimization again.</div>}

      {pick ? (
        <div className="op-pick">
          <div>
            <b>Best: {entryText(pick.o)}</b>
            <span className="op-sub">{exitText(pick.o)}</span>
            <span className="op-sub">
              Search period: {pick.search.buys} buys, average {sp(pick.search.avg, 2)}, {usd(pick.search.profit)} profit, ROI {sp(pick.search.roi, 1)}
              {" "}(yours: {r.current.search.buys} buys, {r.current.search.avg === null ? "—" : sp(r.current.search.avg, 2)}, {usd(r.current.search.profit)}, ROI {r.current.search.roi === null ? "—" : sp(r.current.search.roi, 1)}).
              {" "}Check period: {pick.check.buys} buys, average {pick.check.avg === null ? "—" : sp(pick.check.avg, 2)}, {usd(pick.check.profit)} profit, ROI {pick.check.roi === null ? "—" : sp(pick.check.roi, 1)}
              {r.checkRank && <> - {r.checkRank} of {n} there</>}
              {" "}(yours: {r.current.check.avg === null ? "—" : sp(r.current.check.avg, 2)}, {usd(r.current.check.profit)}, ROI {r.current.check.roi === null ? "—" : sp(r.current.check.roi, 1)}).
            </span>
          </div>
          {sameSearched(o, pick.o) ? <span className="op-applied">Applied</span> : <button className="btn btn-primary op-apply" onClick={() => onApply(pick.o)}>Apply</button>}
        </div>
      ) : (
        <p className="bt-summary">No combination had at least {MIN_BUYS} buys in the search period, so there is nothing to pick. Select a longer date range.</p>
      )}
      {noExit && <div className="ml-check warn">The pick has no take profit and no max hold: its lots are held until the stop{pick!.o.stop === null ? "" : ` (${pick!.o.stop} ATR)`} - close to buying and holding. On a rising stock, holding longer raises all three goals; compare with buy &amp; hold in the backtest.</div>}

      <div className="table-scroll">
        <table className="grid sg-small op-table">
          <thead>
            <tr>
              <th rowSpan={2}>Rank</th><th rowSpan={2} className="l">Entry</th><th rowSpan={2} className="l">Exit</th>
              <th colSpan={4} className="op-grp">Search period (ranked)</th>
              <th colSpan={4} className="op-grp op-chk">Check period (unseen)</th>
              <th rowSpan={2} />
            </tr>
            <tr>
              <th>Buys</th><th>Avg return</th><th>Total profit</th><th>ROI</th>
              <th className="op-chk">Buys</th><th>Avg return</th><th>Total profit</th><th>ROI</th>
            </tr>
          </thead>
          <tbody>
            {list.map((x, q) => <Row key={q} x={x} rank={x.score >= 0 ? q + 1 : null} o={o} onApply={onApply} />)}
            {!curIn && <Row x={r.current} rank={null} o={o} note="your current settings" onApply={onApply} />}
          </tbody>
        </table>
      </div>

      {pick && r.checkRank && (
        <p className="bt-summary">
          {r.checkRank <= third
            ? `In the check period the pick stayed in the top third of the ${n} final combinations: the choice held up on K lines it never saw.`
            : `In the check period the pick was not in the top third of the ${n} final combinations: part of its search result was luck.`}
        </p>
      )}
      <p className="ml-note">
        How it searches: 1. which conditions are on and how they combine (any one, or all within {OPT_WINDOWS.join(" / ")} K
        lines); 2. for the best {STAGE_KEEP}, each condition's levels in turn; 3. for the best {STAGE_KEEP} entries, every take
        profit × stop × max hold. Ranked: average of the percentile ranks by average return per trade, ROI and total profit;
        fewer than {MIN_BUYS} buys in the search period are ranked last. Kept as you set them: the RSI "stays low" option, buy at,
        the size of each buy, max lots held and the selling order. Average return counts every buy: sold at its sell, still
        held at the period's last close. Each period starts with nothing held and is simulated as if it ended at its own
        last K line. Searching this many combinations on one history flatters the best one - trust it only if it also does
        well in the check period. Without trading costs; past results on one symbol, not advice.
      </p>
    </div>
  );
}

/** What the search depends on besides the loaded history: the settings it keeps, and the date range. */
export const searchSig = (o: StrategyOptions, span: unknown) => {
  const kept = Object.fromEntries(Object.entries(o).filter(([k]) => !(k in searchedOf(o))));
  return JSON.stringify([kept, span]);
};
