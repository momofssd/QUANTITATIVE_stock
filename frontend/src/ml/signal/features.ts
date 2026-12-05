/**
 * Analysis - inputs (x) and outcomes (y) per K line, in the 10 indicator groups of the spec.
 *
 * x  uses bars <= t only: every indicator is causal; a swing low is used only from the bar that confirms it
 *    (never back-dated); VIX comes from the latest daily close known at the bar (server side).
 * y  for each ATR multiple m: 1 if any of the next `horizon` K lines' high >= close[t] + m x ATR[t]
 *    (ATR and target fixed at t; a wick is enough; no stop; not required to be a bottom). Plus MFE / MAE, MAE before
 *    the target and K lines to each target - outcome metrics only, never inputs.
 */
import { atr, rsi } from "../features";
import { ML_CONFIG } from "./config";

export const TARGETS = ML_CONFIG.ATR_TARGETS;
export const FEATURE_VERSION = "sig-f2";

export interface SignalInput {
  symbol: string; timeframe: string; extended: boolean; intraday: boolean;
  horizon: number; scan_limit: number; warmup: number;
  time: number[]; date: string[];
  open: number[]; high: number[]; low: number[]; close: number[]; volume: (number | null)[];
  vix: (number | null)[]; vix_chg: (number | null)[]; vix_chg5: (number | null)[];
  vix_dist20: (number | null)[]; vix_dist60: (number | null)[]; vix_slope: (number | null)[];
  vix_slope20: (number | null)[]; vix_pct: (number | null)[]; vix_spike_age: (number | null)[];
  vix_rule: string; vix_available: number; dropped_incomplete: number;
}

export const GROUPS = [
  "Moving trend", "Bollinger Bands", "RSI", "Volume trend", "SMA convergence", "MACD", "Bullish divergence", "VIX",
  "Candle shape", "Volatility",
] as const;
export type Group = (typeof GROUPS)[number];

export interface FeatureSpec {
  key: string; label: string; group: Group; fmt: (v: number) => string;
  /** 0/1 feature */
  binary?: boolean;
  /** may be missing (VIX, volume); rows are kept, models treat missing values explicitly */
  optional?: boolean;
}

