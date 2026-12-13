/// <reference lib="webworker" />
/** Runs the optimal simulation off the main thread (1-3 s), so the page stays responsive. */
import type { Prepared, Span, StrategyOptions } from "./custom";
import { optimize, optimizeCombo, optimizeRoi, optimizeWin, type ComboOptimal, type OptimalResult, type RoiOptimal, type WinOptimal } from "./optimize";

export interface OptimizeJob { p: Prepared; o: StrategyOptions; span: Span | null }
export type OptimizeReply =
  | { type: "progress"; done: number }
  | { type: "done"; result: OptimalResult | WinOptimal | RoiOptimal | ComboOptimal | null }
  | { type: "error"; error: string };

const post = (m: OptimizeReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<OptimizeJob>) => {
  try {
    const { p, o, span } = e.data;
    const progress = (done: number) => post({ type: "progress", done });
    post({ type: "done", result: o.optCombo ? optimizeCombo(p, o, span, progress) : o.optRoi ? optimizeRoi(p, o, span, progress) : o.optWin ? optimizeWin(p, o, span, progress) : optimize(p, o, span, progress) });
  } catch (err) {
    post({ type: "error", error: (err as Error).message });
  }
};
