/**
 * Backtest Benchmark: the same strategy (entry rules + exits) run on several tickers, each over the date ranges 3M,
 * 6M, 1Y, 3Y, 5Y and 10Y ending at its latest completed K line (1-hour / 4-hour K lines: 3M, 6M, 1Y and 2Y - Alpaca
 * sends intraday history ~50-200 bars per request: 10 years of one ticker would use the free plan's whole 200 requests
 * a minute). It compares which tickers the strategy fits best by a % yield - total return on the average capital
 * used - not by dollars. The numbers are the strategy backtest's own (runStrategy).
 */
import { runStrategy, spanRows, type Prepared, type Span, type StrategyOptions, type StrategyTrade } from "./custom";
import type { Bars } from "./simulate";

/** The money, set on the Benchmark page: `buy` dollars at each signal (sized by win rate: 1.5 / 1 / 0.5 / 0.25 times
 *  it by its card's rank), and a max budget: `budget` + the profit realized so far; a buy that would tie up more than
 *  that in lots held (at cost) is skipped. */
export interface BenchMoney { budget: number; buy: number }
export const BENCH_MONEY: BenchMoney = { budget: 1000, buy: 100 };
/** what the page accepts: a buy of $1 to $10M, at most the budget; a budget of $1 to $1B */
export const moneyOk = (m: BenchMoney) => m.buy >= 1 && m.buy <= 1e7 && m.budget >= 1 && m.budget <= 1e9 && m.budget >= m.buy;
/** The strategy settings as the benchmark runs them: `buy` dollars a buy, at most `budget` tied up (custom.ts bookTrades).
 *  Max lots held is not used (the page hides it): only the budget limits the buys, so with no sells they go on until
 *  the budget is used up (the user's rule, 2026-12-13). */
export const benchOpts = (o: StrategyOptions, m: BenchMoney): StrategyOptions =>
  ({ ...o, sizeBy: "dollars", dollars: m.buy, budget: m.budget, maxLots: null });

export type BenchInterval = "1Day" | "4Hour" | "1Hour";
export const BENCH_INTERVALS: [BenchInterval, string][] = [["1Day", "1 Day"], ["4Hour", "4 Hours"], ["1Hour", "1 Hour"]];

export type BenchRange = "3M" | "6M" | "1Y" | "2Y" | "3Y" | "5Y" | "10Y";
/** the ranges compared: daily up to 10 years, intraday (2 years of history) up to 2 */
export const rangesFor = (tf: BenchInterval): BenchRange[] => (tf === "1Day" ? ["3M", "6M", "1Y", "3Y", "5Y", "10Y"] : ["3M", "6M", "1Y", "2Y"]);
export const spanLabel = (r: BenchRange) => `Last ${r.replace("M", " months").replace(/^1Y$/, "1 year").replace("Y", " years")}`;

/** Years of the longest range: 10 on daily K lines, 2 on intraday ones (see above). */
export const longYears = (tf: BenchInterval) => (tf === "1Day" ? 10 : 2);

/** Completed K lines to load for the longest range (regular hours), with some spare; the server allows 20,000. */
const PER_YEAR: Record<BenchInterval, number> = { "1Day": 252, "4Hour": 620, "1Hour": 1770 };
export const loadLimit = (tf: BenchInterval) => Math.min(20000, Math.ceil(PER_YEAR[tf] * (longYears(tf) + 0.3)));

const YEAR = 365.25 * 86400;
const SPAN_SECONDS: Record<BenchRange, number> = { "3M": YEAR / 4, "6M": YEAR / 2, "1Y": YEAR, "2Y": 2 * YEAR, "3Y": 3 * YEAR, "5Y": 5 * YEAR, "10Y": 10 * YEAR };

/** A period tested: a range ending at the latest K line ("1Y"), or a calendar year (2024; the current one: so far). */
export type BenchPeriod = BenchRange | number;
/** The calendar years shown: the current one (year to date) and the 9 before it on daily K lines (as the chart's
 *  annual returns); intraday (2 years of history): the current one and the 2 before it. */
export const yearsFor = (tf: BenchInterval, now = new Date().getFullYear()): number[] =>
  Array.from({ length: tf === "1Day" ? 10 : 3 }, (_, i) => now - (tf === "1Day" ? 9 : 2) + i);
export const periodLabel = (x: BenchPeriod, now = new Date().getFullYear()) =>
  (typeof x === "number" ? `${x}${x === now ? " YTD" : ""}` : x);

/** The chart times of a period: `range` long ending at the history's latest K line, or calendar year `range`. */
export function rangeSpan(p: Prepared, range: BenchPeriod): Span {
  const t = p.chart.time, end = t[t.length - 1];
  if (typeof range === "number") return { from: Date.UTC(range, 0, 1) / 1000, to: Math.min(end, Date.UTC(range + 1, 0, 1) / 1000 - 1) };
  return { from: end - SPAN_SECONDS[range], to: end };
}

