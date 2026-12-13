/**
 * Optimization results: entry conditions and exits searched together, ranked on the first 70% of the chart's selected
 * range by ROI on capital used, and shown with what each
 * did on the last 30%, which the search never saw. Apply loads a combination into the backtest.
 */
import { useState } from "react";
import { COND_KEYS, macdSetLabel, type StrategyOptions } from "../../strategy/custom";
import {
  CHECK_MONTHS, exitsGrid, MIN_BUYS, OPT_STOPS, OPT_WINDOWS, sameSearched, searchedOf, SEARCH_SHARE, SEARCH_YEARS, STAGE_KEEP, LONG_KEEP,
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
      : k === "macd" ? `MACD ${macdSetLabel(o.macdSet)} P${o.macdPct}` : k === "conv" ? `${o.convMa.toUpperCase()} ${o.convMas.join("/")} bullish alignment (${o.convRise ? "rising, " : ""}${o.convRsi >= 100 ? "no RSI limit" : `RSI ≤ ${o.convRsi}`})`
      : `VIX +${o.vixRise}% vs ${o.vixDays} K`));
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
  /** the settings before the search (Undo applies their entry and exit back) */
  before: StrategyOptions;
  onClose: () => void;
}

const LIST = 10;

/** The table's sortable columns: a period and a number of its results. */
type SortKey = `${"search" | "check"}.${"buys" | "avg" | "profit" | "roi"}`;
const sortValue = (x: Candidate, k: SortKey): number => {
  const [period, f] = k.split(".") as ["search" | "check", "buys" | "avg" | "profit" | "roi"];
  return x[period][f] ?? -Infinity;
};
/** "2 years" / "1 year" / "6 months" */
const checkText = CHECK_MONTHS % 12 === 0 ? `${CHECK_MONTHS / 12} year${CHECK_MONTHS / 12 === 1 ? "" : "s"}` : `${CHECK_MONTHS} months`;

export function OptimalPanel({ r, o, stale, onApply, before, onClose }: Props) {
  const n = r.ranked.length, pick = r.ranked[0] && r.ranked[0].score >= 0 ? r.ranked[0] : null;
  // sorted by a column (largest first; click again for smallest first) or, by default, the ranking
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean } | null>(null);
  const rankOf = new Map(r.ranked.map((x, q) => [x, x.score >= 0 ? q + 1 : null]));
  const list = (sort ? [...r.ranked].sort((a, z) => {
    const ea = a.score >= 0 ? 1 : 0, ez = z.score >= 0 ? 1 : 0;       // fewer than MIN_BUYS buys: after the others
    if (ea !== ez) return ez - ea;
    const va = sortValue(a, sort.key), vz = sortValue(z, sort.key);
    if (va === -Infinity || vz === -Infinity) return va === vz ? z.score - a.score : va === -Infinity ? 1 : -1;   // no value: last
    const v = sort.desc ? vz - va : va - vz;
    return v !== 0 ? v : z.score - a.score;      // ties: the ranking
  }) : r.ranked).slice(0, LIST);
  const head = (key: SortKey, label: string, className?: string) => (
    <th className={className} aria-sort={sort?.key === key ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button className="link bm-sort" title="sort: largest first (click again: smallest first)"
        onClick={() => setSort(sort?.key === key ? { key, desc: !sort.desc } : { key, desc: true })}>
        {label}{sort?.key === key ? (sort.desc ? " ▼" : " ▲") : ""}
      </button>
    </th>
  );
  const curIn = list.some((x) => sameSearched(x.o, r.current.o));
  const third = Math.ceil(n / 3);

  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization · {r.long ? "long term" : "regular"}</b>
        <span className="op-meta">entry conditions, their levels and {exitsGrid(r.long).length} exits searched together · {r.tried.toLocaleString()} simulations · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: the highest <b>ROI on capital used</b> (total profit, sold + still held, / the most money tied up at once);
        ties go to the higher total profit. Searched on the <b>search period</b> {r.search.start} → {r.search.end}
        {" "}({r.split === "dated" ? `${r.short ? "all the loaded history before the check period - less than " : "the "}${SEARCH_YEARS} years before the check period`
          : `the first ${Math.round(SEARCH_SHARE * 100)}% of the loaded history - too short for ${SEARCH_YEARS} years + ${checkText}`}, {r.search.k.toLocaleString()} K lines)
        {" "}and checked on the <b>check period</b> {r.check.start} → {r.check.end} ({r.split === "dated" ? `the last ${checkText}, ` : ""}{r.check.k.toLocaleString()} K lines), which the search never saw.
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
          {sameSearched(o, pick.o) ? (
            <span className="op-applied-box">
              <span className="op-applied">✓ Loaded into the backtest</span>
              {!sameSearched(before, pick.o) && <button className="btn btn-ghost op-apply" onClick={() => onApply(before)}
                title="Put back the entry conditions and exits you had before the search">Undo</button>}
            </span>
          ) : <button className="btn btn-primary op-apply" onClick={() => onApply(pick.o)}>Apply</button>}
        </div>
      ) : (
        <p className="bt-summary">No combination had at least {MIN_BUYS} buys in the search period, so there is nothing to pick. Select a longer date range.</p>
      )}

      <div className="table-scroll">
        <table className="grid sg-small op-table">
          <thead>
            <tr>
              <th rowSpan={2}><button className="link bm-sort" title="the ranking (by ROI in the search period)" onClick={() => setSort(null)}>Rank{sort ? "" : " ▲"}</button></th><th rowSpan={2} className="l">Entry</th><th rowSpan={2} className="l">Exit</th>
              <th colSpan={4} className="op-grp">Search period (ranked)</th>
              <th colSpan={4} className="op-grp op-chk">Check period (unseen)</th>
              <th rowSpan={2} />
            </tr>
            <tr>
              {head("search.buys", "Buys")}{head("search.avg", "Avg return")}{head("search.profit", "Total profit")}{head("search.roi", "ROI")}
              {head("check.buys", "Buys", "op-chk")}{head("check.avg", "Avg return")}{head("check.profit", "Total profit")}{head("check.roi", "ROI")}
            </tr>
          </thead>
          <tbody>
            {list.map((x, q) => <Row key={q} x={x} rank={rankOf.get(x) ?? null} o={o} onApply={onApply} />)}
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
        lines); 2. for the best {r.long ? LONG_KEEP : STAGE_KEEP}, each condition's levels in turn; 3. for the best {r.long ? LONG_KEEP : STAGE_KEEP} entries,
        {r.long
          ? <> every stop ({OPT_STOPS.map((s) => (s === null ? "none" : `${s} ATR`)).join(" / ")}) with no take profit and max hold
            indefinite (long term: a lot is sold only by its stop; with no stop it is held to the end).</>
          : <> every take profit (always one: +1 to +10 ATR) × stop × max hold.</>} Ranked: by ROI on capital used in the search period (ties: total profit);
        fewer than {MIN_BUYS} buys in the search period are ranked last. Kept as you set them: buy at,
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
