/// <reference lib="webworker" />
/** Runs the Backtest Benchmark off the main thread: one ticker per message, both date ranges, results streamed back. */
import type { Prepared, StrategyOptions } from "./custom";
import { benchStats, rangeSpan, type BenchRange, type BenchStats } from "./benchmark";

/** range: the picked range; years: the long range */
export interface BenchJob { id: number; symbol: string; p: Prepared; o: StrategyOptions; range: BenchRange; years: number }
export type BenchReply =
  | { type: "done"; id: number; custom: BenchStats; long: BenchStats }
  | { type: "error"; id: number; error: string };

const post = (m: BenchReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<BenchJob>) => {
  const { id, p, o, range, years } = e.data;
  try {
    post({ type: "done", id, custom: benchStats(p, o, rangeSpan(p, range)), long: benchStats(p, o, rangeSpan(p, years)) });
  } catch (err) {
    post({ type: "error", id, error: (err as Error).message });
  }
};