const s2 = (v: number, d = 2) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(d)}`;
const f1 = (v: number) => v.toFixed(1), f2 = (v: number) => v.toFixed(2), f3 = (v: number) => v.toFixed(3);
const f0 = (v: number) => v.toFixed(0);
const yn = (v: number) => (v ? "yes" : "no");
const pc = (v: number) => `${s2(v * 100, 1)}%`;
const pctl = (v: number) => `${v.toFixed(0)}th pct`;
const deg = (v: number) => `${s2(v, 1)}°`;

export const DIV_ACTIVE = 10;  // "divergence present" = confirmed within the last 10 K lines
export const DIV_MAX_AGE = 60;
export const SINCE_CAP = 60;   // "K lines since ..." inputs are capped here (= none recently)

type Spec = [key: string, label: string, fmt: (v: number) => string, flags?: "b" | "o" | "bo"];
const grp = (group: Group, rows: Spec[]): FeatureSpec[] => rows.map(([key, label, fmt, fl]) => ({
  key, label, group, fmt, binary: fl?.includes("b") || undefined, optional: fl?.includes("o") || undefined,
}));
const since = (v: number) => (v >= SINCE_CAP ? `≥ ${SINCE_CAP} / none` : v.toFixed(0));

export const SIGNAL_FEATURES: FeatureSpec[] = [
  ...grp("Moving trend", [
    ["sma20_slope", "SMA 20 slope (ATR/K)", f3], ["sma60_slope", "SMA 60 slope (ATR/K)", f3],
    ["sma200_slope", "SMA 200 slope (ATR/K)", f3],
    ["sma20_angle", "SMA 20 angle", deg], ["sma60_angle", "SMA 60 angle", deg], ["sma200_angle", "SMA 200 angle", deg],
    ["sma20_slope_chg", "SMA 20 slope change, 5 K", (v) => s2(v, 3)],
    ["sma60_slope_chg", "SMA 60 slope change, 10 K", (v) => s2(v, 3)],
    ["sma200_slope_chg", "SMA 200 slope change, 10 K", (v) => s2(v, 3)],
    ["above20", "Close above SMA 20", yn, "b"], ["above60", "Close above SMA 60", yn, "b"],
    ["above200", "Close above SMA 200", yn, "b"],
    ["sma20_gt_60", "SMA 20 above SMA 60", yn, "b"], ["sma60_gt_200", "SMA 60 above SMA 200", yn, "b"],
    ["d20", "Distance from SMA 20 (ATR)", s2], ["d60", "Distance from SMA 60 (ATR)", s2],
    ["d200", "Distance from SMA 200 (ATR)", s2],
    ["adx", "ADX (14)", f1], ["plus_di", "+DI (14)", f1], ["minus_di", "−DI (14)", f1],
    ["di_diff", "+DI minus −DI", (v) => s2(v, 1)],
    ["trend_flips", "SMA 20 direction changes, 20 K", f0], ["trend_age", "K lines since SMA 20 turned", since],
  ]),
  ...grp("Bollinger Bands", [
    ["bb_pos", "Bollinger position", f2], ["bb_dist_upper", "Distance to upper band (ATR)", s2],
    ["bb_dist_lower", "Distance above lower band (ATR)", s2], ["bb_width", "Bollinger width", f3],
    ["bb_width_chg3", "Band width change, 3 K", pc], ["bb_width_chg5", "Band width change, 5 K", pc],
    ["bb_width_chg10", "Band width change, 10 K", pc], ["bb_width_pct", "Band width percentile", pctl],
    ["bb_squeeze_len", "K lines of band compression", f0],
    ["bb_expand", "Compression → expansion (5 K)", yn, "b"],
  ]),
  ...grp("RSI", [
    ["rsi", "RSI (14)", f1], ["rsi_chg1", "RSI change, 1 K", (v) => s2(v, 1)],
    ["rsi_chg3", "RSI change, 3 K", (v) => s2(v, 1)], ["rsi_chg5", "RSI change, 5 K", (v) => s2(v, 1)],
    ["rsi_chg10", "RSI change, 10 K", (v) => s2(v, 1)], ["rsi_slope", "RSI slope, 5 K (per K)", (v) => s2(v, 2)],
    ["rsi_accel", "RSI acceleration", (v) => s2(v, 1)], ["rsi_max14", "Highest RSI, 14 K", f1],
    ["rsi_min14", "Lowest RSI, 14 K", f1], ["rsi_from_min", "RSI above its 14-K low", f1],
    ["rsi_oversold_run", "Consecutive K lines RSI < 30", f0],
    ["rsi_x30", "K lines since RSI crossed up 30", since], ["rsi_x40", "K lines since RSI crossed up 40", since],
    ["rsi_x50", "K lines since RSI crossed up 50", since],
  ]),
  ...grp("Volume trend", [
    ["rel_vol", "Relative volume", f2, "o"], ["vol_ratio_5_20", "Volume SMA 5 / SMA 20", f2, "o"],
    ["vol_ratio_10_60", "Volume SMA 10 / SMA 60", f2, "o"], ["vol_chg5", "Volume SMA 5 change, 5 K", pc, "o"],
    ["vol_chg10", "Volume SMA 10 change, 10 K", pc, "o"], ["vol_slope", "Volume SMA 20 slope", (v) => s2(v, 3), "o"],
    ["vol_pct", "Volume percentile", pctl, "o"], ["vol_z", "Volume z-score", s2, "o"],
    ["obv_slope", "OBV slope (avg volumes/K)", s2, "o"], ["updown_vol", "Up minus down volume, 10 K", s2, "o"],
    ["vol_vs_price", "Volume trend × price trend", s2, "o"], ["low_vol_run", "K lines of below-average volume", f0, "o"],
    ["vol_spike_age", "K lines since a volume spike", since, "o"],
  ]),
  ...grp("SMA convergence", [
    ["d5_10", "SMA 5 − SMA 10 (ATR)", s2], ["d5_20", "SMA 5 − SMA 20 (ATR)", s2], ["d10_20", "SMA 10 − SMA 20 (ATR)", s2],
    ["d20_30", "SMA 20 − SMA 30 (ATR)", s2], ["d20_60", "SMA 20 − SMA 60 (ATR)", s2],
    ["sma_spread", "SMA 5/10/20/30 spread (ATR)", f2], ["sma_disp", "SMA dispersion (ATR)", f2],
    ["spread_chg3", "Spread change, 3 K (ATR)", s2], ["spread_chg5", "Spread change, 5 K (ATR)", s2],
    ["spread_chg10", "Spread change, 10 K (ATR)", s2], ["spread_pct", "SMA spread percentile", pctl],
    ["conv_len", "K lines of SMA convergence", f0], ["ma_align", "SMA alignment (−3 bear … +3 bull)", f0],
    ["converging", "SMAs converging (5 K)", yn, "b"], ["conv_to_exp", "Convergence → expansion (5 K)", yn, "b"],
  ]),
  ...grp("MACD", [
    ["macd", "MACD (ATR)", s2], ["macd_signal", "MACD signal (ATR)", s2], ["macd_hist", "MACD histogram (ATR)", s2],
    ["hist_chg1", "Histogram change, 1 K", s2], ["hist_chg3", "Histogram change, 3 K", s2],
    ["hist_chg5", "Histogram change, 5 K", s2], ["hist_slope", "Histogram slope, 5 K", (v) => s2(v, 3)],
    ["hist_accel", "Histogram acceleration", (v) => s2(v, 3)],
    ["macd_above_sig", "MACD above signal", yn, "b"], ["macd_above_zero", "MACD above zero", yn, "b"],
    ["macd_cross_recent", "Bullish crossover, last 5 K", yn, "b"],
    ["macd_cross_age", "K lines since bullish crossover", since], ["hist_rise_run", "K lines of rising histogram", f0],
  ]),
  ...grp("Bullish divergence", [
    ["div_active", "Regular divergence (last 10 K)", yn, "b"], ["div_strength", "Regular divergence strength", f1],
    ["div_age", "K lines since regular divergence", since], ["div_price_atr", "Lower low by (ATR)", f2],
    ["div_rsi_diff", "RSI higher low by", f1], ["div_price_slope", "Price slope between lows (ATR/K)", (v) => s2(v, 3)],
    ["div_rsi_slope", "RSI slope between lows (per K)", (v) => s2(v, 2)], ["div_span", "K lines between lows", f0],
    ["div_rsi1", "RSI at the first low", f1], ["div_rsi2", "RSI at the second low", f1],
    ["div_chain", "Consecutive regular divergences", f0],
    ["hid_active", "Hidden divergence (last 10 K)", yn, "b"], ["hid_strength", "Hidden divergence strength", f1],
    ["hid_age", "K lines since hidden divergence", since], ["hid_price_atr", "Higher low by (ATR)", f2],
    ["hid_rsi_diff", "RSI lower low by", f1],
  ]),
  ...grp("VIX", [
    ["vix", "VIX", f2, "o"], ["vix_chg", "VIX change, 1 day", (v) => `${s2(v, 1)}%`, "o"],
    ["vix_chg5", "VIX change, 5 days", (v) => `${s2(v, 1)}%`, "o"],
    ["vix_dist20", "VIX vs its SMA 20", (v) => `${s2(v, 1)}%`, "o"], ["vix_dist60", "VIX vs its SMA 60", (v) => `${s2(v, 1)}%`, "o"],
    ["vix_slope", "VIX slope (pts/day)", s2, "o"], ["vix_slope20", "VIX SMA 20 slope (pts/day)", s2, "o"],
    ["vix_pct", "VIX 1-year percentile", pctl, "o"], ["vix_rising", "VIX rising (5 days)", yn, "bo"],
    ["vix_spike_age", "Days since a VIX spike (≥ 15%)", since, "o"],
    ["vix_vs_price", "VIX vs price direction (+1 same, −1 opposite)", f0, "o"],
  ]),
  ...grp("Candle shape", [
    ["bull", "Bullish candle", yn, "b"], ["body_atr", "Body (ATR)", f2], ["range_atr", "Range (ATR)", f2],
    ["upper_wick_r", "Upper wick / range", f2], ["lower_wick_r", "Lower wick / range", f2], ["body_r", "Body / range", f2],
    ["close_pos", "Close position in range", f2], ["open_pos", "Open position in range", f2],
    ["gap_atr", "Gap from previous close (ATR)", s2], ["range_rel", "Range / 10-K average range", f2],
    ["bull_run", "Consecutive bullish candles", f0], ["bear_run", "Consecutive bearish candles", f0],
    ["hammer", "Hammer", yn, "b"], ["inv_hammer", "Inverted hammer", yn, "b"], ["engulf", "Bullish engulfing", yn, "b"],
    ["doji", "Doji", yn, "b"], ["inside", "Inside bar", yn, "b"], ["outside", "Outside bar", yn, "b"],
    ["morning_star", "Morning star", yn, "b"], ["pin_bar", "Bullish pin bar", yn, "b"], ["nr4", "NR4", yn, "b"],
    ["nr7", "NR7", yn, "b"],
  ]),
  ...grp("Volatility", [
    ["atr_r_5_14", "ATR 5 / ATR 14", f2], ["atr_r_14_60", "ATR 14 / ATR 60", f2], ["atr_pct", "ATR % of price", (v) => `${v.toFixed(2)}%`],
    ["atr_chg5", "ATR change, 5 K", pc], ["atr_chg10", "ATR change, 10 K", pc], ["atr_pctile", "ATR percentile", pctl],
    ["rv5", "Realized volatility, 5 K (%)", f2], ["rv10", "Realized volatility, 10 K (%)", f2],
    ["rv20", "Realized volatility, 20 K (%)", f2], ["rv_ratio", "Realized vol 5 K / 20 K", f2],
    ["range20_atr", "20-K range (ATR)", f2], ["range_comp", "Range SMA 5 / SMA 20", f2],
    ["vol_contract_len", "K lines of ATR contraction", f0], ["dist_hi20", "Below 20-K high (ATR)", f2],
    ["dist_lo20", "Above 20-K low (ATR)", f2], ["squeeze_on", "TTM squeeze on", yn, "b"],
    ["squeeze_len", "K lines in squeeze", f0], ["squeeze_release", "Squeeze released (3 K)", yn, "b"],
  ]),
];
export const NF = SIGNAL_FEATURES.length;
export const FIDX: Record<string, number> = Object.fromEntries(SIGNAL_FEATURES.map((f, j) => [f.key, j]));
export const GROUP_FEATURES: number[][] = GROUPS.map((g) => SIGNAL_FEATURES.flatMap((f, j) => (f.group === g ? [j] : [])));

const SWING = 3;              // a swing low needs 3 higher lows on each side; confirmed 3 K lines later
const DIV_MIN_SPAN = 5, DIV_MAX_SPAN = 60;
const SLOPE_BARS = 10;

export interface Divergence {
  kind: "regular" | "hidden";
  /** bar that confirmed it (the first bar it is known at) */
  at: number;
  low1: number; low2: number;   // earlier / later swing-low bars
  /** regular: how much lower the second low is (ATR); hidden: how much higher */
  price_atr: number;
  /** regular: how much higher the RSI low is; hidden: how much lower */
  rsi_diff: number;
  span: number; strength: number; rsi1: number; rsi2: number;
  price_slope: number; rsi_slope: number;
  /** consecutive divergences of this kind on successive swing lows (1 = this one only) */
  chain: number;
}

export interface Outcomes {
  /** y[k][t]: 1 / 0, or -1 when the window is not complete */
  y: Int8Array[];
  /** K lines until the high first reached target k (0 = never / unknown) */
  bars: Int16Array[];
  /** worst low before the K line that reached target k, in ATR below the close (whole window if never) */
  maeBefore: Float64Array[];
  mfe: Float64Array; mae: Float64Array;
}

/** 0 eligible-in-principle, else why the K line is excluded */
export const EXCLUDE_REASONS = ["", "invalid price data or ATR", "indicator inputs not available yet", "no complete forward window"] as const;

export interface SignalTable {
  n: number;
  /** row-major, NaN = missing */
  x: Float64Array[];
  atr: Float64Array;
  /** core inputs present (VIX / volume may still be missing) */
  usable: Uint8Array;
  /** index into EXCLUDE_REASONS per bar (forward window ignored here: see out.y) */
  reason: Uint8Array;
  out: Outcomes;
  divergences: Divergence[];
}

// ---------------------------------------------------------------------------------------------- helpers

type Arr = Float64Array;
const N = (n: number) => new Float64Array(n).fill(NaN);

function smaF(x: ArrayLike<number>, len: number): Arr {
  const n = x.length, out = N(n);
  let s = 0, bad = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    if (Number.isFinite(v)) s += v; else bad++;
    if (i >= len) { const o = x[i - len]; if (Number.isFinite(o)) s -= o; else bad--; }
    if (i >= len - 1 && bad === 0) out[i] = s / len;
  }
  return out;
}

function emaF(x: ArrayLike<number>, len: number): Arr {
  const n = x.length, out = N(n), k = 2 / (len + 1);
  let e = NaN;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    if (!Number.isFinite(v)) { out[i] = e; continue; }
    e = Number.isFinite(e) ? e + k * (v - e) : v;
    out[i] = e;
  }
  return out;
}

function stdF(x: ArrayLike<number>, len: number, mean: ArrayLike<number>): Arr {
  const out = N(x.length);
  for (let i = len - 1; i < x.length; i++) {
    if (!Number.isFinite(mean[i])) continue;
    let ss = 0;
    for (let j = i - len + 1; j <= i; j++) ss += (x[j] - mean[i]) ** 2;
    out[i] = Math.sqrt(ss / len);
  }
  return out;
}

/** Percentile (0-100) of x[i] among the previous `win` values (strictly lower share). */
function pctRank(x: ArrayLike<number>, win: number): Arr {
  const out = N(x.length);
  for (let i = win; i < x.length; i++) {
    const v = x[i];
    if (!Number.isFinite(v)) continue;
    let lo = 0, cnt = 0;
    for (let j = i - win; j < i; j++) { const w = x[j]; if (Number.isFinite(w)) { cnt++; if (w < v) lo++; } }
    if (cnt >= win / 2) out[i] = (100 * lo) / cnt;
  }
  return out;
}

const lag = (x: ArrayLike<number>, i: number, k: number) => (i >= k ? x[i - k] : NaN);

/** Consecutive bars (ending at i) where cond is true. */
function runLen(n: number, cond: (i: number) => boolean): Arr {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = cond(i) ? (i ? out[i - 1] : 0) + 1 : 0;
  return out;
}

/** Bars since cond was last true (0 = now), capped. */
function barsSince(n: number, cond: (i: number) => boolean, cap = SINCE_CAP): Arr {
  const out = new Float64Array(n);
  let last = -1;
  for (let i = 0; i < n; i++) { if (cond(i)) last = i; out[i] = last < 0 ? cap : Math.min(cap, i - last); }
  return out;
}

/** Least-squares slope over the last `len` values (per bar). */
function lsSlope(x: ArrayLike<number>, len: number): Arr {
  const out = N(x.length), mx = (len - 1) / 2;
  let den = 0;
  for (let j = 0; j < len; j++) den += (j - mx) ** 2;
  for (let i = len - 1; i < x.length; i++) {
    let num = 0, my = 0, ok = true;
    for (let j = 0; j < len; j++) { const v = x[i - len + 1 + j]; if (!Number.isFinite(v)) { ok = false; break; } my += v; }
    if (!ok) continue;
    my /= len;
    for (let j = 0; j < len; j++) num += (j - mx) * (x[i - len + 1 + j] - my);
    out[i] = num / den;
  }
  return out;
}

function rollMax(x: ArrayLike<number>, len: number): Arr {
  const out = N(x.length);
  for (let i = len - 1; i < x.length; i++) { let m = -Infinity; for (let j = i - len + 1; j <= i; j++) m = Math.max(m, x[j]); out[i] = m; }
  return out;
}
function rollMin(x: ArrayLike<number>, len: number): Arr {
  const out = N(x.length);
  for (let i = len - 1; i < x.length; i++) { let m = Infinity; for (let j = i - len + 1; j <= i; j++) m = Math.min(m, x[j]); out[i] = m; }
  return out;
}

/** Wilder's ADX with +DI / -DI. */
function adxF(h: number[], l: number[], c: number[], len = 14): { adx: Arr; pdi: Arr; mdi: Arr } {
  const n = c.length, adx = N(n), pdi = N(n), mdi = N(n);
  let tr = 0, pd = 0, md = 0, dxSum = 0, a = NaN;
  for (let i = 1; i < n; i++) {
    const up = h[i] - h[i - 1], dn = l[i - 1] - l[i];
    const p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
    const t = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    if (i <= len) { tr += t; pd += p; md += m; } else { tr = tr - tr / len + t; pd = pd - pd / len + p; md = md - md / len + m; }
    if (i < len) continue;
    const P = tr > 0 ? (100 * pd) / tr : 0, M = tr > 0 ? (100 * md) / tr : 0;
    pdi[i] = P; mdi[i] = M;
    const dx = P + M > 0 ? (100 * Math.abs(P - M)) / (P + M) : 0;
    if (i < 2 * len) { dxSum += dx; if (i === 2 * len - 1) a = dxSum / len; } else a = (a * (len - 1) + dx) / len;
    adx[i] = a;
  }
  return { adx, pdi, mdi };
}

/** Confirmed bullish RSI divergences (regular and hidden) between successive confirmed swing lows. */
export function findDivergences(low: number[], r: ArrayLike<number>, a: ArrayLike<number>): Divergence[] {
  const n = low.length, out: Divergence[] = [];
  const swings: number[] = [];
  const lastOf: Record<Divergence["kind"], Divergence | null> = { regular: null, hidden: null };
  for (let c = 2 * SWING; c < n; c++) {
    const j = c - SWING;                     // candidate swing low, confirmed at c
    let ok = true;
    for (let k = 1; k <= SWING && ok; k++) ok = low[j] < low[j - k] && low[j] <= low[j + k];
    if (!ok) continue;
    const p = swings.length ? swings[swings.length - 1] : -1;
    swings.push(j);
    if (p < 0 || j - p < DIV_MIN_SPAN || j - p > DIV_MAX_SPAN) continue;
    if (!Number.isFinite(r[j]) || !Number.isFinite(r[p])) continue;
    const at = a[j];
    if (!(at > 0)) continue;
    let kind: Divergence["kind"] | null = null;
    if (low[j] < low[p] && r[j] > r[p]) kind = "regular";
    else if (low[j] > low[p] && r[j] < r[p]) kind = "hidden";
    if (!kind) continue;
    const price_atr = Math.abs(low[p] - low[j]) / at, rsi_diff = Math.abs(r[j] - r[p]);
    const prev = lastOf[kind];
    const d: Divergence = {
      kind, at: c, low1: p, low2: j, price_atr, rsi_diff, span: j - p,
      strength: rsi_diff * Math.min(price_atr, 3), rsi1: r[p], rsi2: r[j],
      price_slope: (low[j] - low[p]) / ((j - p) * at), rsi_slope: (r[j] - r[p]) / (j - p),
      chain: prev && prev.low2 === p ? prev.chain + 1 : 1,
    };
    lastOf[kind] = d;
    out.push(d);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- table

export function buildSignalTable(d: SignalInput): SignalTable {
  const n = d.close.length, c = d.close, h = d.high, l = d.low, o = d.open, H = d.horizon;
  const W = ML_CONFIG.PERCENTILE_WINDOW;
  const col: Record<string, Arr> = {};
  const def = (key: string, f: (i: number) => number) => {
    const a = N(n);
    for (let i = 0; i < n; i++) { const v = f(i); a[i] = Number.isFinite(v) ? v : NaN; }
    col[key] = a;
  };
  const num = (v: number | null | undefined) => (v === null || v === undefined ? NaN : v);

  const A = Float64Array.from(atr(h, l, c, ML_CONFIG.ATR_PERIOD));
  const r = Float64Array.from(rsi(c));
  const s5 = smaF(c, 5), s10 = smaF(c, 10), s20 = smaF(c, 20), s30 = smaF(c, 30), s60 = smaF(c, 60), s200 = smaF(c, 200);

  // ---- 1 moving trend
  const slope = (s: Arr) => { const out = N(n); for (let i = SLOPE_BARS; i < n; i++) out[i] = (s[i] - s[i - SLOPE_BARS]) / (SLOPE_BARS * A[i]); return out; };
  const sl20 = slope(s20), sl60 = slope(s60), sl200 = slope(s200);
  const angle = (v: number) => (Math.atan(v) * 180) / Math.PI;
  def("sma20_slope", (i) => sl20[i]); def("sma60_slope", (i) => sl60[i]); def("sma200_slope", (i) => sl200[i]);
  def("sma20_angle", (i) => angle(sl20[i])); def("sma60_angle", (i) => angle(sl60[i])); def("sma200_angle", (i) => angle(sl200[i]));
  def("sma20_slope_chg", (i) => sl20[i] - lag(sl20, i, 5));
  def("sma60_slope_chg", (i) => sl60[i] - lag(sl60, i, SLOPE_BARS));
  def("sma200_slope_chg", (i) => sl200[i] - lag(sl200, i, SLOPE_BARS));
  const above = (s: Arr) => (i: number) => (Number.isFinite(s[i]) ? (c[i] > s[i] ? 1 : 0) : NaN);
  def("above20", above(s20)); def("above60", above(s60)); def("above200", above(s200));
  def("sma20_gt_60", (i) => (Number.isFinite(s60[i]) ? (s20[i] > s60[i] ? 1 : 0) : NaN));
  def("sma60_gt_200", (i) => (Number.isFinite(s200[i]) ? (s60[i] > s200[i] ? 1 : 0) : NaN));
  def("d20", (i) => (c[i] - s20[i]) / A[i]); def("d60", (i) => (c[i] - s60[i]) / A[i]); def("d200", (i) => (c[i] - s200[i]) / A[i]);
  const dmi = adxF(h, l, c);
  def("adx", (i) => dmi.adx[i]); def("plus_di", (i) => dmi.pdi[i]); def("minus_di", (i) => dmi.mdi[i]);
  def("di_diff", (i) => dmi.pdi[i] - dmi.mdi[i]);
  const sgn20 = Float64Array.from(sl20, (v) => (Number.isFinite(v) ? Math.sign(v) : NaN));
  def("trend_flips", (i) => {
    if (i < 20 || !Number.isFinite(sgn20[i - 20])) return NaN;
    let f = 0;
    for (let j = i - 19; j <= i; j++) if (sgn20[j] !== sgn20[j - 1] && sgn20[j] !== 0 && sgn20[j - 1] !== 0) f++;
    return f;
  });
  const turn = barsSince(n, (i) => i > 0 && Number.isFinite(sgn20[i - 1]) && sgn20[i] !== sgn20[i - 1]);
  def("trend_age", (i) => (Number.isFinite(sgn20[i]) ? turn[i] : NaN));

  // ---- 2 Bollinger
  const sd20 = stdF(c, 20, s20);
  const up = Float64Array.from(s20, (m, i) => m + 2 * sd20[i]), lo = Float64Array.from(s20, (m, i) => m - 2 * sd20[i]);
  const bw = Float64Array.from(s20, (m, i) => (up[i] - lo[i]) / m);
  const bwPct = pctRank(bw, W);
  def("bb_pos", (i) => (up[i] > lo[i] ? (c[i] - lo[i]) / (up[i] - lo[i]) : NaN));
  def("bb_dist_upper", (i) => (up[i] - c[i]) / A[i]); def("bb_dist_lower", (i) => (c[i] - lo[i]) / A[i]);
  def("bb_width", (i) => bw[i]);
  for (const k of [3, 5, 10]) def(`bb_width_chg${k}`, (i) => bw[i] / lag(bw, i, k) - 1);
  def("bb_width_pct", (i) => bwPct[i]);
  const bbSq = runLen(n, (i) => bwPct[i] <= 20);
  def("bb_squeeze_len", (i) => (Number.isFinite(bwPct[i]) ? bbSq[i] : NaN));
  def("bb_expand", (i) => {
    if (!Number.isFinite(bwPct[i]) || i < 6) return NaN;
    let was = false;
    for (let j = i - 5; j < i; j++) if (bwPct[j] <= 20) was = true;
    return was && bwPct[i] > 20 && bw[i] > lag(bw, i, 3) ? 1 : 0;
  });

  // ---- 3 RSI
  def("rsi", (i) => r[i]);
  for (const k of [1, 3, 5, 10]) def(`rsi_chg${k}`, (i) => r[i] - lag(r, i, k));
  const rsl = lsSlope(r, 5);
  def("rsi_slope", (i) => rsl[i]);
  def("rsi_accel", (i) => (r[i] - lag(r, i, 3)) - (lag(r, i, 3) - lag(r, i, 6)));
  const rmax = rollMax(r, 14), rmin = rollMin(r, 14);
  def("rsi_max14", (i) => rmax[i]); def("rsi_min14", (i) => rmin[i]); def("rsi_from_min", (i) => r[i] - rmin[i]);
  const os = runLen(n, (i) => r[i] < 30);
  def("rsi_oversold_run", (i) => (Number.isFinite(r[i]) ? os[i] : NaN));
  for (const lv of [30, 40, 50]) {
    const x = barsSince(n, (i) => i > 0 && r[i - 1] < lv && r[i] >= lv);
    def(`rsi_x${lv}`, (i) => (Number.isFinite(r[i]) ? x[i] : NaN));
  }

  // ---- 4 volume (missing / zero volume -> NaN)
  const v = Float64Array.from(d.volume ?? [], (z) => (z === null || z === undefined || !(z > 0) ? NaN : z));
  if (v.length !== n) v.fill(NaN);
  const v5 = smaF(v, 5), v10 = smaF(v, 10), v20 = smaF(v, 20), v60 = smaF(v, 60);
  const vsd = stdF(v, 20, v20);
  // intraday: compare with the same time of day over the previous 20 sessions when there are enough of them
  const relBase = Float64Array.from(v20);
  if (d.intraday) {
    const slots = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const key = ((d.time[i] % 86400) + 86400) % 86400, q = slots.get(key) ?? [];
      if (q.length >= 5) relBase[i] = q.reduce((s, z) => s + z, 0) / q.length;
      if (Number.isFinite(v[i])) { q.push(v[i]); if (q.length > 20) q.shift(); }
      slots.set(key, q);
    }
  }
  def("rel_vol", (i) => v[i] / relBase[i]);
  def("vol_ratio_5_20", (i) => v5[i] / v20[i]); def("vol_ratio_10_60", (i) => v10[i] / v60[i]);
  def("vol_chg5", (i) => v5[i] / lag(v5, i, 5) - 1); def("vol_chg10", (i) => v10[i] / lag(v10, i, 10) - 1);
  def("vol_slope", (i) => (v20[i] - lag(v20, i, 10)) / (10 * v20[i]));
  const vp = pctRank(v, W);
  def("vol_pct", (i) => vp[i]);
  def("vol_z", (i) => (vsd[i] > 0 ? (v[i] - v20[i]) / vsd[i] : NaN));
  const obv = new Float64Array(n);
  for (let i = 1; i < n; i++) obv[i] = obv[i - 1] + (Number.isFinite(v[i]) ? Math.sign(c[i] - c[i - 1]) * v[i] : 0);
  def("obv_slope", (i) => (obv[i] - lag(obv, i, 10)) / (10 * v20[i]));
  def("updown_vol", (i) => {
    if (i < 10) return NaN;
    let u = 0, dn = 0;
    for (let j = i - 9; j <= i; j++) { if (!Number.isFinite(v[j])) return NaN; if (c[j] >= o[j]) u += v[j]; else dn += v[j]; }
    return u + dn > 0 ? (u - dn) / (u + dn) : NaN;
  });
  def("vol_vs_price", (i) => (v5[i] / v20[i] - 1) * Math.sign(c[i] - lag(c, i, 5)));
  const lowRun = runLen(n, (i) => v[i] < v20[i]);
  def("low_vol_run", (i) => (Number.isFinite(v20[i]) ? lowRun[i] : NaN));
  const vz = Float64Array.from(v, (z, i) => (vsd[i] > 0 ? (z - v20[i]) / vsd[i] : NaN));
  const spike = barsSince(n, (i) => vz[i] >= 2.5);
  def("vol_spike_age", (i) => (Number.isFinite(v20[i]) ? spike[i] : NaN));

  // ---- 5 SMA convergence
  def("d5_10", (i) => (s5[i] - s10[i]) / A[i]); def("d5_20", (i) => (s5[i] - s20[i]) / A[i]);
  def("d10_20", (i) => (s10[i] - s20[i]) / A[i]); def("d20_30", (i) => (s20[i] - s30[i]) / A[i]);
  def("d20_60", (i) => (s20[i] - s60[i]) / A[i]);
  const spread = N(n), disp = N(n);
  for (let i = 0; i < n; i++) {
    const m = [s5[i], s10[i], s20[i], s30[i]];
    if (!m.every(Number.isFinite) || !(A[i] > 0)) continue;
    const mu = (m[0] + m[1] + m[2] + m[3]) / 4;
    spread[i] = (Math.max(...m) - Math.min(...m)) / A[i];
    disp[i] = Math.sqrt(m.reduce((s, z) => s + (z - mu) ** 2, 0) / 4) / A[i];
  }
  def("sma_spread", (i) => spread[i]); def("sma_disp", (i) => disp[i]);
  for (const k of [3, 5, 10]) def(`spread_chg${k}`, (i) => spread[i] - lag(spread, i, k));
  const spPct = pctRank(spread, W);
  def("spread_pct", (i) => spPct[i]);
  const conv = runLen(n, (i) => spPct[i] <= 20);
  def("conv_len", (i) => (Number.isFinite(spPct[i]) ? conv[i] : NaN));
  def("ma_align", (i) => {
    const m = [s5[i], s10[i], s20[i], s30[i]];
    if (!m.every(Number.isFinite)) return NaN;
    let s = 0;
    for (let k = 0; k < 3; k++) s += m[k] > m[k + 1] ? 1 : m[k] < m[k + 1] ? -1 : 0;
    return s;
  });
  def("converging", (i) => (Number.isFinite(lag(spread, i, 5)) ? (spread[i] < lag(spread, i, 5) ? 1 : 0) : NaN));
  def("conv_to_exp", (i) => {
    if (!Number.isFinite(spPct[i]) || i < 6) return NaN;
    let was = false;
    for (let j = i - 5; j < i; j++) if (spPct[j] <= 20) was = true;
    return was && spPct[i] > 20 && spread[i] > lag(spread, i, 3) ? 1 : 0;
  });

  // ---- 6 MACD (12, 26, 9)
  const e12 = emaF(c, 12), e26 = emaF(c, 26);
  const macd = Float64Array.from(e12, (z, i) => (i >= 25 ? z - e26[i] : NaN));
  const sig = emaF(macd, 9);
  const hist = Float64Array.from(macd, (z, i) => (i >= 33 ? z - sig[i] : NaN));
  const histA = Float64Array.from(hist, (z, i) => z / A[i]);
  def("macd", (i) => (i >= 33 ? macd[i] / A[i] : NaN)); def("macd_signal", (i) => (i >= 33 ? sig[i] / A[i] : NaN));
  def("macd_hist", (i) => histA[i]);
  for (const k of [1, 3, 5]) def(`hist_chg${k}`, (i) => histA[i] - lag(histA, i, k));
  const hsl = lsSlope(histA, 5);
  def("hist_slope", (i) => hsl[i]); def("hist_accel", (i) => hsl[i] - lag(hsl, i, 3));
  def("macd_above_sig", (i) => (Number.isFinite(hist[i]) ? (hist[i] > 0 ? 1 : 0) : NaN));
  def("macd_above_zero", (i) => (Number.isFinite(hist[i]) ? (macd[i] > 0 ? 1 : 0) : NaN));
  const xUp = (i: number) => i > 0 && hist[i - 1] <= 0 && hist[i] > 0;
  const xAge = barsSince(n, xUp);
  def("macd_cross_age", (i) => (Number.isFinite(hist[i]) ? xAge[i] : NaN));
  def("macd_cross_recent", (i) => (Number.isFinite(hist[i]) ? (xAge[i] < 5 ? 1 : 0) : NaN));
  const rise = runLen(n, (i) => i > 0 && hist[i] > hist[i - 1]);
  def("hist_rise_run", (i) => (Number.isFinite(hist[i]) ? rise[i] : NaN));

  // ---- 7 divergence (confirmed swing lows only, from the confirming bar on)
  const divs = findDivergences(l, r, A);
  const latest = { regular: null as Divergence | null, hidden: null as Divergence | null };
  const divCols: Record<string, Arr> = {};
  for (const key of ["div_active", "div_strength", "div_age", "div_price_atr", "div_rsi_diff", "div_price_slope", "div_rsi_slope",
    "div_span", "div_rsi1", "div_rsi2", "div_chain", "hid_active", "hid_strength", "hid_age", "hid_price_atr", "hid_rsi_diff"]) {
    divCols[key] = N(n);
  }
  let di = 0;
  for (let i = 0; i < n; i++) {
    while (di < divs.length && divs[di].at <= i) { latest[divs[di].kind] = divs[di]; di++; }
    const rg = latest.regular && i - latest.regular.at < DIV_MAX_AGE ? latest.regular : null;
    const hd = latest.hidden && i - latest.hidden.at < DIV_MAX_AGE ? latest.hidden : null;
    const rgAge = rg ? i - rg.at : DIV_MAX_AGE, hdAge = hd ? i - hd.at : DIV_MAX_AGE;
    const set = (k: string, val: number) => { divCols[k][i] = val; };
    set("div_active", rg && rgAge < DIV_ACTIVE ? 1 : 0); set("div_strength", rg ? rg.strength : 0); set("div_age", rgAge);
    set("div_price_atr", rg ? rg.price_atr : 0); set("div_rsi_diff", rg ? rg.rsi_diff : 0);
    set("div_price_slope", rg ? rg.price_slope : 0); set("div_rsi_slope", rg ? rg.rsi_slope : 0);
    set("div_span", rg ? rg.span : 0); set("div_rsi1", rg ? rg.rsi1 : 0); set("div_rsi2", rg ? rg.rsi2 : 0);
    set("div_chain", rg ? rg.chain : 0);
    set("hid_active", hd && hdAge < DIV_ACTIVE ? 1 : 0); set("hid_strength", hd ? hd.strength : 0); set("hid_age", hdAge);
    set("hid_price_atr", hd ? hd.price_atr : 0); set("hid_rsi_diff", hd ? hd.rsi_diff : 0);
  }
  Object.assign(col, divCols);

  // ---- 8 VIX (server-aligned: never a later daily close than the bar could know)
  def("vix", (i) => num(d.vix[i])); def("vix_chg", (i) => num(d.vix_chg[i])); def("vix_chg5", (i) => num(d.vix_chg5?.[i]));
  def("vix_dist20", (i) => num(d.vix_dist20[i])); def("vix_dist60", (i) => num(d.vix_dist60?.[i]));
  def("vix_slope", (i) => num(d.vix_slope[i])); def("vix_slope20", (i) => num(d.vix_slope20?.[i]));
  def("vix_pct", (i) => num(d.vix_pct?.[i]));
  def("vix_rising", (i) => { const z = num(d.vix_chg5?.[i]); return Number.isFinite(z) ? (z > 0 ? 1 : 0) : NaN; });
  def("vix_spike_age", (i) => num(d.vix_spike_age?.[i]));
  def("vix_vs_price", (i) => {
    const z = num(d.vix_chg5?.[i]), p = c[i] - lag(c, i, 5);
    return Number.isFinite(z) && Number.isFinite(p) ? Math.sign(z) * Math.sign(p) : NaN;
  });

  // ---- 9 candle shape (zero-range candles: ratios 0, positions 0.5, doji)
  const rng = Float64Array.from(h, (z, i) => z - l[i]);
  const body = Float64Array.from(c, (z, i) => Math.abs(z - o[i]));
  const ratio = (num_: number, i: number, zero: number) => (rng[i] > 0 ? num_ / rng[i] : zero);
  const uw = (i: number) => h[i] - Math.max(o[i], c[i]), lw = (i: number) => Math.min(o[i], c[i]) - l[i];
  const avgR10 = smaF(rng, 10);
  def("bull", (i) => (c[i] > o[i] ? 1 : 0));
  def("body_atr", (i) => body[i] / A[i]); def("range_atr", (i) => rng[i] / A[i]);
  def("upper_wick_r", (i) => ratio(uw(i), i, 0)); def("lower_wick_r", (i) => ratio(lw(i), i, 0));
  def("body_r", (i) => ratio(body[i], i, 0));
  def("close_pos", (i) => ratio(c[i] - l[i], i, 0.5)); def("open_pos", (i) => ratio(o[i] - l[i], i, 0.5));
  def("gap_atr", (i) => (i ? (o[i] - c[i - 1]) / A[i] : NaN));
  def("range_rel", (i) => (avgR10[i] > 0 ? rng[i] / avgR10[i] : NaN));
  const bullRun = runLen(n, (i) => c[i] > o[i]), bearRun = runLen(n, (i) => c[i] < o[i]);
  def("bull_run", (i) => bullRun[i]); def("bear_run", (i) => bearRun[i]);
  const br = (i: number) => ratio(body[i], i, 0), uwr = (i: number) => ratio(uw(i), i, 0), lwr = (i: number) => ratio(lw(i), i, 0);
  def("hammer", (i) => (lwr(i) >= 0.6 && uwr(i) <= 0.15 && br(i) <= 0.35 ? 1 : 0));
  def("inv_hammer", (i) => (uwr(i) >= 0.6 && lwr(i) <= 0.15 && br(i) <= 0.35 ? 1 : 0));
  def("engulf", (i) => (i && c[i - 1] < o[i - 1] && c[i] > o[i] && o[i] <= c[i - 1] && c[i] >= o[i - 1] && body[i] > body[i - 1] ? 1 : 0));
  def("doji", (i) => (rng[i] <= 0 || br(i) <= 0.1 ? 1 : 0));
  def("inside", (i) => (i && h[i] < h[i - 1] && l[i] > l[i - 1] ? 1 : 0));
  def("outside", (i) => (i && h[i] > h[i - 1] && l[i] < l[i - 1] ? 1 : 0));
  def("morning_star", (i) => {
    if (i < 2) return 0;
    const a = i - 2, b = i - 1;
    return c[a] < o[a] && body[a] >= 0.5 * A[a] && body[b] <= 0.35 * body[a] && c[i] > o[i]
      && c[i] >= (o[a] + c[a]) / 2 ? 1 : 0;
  });
  def("pin_bar", (i) => (lwr(i) >= 0.66 && ratio(c[i] - l[i], i, 0.5) >= 0.6 && ratio(o[i] - l[i], i, 0.5) >= 0.6 ? 1 : 0));
  const narrow = (k: number) => (i: number) => {
    if (i < k - 1) return NaN;
    for (let j = i - k + 1; j < i; j++) if (rng[j] <= rng[i]) return 0;
    return 1;
  };
  def("nr4", narrow(4)); def("nr7", narrow(7));

  // ---- 10 volatility contraction / expansion
  const A5 = Float64Array.from(atr(h, l, c, 5)), A60 = Float64Array.from(atr(h, l, c, 60)), A20 = Float64Array.from(atr(h, l, c, 20));
  def("atr_r_5_14", (i) => A5[i] / A[i]); def("atr_r_14_60", (i) => A[i] / A60[i]);
  def("atr_pct", (i) => (100 * A[i]) / c[i]);
  def("atr_chg5", (i) => A[i] / lag(A, i, 5) - 1); def("atr_chg10", (i) => A[i] / lag(A, i, 10) - 1);
  const ap = pctRank(A, W);
  def("atr_pctile", (i) => ap[i]);
  const lr = Float64Array.from(c, (z, i) => (i ? Math.log(z / c[i - 1]) : NaN));
  const rv = (k: number) => { const m = smaF(lr, k), s = stdF(lr, k, m); return Float64Array.from(s, (z) => z * 100); };
  const rv5 = rv(5), rv10 = rv(10), rv20 = rv(20);
  def("rv5", (i) => rv5[i]); def("rv10", (i) => rv10[i]); def("rv20", (i) => rv20[i]);
  def("rv_ratio", (i) => (rv20[i] > 0 ? rv5[i] / rv20[i] : NaN));
  const hh20 = rollMax(h, 20), ll20 = rollMin(l, 20);
  def("range20_atr", (i) => (hh20[i] - ll20[i]) / A[i]);
  const r5 = smaF(rng, 5), r20 = smaF(rng, 20);
  def("range_comp", (i) => (r20[i] > 0 ? r5[i] / r20[i] : NaN));
  const contr = runLen(n, (i) => A5[i] / A[i] < 0.85);
  def("vol_contract_len", (i) => (Number.isFinite(A5[i] / A[i]) ? contr[i] : NaN));
  def("dist_hi20", (i) => (hh20[i] - c[i]) / A[i]); def("dist_lo20", (i) => (c[i] - ll20[i]) / A[i]);
  const sq = (i: number) => Number.isFinite(sd20[i]) && Number.isFinite(A20[i])
    && up[i] < s20[i] + 1.5 * A20[i] && lo[i] > s20[i] - 1.5 * A20[i];
  const sqLen = runLen(n, sq);
  def("squeeze_on", (i) => (Number.isFinite(sd20[i]) && Number.isFinite(A20[i]) ? (sq(i) ? 1 : 0) : NaN));
  def("squeeze_len", (i) => (Number.isFinite(sd20[i]) && Number.isFinite(A20[i]) ? sqLen[i] : NaN));
  const rel = barsSince(n, (i) => i > 0 && sq(i - 1) && !sq(i));
  def("squeeze_release", (i) => (Number.isFinite(sd20[i]) && Number.isFinite(A20[i]) ? (rel[i] < 3 ? 1 : 0) : NaN));

  // ---- rows
  for (const f of SIGNAL_FEATURES) if (!col[f.key]) throw new Error(`feature ${f.key} not computed`);
  const cols = SIGNAL_FEATURES.map((f) => col[f.key]);
  const x: Float64Array[] = [], usable = new Uint8Array(n), reason = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const row = new Float64Array(NF);
    for (let j = 0; j < NF; j++) row[j] = cols[j][i];
    x.push(row);
    const valid = [o[i], h[i], l[i], c[i]].every((z) => Number.isFinite(z) && z > 0) && h[i] >= l[i] && A[i] > 0;
    let ok = valid && Number.isFinite(s200[i]);
    for (let j = 0; j < NF && ok; j++) if (!SIGNAL_FEATURES[j].optional && !Number.isFinite(row[j])) ok = false;
    usable[i] = ok ? 1 : 0;
    reason[i] = !valid ? 1 : !ok ? 2 : 0;
  }

  // ---- outcomes
  const K = TARGETS.length;
  const out: Outcomes = {
    y: TARGETS.map(() => new Int8Array(n).fill(-1)),
    bars: TARGETS.map(() => new Int16Array(n)),
    maeBefore: TARGETS.map(() => new Float64Array(n).fill(NaN)),
    mfe: new Float64Array(n).fill(NaN), mae: new Float64Array(n).fill(NaN),
  };
  for (let t = 0; t + H < n; t++) {
    const at = A[t];
    if (!(at > 0)) continue;
    let hi = -Infinity, low = Infinity;
    const hit = new Array<number>(K).fill(0);
    const loBefore = new Array<number>(K).fill(Infinity);
    for (let s = 1; s <= H; s++) {
      for (let k = 0; k < K; k++) {
        if (!hit[k]) {
          if (h[t + s] >= c[t] + TARGETS[k] * at) hit[k] = s;
          else loBefore[k] = Math.min(loBefore[k], l[t + s]);  // the hit K line's own low is ambiguous: excluded
        }
      }
      hi = Math.max(hi, h[t + s]); low = Math.min(low, l[t + s]);
    }
    out.mfe[t] = Math.max(0, (hi - c[t]) / at);
    out.mae[t] = Math.max(0, (c[t] - low) / at);
    for (let k = 0; k < K; k++) {
      out.y[k][t] = hit[k] ? 1 : 0;
      out.bars[k][t] = hit[k];
      out.maeBefore[k][t] = Number.isFinite(loBefore[k]) ? Math.max(0, (c[t] - loBefore[k]) / at) : 0;
    }
  }
  return { n, x, atr: A, usable, reason, out, divergences: divs };
}
