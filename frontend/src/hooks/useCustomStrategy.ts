/**
 * Custom strategy backtest: loads the selected symbol / interval's history once per Run (/api/strategy/data, up to
 * 5,000 completed K lines), computes the indicators once, and re-runs the rules
 * instantly whenever an option or the chart's date range changes (only signals inside that range are counted).
 * Options are remembered in localStorage.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BB_KS, CONV_LINES_MAX, CONV_LINES_MIN, CONV_RSIS, MA_LENS, DEFAULT_STRATEGY, MACD_PCTS, MACD_SET_KEYS, prepare, runStrategy, RSI_LEVELS, STRONGER_SCALES, VIX_DAYS, type Prepared, type Span, type StrategyOptions } from "../strategy/custom";
import { api, ApiError, isAbort } from "../services/api";

const TEN_YEARS = Math.round(10 * 365.25 * 86400);   // seconds
const KEY = "qm.strategy.opts3";       // 3: all checked conditions required, one position at a time

/** The strategy settings saved by the Live Charts backtest (the defaults if none). */
/** once: the card's settings set to the MA bullish alignment defaults (SMA 5 / 10, rising, RSI of the cross K line ≤ the
 *  default; 2026-12-12), the rest of the saved settings kept */
const CONV_PRESET = "qm.strategy.convPreset4";

export function loadOpts(): StrategyOptions {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<StrategyOptions> | null;
    if (!s || typeof s !== "object") return DEFAULT_STRATEGY;
    if (!localStorage.getItem(CONV_PRESET)) {
      const { convMas, convMa, convRise, convRsi } = DEFAULT_STRATEGY;
      Object.assign(s, { convMas, convMa, convRise, convRsi });
      localStorage.setItem(KEY, JSON.stringify(s));      // saved, so every later load sees the same settings
      localStorage.setItem(CONV_PRESET, "1");
    }
    return normalizeOpts(s);
  } catch {
    return DEFAULT_STRATEGY;
  }
}

/** Saved strategy settings completed with the defaults, and those saved by an older version brought up to date. */
export function normalizeOpts(s: Partial<StrategyOptions>): StrategyOptions {
  const o = { ...DEFAULT_STRATEGY, ...s, conds: { ...DEFAULT_STRATEGY.conds, ...(s.conds ?? {}) } };
  // settings saved by an older version: the bullish divergence ("div"), then "selling eased at a low" ("low"), were
  // replaced by the MACD condition - it takes over their on / off
  const old = o as unknown as Record<string, unknown>, oldConds = o.conds as unknown as Record<string, boolean>;
  for (const k of ["divSwing", "divConfirm", "divClassic"]) delete old[k];
  for (const k of ["low", "div"]) {
    if (k in oldConds) { if (!(s.conds && "macd" in s.conds)) oldConds.macd = oldConds[k]; delete oldConds[k]; }
  }
  // settings saved by an older version: "SMA 5 and 10 very close" ("sma"), "MACD lines merged" ("merge") and the
  // "MACD squeeze breakout" ("squeeze") were removed
  for (const k of ["smaGap", "smaTrend", "smaMid", "mergeGap", "mergeFor", "sqzPct", "sqzMin", "sqzSpeed", "sqzVol"]) delete old[k];
  for (const k of ["sma", "merge", "squeeze"]) delete oldConds[k];
  // settings saved by an older version: the Enhanced MACD's mode and filters (replaced by the adaptive MACD)
  for (const k of ["macdMode", "macdDead", "macdHyst", "macdMom", "macdWhip", "macdSec"]) delete old[k];
  if (!MACD_SET_KEYS.includes(o.macdSet)) o.macdSet = DEFAULT_STRATEGY.macdSet;
  if (!MACD_PCTS.includes(o.macdPct)) o.macdPct = DEFAULT_STRATEGY.macdPct;
  if (!BB_KS.includes(o.bbK)) o.bbK = DEFAULT_STRATEGY.bbK;
  // settings saved by an older version: the RSI "stays low" option was removed
  for (const k of ["rsiStay", "rsiStayTop"]) delete old[k];
  if (!RSI_LEVELS.includes(o.rsiLevel)) o.rsiLevel = DEFAULT_STRATEGY.rsiLevel;
  if (!VIX_DAYS.includes(o.vixDays)) o.vixDays = DEFAULT_STRATEGY.vixDays;
  // the off-the-high card (settings saved before it: off, at its default); the down streak and selling climax cards
  // (2026-12-11) were removed
  for (const k of ["streakN", "climaxVol"]) delete old[k];
  delete oldConds.streak; delete oldConds.climax;
  // the off-the-high card ("dd") and then volume near the bottom ("vol", both 2026-12-12) were removed
  for (const k of ["offHigh", "offHighPct", "volPct", "convClose", "convSma", "convDays", "convTight"]) delete old[k];
  delete oldConds.dd; delete oldConds.vol;
  // the merge card (key "conv"; MACD merging, then SMA merge, now MA merge breakout, 2026-12-12): unknown levels -> defaults
  if (!CONV_RSIS.includes(o.convRsi)) o.convRsi = DEFAULT_STRATEGY.convRsi;
  if (typeof o.convRise !== "boolean") o.convRise = DEFAULT_STRATEGY.convRise;
  const ms = o.convMas;
  o.convMas = Array.isArray(ms) && ms.length >= CONV_LINES_MIN && ms.length <= CONV_LINES_MAX && ms.every((n, i) => MA_LENS.includes(n) && (i === 0 || ms[i - 1] < n)) ? [...ms] : DEFAULT_STRATEGY.convMas;
  if (o.convMa !== "ema" && o.convMa !== "sma") o.convMa = DEFAULT_STRATEGY.convMa;
  if (!["own", "fifo", "all", "cost", "profit", "fifo_cost"].includes(o.sellOrder)) o.sellOrder = DEFAULT_STRATEGY.sellOrder;
  if (typeof o.optLong !== "boolean") o.optLong = DEFAULT_STRATEGY.optLong;
  if (typeof o.optWin !== "boolean") o.optWin = DEFAULT_STRATEGY.optWin;
  if (typeof o.sizeByWin !== "boolean") o.sizeByWin = DEFAULT_STRATEGY.sizeByWin;
  if (o.stronger !== null && !STRONGER_SCALES.includes(o.stronger)) o.stronger = DEFAULT_STRATEGY.stronger;
  // settings saved by an older version: its Fibonacci options (fib, fibSwing, fibTol) and the Fibonacci extension
  // card (conds.fib, fibAtr, fibLevel) were removed
  for (const k of ["fib", "fibSwing", "fibTol", "fibAtr", "fibLevel"]) delete old[k];
  delete oldConds.fib;
  // settings saved by an older version: the Optimization's "best edge" ranking was removed
  delete old.optRank;
  // settings saved by an older version: the ML winner look-alike card was removed
  delete old.mlTop; delete oldConds.ml;
  return o;
}

