/// <reference lib="webworker" />
/** Runs the Backtest Benchmark off the main thread: one ticker per message, every date range, results streamed back. */
import type { Prepared, StrategyOptions } from "./custom";
import { benchStats, rangeSpan, type BenchMoney, type BenchPeriod, type BenchStats } from "./benchmark";

/** spans: the date ranges to test (stats come back in the same order; a range, not a calendar year, with its asset path) */
export interface BenchJob { id: number; symbol: string; p: Prepared; o: StrategyOptions; spans: BenchPeriod[]; money: BenchMoney }
export type BenchReply =
  | { type: "done"; id: number; stats: BenchStats[] }
  | { type: "error"; id: number; error: string };

const post = (m: BenchReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<BenchJob>) => {
  const { id, p, o, spans, money } = e.data;
  try {
    post({ type: "done", id, stats: spans.map((r) => benchStats(p, o, rangeSpan(p, r), money, typeof r === "string")) });
  } catch (err) {
    post({ type: "error", id, error: (err as Error).message });
  }
};