/** One ticker over one date range. */
export interface BenchStats {
  start: string; end: string; k: number;
  /** the history starts after the range's start (a younger listing, or less intraday history) */
  clipped: boolean;
  /** the yield compared: total profit (sold + held at the last close) / the average capital used (the money tied up
   *  in lots, averaged over every K line of the range); null = nothing was bought */
  yield: number | null;
  /** its parts: realized (sold) and unrealized (held) profit / the average capital */
  yieldSold: number | null; yieldHeld: number | null;
  /** the average capital used ($) - what the yield is on */
  avgCapital: number;
  /** the account at the period's end, starting from the max budget: total assets = cash + holding (the shares held,
   *  at the last close) = the budget + total profit */
  assets: number; cash: number; holding: number;
  /** total profit in dollars (sold + held at the last close) = assets - the budget */
  profit: number;
  buys: number; sold: number; held: number;
  /** buys won / (won + lost): sold at a profit, or still held and above its buy price at its WIN_WITHIN-th close (see simulate.judge); null = none judged */
  winRate: number | null; won: number; lost: number; pending: number;
  /** average return of the sold trades; their average K lines held */
  avg: number | null; avgBars: number | null;
  /** the most money tied up in lots at once, and total profit / that */
  capital: number; roi: number | null;
  /** average return per sold trade minus entering at any K line with the same exits */
  edge: number | null;
  /** buy & hold over the same range (from the close before it, as the chart's range change) */
  hold: number;
  verdict: { ok: boolean; label: string };
  /** total assets at the close of every K line of the range (times in unix seconds; asked for with withPath):
   *  the budget + the profit of the lots sold so far + the lots still held at that close; its last = assets.
   *  h: buy & hold of the whole budget: bought at the close before the range, worth budget x close / that close
   *  (its last = budget x (1 + hold)) */
  path?: { t: number[]; v: number[]; h: number[] };
}

/** o: the strategy settings as set; the benchmark runs them sized by benchOpts (money.buy dollars a buy, money.budget at most tied up). */
/**
 * Total assets at each K line lo..hi: the budget + the profit realized by the lots sold by then (at their sell K line)
 * + the lots still held, at that K line's close (a lot whose take profit sold part of it: its kept shares). Its last
 * value is moneyOf's at hi: the budget + total.
 */
export function assetPath(c: Bars, trades: StrategyTrade[], lo: number, hi: number, budget: number): { t: number[]; v: number[]; h: number[] } {
  const t: number[] = [], v: number[] = [], h: number[] = [];
  // buy & hold, as the table's: the whole budget bought at the close before the range (the first K line's if none)
  const base = c.close[Math.max(0, lo - 1)];
  for (let i = lo; i <= hi; i++) {
    let x = budget;
    for (const d of trades) {
      if (d.entry > i) continue;
      if (d.reason === "open" || d.exit > i) x += (c.close[i] - d.entry_price) * d.qty;
      else {
        x += d.pnl;
        if (d.kept) x += (c.close[i] - (d.kept_basis ?? d.entry_price)) * d.kept;
      }
    }
    t.push(c.time[i]); v.push(x); h.push((budget * c.close[i]) / base);
  }
  return { t, v, h };
}

export function benchStats(p: Prepared, oSet: StrategyOptions, span: Span, money: BenchMoney = BENCH_MONEY, withPath = false): BenchStats {
  const o = benchOpts(oSet, money);
  const r = runStrategy(p, o, span), a = r.all, m = r.money;
  const judged = a?.judged ?? { won: 0, lost: 0, pending: 0 };
  const sold = a?.trades ?? 0, avgCap = m.capital_avg;
  const on = (v: number) => (avgCap > 0 ? v / avgCap : null);
  return {
    start: r.range.start, end: r.range.end, k: r.range.k, clipped: r.range.clipped,
    yield: on(m.total), yieldSold: on(m.realized), yieldHeld: on(m.unrealized), avgCapital: avgCap,
    // cash: the budget - what the held shares cost + what the sales brought = assets - the held shares' value
    assets: money.budget + m.total, profit: m.total, holding: m.shares * m.close, cash: money.budget + m.total - m.shares * m.close,
    buys: r.buys, sold, held: m.held,
    winRate: judged.won + judged.lost ? judged.won / (judged.won + judged.lost) : null, ...judged,
    avg: a && sold ? a.avg : null, avgBars: a && sold ? a.avg_bars : null,
    capital: m.capital_peak, roi: m.roi,
    edge: a && sold && a.base ? a.avg - a.base.avg : null,
    hold: r.decisions.hold,
    verdict: { ok: r.verdict.ok, label: r.verdict.label },
    ...(withPath ? { path: assetPath(p.chart, r.trades, ...spanRows(p, span), money.budget) } : {}),
  };
}

