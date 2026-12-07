/**
 * Exit optimizer results: your entry rules, every take profit x stop x max hold, ranked on the first 70% of the
 * chart's selected range by ROI on capital used among the exits that keep nearly the best total profit, and shown
 * with what each did on the last 30%, which the ranking never saw. Apply loads an exit into the backtest.
 */
import type { StrategyOptions } from "../../strategy/custom";
import {
  KEEP_PROFIT, MIN_BUYS, OPT_HOLDS, OPT_STOPS, OPT_TARGETS, sameExit, SEARCH_SHARE,
  type Exit, type ExitRow, type ExitScore, type OptimalResult,
} from "../../strategy/optimize";
import { cls, sp, usd } from "./ui";

const holdText = (h: number | null) => (h === null ? "Indefinite" : `${h} K`);
const stopText = (s: number | null) => (s === null ? "None" : `${s} ATR`);
const tpText = (t: number | null) => (t === null ? "Indefinite" : `+${t} ATR`);
const exitText = (x: Exit) => `take profit ${tpText(x.target).toLowerCase()} · stop ${stopText(x.stop).toLowerCase()} · max hold ${holdText(x.hold).toLowerCase()}`;

function Cells({ s, check }: { s: ExitScore; check?: boolean }) {
  return (
    <>
      <td className={check ? "op-chk" : undefined} title={`${s.sold} sold, ${s.held} still held at the period's end`}>
        {s.buys}<small className="op-sub">{s.sold} sold · {s.held} held</small>
      </td>
      <td className={cls(s.profit)}>{usd(s.profit)}</td>
      {!check && <td>{usd(s.capital, false)}</td>}
      <td><b className={cls(s.roi)}>{s.roi === null ? "—" : sp(s.roi, 1)}</b></td>
    </>
  );
}

function Row({ x, rank, o, note, onApply }: { x: ExitRow; rank: number | null; o: StrategyOptions; note?: string; onApply: (x: Exit) => void }) {
  const on = sameExit(o, x);
  return (
    <tr className={`${on ? "op-on" : ""}${note ? " op-cur" : ""}`}>
      <td>{rank ?? "—"}</td>
      <td className="l">{tpText(x.target)}{note && <small className="op-sub">{note}</small>}</td>
      <td>{stopText(x.stop)}</td><td>{holdText(x.hold)}</td>
      <Cells s={x.search} />
      <Cells s={x.check} check />
      <td>{on ? <span className="op-applied">Applied</span> : <button className="btn btn-ghost op-apply" onClick={() => onApply(x)}>Apply</button>}</td>
    </tr>
  );
}

interface Props {
  r: OptimalResult;
  o: StrategyOptions;
  /** the entry settings or the chart's date range changed since the search */
  stale: boolean;
  onApply: (x: Exit) => void;
  onClose: () => void;
}

