/**
 * Optimization results: the checked cards' levels and the exits searched together, ranked by ROI on capital used -
 * max profit: over the picked years (pickYears), each run on its own; long term: over the PICK_YEARS full years before
 * the chart's end year (pickRange). Apply loads a combination into the backtest.
 */
import { useState } from "react";
import { COND_KEYS, COND_SHORT, convSetLabel, macdSetLabel, rulesOf, type CondKey, type StrategyOptions } from "../../strategy/custom";
import {
  exitsGrid, leftText, MIN_BUYS, OPT_HOLDS, pickText, sameSearched, searchedOf, STAGE_KEEP, LONG_KEEP,
  type Candidate, type OptimalResult, type Score,
} from "../../strategy/optimize";
import { cls, PickedYears, sp, usd } from "./ui";

const holdText = (h: number | null) => (h === null ? "no max hold" : `max hold ${h} K`);
const stopText = (s: number | null) => (s === null ? "no stop" : `stop ${s} ATR`);
const tpText = (t: number | null) => (t === null ? "no take profit" : `take profit +${t} ATR`);
export const exitText = (o: StrategyOptions) => `${tpText(o.target)} · ${stopText(o.stop)} · ${holdText(o.hold)}`;

/** "BB 2.5 SD (close) or RSI ≤ 20" / "all within 3 K: ..." */
/** one card's level in words: "BB 2.5 SD (close)" / "RSI ≤ 30" / ... */
export const levelText = (o: StrategyOptions, k: CondKey) => (
  k === "bb" ? `BB ${o.bbK} SD (${o.bbPrice})` : k === "rsi" ? `RSI ≤ ${o.rsiLevel}`
    : k === "macd" ? `MACD ${macdSetLabel(o.macdSet)} P${o.macdPct}` : k === "conv" ? `early MA transition EMA ${convSetLabel(o.convSet)} score ≥ ${o.convMin}${o.convTrend === "off" ? "" : ` > SMA ${o.convTrend === "both" ? "50 & 200" : o.convTrend}`}`
      : `VIX +${o.vixRise}% vs ${o.vixDays} K`);
/** the settings a card's signal depends on */
export const LEVEL_KEYS = ["bbK", "bbPrice", "rsiLevel", "macdSet", "macdPct", "vixRise", "vixDays", "convSet", "convMin", "convTrend", "convW"] as const;

export function entryText(o: StrategyOptions): string {
  if (o.phases) return `${COND_KEYS.filter((k) => o.conds[k]).map((k) => COND_SHORT[k]).join(" or ")}, levels by phase`;
  const parts = COND_KEYS.filter((k) => o.conds[k]).map((k) => levelText(o, k));
  const rules = rulesOf(o);
  if (rules && rules.length > 1) return `${parts.join(", ")} · ${rules.length} combination rules (any one)`;
  if (parts.length < 2) return parts[0] ?? "none";
  return rules ? `all ${rules[0].window === 1 ? "on one K line" : `within ${rules[0].window} K`}: ${parts.join(" + ")}` : o.combine === "any" ? parts.join(" or ") : `all ${o.window === 1 ? "on one K line" : `within ${o.window} K`}: ${parts.join(" + ")}`;
}