/**
 * The calendar years as one account (the user's rule, 2026-12-13): one backtest from the first year's 1 January to the
 * latest K line, starting from the max budget with nothing held; each year is a slice of it. Lots, cash and the
 * budget's use carry over from year to year, so a year starting fully invested with no buy or sale returns what the
 * ticker did. In a year:
 *   profit   the change in total assets from the close before the year to its last close
 *   capital  lots held at the year's start count at their value then (as if bought at that close); lots bought in
 *            the year at their cost - the yield ("on avg used") is profit / its average over the year's K lines
 *   on budget (page: profit / the assets at the year's start) is then the account's return for the year
 * Buys, win rate and average return: the lots bought in the year. A year with no K line falls back to benchStats.
 */
export function calendarStats(p: Prepared, oSet: StrategyOptions, years: number[], money: BenchMoney = BENCH_MONEY): BenchStats[] {
  if (!years.length) return [];
  const o = benchOpts(oSet, money), c = p.chart, last = c.time.length - 1;
  const full: Span = { from: Date.UTC(Math.min(...years), 0, 1) / 1000, to: c.time[last] };
  const r = runStrategy(p, o, full);
  const [L, H] = spanRows(p, full);
  const path = assetPath(c, r.trades, L, H, money.budget).v;
  const assetsAt = (i: number) => (i < L ? money.budget : path[i - L]);
  return years.map((y) => {
    const span = rangeSpan(p, y), [lo, hi] = spanRows(p, span);
    if (lo < L || c.time[lo] > span.to || c.time[hi] < span.from) return benchStats(p, oSet, span, money);
    const mark = lo > 0 ? c.close[lo - 1] : c.close[lo];     // carried lots and kept shares: their value at the year's start
    const capDelta = new Float64Array(hi - lo + 2);
    const add = (from: number, to: number, v: number) => { if (from > to) return; capDelta[from - lo] += v; capDelta[to - lo + 1] -= v; };
    let unreal = 0, holding = 0, held = 0;
    for (const t of r.trades) {
      if (t.entry > hi) continue;
      const exit = t.reason === "open" ? Infinity : t.exit;
      if (exit >= lo) {                                  // the lot is held during the year
        const basis = t.entry < lo ? mark : t.entry_price;
        add(Math.max(t.entry, lo), Math.min(exit, hi), basis * t.qty);
        if (exit > hi) { unreal += (c.close[hi] - basis) * t.qty; holding += c.close[hi] * t.qty; held++; }
      }
      if (t.kept && t.reason !== "open" && t.exit <= hi) {   // shares kept by a partial sell, held to the end
        const carried = t.exit < lo, basis = carried ? mark : (t.kept_basis ?? t.entry_price);
        add(carried ? lo : t.exit + 1, hi, carried ? mark * t.kept : (t.kept_capital ?? 0));
        unreal += (c.close[hi] - basis) * t.kept; holding += c.close[hi] * t.kept; held++;
      }
    }
    let cap = 0, capSum = 0, capPeak = 0;
    for (let i = 0; i <= hi - lo; i++) { cap += capDelta[i]; capSum += cap; capPeak = Math.max(capPeak, cap); }
    const start = assetsAt(lo - 1), end = assetsAt(hi), profit = end - start, avgCap = capSum / (hi - lo + 1);
    const on = (v: number) => (avgCap > 0 ? v / avgCap : null);
    const ys = r.years.find((x) => x.year === String(y))?.s ?? null;
    const judged = ys?.judged ?? { won: 0, lost: 0, pending: 0 };
    const bought = r.trades.filter((t) => t.entry >= lo && t.entry <= hi).length;
    const sold = r.trades.filter((t) => t.reason !== "open" && t.exit >= lo && t.exit <= hi).length;
    return {
      start: c.date[lo], end: c.date[hi], k: hi - lo + 1, clipped: span.from < c.time[0],
      yield: on(profit), yieldSold: on(profit - unreal), yieldHeld: on(unreal), avgCapital: avgCap,
      // "assets - profit" (what the page divides by for "on budget") is the assets at the year's start
      assets: end, profit, holding, cash: Math.abs(end - holding) < 0.005 ? 0 : end - holding,
      buys: bought, sold, held,
      winRate: judged.won + judged.lost ? judged.won / (judged.won + judged.lost) : null, ...judged,
      avg: ys && ys.trades ? ys.avg : null, avgBars: ys && ys.trades ? ys.avg_bars : null,
      capital: capPeak, roi: capPeak > 0 ? profit / capPeak : null,
      edge: ys && ys.trades && ys.base ? ys.avg - ys.base.avg : null,
      hold: c.close[hi] / mark - 1,
      verdict: { ok: false, label: "" },
    };
  });
}
