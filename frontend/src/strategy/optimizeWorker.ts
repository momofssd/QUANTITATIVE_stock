/// <reference lib="webworker" />
/** Runs the optimal simulation off the main thread (1-3 s), so the page stays responsive. */
import type { Prepared, Span, StrategyOptions } from "./custom";
import { optimize, type OptimalResult } from "./optimize";

export interface OptimizeJob { p: Prepared; o: StrategyOptions; span: Span | null }
export type OptimizeReply =
  | { type: "progress"; done: number }
  | { type: "done"; result: OptimalResult | null }
  | { type: "error"; error: string };

const post = (m: OptimizeReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<OptimizeJob>) => {
  try {
    const { p, o, span } = e.data;
    post({ type: "done", result: optimize(p, o, span, (done) => post({ type: "progress", done })) });
  } catch (err) {
    post({ type: "error", error: (err as Error).message });
  }
};
