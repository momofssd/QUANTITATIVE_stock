/**
 * Exit optimizer: keeps the entry rules exactly as set (conditions, levels, "all" window, buy at, size of each buy,
 * max lots held, selling order) and tries every exit the panel offers:
 *   take profit  OPT_TARGETS x ATR (or none)    stop  OPT_STOPS x ATR (or none)    max hold  OPT_HOLDS K lines (or indefinite)
 *
 * Goal: the highest ROI on capital used (profit, sold + held, / the most money tied up in lots at once) among the
 * exits whose total profit is at least KEEP_PROFIT of the best total profit found.
 *
 * Picking the best of many exits on the same K lines flatters it, so the chart's selected range is split in time:
 * the exits are ranked on its first 70% ("search") only, and each one's result on the last 30% ("check"), which the
 * ranking never saw, is shown beside it. Each period is simulated as if it ended at its own last K line (lots still
 * held then are valued at that close), so the search cannot peek into the check period.
 */
import { bookTrades, moneyOf, signalsOf, spanRows, type Prepared, type Span, type StrategyOptions } from "./custom";
import type { Bars } from "./simulate";

export const OPT_TARGETS: (number | null)[] = [1, 1.5, 2, 2.5, 3, null];
export const OPT_STOPS: (number | null)[] = [null, 0.5, 1, 1.5, 2, 2.5, 3];
export const OPT_HOLDS: (number | null)[] = [5, 10, 20, 40, null];
export const SEARCH_SHARE = 0.7;
/** an exit is eligible if its total profit is at least this share of the best total profit */
export const KEEP_PROFIT = 0.9;
/** fewer buys than this in a period: too few to judge */
export const MIN_BUYS = 10;

export interface Exit { target: number | null; stop: number | null; hold: number | null }

/** One exit's money in one period. */
export interface ExitScore {
  buys: number; sold: number; held: number;
  /** sold + still held (valued at the period's last close) */
  profit: number;
  /** the most money tied up in lots at once; profit / capital (null = no buys) */
  capital: number; roi: number | null;
}

export interface ExitRow extends Exit { search: ExitScore; check: ExitScore }

export interface Period { start: string; end: string; k: number }

export interface OptimalResult {
  /** every exit tried, in grid order */
  rows: ExitRow[];
  /** the eligible exits (search profit >= KEEP_PROFIT x the best), highest search ROI first; [] = none made money */
  ranked: ExitRow[];
  /** the search period's highest total profit and highest ROI (for reference) */
  topProfit: ExitRow; topRoi: ExitRow;
  /** the current exit, if it is in the grid */
  current: ExitRow | null;
  /** the pick's place among all exits in the check period (1 = best) */
  checkRank: { roi: number; profit: number } | null;
  search: Period; check: Period;
  ms: number;
}

/** The chart cut after row b: a period simulated as if its last K line were the latest. */
export function cut(c: Bars, b: number): Bars {
  if (b >= c.time.length - 1) return c;
  const s = <T,>(a: T[]) => a.slice(0, b + 1);
  return {
    time: s(c.time), date: s(c.date), open: s(c.open), high: s(c.high), low: s(c.low), close: s(c.close), atr: s(c.atr),
    usable: Uint8Array.from(Array.from(c.usable).slice(0, b + 1)),
  };
}

/** Every combination, except no take profit + no stop + indefinite hold: it never sells (buy and hold every lot). */
export const exitsGrid = (): Exit[] =>
  OPT_TARGETS.flatMap((target) => OPT_STOPS.flatMap((stop) => OPT_HOLDS.map((hold) => ({ target, stop, hold }))))
    .filter((x) => x.target !== null || x.stop !== null || x.hold !== null);

export const sameExit = (a: Exit, b: Exit) => a.target === b.target && a.stop === b.stop && a.hold === b.hold;
export const applyExit = (o: StrategyOptions, x: Exit): StrategyOptions => ({ ...o, target: x.target, stop: x.stop, hold: x.hold });
const roiKey = (s: ExitScore) => s.roi ?? -Infinity;

/** Rank of row x among rows by `key` in the check period (1 = best; ties share the better rank). */
function rankOf(rows: ExitRow[], x: ExitRow, key: (s: ExitScore) => number): number {
  const v = key(x.check);
  return rows.filter((r) => key(r.check) > v).length + 1;
}

export function optimize(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): OptimalResult | null {
  const t0 = performance.now();
  const [lo, hi] = spanRows(p, span);
  const len = hi - lo + 1;
  if (len < 50) return null;
  const b = lo + Math.floor(len * SEARCH_SHARE) - 1;     // last row of the search period
  const c = p.chart, cSearch = cut(c, b), cCheck = cut(c, hi);
  const { fires } = signalsOf(p, o);                       // the entry rules: the same for every exit

  const score = (bars: Bars, x: Exit, from: number, to: number): ExitScore => {
    const ox = applyExit(o, x);
    const { trades } = bookTrades(bars, ox, fires, from, to);
    const m = moneyOf(bars, ox, trades, from, to);
    const buys = trades.filter((t) => t.entry <= to).length;
    return { buys, sold: buys - m.held, held: m.held, profit: m.total, capital: m.capital_peak, roi: m.roi };
  };

  const grid = exitsGrid();
  const rows: ExitRow[] = grid.map((x, q) => {
    if (progress && q % 10 === 0) progress(q / grid.length);
    return { ...x, search: score(cSearch, x, lo, b), check: score(cCheck, x, b + 1, hi) };
  });

  const topProfit = rows.reduce((a, r) => (r.search.profit > a.search.profit ? r : a));
  const topRoi = rows.reduce((a, r) => (roiKey(r.search) > roiKey(a.search) ? r : a));
  const best = topProfit.search.profit;
  const ranked = best > 0
    ? rows.filter((r) => r.search.profit >= KEEP_PROFIT * best).sort((a, z) => roiKey(z.search) - roiKey(a.search) || z.search.profit - a.search.profit)
    : [];
  const pick = ranked[0];
  const period = (from: number, to: number): Period => ({ start: c.date[from], end: c.date[to], k: to - from + 1 });
  return {
    rows, ranked, topProfit, topRoi,
    current: rows.find((r) => sameExit(r, o)) ?? null,
    checkRank: pick ? { roi: rankOf(rows, pick, roiKey), profit: rankOf(rows, pick, (s) => s.profit) } : null,
    search: period(lo, b), check: period(b + 1, hi),
    ms: performance.now() - t0,
  };
}
