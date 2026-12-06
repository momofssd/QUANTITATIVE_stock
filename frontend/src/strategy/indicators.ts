/**
 * Indicators of the strategy backtest, computed in the browser from the K lines of /api/strategy/data.
 * All are causal: the value at K line i uses K lines 0..i only.
 */

/** /api/strategy/data: completed K lines (the forming one is dropped), oldest first. */
export interface StrategyInput {
  symbol: string; timeframe: string; extended: boolean; intraday: boolean;
  /** K lines analysed; the K lines before them only warm the indicators up */
  limit: number;
  time: number[]; date: string[];
  open: number[]; high: number[]; low: number[]; close: number[];
  /** the latest VIX value known at each K line's close (daily+: its period's close; intraday: the last Yahoo
   *  intraday VIX bar of the same interval) and its % change over 1 / 3 / 5 K lines; null where unavailable */
  vix?: (number | null)[]; vix_chg1?: (number | null)[]; vix_chg3?: (number | null)[]; vix_chg5?: (number | null)[];
  vix_rule?: string;
  /** e.g. "Yahoo 5-minute VIX"; the first K line date with a VIX value (null = none) */
  vix_source?: string; vix_from?: string | null;
  dropped_incomplete: number;
}

export function sma(x: number[], len: number): number[] {
  const out = new Array<number>(x.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    s += x[i];
    if (i >= len) s -= x[i - len];
    if (i >= len - 1) out[i] = s / len;
  }
  return out;
}

/** Lower Bollinger band: SMA(len) - k x population standard deviation (as most charting tools draw it). */
export function lowerBand(x: number[], len = 20, k = 2): number[] {
  const mid = sma(x, len);
  return mid.map((m, i) => {
    if (!Number.isFinite(m)) return NaN;
    let ss = 0;
    for (let j = i - len + 1; j <= i; j++) ss += (x[j] - m) ** 2;
    return m - k * Math.sqrt(ss / len);
  });
}

/** Wilder's ATR. */
export function atr(h: number[], l: number[], c: number[], len = 14): number[] {
  const n = c.length, out = new Array<number>(n).fill(NaN);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const tr = i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    if (i < len) {
      sum += tr;
      if (i === len - 1) out[i] = sum / len;
    } else {
      out[i] = (out[i - 1] * (len - 1) + tr) / len;
    }
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(c: number[], len = 14): number[] {
  const n = c.length, out = new Array<number>(n).fill(NaN);
  let g = 0, l = 0;
  for (let i = 1; i < n; i++) {
    const d = c[i] - c[i - 1];
    const up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= len) {
      g += up; l += dn;
      if (i === len) { g /= len; l /= len; }
    } else {
      g = (g * (len - 1) + up) / len;
      l = (l * (len - 1) + dn) / len;
    }
    if (i >= len) out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** K lines on each side of a swing low (2-5): it is confirmed that many K lines after the low */
export type DivSwing = 2 | 3 | 4 | 5;
export const DIV_SWINGS: DivSwing[] = [2, 3, 4, 5];
const DIV_MIN_SPAN = 5, DIV_MAX_SPAN = 60;

/**
 * Regular bullish RSI divergences between successive confirmed swing lows 5-60 K lines apart: the later low is
 * lower in price but higher in RSI. A swing low is lower than the `swing` K lines before it and no higher than the
 * `swing` K lines after it. Returns the K lines that confirm them (`swing` K lines after the later low - the first
 * K line it is known at, never back-dated).
 */
export function bullishDivergences(low: number[], r: ArrayLike<number>, a: ArrayLike<number>, swing: DivSwing = 2): number[] {
  const out: number[] = [];
  let prev = -1;
  for (let c = 2 * swing; c < low.length; c++) {
    const j = c - swing;                     // candidate swing low, confirmed at c
    let ok = true;
    for (let k = 1; k <= swing && ok; k++) ok = low[j] < low[j - k] && low[j] <= low[j + k];
    if (!ok) continue;
    const p = prev;
    prev = j;
    if (p < 0 || j - p < DIV_MIN_SPAN || j - p > DIV_MAX_SPAN) continue;
    if (!Number.isFinite(r[j]) || !Number.isFinite(r[p]) || !(a[j] > 0)) continue;
    if (low[j] < low[p] && r[j] > r[p]) out.push(c);
  }
  return out;
}
