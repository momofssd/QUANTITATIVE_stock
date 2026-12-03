/**
 * Backtest scenarios on the current training (run_id of the analysis result): the user's settings (remembered),
 * a debounced request whenever they or the training change, superseded requests aborted.
 * Period: like the chart's ranges (1M ... 10Y, All) or custom dates. A remembered preset the training does not cover
 * (periods from the analysis result) falls back to All.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { load, save } from "../lib/storage";
import { api, isAbort, type ApiError } from "../services/api";
import type { BacktestPeriod, BacktestResult, BacktestSetups, BacktestStrategy, RangeKey, SimSizing } from "../types/api";

export interface BacktestSettings {
  period: RangeKey;          // every strategy and baseline covers it; "MAX" = all out-of-sample bars
  customStart: string | null; // CUSTOM: YYYY-MM-DD
  customEnd: string | null;   // CUSTOM: YYYY-MM-DD, inclusive; null = the last bar
  setups: BacktestSetups; // short-term BUYs: rebound / trend / both
  minProb: number | null; // short-term BUY when P >= this, in % (0-100); null = the model's own threshold (default)
  minRr: number | null;   // long-term BUY when reward >= this x risk; null = the analysis' 2 (default)
  sizing: SimSizing;      // $100 or 1 share per BUY
  smaOn: boolean;         // long-term sizing by SMA (off by default)
  smaLen: number;         // ... SMA length in bars of the chart's interval
  smaBelow: number;       // ... lot multiplier when the BUY L closes below the SMA
  smaAbove: number;       // ... and at or above it
  strategy: BacktestStrategy; // the strategy shown: long-term, short-term or both together
}

export const DEFAULT_BACKTEST: BacktestSettings = {
  period: "MAX", customStart: null, customEnd: null,
  setups: "both", minProb: null, minRr: null, sizing: "usd", strategy: "combined",
  smaOn: false, smaLen: 200, smaBelow: 2, smaAbove: 0.5,
};
export const SMA_LEN_RANGE: [number, number] = [5, 400];
export const SMA_SCALE_RANGE: [number, number] = [0.1, 10];
export const RR_RANGE: [number, number] = [0, 20];
const DEBOUNCE_MS = 250;
const KEY = "backtest3";   // "backtest2" held a decisions count instead of a period

export const validDate = (d: string | null): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
export const validProb = (p: number | null) => p === null || (Number.isFinite(p) && p >= 0 && p <= 100);
export const validSmaLen = (v: number) => Number.isInteger(v) && v >= SMA_LEN_RANGE[0] && v <= SMA_LEN_RANGE[1];
export const validScale = (v: number) => Number.isFinite(v) && v >= SMA_SCALE_RANGE[0] && v <= SMA_SCALE_RANGE[1];
export const validRr = (v: number | null) => v === null || (Number.isFinite(v) && v >= RR_RANGE[0] && v <= RR_RANGE[1]);

/** The period actually requested: the setting, or All when this training does not cover that preset. */
export function effectivePeriod(period: RangeKey, periods: BacktestPeriod[] | undefined): RangeKey {
  if (period === "CUSTOM" || !periods) return period;
  return periods.find((p) => p.key === period)?.available ? period : "MAX";
}

export function useBacktest(runId: string | null, periods: BacktestPeriod[] | undefined,
                            onError: (e: ApiError) => void) {
  const [settings, setSettingsState] = useState<BacktestSettings>(
    () => ({ ...DEFAULT_BACKTEST, ...load<Partial<BacktestSettings>>(KEY, {}) }));
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);

  const setSettings = useCallback((patch: Partial<BacktestSettings>) => {
    setSettingsState((s) => {
      const next = { ...s, ...patch };
      save(KEY, next);
      return next;
    });
  }, []);

  const { customStart, customEnd, setups, minProb, minRr, sizing, smaOn, smaLen, smaBelow, smaAbove } = settings;
  const smaOk = !smaOn || (validSmaLen(smaLen) && validScale(smaBelow) && validScale(smaAbove));
  const period = effectivePeriod(settings.period, periods);
  const custom = period === "CUSTOM";
  const datesOk = !custom || (validDate(customStart) && (customEnd === null || (validDate(customEnd) && customEnd >= customStart)));
  useEffect(() => {
    if (!runId) {
      setResult(null);
      return;
    }
    if (!datesOk || !smaOk || !validProb(minProb) || !validRr(minRr)) return;
    const id = window.setTimeout(async () => {
      ctrl.current?.abort();
      const c = new AbortController();
      ctrl.current = c;
      setLoading(true);
      setError(null);
      try {
        setResult(await api.backtest(runId, {
          period, setups, sizing,
          start: custom ? customStart ?? undefined : undefined,
          end: custom ? customEnd ?? undefined : undefined,
          min_prob: minProb === null ? undefined : minProb / 100,
          min_rr: minRr ?? undefined,
          ...(smaOn ? { sma_len: smaLen, sma_below: smaBelow, sma_above: smaAbove } : {}),
        }, c.signal));
      } catch (e) {
        if (isAbort(e)) return;
        const err = e as ApiError;
        setResult(null);
        setError(err.message);
        if (err.status !== 404 && err.status !== 422) onError(err);
      } finally {
        if (ctrl.current === c) setLoading(false);
      }
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [runId, period, custom, customStart, customEnd, datesOk, setups, minProb, minRr, sizing,
    smaOn, smaLen, smaBelow, smaAbove, smaOk, onError]);

  return { settings, setSettings, period, datesOk, result, loading, error };
}
