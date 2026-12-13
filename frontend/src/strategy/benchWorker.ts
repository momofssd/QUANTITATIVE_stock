/// <reference lib="webworker" />
/** Runs the Backtest Benchmark off the main thread: one ticker per message, every date range, results streamed back. */
import type { Prepared, StrategyOptions } from "./custom";
import { benchStats, calendarStats, rangeSpan, type BenchMoney, type BenchPeriod, type BenchStats } from "./benchmark";

/** spans: the date ranges to test (stats come back in the same order; a range, not a calendar year, with its asset path) */
export interface BenchJob { id: number; symbol: string; p: Prepared; o: StrategyOptions; spans: BenchPeriod[]; money: BenchMoney }
export type BenchReply =
  | { type: "done"; id: number; stats: BenchStats[] }
  | { type: "error"; id: number; error: string };

const post = (m: BenchReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<BenchJob>) => {
  const { id, p, o, spans, money } = e.data;
  try {
    // ranges: each its own backtest; calendar years: slices of one backtest over them all (calendarStats)
    const years = spans.filter((r): r is number => typeof r === "number"), ys = calendarStats(p, o, years, money);
    post({ type: "done", id, stats: spans.map((r) => (typeof r === "number" ? ys[years.indexOf(r)] : benchStats(p, o, rangeSpan(p, r), money, true))) });
  } catch (err) {
    post({ type: "error", id, error: (err as Error).message });
  }
};