function Cells({ s }: { s: Score }) {
  return (
    <>
      <td title={`${s.sold} sold, ${s.held} still held at the period's end`}>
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

/** The table's sortable columns. */
type SortKey = "buys" | "avg" | "profit" | "roi";
const sortValue = (x: Candidate, k: SortKey): number => x.search[k] ?? -Infinity;

export function OptimalPanel({ r, o, stale, onApply, before, onClose }: Props) {
  const pick = r.ranked[0] && r.ranked[0].score >= 0 ? r.ranked[0] : null;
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
  /** the period in words: "2017 · 2018 · 2021" (picked years) / its first and last K line */
  const when = r.pick ? r.pick.years.map((y) => y.year).join(" · ") : `${r.range.start} → ${r.range.end}`;

  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization · {r.long ? "long term" : "max profit"}</b>
        <span className="op-meta">the checked cards' levels{r.long ? "" : ` and ${exitsGrid(o, false).length} max holds`} searched · take profit and stop kept · {r.tried.toLocaleString()} simulations · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: the highest <b>ROI on capital used</b> (total profit, sold + still held, / the most money tied up at once);
        ties go to the higher total profit. {r.pick
          ? <>Judged on {r.pick.years.length} years picked from {r.pick.first}–{r.pick.last} ({leftText(r.pick.end)} left out) by the ticker&apos;s
            annual yield (buy and hold, last close to last close): the worst year, the best year and the {r.pick.years.length - 2} nearest
            the average - {r.range.k.toLocaleString()} K lines, whatever range the chart shows. Each year is run on its own, starting with
            nothing held; profits are added up and the capital is the most tied up at once in any of them.</>
          : <>Judged on <b>{when}</b> ({pickText(r)}, {r.range.k.toLocaleString()} K lines), whatever range the chart shows.</>}
      </p>
      {r.pick && <PickedYears pick={r.pick} />}
      {stale && <div className="ml-check warn">A kept setting or the chart's date range changed since this search: press Optimization again.</div>}

      {pick ? (
        <div className="op-pick">
          <div>
            <b>Best: {entryText(pick.o)}</b>
            <span className="op-sub">{exitText(pick.o)}</span>
            <span className="op-sub">
              {when}: {pick.search.buys} buys, average {sp(pick.search.avg, 2)}, {usd(pick.search.profit)} profit, ROI {sp(pick.search.roi, 1)}
              {" "}(yours: {r.current.search.buys} buys, {r.current.search.avg === null ? "—" : sp(r.current.search.avg, 2)}, {usd(r.current.search.profit)}, ROI {r.current.search.roi === null ? "—" : sp(r.current.search.roi, 1)}).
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
        <p className="bt-summary">No combination had at least {MIN_BUYS} buys in {when}, so there is nothing to pick.</p>
      )}

      <div className="table-scroll">
        <table className="grid sg-small op-table">
          <thead>
            <tr>
              <th rowSpan={2}><button className="link bm-sort" title="the ranking (by ROI)" onClick={() => setSort(null)}>Rank{sort ? "" : " ▲"}</button></th><th rowSpan={2} className="l">Entry</th><th rowSpan={2} className="l">Exit</th>
              <th colSpan={4} className="op-grp">{when} (ranked)</th>
              <th rowSpan={2} />
            </tr>
            <tr>
              {head("buys", "Buys")}{head("avg", "Avg return")}{head("profit", "Total profit")}{head("roi", "ROI")}
            </tr>
          </thead>
          <tbody>
            {list.map((x, q) => <Row key={q} x={x} rank={rankOf.get(x) ?? null} o={o} onApply={onApply} />)}
            {!curIn && <Row x={r.current} rank={null} o={o} note="your current settings" onApply={onApply} />}
          </tbody>
        </table>
      </div>

      <p className="ml-note">
        How it searches: the cards checked and how they combine stay as you set them (no card is turned on or off). 1. each
        checked card's levels in turn, keeping the best {r.long ? LONG_KEEP : STAGE_KEEP} at each step, twice over; 2. for those {r.long ? LONG_KEEP : STAGE_KEEP} entries,
        {r.long
          ? <> max hold indefinite (long term: a lot is sold only by your take profit or stop, or held).</>
          : <> every max hold ({OPT_HOLDS.map((h) => (h === null ? "indefinite" : `${h} K`)).join(" / ")}).</>} Your take profit
        and stop are never changed. Ranked: by ROI on capital used (ties: total profit);
        fewer than {MIN_BUYS} buys are ranked last. Kept as you set them: buy at,
        the size of each buy, max lots held and the selling order. Average return counts every buy: sold at its sell, still
        held at the {r.pick ? "year" : "period"}&apos;s last close. {r.pick ? "Each year" : "The period"} starts with nothing held. The best of this many combinations is chosen on
        these same K lines ({r.pick ? `${leftText(r.pick.end)} are left out` : "only the current year is left out"}), so it always looks at least as good as yours here - that is
        no promise for the years ahead. Without trading costs; past results on one symbol, not advice.
      </p>
    </div>
  );
}

/** What the search depends on besides the loaded history: the settings it keeps, and the date range. */
export const searchSig = (o: StrategyOptions, span: unknown) => {
  if (o.optDyn) return JSON.stringify([{ ...o, phases: null }, span]);
  const kept = Object.fromEntries(Object.entries(o).filter(([k]) => !(k in searchedOf(o))));
  return JSON.stringify([kept, span]);
};
