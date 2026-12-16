/**
 * Custom strategy backtest: loads the selected symbol / interval's history once per Run (/api/strategy/data, up to
 * 5,000 completed K lines), computes the indicators once, and re-runs the rules
 * instantly whenever an option or the chart's date range changes (only signals inside that range are counted).
 * Options are never saved: opening or refreshing the page starts from the defaults (the user's rule, 2026-12-15).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_STRATEGY, prepare, runStrategy, strategyForNewTicker, type Prepared, type Span, type StrategyOptions } from "../strategy/custom";
import { api, ApiError, isAbort } from "../services/api";

const TEN_YEARS = Math.round(10 * 365.25 * 86400);   // seconds

export interface StrategyQuery { symbol: string; timeframe: string; extended: boolean }

/** `span`: the chart's selected date range for the loaded symbol / interval (null = the whole history).
 *  admin: the admin's own settings, kept until the page is refreshed or closed; a guest has separate ones (the
 *  defaults, tuned by the Back Test), so neither touches the other's. */
export function useCustomStrategy(onError: (e: ApiError) => void, span: Span | null, admin: boolean, symbol: string) {
  const [adminOpts, setAdminOpts] = useState<StrategyOptions>(DEFAULT_STRATEGY);
  const [guestOpts, setGuestOpts] = useState<StrategyOptions>(DEFAULT_STRATEGY);
  const opts = admin ? adminOpts : guestOpts, setOpts = admin ? setAdminOpts : setGuestOpts;
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    try {     // results of the removed Analysis (qm.signal.*, qm.signal2.*) and saved settings (qm.strategy.*) are no longer read
      for (const k of Object.keys(localStorage)) if (k.startsWith("qm.signal") || k.startsWith("qm.strategy.") || k === "qm.ml.v1") localStorage.removeItem(k);
    } catch { /* storage disabled */ }
  }, []);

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
  // Reset even when the user changes tickers before running a backtest or while the admin panel is locked.
  useEffect(() => {
    clear();
    setAdminOpts(strategyForNewTicker);
    setGuestOpts(DEFAULT_STRATEGY);
  }, [symbol, clear]);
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
