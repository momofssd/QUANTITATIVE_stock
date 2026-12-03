/**
 * Calendar-year returns for the last 10 years, shown under the chart.
 * One monthly-bar request per symbol (split-adjusted closes, full history); each year = its last close vs the
 * previous year's last close. The current year (YTD) follows the live price.
 */
import { useEffect, useMemo, useState } from "react";
import { isNum } from "../lib/format";
import { api, isAbort } from "../services/api";
import type { BarColumns } from "../types/api";

export const ANNUAL_YEARS = 10;

export interface YearReturn {
  year: number;
  base: number;        // previous year's last close (or the first open when the listing started that year)
  last: number;        // the year's last close (current year: the latest price)
  pct: number;
  partial: "ytd" | "listed" | null;  // ytd = year in progress; listed = data starts mid-year (IPO)
}

interface YearClose { year: number; firstOpen: number; lastClose: number }

/** Year-end closes from monthly bars (bar times are ET wall-clock epochs, so the UTC year is the ET year). */
function yearCloses(d: BarColumns): YearClose[] {
  const out: YearClose[] = [];
  for (let i = 0; i < d.time.length; i++) {
    const c = d.close[i];
    if (!isNum(c)) continue;
    const year = new Date(d.time[i] * 1000).getUTCFullYear();
    const cur = out[out.length - 1];
    if (cur && cur.year === year) cur.lastClose = c;
    else out.push({ year, firstOpen: isNum(d.open[i]) ? d.open[i] : c, lastClose: c });
  }
  return out;
}

export function buildYearReturns(closes: YearClose[], livePrice: number | null, nowYear: number): YearReturn[] {
  const rows: YearReturn[] = [];
  closes.forEach((y, i) => {
    const prev = closes[i - 1];
    const listed = !prev || prev.year !== y.year - 1;
    const base = listed ? y.firstOpen : prev.lastClose;
    const last = y.year === nowYear && isNum(livePrice) ? livePrice : y.lastClose;
    if (!base) return;
    rows.push({
      year: y.year, base, last, pct: (last / base - 1) * 100,
      partial: y.year === nowYear ? "ytd" : listed ? "listed" : null,
    });
  });
  return rows.slice(-ANNUAL_YEARS);
}

export function useAnnualReturns(symbol: string, enabled: boolean, livePrice: number | null) {
  const [data, setData] = useState<{ symbol: string; closes: YearClose[] } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    setLoading(true);
    api.bars(symbol, { range: "MAX", timeframe: "1Month" }, ctrl.signal)
      .then((p) => {
        const cols = p.columns as BarColumns;
        setData({ symbol, closes: cols.time ? yearCloses(cols) : [] });
      })
      .catch((e) => {
        if (!isAbort(e)) setData({ symbol, closes: [] });   // optional strip: no banner, just hidden
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [symbol, enabled]);

  const rows = useMemo(
    () => (data && data.symbol === symbol
      ? buildYearReturns(data.closes, livePrice, new Date().getFullYear()) : null),
    [data, symbol, livePrice],
  );
  return { rows, loading };
}
