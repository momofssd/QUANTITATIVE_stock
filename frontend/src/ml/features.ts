/**
 * Inputs (x) and the label (y) of the ML analysis, from one interval's bars. Every value at bar t uses bars <= t only.
 *
 * x  Bollinger position %B (20, 2), RSI (14), VIX, distance of the close from SMA 200 / 60 / 20 in ATR (14),
 *    close above SMA 60 (1 / 0), SMA 60 angle (its 5-bar rise in ATR per bar, as degrees)
 * y  (close HORIZON K lines ahead - close) / ATR, rounded to 0.5 and clipped to -3 ... +3 -> 13 buckets
 */

export const FEATURES = [
  { key: "bb_pos", label: "Bollinger band position (%B)", fmt: (v: number) => v.toFixed(2) },
  { key: "rsi", label: "RSI (14)", fmt: (v: number) => v.toFixed(1) },
  { key: "vix", label: "VIX", fmt: (v: number) => v.toFixed(2) },
  { key: "d200", label: "Distance from SMA 200 (ATR)", fmt: (v: number) => signed(v) },
  { key: "d60", label: "Distance from SMA 60 (ATR)", fmt: (v: number) => signed(v) },
  { key: "d20", label: "Distance from SMA 20 (ATR)", fmt: (v: number) => signed(v) },
  { key: "above60", label: "Close above SMA 60", fmt: (v: number) => (v ? "yes" : "no") },
  { key: "angle60", label: "SMA 60 angle (°)", fmt: (v: number) => `${signed(v, 1)}°` },
] as const;
export type FeatureKey = (typeof FEATURES)[number]["key"];

/** The 13 y buckets in ATR: -3, -2.5, ... , +3. */
export const BUCKETS = Array.from({ length: 13 }, (_, k) => -3 + k * 0.5);
const SMA_LONG = 200, SMA_MID = 60, SMA_SHORT = 20, BB_LEN = 20, BB_MULT = 2, RSI_LEN = 14, ATR_LEN = 14;
const ANGLE_BARS = 5;

function signed(v: number, d = 2): string {
  return `${v > 0 ? "+" : ""}${v.toFixed(d)}`;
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

/** Population standard deviation over `len` bars (as most charting tools draw Bollinger bands). */
function rollingStd(x: number[], len: number, mean: number[]): number[] {
  const out = new Array<number>(x.length).fill(NaN);
  for (let i = len - 1; i < x.length; i++) {
    let ss = 0;
    for (let j = i - len + 1; j <= i; j++) ss += (x[j] - mean[i]) ** 2;
    out[i] = Math.sqrt(ss / len);
  }
  return out;
}

/** Wilder's ATR. */
export function atr(h: number[], l: number[], c: number[], len = ATR_LEN): number[] {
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
export function rsi(c: number[], len = RSI_LEN): number[] {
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

export interface Bars {
  time: number[]; date: string[];
  open: number[]; high: number[]; low: number[]; close: number[];
  vix: (number | null)[];
}

export interface FeatureTable {
  /** x per bar (NaN where not computable yet). */
  x: Float64Array[];
  /** y bucket index 0..12 per bar (-1 where the bar HORIZON ahead does not exist yet). */
  y: Int8Array;
  /** raw y in ATR (NaN where unknown). */
  move: Float64Array;
  atr: number[];
}

export function bucketOf(moveAtr: number): number {
  const b = Math.min(3, Math.max(-3, Math.round(moveAtr * 2) / 2));
  return Math.round((b + 3) * 2);
}

export function buildFeatures(b: Bars, horizon: number): FeatureTable {
  const { high: h, low: l, close: c } = b;
  const n = c.length;
  const a = atr(h, l, c);
  const s200 = sma(c, SMA_LONG), s60 = sma(c, SMA_MID), s20 = sma(c, SMA_SHORT);
  const mid = sma(c, BB_LEN), sd = rollingStd(c, BB_LEN, mid);
  const r = rsi(c);
  // VIX: carry the last known value forward over gaps (holidays on Yahoo)
  const vix: number[] = new Array(n).fill(NaN);
  let last = NaN;
  for (let i = 0; i < n; i++) {
    const v = b.vix[i];
    if (v !== null && Number.isFinite(v)) last = v;
    vix[i] = last;
  }
  const x: Float64Array[] = [];
  const y = new Int8Array(n).fill(-1);
  const move = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const up = mid[i] + BB_MULT * sd[i], lo = mid[i] - BB_MULT * sd[i];
    const angle = i >= ANGLE_BARS
      ? (Math.atan((s60[i] - s60[i - ANGLE_BARS]) / (ANGLE_BARS * a[i])) * 180) / Math.PI : NaN;
    x.push(Float64Array.from([
      up > lo ? (c[i] - lo) / (up - lo) : NaN,
      r[i],
      vix[i],
      (c[i] - s200[i]) / a[i],
      (c[i] - s60[i]) / a[i],
      (c[i] - s20[i]) / a[i],
      Number.isFinite(s60[i]) ? (c[i] > s60[i] ? 1 : 0) : NaN,
      angle,
    ]));
    if (i + horizon < n && a[i] > 0) {
      move[i] = (c[i + horizon] - c[i]) / a[i];
      y[i] = bucketOf(move[i]);
    }
  }
  return { x, y, move, atr: a };
}

export const complete = (row: Float64Array) => row.every((v) => Number.isFinite(v));
