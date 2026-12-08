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

/** The fast MACD (the Enhanced MACD's primary) and the standard one (its secondary confirmation). */
export const MACD_FAST: [number, number, number] = [5, 13, 4];
export const MACD_STD: [number, number, number] = [12, 26, 9];
/** whipsaw detection: raw crossovers counted over this many K lines (the current one included) */
export const WHIPSAW_LOOKBACK = 10;

/** Raw crossovers of a MACD: +1 where the line crosses above its signal line (the histogram turns positive), -1 where
 *  it crosses below, 0 elsewhere. */
export function macdCrosses(hist: number[]): Int8Array {
  const out = new Int8Array(hist.length);
  for (let t = 1; t < hist.length; t++) {
    const a = hist[t - 1], b = hist[t];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (a <= 0 && b > 0) out[t] = 1;
    else if (a >= 0 && b < 0) out[t] = -1;
  }
  return out;
}

/** Enhanced MACD filters; each is optional (null / false = off). */
export interface MacdFilters {
  /** ATR-normalised dead zone: |fast histogram / ATR 14| at or below this is no direction (e.g. 0.05) */
  deadZone: number | null;
  /** inside the dead zone keep the previous filtered state (off: it falls back to neutral) */
  hysteresis: boolean;
  /** bullish needs the fast MACD line up over 2 K lines and its histogram up over 3 (bearish: both down) */
  momentum: boolean;
  /** no new direction while more than this many raw crossovers happened in the last WHIPSAW_LOOKBACK K lines */
  whipsaw: number | null;
  /** bullish needs the MACD (12, 26, 9) histogram rising on this K line (bearish: falling) */
  secondary: boolean;
}

export interface EnhancedMacd {
  /** raw crossovers of the fast MACD (5, 13, 4): +1 bullish, -1 bearish */
  raw: Int8Array;
  /** filtered state after each K line: 1 bullish, -1 bearish, 0 neutral (it starts neutral) */
  state: Int8Array;
  /** filtered signals: +1 where the state turns bullish, -1 where it turns bearish */
  signal: Int8Array;
}

/**
 * Enhanced MACD: the fast MACD (5, 13, 4) with deterministic anti-whipsaw filters. On each closed K line t (only K
 * lines up to t are used - no look-ahead):
 *   direction  the fast histogram's side: with a dead zone, bullish above +deadZone x ATR, bearish below -deadZone x
 *              ATR, none in between; without one, its sign
 *   no direction (inside the dead zone): hysteresis keeps the filtered state, otherwise it becomes neutral (no signal)
 *   a direction other than the filtered state: a new signal only if every enabled confirmation holds - momentum,
 *              no whipsaw, the secondary MACD; otherwise the state stays as it was and is checked again next K line
 */
export function enhancedMacd(close: number[], atr: ArrayLike<number>, f: MacdFilters): EnhancedMacd {
  return enhancedMacdOf(macdOf(close, ...MACD_FAST), macdOf(close, ...MACD_STD), atr, f);
}

/** enhancedMacd from MACDs already computed: `fast` the primary (5, 13, 4), `std` the secondary (12, 26, 9). */
export function enhancedMacdOf(fast: Macd, std: Macd, atr: ArrayLike<number>, f: MacdFilters): EnhancedMacd {
  const n = fast.hist.length, raw = macdCrosses(fast.hist), state = new Int8Array(n), signal = new Int8Array(n);
  let cur = 0, crosses = 0;          // crosses: raw crossovers in the last WHIPSAW_LOOKBACK K lines
  for (let t = 0; t < n; t++) {
    crosses += raw[t] !== 0 ? 1 : 0;
    if (t >= WHIPSAW_LOOKBACK && raw[t - WHIPSAW_LOOKBACK] !== 0) crosses--;
    const h = fast.hist[t];
    if (t < 3 || !Number.isFinite(h) || !Number.isFinite(fast.hist[t - 3]) || !Number.isFinite(fast.line[t - 2])
      || !(atr[t] > 0) || (f.secondary && !(Number.isFinite(std.hist[t]) && Number.isFinite(std.hist[t - 1])))) {
      state[t] = cur; continue;
    }
    const zone = f.deadZone === null ? Math.sign(h) : h / atr[t] > f.deadZone ? 1 : h / atr[t] < -f.deadZone ? -1 : 0;
    if (zone === 0) { if (!f.hysteresis) cur = 0; state[t] = cur; continue; }
    if (zone !== cur) {
      const ok = (!f.momentum || (zone * (fast.line[t] - fast.line[t - 2]) > 0 && zone * (h - fast.hist[t - 3]) > 0))
        && (f.whipsaw === null || crosses <= f.whipsaw)
        && (!f.secondary || zone * (std.hist[t] - std.hist[t - 1]) > 0);
      if (ok) { cur = zone; signal[t] = zone; }
    }
    state[t] = cur;
  }
  return { raw, state, signal };
}