export interface StrategyQuery { symbol: string; timeframe: string; extended: boolean }

/** `span`: the chart's selected date range for the loaded symbol / interval (null = the whole history). */
export function useCustomStrategy(onError: (e: ApiError) => void, span: Span | null) {
  const [opts, setOpts] = useState<StrategyOptions>(loadOpts);
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    try {     // results of the removed Analysis (qm.signal.*, qm.signal2.*) are no longer read
      for (const k of Object.keys(localStorage)) if (k.startsWith("qm.signal") || k === "qm.strategy.opts" || k === "qm.strategy.opts2" || k === "qm.ml.v1") localStorage.removeItem(k);
    } catch { /* storage disabled */ }
  }, []);

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(opts)); } catch { /* storage full / disabled */ }
  }, [opts]);

  const run = useCallback((q: StrategyQuery) => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setLoading(true);
    setError(null);
    api.strategyData(q.symbol, { timeframe: q.timeframe, extended: q.extended }, c.signal)
      .then((d) => {
        if (c.signal.aborted) return;
        if (!d.time?.length) throw new Error(`No completed ${q.timeframe} K lines for ${q.symbol}.`);
        setPrep(prepare(d));
        setLoading(false);
      })
      .catch((e) => {
        if (isAbort(e) || c.signal.aborted) return;
        setLoading(false);
        if (e instanceof ApiError) onError(e);
        else setError(String(e?.message ?? e));
      });
  }, [onError]);

  const clear = useCallback(() => { ctrl.current?.abort(); setPrep(null); setLoading(false); setError(null); }, []);
  useEffect(() => () => ctrl.current?.abort(), []);

  const from = span?.from, to = span?.to;
  const result = useMemo(() => (prep ? runStrategy(prep, opts, from !== undefined && to !== undefined ? { from, to } : null) : null),
    [prep, opts, from, to]);
  // the same rules over the last 10 years of the loaded history, shown beside the selected range
  const result10 = useMemo(() => {
    if (!prep) return null;
    const end = prep.chart.time[prep.chart.time.length - 1];
    return runStrategy(prep, opts, { from: end - TEN_YEARS, to: end });
  }, [prep, opts]);
  const counted = useMemo<Span | null>(() => (from !== undefined && to !== undefined ? { from, to } : null), [from, to]);
  return { opts, setOpts, prep, result, result10, span: counted, loading, error, run, clear };
}

export type StrategyApi = ReturnType<typeof useCustomStrategy>;
