/// <reference lib="webworker" />
/** Runs the ML jobs off the main thread so the chart stays responsive while the models train. */
import { analyze, type MlInput } from "./analyze";
import { walkForward } from "./backtest";
import { signalAnalysis } from "./signal/engine";
import type { SignalInput } from "./signal/features";

export type MlJobKind = "analyze" | "backtest" | "signal";
export type WorkerReply<T> =
  | { type: "progress"; done: number; total: number; step?: string }
  | { type: "done"; result: T }
  | { type: "error"; error: string };

self.onmessage = (e: MessageEvent<{ kind: MlJobKind; data: unknown }>) => {
  try {
    const { kind, data } = e.data;
    const progress = (done: number, total: number, step?: string) => self.postMessage({ type: "progress", done, total, step });
    const result = kind === "analyze" ? analyze(data as MlInput)
      : kind === "backtest" ? walkForward(data as MlInput, progress)
      : signalAnalysis(data as SignalInput, progress);
    self.postMessage({ type: "done", result });
  } catch (err) {
    self.postMessage({ type: "error", error: (err as Error).message });
  }
};
