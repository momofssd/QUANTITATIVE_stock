/// <reference lib="webworker" />
/** Runs the Backtest Benchmark off the main thread: one ticker per message, every date range, results streamed back. */
import type { Prepared, StrategyOptions } from "./custom";
import { benchStats, rangeSpan, type BenchMoney, type BenchSpan, type BenchStats } from "./benchmark";

/** spans: the date ranges to test (stats come back in the same order) */
export interface BenchJob { id: number; symbol: string; p: Prepared; o: StrategyOptions; spans: BenchSpan[]; money: BenchMoney }
export type BenchReply =
  | { type: "done"; id: number; stats: BenchStats[] }
  | { type: "error"; id: number; error: string };

const post = (m: BenchReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<BenchJob>) => {
  const { id, p, o, spans, money } = e.data;
  try {
    post({ type: "done", id, stats: spans.map((r) => benchStats(p, o, rangeSpan(p, r), money)) });
  } catch (err) {
    post({ type: "error", id, error: (err as Error).message });
  }
};
