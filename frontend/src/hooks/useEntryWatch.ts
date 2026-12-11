/**
 * The tooltip over the chart's current K line: how close each checked entry condition is, before the K line closes.
 * Needs no Back Test: the first time the mouse is over that K line it loads the interval's recent history (once, and
 * again after a K line has completed) and, with the VIX condition checked, the VIX (at most once a minute).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { TipLine } from "../chart/ChartEngine";
import { nowTip } from "../components/strategy/nowTip";
import { etEpoch } from "../lib/format";
import { api } from "../services/api";
import { EntryWatch, type ChartBars } from "../strategy/nowcast";
import type { StrategyOptions } from "../strategy/custom";
import type { Timeframe } from "../types/api";

/** K lines of history: the MACD condition's thresholds need 2 x 252, the averages' warm-up the rest */
const HISTORY = 1000;
const RETRY_MS = 20_000, VIX_MS = 60_000, REFRESH_MS = 10 * 60_000;
const MINUTES: Partial<Record<Timeframe, number>> = { "1Min": 1, "5Min": 5, "15Min": 15, "30Min": 30, "1Hour": 60, "4Hour": 240, "1Day": 16 * 60 };

export type NowTip = (bars: ChartBars, symbol: string) => TipLine[] | null;

/** live: the chart shows a range that ends now (a past date range has no current K line). */
export function useEntryWatch(q: { symbol: string; timeframe: Timeframe; extended: boolean }, opts: StrategyOptions, live: boolean): NowTip | null {
  const { symbol, timeframe, extended } = q;
  const key = `${symbol}|${timeframe}|${extended}`;
  // a new version makes a new tooltip function, so a tooltip on screen is drawn again
  const [version, setVersion] = useState(0);
  const st = useRef<{ key: string; watch: EntryWatch | null; loading: boolean; failed: boolean; at: number }>({ key: "", watch: null, loading: false, failed: false, at: 0 });
  const vix = useRef<{ got: { value: number; at: string } | null; at: number }>({ got: null, at: 0 });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const tip = useCallback<NowTip>((bars, shown) => {
    if (shown !== symbol) return null;                  // the chart still shows the previous symbol
    if (st.current.key !== key) st.current = { key, watch: null, loading: false, failed: false, at: 0 };
    const s = st.current, now = Date.now(), n = bars.time.length - 1;
    const load = () => {
      s.loading = true; s.at = now;
      api.strategyData(symbol, { timeframe, extended, limit: HISTORY })
        .then((d) => { if (d.time?.length) { s.watch = new EntryWatch(d); s.failed = false; } else s.failed = true; })
        .catch(() => { s.failed = true; })
        .finally(() => { s.loading = false; if (alive.current && st.current === s) setVersion((v) => v + 1); });
    };
    // K lines completed since the load: seen on the chart, or this one's time is up (weeks and months: now and then)
    const mins = MINUTES[timeframe];
    const over = mins ? etEpoch(new Date(now).toISOString()) >= bars.time[n] + mins * 60 : now - s.at > REFRESH_MS;
    const stale = !!s.watch && bars.time[n] > s.watch.lastTime && (over || (n > 0 && bars.time[n - 1] > s.watch.lastTime));
    if (!s.loading && now - s.at > RETRY_MS && (!s.watch || stale)) load();
    if (opts.conds.vix && now - vix.current.at > VIX_MS) {
      vix.current.at = now;
      api.vixNow().then((v) => { vix.current.got = { value: v.value, at: `${v.time.slice(11)} ET` }; if (alive.current) setVersion((x) => x + 1); }).catch(() => { /* the last one stays */ });
    }
    if (!s.watch) return ["Current K line", s.loading ? "Loading the history for the entry conditions…" : s.failed ? "Couldn't load the history for the entry conditions; trying again shortly." : "…"];
    const w = s.watch.at(bars, opts, vix.current.got);
    return w && nowTip(w, opts);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, opts, version]);
  return live ? tip : null;
}
