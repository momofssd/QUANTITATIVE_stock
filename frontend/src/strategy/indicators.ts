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

/** Exponential moving average as pandas ewm(span = len, adjust = False, min_periods = len): seeded with the first
 *  finite value (leading NaNs skipped); NaN until len finite values (the chart's MACD pane computes it the same way). */
export function ema(x: ArrayLike<number>, len: number): number[] {
  const n = x.length, out = new Array<number>(n).fill(NaN), k = 2 / (len + 1);
  let m = NaN, seen = 0;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(x[i])) continue;
    m = seen === 0 ? x[i] : m + k * (x[i] - m);
    if (++seen >= len) out[i] = m;
  }
  return out;
}

export interface Macd { line: number[]; signal: number[]; hist: number[] }

/** MACD (fast, slow, signal): line = EMA fast - EMA slow of the closes, signal = EMA of the line, hist = line - signal. */
export function macdOf(c: number[], fast: number, slow: number, sig: number): Macd {
  const f = ema(c, fast), s = ema(c, slow);
  const line = f.map((v, i) => v - s[i]);
  const signal = ema(line, sig);
  return { line, signal, hist: line.map((v, i) => v - signal[i]) };
}

/** The MACDs the adaptive MACD can use (fast, slow, signal). */
export const MACD_SETS = { "5-13-4": [5, 13, 4], "8-21-5": [8, 21, 5], "12-26-9": [12, 26, 9] } as const;
export type MacdSet = keyof typeof MACD_SETS;

/** Adaptive MACD parameters (all configurable; the backtest card offers the MACD and the percentile). */
export interface AdaptiveMacdParams {
  /** ATR length the histogram is normalised by */
  atrLen: number;
  /** K lines of history the thresholds come from - the ones before the current K line, never the current one */
  lookback: number;
  /** bullish threshold: this percentile of the history's positive normalised histogram values; bearish: the same
   *  percentile of the history's negative values' magnitudes */
  percentile: number;
  /** fewest positive (bullish) / negative (bearish) values the history needs for a threshold */
  minSamples: number;
  /** K lines the histogram and the MACD line must have risen over (falling for bearish) */
  histSlope: number;
  lineSlope: number;
}
export const ADAPTIVE_DEFAULTS: AdaptiveMacdParams = { atrLen: 14, lookback: 252, percentile: 80, minSamples: 20, histSlope: 1, lineSlope: 1 };

/** Percentile of sorted values, linear interpolation between closest ranks (as numpy's default). */
function percentileOf(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * (q / 100), lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface AdaptiveMacd {
  /** the histogram / ATR at each K line (the "gap") */
  gap: number[];
  /** the thresholds each K line was judged against (NaN = not enough history) */
  bullThr: number[]; bearThr: number[];
  /** state after each K line: 1 bullish, -1 bearish, 0 neutral */
  state: Int8Array;
  /** +1 the K line a bullish state is confirmed (the one entry of that state), -1 a bearish one */
  signal: Int8Array;
}

/**
 * Adaptive MACD: the MACD histogram measured in ATR (the gap between the MACD line and its signal line, gap = hist /
 * ATR) and compared with its own recent history. On each closed K line t, with the thresholds from the `lookback` K
 * lines before t (t itself excluded - no look-ahead):
 *   bullish threshold  the `percentile` of the history's positive gaps
 *   bearish threshold  the `percentile` of the history's negative gaps' magnitudes (computed separately)
 *   bullish confirmed  histogram > 0, gap >= the bullish threshold, the histogram rising over `histSlope` K lines and
 *                      the MACD line rising over `lineSlope` K lines
 *   bearish confirmed  histogram < 0, |gap| >= the bearish threshold, both falling
 * A confirmed state lasts while the histogram stays on its side; it ends (neutral) when the histogram crosses zero.
 * Only the K line that confirms a state is a signal - one entry per bullish state.
 */
export function adaptiveMacd(m: Macd, a: ArrayLike<number>, p: AdaptiveMacdParams = ADAPTIVE_DEFAULTS): AdaptiveMacd {
  const n = m.hist.length, k = Math.max(p.histSlope, p.lineSlope);
  const gap = m.hist.map((h, i) => (Number.isFinite(h) && a[i] > 0 ? h / a[i] : NaN));
  const bullThr = new Array<number>(n).fill(NaN), bearThr = new Array<number>(n).fill(NaN);
  const state = new Int8Array(n), signal = new Int8Array(n);
  let cur = 0;
  for (let t = 0; t < n; t++) {
    const h = m.hist[t];
    // a state ends when the histogram crosses to (or touches) the other side
    if ((cur > 0 && !(h > 0)) || (cur < 0 && !(h < 0))) cur = 0;
    if (t >= p.lookback && t >= k && Number.isFinite(gap[t])) {
      const pos: number[] = [], neg: number[] = [];
      for (let i = t - p.lookback; i < t; i++) {
        const g = gap[i];
        if (g > 0) pos.push(g); else if (g < 0) neg.push(-g);
      }
      if (pos.length >= p.minSamples) bullThr[t] = percentileOf(pos.sort((x, y) => x - y), p.percentile);
      if (neg.length >= p.minSamples) bearThr[t] = percentileOf(neg.sort((x, y) => x - y), p.percentile);
      const rising = h > m.hist[t - p.histSlope] && m.line[t] > m.line[t - p.lineSlope];
      const falling = h < m.hist[t - p.histSlope] && m.line[t] < m.line[t - p.lineSlope];
      if (cur <= 0 && h > 0 && gap[t] >= bullThr[t] && rising) { cur = 1; signal[t] = 1; }
      else if (cur >= 0 && h < 0 && -gap[t] >= bearThr[t] && falling) { cur = -1; signal[t] = -1; }
    }
    state[t] = cur;
  }
  return { gap, bullThr, bearThr, state, signal };
}
