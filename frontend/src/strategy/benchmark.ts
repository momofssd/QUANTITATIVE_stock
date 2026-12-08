/**
 * Backtest Benchmark: the same strategy (entry rules + exits) run on several tickers, each over two date ranges that
 * end at its latest completed K line: a range the user picks (3M ... 5Y) and a long range: the last 10 years on daily
 * K lines, the last 2 years on 1-hour / 4-hour ones (Alpaca sends intraday history ~50-200 bars per request: 10 years
 * of one ticker would use the free plan's whole 200 requests a minute). The numbers are the strategy backtest's own
 * (runStrategy), boiled down to what is compared across tickers.
 */
import { runStrategy, spanRows, type Prepared, type Span, type StrategyOptions, type StrategyTrade } from "./custom";

/** Same-budget comparison: every approach gets BUDGET dollars; the strategy buys BUY dollars at each buy, so it never has
 *  more than BUDGET / BUY lots (BUDGET) tied up at once. Cash not invested earns nothing. */
export const BUDGET = 10000;
export const BUY = 100;
/** The strategy settings as the benchmark runs them: BUY dollars a buy, at most BUDGET / BUY lots held. */
export const benchOpts = (o: StrategyOptions): StrategyOptions =>
  ({ ...o, sizeBy: "dollars", dollars: BUY, maxLots: Math.min(o.maxLots ?? Infinity, Math.floor(BUDGET / BUY)) });

/** One approach on the budget over the range: profit (value at the end - BUDGET, held shares at the last close), that
 *  as a share of BUDGET, the average share of BUDGET invested (at cost), and the largest fall of the budget's value
 *  (cash + holdings) from a high; the shares held at the range's end and their average cost (null = none held). */
export interface Approach { profit: number; ret: number; inMarket: number; maxDD: number; shares: number; avgCost: number | null }
/** close: the range's last close (what the held shares are valued at) */
export interface BudgetCompare { strategy: Approach; lump: Approach; dca: Approach; weeks: number; close: number }

/** Largest fall from a running high, as a share of that high. */
function maxDrawdown(v: number[]): number {
  let hi = -Infinity, dd = 0;
  for (const x of v) { hi = Math.max(hi, x); if (hi > 0) dd = Math.max(dd, (hi - x) / hi); }
  return dd;
}

function compare(p: Prepared, trades: StrategyTrade[], lo: number, hi: number): BudgetCompare {
  const c = p.chart, n = hi - lo + 1;
  // the strategy: budget + profit of the lots sold so far + open profit of the lots held, at each close
  const value: number[] = [], invested: number[] = [];
  for (let t = lo; t <= hi; t++) {
    let v = BUDGET, inv = 0;
    for (const x of trades) {
      if (x.entry > t) continue;
      const sold = x.reason !== "open" && x.exit <= t && x.exit <= hi;
      if (sold) {
        v += x.pnl;
        // shares kept by a partial take profit: valued vs their cost basis; sell the profit keeps the lot's cost in
        if (x.kept) { v += (c.close[t] - (x.kept_basis ?? x.entry_price)) * x.kept; inv += x.kept_capital ?? 0; }
      }
      else { v += (c.close[t] - x.entry_price) * x.qty; inv += x.entry_price * x.qty; }
    }
    value.push(v); invested.push(inv);
  }
  // the strategy's shares held at the range's end and what they cost: open lots, and shares kept by a partial take profit
  let sShares = 0, sCost = 0;
  for (const x of trades) {
    if (x.entry > hi) continue;
    if (x.reason !== "open" && x.exit <= hi) {
      if (x.kept) { sShares += x.kept; sCost += (x.kept_basis ?? x.entry_price) * x.kept; }
    } else { sShares += x.qty; sCost += x.entry_price * x.qty; }
  }
  const approach = (val: number[], inv: number[], shares: number, cost: number): Approach => {
    const profit = val[val.length - 1] - BUDGET;
    return { profit, ret: profit / BUDGET, inMarket: inv.reduce((s, x) => s + x, 0) / n / BUDGET, maxDD: maxDrawdown(val),
      shares, avgCost: shares > 1e-9 ? cost / shares : null };
  };
  // lump sum: everything at the range's first close, held
  const c0 = c.close[lo], lumpVal: number[] = [], lumpInv: number[] = [];
  for (let t = lo; t <= hi; t++) { lumpVal.push(BUDGET * c.close[t] / c0); lumpInv.push(BUDGET); }
  // weekly DCA: the budget split evenly over the range's weeks, bought at each week's first close, held
  const weekOf = (t: number) => Math.floor((c.time[t] / 86400 + 3) / 7);     // Monday-based week number
  const firsts: number[] = [];
  for (let t = lo; t <= hi; t++) if (t === lo || weekOf(t) !== weekOf(t - 1)) firsts.push(t);
  const each = BUDGET / firsts.length;
  const dcaVal: number[] = [], dcaInv: number[] = [];
  let shares = 0, spent = 0, k = 0;
  for (let t = lo; t <= hi; t++) {
    if (firsts[k] === t) { shares += each / c.close[t]; spent += each; k++; }
    dcaVal.push(BUDGET - spent + shares * c.close[t]); dcaInv.push(spent);
  }
  return {
    strategy: approach(value, invested, sShares, sCost), lump: approach(lumpVal, lumpInv, BUDGET / c0, BUDGET),
    dca: approach(dcaVal, dcaInv, shares, spent), weeks: firsts.length, close: c.close[hi],
  };
}

