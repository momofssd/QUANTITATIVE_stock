/// <reference lib="webworker" />
/** Runs the optimal simulation off the main thread (1-3 s), so the page stays responsive. */
import type { Prepared, Span, StrategyOptions } from "./custom";
import { optimize, optimizeCombo, optimizeDynamic, optimizeRoi, optimizeWin, type ComboOptimal, type DynOptimal, type OptimalResult, type RoiOptimal, type WinOptimal } from "./optimize";

export interface OptimizeJob { p: Prepared; o: StrategyOptions; span: Span | null }
export type OptimizeReply =
  | { type: "progress"; done: number }
  | { type: "done"; result: OptimalResult | WinOptimal | RoiOptimal | ComboOptimal | DynOptimal | null }
  | { type: "error"; error: string };

const post = (m: OptimizeReply) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<OptimizeJob>) => {
  try {
    const { p, span } = e.data;
    // the other goals tune one set of settings: those a Dynamic search left by phase are dropped
    const o = e.data.o.optDyn ? e.data.o : { ...e.data.o, phases: null };
    const progress = (done: number) => post({ type: "progress", done });
    post({ type: "done", result: o.optDyn ? optimizeDynamic(p, o, span, progress) : o.optCombo ? optimizeCombo(p, o, span, progress) : o.optRoi ? optimizeRoi(p, o, span, progress) : o.optWin ? optimizeWin(p, o, span, progress) : optimize(p, o, span, progress) });
  } catch (err) {
    post({ type: "error", error: (err as Error).message });
  }
};
