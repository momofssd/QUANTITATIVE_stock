/**
 * The ML jobs: load the chart interval's bars + VIX from the server, then train in a Web Worker (src/ml/worker.ts) -
 * on this device, not on the server. useSignalAnalysis = the chart's "Analysis" button (src/ml/signal/); the Backtest
 * button reuses its result without retraining. useMlAnalysis / useMlBacktest = the older bucket model (unused by the
 * page). A newer run supersedes an older one; changing the symbol clears the result.
 * Analysis results are cached per symbol / interval / newest completed K line / feature + model + config version
 * (memory, plus the browser's local storage when it fits), so an unchanged chart is not retrained.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { MlResult } from "../ml/analyze";
import type { WalkForward } from "../ml/backtest";
import { CONFIG_VERSION } from "../ml/signal/config";
import { MODEL_VERSION, type SignalResult } from "../ml/signal/engine";
import { FEATURE_VERSION, type SignalInput } from "../ml/signal/features";
import type { MlJobKind, WorkerReply } from "../ml/worker";
import { ApiError, api, isAbort } from "../services/api";

export type MlStage = "loading" | "training" | null;
type Query = { symbol: string; timeframe: string; extended: boolean };

export interface MlJob<T> {
  result: T | null;
  stage: MlStage;
  error: string | null;
  startedAt: number | null;
  /** training progress (steps done / total), when the job reports it */
  progress: { done: number; total: number; step?: string } | null;
  /** the result came from the cache (no retraining) */
  cached: boolean;
  run: (q: Query) => void;
  clear: () => void;
}

export type MlApi = MlJob<MlResult>;
export type BtApi = MlJob<WalkForward>;
export type SignalApi = MlJob<SignalResult>;

interface JobSpec {
  kind: MlJobKind;
  load: (q: Query, signal: AbortSignal) => Promise<unknown>;
  /** cache key of the loaded data (null = no caching) */
  cacheKey?: (data: unknown) => string | null;
}

const memCache = new Map<string, unknown>();
const MEM_MAX = 4, LS_PREFIX = "qm.signal.", LS_MAX = 1;   // a result is ~2-3 MB: one fits local storage

function cacheGet(key: string): unknown {
  if (memCache.has(key)) return memCache.get(key);
  try {
    const s = localStorage.getItem(LS_PREFIX + key);
    if (s) { const v = JSON.parse(s); memCache.set(key, v); return v; }
  } catch { /* storage unavailable */ }
  return undefined;
}

function cachePut(key: string, value: unknown): void {
  memCache.set(key, value);
  while (memCache.size > MEM_MAX) memCache.delete(memCache.keys().next().value as string);
  try {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith(LS_PREFIX)).sort();
    while (keys.length >= LS_MAX) localStorage.removeItem(keys.shift()!);
    localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
  } catch { /* too large for local storage: memory only */ }
}

function useMlJob<T>(spec: JobSpec, symbol: string, onError: (e: ApiError) => void): MlJob<T> {
  const [result, setResult] = useState<T | null>(null);
  const [stage, setStage] = useState<MlStage>(null);
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [progress, setProgress] = useState<MlJob<T>["progress"]>(null);
  const [cached, setCached] = useState(false);
  const seq = useRef(0);
  const ctrl = useRef<AbortController | null>(null);
  const worker = useRef<Worker | null>(null);
  const specRef = useRef(spec);
  specRef.current = spec;

  const stop = useCallback(() => {
    seq.current += 1;
    ctrl.current?.abort();
    worker.current?.terminate();          // a training in progress is dropped, not awaited
    worker.current = null;
    setStage(null);
    setProgress(null);
  }, []);

  const clear = useCallback(() => {
    stop();
    setResult(null);
    setError(null);
  }, [stop]);

  useEffect(() => clear, [symbol, clear]);   // another symbol: the old result does not apply

  const run = useCallback((q: Query) => {
    stop();
    const id = seq.current;
    const c = new AbortController();
    ctrl.current = c;
    const { kind, load, cacheKey } = specRef.current;
    setError(null);
    setCached(false);
    setStage("loading");
    setStartedAt(Date.now());
    load(q, c.signal)
      .then((data) => {
        if (id !== seq.current) return;
        const key = cacheKey?.(data) ?? null;
        const hit = key ? cacheGet(key) : undefined;
        if (hit !== undefined) {
          setStage(null);
          setCached(true);
          setResult(hit as T);
          return;
        }
        setStage("training");
        const w = new Worker(new URL("../ml/worker.ts", import.meta.url), { type: "module" });
        worker.current = w;
        w.onmessage = (e: MessageEvent<WorkerReply<T>>) => {
          if (id !== seq.current) return;
          const m = e.data;
          if (m.type === "progress") { setProgress({ done: m.done, total: m.total, step: m.step }); return; }
          w.terminate();
          worker.current = null;
          setStage(null);
          setProgress(null);
          if (m.type === "done") {
            if (key) cachePut(key, m.result);
            setResult(m.result);
          } else {
            setError(m.error);
          }
        };
        w.onerror = (e) => {
          if (id !== seq.current) return;
          setStage(null);
          setProgress(null);
          setError(`The computation failed in the browser: ${e.message}`);
        };
        w.postMessage({ kind, data });
      })
      .catch((e) => {
        if (isAbort(e) || id !== seq.current) return;
        setStage(null);
        if (e instanceof ApiError) onError(e);
        else setError(String(e));
      });
  }, [stop, onError]);

  useEffect(() => () => { ctrl.current?.abort(); worker.current?.terminate(); }, []);

  return { result, stage, error, startedAt, progress, cached, run, clear };
}

const loadMl = (q: Query, signal: AbortSignal) => api.mlData(q.symbol, { timeframe: q.timeframe, extended: q.extended }, signal);
const loadSignal = (q: Query, signal: AbortSignal) =>
  api.signalData(q.symbol, { timeframe: q.timeframe, extended: q.extended }, signal);
const signalKey = (data: unknown) => {
  const d = data as SignalInput;
  if (!d.time?.length) return null;
  return [d.symbol, d.timeframe, d.extended ? "ext" : "rth", d.time[d.time.length - 1], d.time.length, FEATURE_VERSION,
    MODEL_VERSION, CONFIG_VERSION].join("|");
};

export const useMlAnalysis = (symbol: string, onError: (e: ApiError) => void): MlApi =>
  useMlJob<MlResult>({ kind: "analyze", load: loadMl }, symbol, onError);

export const useMlBacktest = (symbol: string, onError: (e: ApiError) => void): BtApi =>
  useMlJob<WalkForward>({ kind: "backtest", load: loadMl }, symbol, onError);

export const useSignalAnalysis = (symbol: string, onError: (e: ApiError) => void): SignalApi =>
  useMlJob<SignalResult>({ kind: "signal", load: loadSignal, cacheKey: signalKey }, symbol, onError);