export function OptimalPanel({ r, o, stale, onApply, onClose }: Props) {
  const n = r.rows.length, pick = r.ranked[0] ?? null;
  const pctOfBest = (x: ExitRow) => Math.round((x.search.profit / r.topProfit.search.profit) * 100);
  // extra rows below the ranked exits: the highest ROI (if it gave up too much profit) and the current exit
  const extra: [ExitRow, string][] = [];
  if (pick && !r.ranked.includes(r.topRoi)) extra.push([r.topRoi, `highest ROI, but only ${pctOfBest(r.topRoi)}% of the best profit`]);
  if (r.current && !r.ranked.includes(r.current) && r.current !== r.topRoi) extra.push([r.current, "your current exit"]);
  const list = pick ? r.ranked : [...r.rows].sort((a, z) => z.search.profit - a.search.profit).slice(0, 10);
  const few = pick ? pick.search.buys < MIN_BUYS : false;
  const third = Math.ceil(n / 3);

  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Exit optimizer</b>
        <span className="op-meta">{n} exits: {OPT_TARGETS.length} take profits × {OPT_STOPS.length} stops × {OPT_HOLDS.length} max holds, less the one that never sells · your entry rules unchanged · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the exit optimizer">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: the <b>highest ROI on capital used</b> among the exits whose <b>total profit</b> (sold + still held) is at
        least {Math.round(KEEP_PROFIT * 100)}% of the best total profit. Ranked on the <b>search period</b> {r.search.start} → {r.search.end}
        {" "}(first {Math.round(SEARCH_SHARE * 100)}% of the chart's selected range, {r.search.k.toLocaleString()} K lines) and checked on
        the <b>check period</b> {r.check.start} → {r.check.end} ({r.check.k.toLocaleString()} K lines), which the ranking never saw.
      </p>
      {stale && <div className="ml-check warn">The entry settings or the chart's date range changed since this search: press Optimize exits again.</div>}

      {pick ? (
        <div className="op-pick">
          <div>
            <b>Best exit: {exitText(pick)}</b>
            <span className="op-sub">
              Search period: {usd(pick.search.profit)} profit ({pctOfBest(pick)}% of the best, {usd(r.topProfit.search.profit)}),
              ROI {sp(pick.search.roi, 1)} on {usd(pick.search.capital, false)} peak capital.
              {" "}Check period: {usd(pick.check.profit)} profit, ROI {pick.check.roi === null ? "—" : sp(pick.check.roi, 1)}
              {r.checkRank && <> - {r.checkRank.roi} of {n} by ROI, {r.checkRank.profit} of {n} by profit.</>}
            </span>
          </div>
          {sameExit(o, pick) ? <span className="op-applied">Applied</span> : <button className="btn btn-primary op-apply" onClick={() => onApply(pick)}>Apply</button>}
        </div>
      ) : (
        <p className="bt-summary">No exit made money in the search period, so there is nothing to pick. The table shows the {list.length} exits that lost the least.</p>
      )}
      {few && <div className="ml-check warn">Only {pick!.search.buys} buys in the search period: too few to tell a good exit from luck. Select a longer date range or looser entry conditions.</div>}

      <div className="table-scroll">
        <table className="grid sg-small op-table">
          <thead>
            <tr>
              <th rowSpan={2}>Rank</th><th rowSpan={2} className="l">Take profit</th><th rowSpan={2}>Stop</th><th rowSpan={2}>Max hold</th>
              <th colSpan={4} className="op-grp">Search period (ranked)</th>
              <th colSpan={3} className="op-grp op-chk">Check period (unseen)</th>
              <th rowSpan={2} />
            </tr>
            <tr>
              <th>Buys</th><th>Total profit</th><th>Peak capital</th><th>ROI</th>
              <th className="op-chk">Buys</th><th>Total profit</th><th>ROI</th>
            </tr>
          </thead>
          <tbody>
            {list.map((x, q) => <Row key={`${x.target}-${x.stop}-${x.hold}`} x={x} rank={pick ? q + 1 : null} o={o} onApply={onApply} />)}
            {extra.map(([x, note]) => <Row key={`x-${x.target}-${x.stop}-${x.hold}`} x={x} rank={null} o={o} note={note} onApply={onApply} />)}
          </tbody>
        </table>
      </div>

      {pick && r.checkRank && (
        <p className="bt-summary">
          {r.checkRank.roi <= third && r.checkRank.profit <= third
            ? `The pick stayed in the top third of all ${n} exits on both ROI and profit in the check period: the choice held up on K lines it never saw.`
            : `In the check period the pick was not in the top third of all ${n} exits on both ROI and profit: part of its search result was luck. Prefer an exit that ranks well in both periods.`}
        </p>
      )}
      <p className="ml-note">
        Ranked: the {r.ranked.length} exits with at least {Math.round(KEEP_PROFIT * 100)}% of the best search profit, highest ROI first.
        Kept as you set them: the entry conditions and their levels, the "all" window, buy at, the size of each buy, max lots
        held and the selling order. Each period starts with nothing held and is simulated as if it ended at its own last
        K line: lots still held then are valued at that close. ROI = total profit / the most money tied up in lots at once.
        Apply sets take profit, stop and max hold; the backtest above then shows the whole selected range. Without trading
        costs; past results on one symbol, not advice.
      </p>
    </div>
  );
}

/** What the search depends on besides the loaded history: every setting except the exit, and the date range. */
export const searchSig = (o: StrategyOptions, span: unknown) => {
  const { target: _t, stop: _s, hold: _h, ...entry } = o;
  return JSON.stringify([entry, span]);
};