export type BenchInterval = "1Day" | "4Hour" | "1Hour";
export const BENCH_INTERVALS: [BenchInterval, string][] = [["1Day", "1 Day"], ["4Hour", "4 Hours"], ["1Hour", "1 Hour"]];

export type BenchRange = "3M" | "6M" | "YTD" | "1Y" | "3Y" | "5Y";
export const BENCH_RANGES: BenchRange[] = ["3M", "6M", "YTD", "1Y", "3Y", "5Y"];
/** the ranges offered on an interval: none longer than its long range */
export const rangesFor = (tf: BenchInterval): BenchRange[] => (tf === "1Day" ? BENCH_RANGES : ["3M", "6M", "YTD", "1Y"]);

/** A date range ending at the latest K line: a named one, or the last N years. */
export type BenchSpan = BenchRange | number;
/** The ranges every run shows (the ticker comparison and the budget comparison, one table each): daily YTD, 3, 5 and
 *  10 years; intraday (2 years of history) YTD, 1 and 2 years. The picked range is added first when it isn't one of them. */
export function benchSpans(tf: BenchInterval, picked: BenchRange): BenchSpan[] {
  const fixed: BenchSpan[] = tf === "1Day" ? ["YTD", "3Y", "5Y", 10] : ["YTD", "1Y", 2];
  return fixed.includes(picked) ? fixed : [picked, ...fixed];
}
export const spanLabel = (r: BenchSpan) => (r === "YTD" ? "Year to date" : typeof r === "number" ? `Last ${r} years`
  : `Last ${r.replace("M", " months").replace("1Y", "1 year").replace("Y", " years")}`);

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
  /** buys won / (won + lost): sold at a profit, or still held and above its buy price at its WIN_WITHIN-th close (see simulate.judge); null = none judged */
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
  /** the strategy, a lump sum and weekly DCA on the same BUDGET */
  budget: BudgetCompare;
}

/** o: the strategy settings as set; the benchmark runs them sized by benchOpts (BUY dollars a buy, BUDGET at most). */
export function benchStats(p: Prepared, oSet: StrategyOptions, span: Span): BenchStats {
  const o = benchOpts(oSet);
  const r = runStrategy(p, o, span), a = r.all, m = r.money;
  const [lo, hi] = spanRows(p, span);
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
    budget: compare(p, r.trades, lo, hi),
  };
}
