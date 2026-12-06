/**
 * Backtest Benchmark: the same strategy (entry rules + exits) run on several tickers, each over two date ranges that
 * end at its latest completed K line: a range the user picks (3M ... 5Y) and a long range: the last 10 years on daily
 * K lines, the last 2 years on 1-hour / 4-hour ones (Alpaca sends intraday history ~50-200 bars per request: 10 years
 * of one ticker would use the free plan's whole 200 requests a minute). The numbers are the strategy backtest's own
 * (runStrategy), boiled down to what is compared across tickers.
 */
import { runStrategy, type Prepared, type Span, type StrategyOptions } from "./custom";

export type BenchInterval = "1Day" | "4Hour" | "1Hour";
export const BENCH_INTERVALS: [BenchInterval, string][] = [["1Day", "1 Day"], ["4Hour", "4 Hours"], ["1Hour", "1 Hour"]];

export type BenchRange = "3M" | "6M" | "YTD" | "1Y" | "3Y" | "5Y";
export const BENCH_RANGES: BenchRange[] = ["3M", "6M", "YTD", "1Y", "3Y", "5Y"];
/** the ranges offered on an interval: none longer than its long range */
export const rangesFor = (tf: BenchInterval): BenchRange[] => (tf === "1Day" ? BENCH_RANGES : ["3M", "6M", "YTD", "1Y"]);

/** Years of the long range: 10 on daily K lines, 2 on intraday ones (see above). */
export const longYears = (tf: BenchInterval) => (tf === "1Day" ? 10 : 2);

/** Completed K lines to load for the long range (regular hours), with some spare; the server allows 20,000. */
const PER_YEAR: Record<BenchInterval, number> = { "1Day": 252, "4Hour": 620, "1Hour": 1770 };
export const loadLimit = (tf: BenchInterval) => Math.min(20000, Math.ceil(PER_YEAR[tf] * (longYears(tf) + 0.3)));

const DAY = 86400;
const YEAR = 365.25 * DAY;
const SPAN_SECONDS: Record<Exclude<BenchRange, "YTD">, number> = { "3M": YEAR / 4, "6M": YEAR / 2, "1Y": YEAR, "3Y": 3 * YEAR, "5Y": 5 * YEAR };

/** The date range ending at the history's latest K line: a picked range, or the last `range` years. */
export function rangeSpan(p: Prepared, range: BenchRange | number): Span {
  const t = p.chart.time, end = t[t.length - 1];
  if (typeof range === "number") return { from: end - range * YEAR, to: end };
  if (range === "YTD") return { from: Date.UTC(new Date(end * 1000).getUTCFullYear(), 0, 1) / 1000, to: end };
  return { from: end - SPAN_SECONDS[range], to: end };
}

/** One ticker over one date range. */
export interface BenchStats {
  start: string; end: string; k: number;
  /** the history starts after the range's start (a younger listing, or less intraday history) */
  clipped: boolean;
  buys: number; sold: number; held: number;
  /** buys won / (won + lost): sold at a profit within WIN_WITHIN K lines (see simulate.judge); null = none judged */
  winRate: number | null; won: number; lost: number; pending: number;
  /** average return of the sold trades; their average K lines held */
  avg: number | null; avgBars: number | null;
  /** money at the range's end: sold + still held (valued at the last close) */
  profit: number; realized: number; unrealized: number;
  /** the most money tied up in lots at once, and profit / that */
  capital: number; roi: number | null;
  /** the most shares held at once */
  sharesPeak: number;
  /** average return per sold trade minus entering at any K line with the same exits */
  edge: number | null;
  /** buy & hold over the same K lines */
  hold: number;
  verdict: { ok: boolean; label: string };
}

export function benchStats(p: Prepared, o: StrategyOptions, span: Span): BenchStats {
  const r = runStrategy(p, o, span), a = r.all, m = r.money;
  const judged = a?.judged ?? { won: 0, lost: 0, pending: 0 };
  const sold = a?.trades ?? 0;
  return {
    start: r.range.start, end: r.range.end, k: r.range.k, clipped: r.range.clipped,
    buys: r.buys, sold, held: m.held,
    winRate: judged.won + judged.lost ? judged.won / (judged.won + judged.lost) : null, ...judged,
    avg: a && sold ? a.avg : null, avgBars: a && sold ? a.avg_bars : null,
    profit: m.total, realized: m.realized, unrealized: m.unrealized,
    capital: m.capital_peak, roi: m.roi, sharesPeak: m.shares_peak,
    edge: a && sold && a.base ? a.avg - a.base.avg : null,
    hold: r.decisions.hold,
    verdict: { ok: r.verdict.ok, label: r.verdict.label },
  };
}
