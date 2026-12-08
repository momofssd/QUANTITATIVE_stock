/**
 * Custom strategy backtest: user-chosen technical conditions -> entries on the selected symbol / interval's history
 * (up to 5,000 completed K lines from /api/strategy/data); exits and statistics in ./simulate. No model, nothing
 * fitted - the rules are the user's.
 *
 * Conditions, each known at the close of K line t (no look-ahead):
 *   bb   breaks the lower Bollinger band (20, bbK = 2 / 2.5 / 3 standard deviations): the low (or the close) is below it
 *   rsi  RSI (14) at or below the chosen level (default 20); or, with rsiStay N, RSI turns back up after staying low:
 *        it closes above rsiStayTop (30 / 35 / 40) at t after at least N K lines in a row at or below it - a slow,
 *        drawn-out dip (that may never get as deep as the level) ending. Once per low stretch
 *   macd a bullish MACD signal on t, by macdMode: "standard" = MACD (12, 26, 9) crosses above its signal line; "fast" =
 *        MACD (5, 13, 4) does; "enhanced" = the Enhanced MACD's filtered state turns bullish (the fast MACD with the
 *        optional dead zone / hysteresis / momentum / whipsaw / MACD (12, 26, 9) filters - see indicators.enhancedMacd).
 *        Bearish signals are drawn on the chart but never buy (the backtest is long only)
 *   vix  the VIX jumped: its value at the K line's close is at least vixRise % above the average of the previous vixDays K
 *        lines' VIX (daily and longer: the period's VIX close; intraday: Yahoo intraday VIX of the same interval,
 *        which only covers the recent past - older K lines have no VIX and never meet the condition)
 *   sma  SMA 5 and SMA 10 within a fraction of ATR of each other: |SMA 5 - SMA 10| <= gap x ATR; with smaTrend N
 *        also SMA 5 above SMA 10 on each of the last N K lines (t included): a pullback that has not crossed below;
 *        with smaMid M also the close within M x ATR of the Bollinger band's middle (SMA 20)
 * Combine: "all" = every chosen condition held at some K line of the last `window` K lines (1 = the same K line) and
 * at least one of them at t itself (so a signal fires when the set completes); "any" = at least one holds at t.
 */
import { atr as atrF, enhancedMacdOf, lowerBand, MACD_FAST, MACD_STD, macdCrosses, macdOf, rsi as rsiF, sma, WHIPSAW_LOOKBACK, type Macd, type MacdFilters, type StrategyInput } from "./indicators";

import { salesOf, sellRank, sellsFirst, stats, simulate, WIN_WITHIN, type Bars, type BtStats, type ExitReason, type Series, type TradeCore } from "./simulate";

export type CondKey = "bb" | "rsi" | "macd" | "sma" | "vix";
export const COND_KEYS: CondKey[] = ["bb", "rsi", "macd", "sma", "vix"];
/** which MACD the "macd" condition buys on: MACD (12, 26, 9), MACD (5, 13, 4), or the Enhanced MACD */
export type MacdMode = "standard" | "fast" | "enhanced";
export const MACD_MODES: MacdMode[] = ["standard", "fast", "enhanced"];
export const MACD_MODE_LABEL: Record<MacdMode, string> = { standard: "MACD 12/26/9", fast: "MACD 5/13/4", enhanced: "Enhanced MACD" };
/** Enhanced MACD choices: dead zone (|histogram / ATR|) and the most raw crossovers allowed in the last 10 K lines */
export const MACD_DEADS = [0.02, 0.05, 0.1];
export const MACD_WHIPS = [2, 3, 4];
export type VixDays = 1 | 3 | 5;
export type BbK = 2 | 2.5 | 3;
export const BB_KS: BbK[] = [2, 2.5, 3];
export type SmaTrend = 5 | 10 | 20 | null;
export const SMA_TRENDS: Exclude<SmaTrend, null>[] = [5, 10, 20];
/** the RSI levels offered */
export const RSI_LEVELS = [15, 20, 25, 30];
/** "stays low": RSI at or below one of these ... */
export const RSI_TOPS = [30, 35, 40];
/** ... for this many K lines in a row */
export const RSI_STAYS = [5, 7, 10];
/** "near the Bollinger middle": the close within this many ATR of SMA 20 */
export const SMA_MIDS = [0.25, 0.5, 1];

export interface StrategyOptions {
  conds: Record<CondKey, boolean>;
  combine: "all" | "any";
  /** "all": each chosen condition within the last `window` K lines (1 = the same K line) */
  window: number;
  bbPrice: "low" | "close";
  /** lower Bollinger band: SMA 20 - bbK x standard deviation */
  bbK: BbK;
  rsiLevel: number;
  /** also an entry when RSI climbs back above rsiStayTop after at least rsiStay K lines in a row at or below it; null = off */
  rsiStay: number | null;
  rsiStayTop: number;
  /** SMA 5 / 10: "very close" = |SMA 5 - SMA 10| <= smaGap x ATR */
  smaGap: number;
  /** also SMA 5 above SMA 10 on each of the last N K lines (this one included); null = not checked */
  smaTrend: SmaTrend;
  /** also the close within smaMid x ATR of the Bollinger middle line (SMA 20); null = not checked */
  smaMid: number | null;
  /** VIX jump: at least vixRise % over vixDays K lines */
  vixRise: number;
  vixDays: VixDays;
  /** MACD: the MACD that buys; with "enhanced" its filters (null / false = off) */
  macdMode: MacdMode;
  macdDead: number | null;
  macdHyst: boolean;
  macdMom: boolean;
  macdWhip: number | null;
  macdSec: boolean;
  /** take profit at close + target x ATR */
  target: number | null;     // null = indefinite: only the stop / max hold sells
  /** time exit: the close of the hold-th K line after the signal */
  hold: number | null;     // null = indefinite: only the take profit / stop sells
  entry: "next_open" | "close";
  stop: number | null;
  /** most lots held at once: a signal while that many are held is skipped (null = no limit) */
  maxLots: number | null;
  /** each buy (a lot): a fixed number of shares, or a fixed dollar amount (fractional shares: dollars / buy price) */
  sizeBy: "shares" | "dollars";
  shares: number;
  dollars: number;
  /** which lots a sell sells: "own" = the lot whose take profit / stop / max hold fired; "fifo" = first in, first out:
   *  the oldest lot held (the lot whose level fired stays held, waiting for another sell level); "all" = every lot
   *  held, at that sell's price (their other levels are dropped; later buys start a new position) */
  sellOrder: "own" | "fifo" | "all";
}

/** Shares one buy gets at `price`. */
export const qtyAt = (o: Pick<StrategyOptions, "sizeBy" | "shares" | "dollars">, price: number) =>
  (o.sizeBy === "dollars" ? o.dollars / price : o.shares);
/** "1 share" / "10 shares" / "$1,000" - what each buy is. */
export const sizeText = (o: Pick<StrategyOptions, "sizeBy" | "shares" | "dollars">) =>
  (o.sizeBy === "dollars" ? `$${o.dollars.toLocaleString("en-US")}` : `${o.shares.toLocaleString("en-US")} share${o.shares === 1 ? "" : "s"}`);

export const DEFAULT_STRATEGY: StrategyOptions = {
  conds: { bb: true, rsi: true, macd: true, sma: true, vix: true }, combine: "any", window: 1, bbPrice: "close", bbK: 2.5, rsiLevel: 20, rsiStay: null, rsiStayTop: 35,
  smaGap: 0.25, smaTrend: 20, smaMid: null, vixRise: 20, vixDays: 5,
  macdMode: "enhanced", macdDead: 0.05, macdHyst: true, macdMom: true, macdWhip: 3, macdSec: true, target: 3, hold: 40, entry: "close", stop: null,
  maxLots: null, sizeBy: "shares", shares: 1, dollars: 1000, sellOrder: "fifo",
};

export const COND_LABEL: Record<CondKey, string> = {
  bb: "Breaks the lower Bollinger band", rsi: "RSI reaches the level", macd: "MACD buy signal", sma: "SMA 5 and 10 very close",
  vix: "VIX jumps",
};

export const COND_SHORT: Record<CondKey, string> = { bb: "BB", rsi: "RSI", macd: "MACD", sma: "SMA", vix: "VIX" };

const BB_LEN = 20, WARM = 30;

/** Indicators of one data load (computed once; options only re-combine them). */
export interface Prepared {
  symbol: string; timeframe: string; extended: boolean;
  /** first data index analysed (indicators available) */
  start: number;
  chart: Bars;
  /** per chart row */
  /** lower Bollinger band per width (standard deviations) */
  lower: Record<BbK, number[]>; rsi: number[];
  /** SMA 5, 10; per N: SMA 5 above SMA 10 on each of the last N K lines */
  sma5: number[]; sma10: number[]; sma5Above: Record<number, Uint8Array>;
  /** the Bollinger band's middle line: SMA 20 of the closes */
  mid: number[];
  /** VIX value known at each row's close and its % change over 1 / 3 / 5 K lines (NaN = unavailable) */
  vix: number[];
  /** per N: % the VIX is above the average of the previous N K lines' VIX (NaN = one of them unavailable) */
  vixChg: Record<VixDays, number[]>;
  /** share of rows with a VIX value (0 = the server sent none) */
  vixAvailable: number;
  /** where the VIX comes from ("Yahoo 5-minute VIX") and the first analysed row date with a value */
  vixSource: string; vixFrom: string | null;
  /** MACD (5, 13, 4) and MACD (12, 26, 9) and ATR (14) over the whole loaded data (index = data index; chart row r is
   *  data index start + r): the Enhanced MACD's state runs from the first K line */
  macd: { fast: Macd; std: Macd; atr: number[] };
  scanned: number;
}

/** % each VIX value is above the average of the previous n values (NaN when any of them is missing). */
function vixVsAvg(vix: (number | null)[] | undefined, n: number): number[] {
  if (!vix) return [];
  return vix.map((v, i) => {
    if (v === null || !Number.isFinite(v) || i < n) return NaN;
    let sum = 0;
    for (let j = i - n; j < i; j++) {
      const x = vix[j];
      if (x === null || !Number.isFinite(x)) return NaN;
      sum += x;
    }
    return (v / (sum / n) - 1) * 100;
  });
}

export function prepare(d: StrategyInput): Prepared {
  const n = d.close.length;
  const A = atrF(d.high, d.low, d.close, 14), R = rsiF(d.close, 14);
  const s5 = sma(d.close, 5), s10 = sma(d.close, 10), s20 = sma(d.close, BB_LEN);
  const lowerAll = Object.fromEntries(BB_KS.map((k) => [k, lowerBand(d.close, BB_LEN, k)])) as Record<BbK, number[]>;
  const start = Math.max(WARM, n - d.limit);
  const rows = Array.from({ length: Math.max(0, n - start) }, (_, q) => start + q);
  const pick = <T,>(a: T[]) => rows.map((i) => a[i]);
  const vixCol = (a: (number | null)[] | undefined) => rows.map((i) => a?.[i] ?? NaN);
  // K lines in a row (up to and including each one) with SMA 5 above SMA 10
  const above = new Int32Array(n);
  for (let i = 0; i < n; i++) above[i] = s5[i] > s10[i] ? (i ? above[i - 1] : 0) + 1 : 0;
  const usable = Uint8Array.from(rows, (i) => (A[i] > 0 && [lowerAll[2][i], R[i], s5[i], s10[i]].every(Number.isFinite) ? 1 : 0));
  return {
    symbol: d.symbol, timeframe: d.timeframe, extended: d.extended, start,
    chart: {
      time: pick(d.time), date: pick(d.date), open: pick(d.open), high: pick(d.high), low: pick(d.low),
      close: pick(d.close), atr: pick(A), usable,
    },
    lower: Object.fromEntries(BB_KS.map((k) => [k, pick(lowerAll[k])])) as Record<BbK, number[]>, rsi: pick(R), sma5: pick(s5), sma10: pick(s10), mid: pick(s20),
    sma5Above: Object.fromEntries(SMA_TRENDS.map((k) => [k, Uint8Array.from(rows, (i) => (above[i] >= k ? 1 : 0))])),
    macd: { fast: macdOf(d.close, ...MACD_FAST), std: macdOf(d.close, ...MACD_STD), atr: A }, scanned: rows.length,
    vix: vixCol(d.vix), vixChg: { 1: vixCol(vixVsAvg(d.vix, 1)), 3: vixCol(vixVsAvg(d.vix, 3)), 5: vixCol(vixVsAvg(d.vix, 5)) },
    vixAvailable: rows.length ? rows.filter((i) => Number.isFinite(d.vix?.[i] ?? NaN)).length / rows.length : 0,
    vixSource: d.vix_source ?? "VIX",
    vixFrom: (() => { const i = rows.find((r) => Number.isFinite(d.vix?.[r] ?? NaN)); return i === undefined ? null : d.date[i]; })(),
  };
}

/** RSI is back above `top` at row i after at least n K lines in a row at or below it (the low stretch ending). */
function rsiStayed(p: Prepared, top: number, n: number, i: number): boolean {
  if (i < 1 || !(p.rsi[i] > top)) return false;
  return rsiRun(p, top, i - 1, n) >= n;
}
/** K lines in a row, up to row i, with RSI <= top (counting stops at `cap`). */
function rsiRun(p: Prepared, top: number, i: number, cap = Infinity): number {
  let k = 0;
  while (k < cap && i - k >= 0 && p.rsi[i - k] <= top) k++;
  return k;
}

/** The "stays low" part of the RSI condition at row i, in words. */
function stayText(p: Prepared, top: number, n: number, i: number): string {
  if (p.rsi[i] <= top) {
    const k = rsiRun(p, top, i);
    return `; ${k} K line${k === 1 ? "" : "s"} in a row ≤ ${top} (buy when it climbs back above ${top} after ≥ ${n})`;
  }
  const k = i ? rsiRun(p, top, i - 1) : 0;
  return k ? `; back above ${top} after ${k} K line${k === 1 ? "" : "s"} ≤ ${top}${k >= n ? "" : ` (needs ≥ ${n})`}` : "";
}

/** Distance between SMA 5 and SMA 10 at chart row i (price units). */
const smaSpread = (p: Prepared, i: number) => Math.abs(p.sma5[i] - p.sma10[i]);
/** Distance between the close and the Bollinger middle line (SMA 20) at chart row i, in ATR. */
const midGap = (p: Prepared, i: number) => Math.abs(p.chart.close[i] - p.mid[i]) / p.chart.atr[i];

/** Which conditions hold at chart row i (with the options' levels). */
export function condsAt(p: Prepared, o: StrategyOptions, i: number): Record<CondKey, boolean> {
  const c = p.chart, px = o.bbPrice === "low" ? c.low[i] : c.close[i];
  return {
    bb: px < p.lower[o.bbK][i],
    rsi: p.rsi[i] <= o.rsiLevel || (o.rsiStay !== null && rsiStayed(p, o.rsiStayTop, o.rsiStay, i)),
    macd: macdRows(p, o).signal[i] === 1,
    sma: smaSpread(p, i) <= o.smaGap * c.atr[i] && (o.smaTrend === null || p.sma5Above[o.smaTrend][i] === 1)
      && (o.smaMid === null || midGap(p, i) <= o.smaMid),
    vix: p.vixChg[o.vixDays][i] >= o.vixRise,
  };
}

/** A condition's value at chart row i, in words. */
export function condValue(p: Prepared, o: StrategyOptions, k: CondKey, i: number): string {
  const c = p.chart, a = c.atr[i];
  if (k === "bb") {
    const d = ((o.bbPrice === "low" ? c.low[i] : c.close[i]) - p.lower[o.bbK][i]) / a;
    return `${o.bbPrice} ${Math.abs(d).toFixed(2)} ATR ${d >= 0 ? "above" : "below"} the band (20, ${o.bbK})`;
  }
  if (k === "rsi") return `${p.rsi[i].toFixed(1)} (level ${o.rsiLevel})${o.rsiStay === null ? ""
    : stayText(p, o.rsiStayTop, o.rsiStay, i)}`;
  if (k === "sma") {
    return `gap ${(smaSpread(p, i) / a).toFixed(2)} ATR (≤ ${o.smaGap})${o.smaTrend === null ? "" : `, SMA 5 ${p.sma5Above[o.smaTrend][i] ? "above" : "not above"} SMA 10 for the last ${o.smaTrend} K lines`}${o.smaMid === null ? "" : `, close ${midGap(p, i).toFixed(2)} ATR from the band's middle (≤ ${o.smaMid})`}`;
  }
  if (k === "vix") {
    const v = p.vix[i], ch = p.vixChg[o.vixDays][i];
    if (!Number.isFinite(v)) return "no VIX data";
    return `${v.toFixed(2)}, ${Number.isFinite(ch) ? `${ch >= 0 ? "+" : "−"}${Math.abs(ch).toFixed(1)}%` : "—"} vs the average of the previous ${o.vixDays === 1 ? "K line" : `${o.vixDays} K lines`} (≥ ${o.vixRise}%)`;
  }
  const m = macdRows(p, o), d = p.start + i;
  const src = o.macdMode === "standard" ? p.macd.std : p.macd.fast;
  const h = src.hist[d];
  let last = "no bullish signal yet";
  for (let j = i; j >= 0; j--) if (m.signal[j] === 1) { last = j === i ? "bullish signal on this K line" : `last bullish signal ${i - j} K lines earlier`; break; }
  if (o.macdMode !== "enhanced") return `${MACD_MODE_LABEL[o.macdMode]} histogram ${Number.isFinite(h) ? h.toFixed(3) : "—"} · ${last}`;
  let crosses = 0;
  for (let j = Math.max(0, i - WHIPSAW_LOOKBACK + 1); j <= i; j++) if (m.raw[j] !== 0) crosses++;
  const nh = h / p.macd.atr[d];
  return `filtered state ${m.state[i] > 0 ? "bullish" : m.state[i] < 0 ? "bearish" : "neutral"} · histogram ${Number.isFinite(nh) ? nh.toFixed(3) : "—"} ATR`
    + ` · ${crosses} raw cross${crosses === 1 ? "" : "es"} in ${WHIPSAW_LOOKBACK} K lines · ${last}`;
}

/** A MACD's signals per chart row: raw crossovers of the mode's MACD, the filtered state and its signals (standard /
 *  fast: the raw crossovers are the signals and the state is the histogram's side). */
export interface MacdRows { raw: Int8Array; state: Int8Array; signal: Int8Array }
const macdCache = new WeakMap<Prepared, Map<string, MacdRows>>();

export const macdFilters = (o: StrategyOptions): MacdFilters =>
  ({ deadZone: o.macdDead, hysteresis: o.macdHyst, momentum: o.macdMom, whipsaw: o.macdWhip, secondary: o.macdSec });

/** The "macd" condition's signals for the options' MACD (computed once per history and setting). */
export function macdRows(p: Prepared, o: Pick<StrategyOptions, "macdMode" | "macdDead" | "macdHyst" | "macdMom" | "macdWhip" | "macdSec">): MacdRows {
  const key = o.macdMode === "enhanced" ? `e${o.macdDead}-${o.macdHyst}-${o.macdMom}-${o.macdWhip}-${o.macdSec}` : o.macdMode;
  let cache = macdCache.get(p);
  if (!cache) { cache = new Map(); macdCache.set(p, cache); }
  const hit = cache.get(key);
  if (hit) return hit;
  const n = p.chart.time.length, rows = (a: Int8Array) => a.slice(p.start, p.start + n);
  let r: MacdRows;
  if (o.macdMode === "enhanced") {
    const e = enhancedMacdOf(p.macd.fast, p.macd.std, p.macd.atr, macdFilters(o as StrategyOptions));
    r = { raw: rows(e.raw), state: rows(e.state), signal: rows(e.signal) };
  } else {
    const m = o.macdMode === "standard" ? p.macd.std : p.macd.fast, raw = macdCrosses(m.hist);
    r = { raw: rows(raw), state: rows(Int8Array.from(m.hist, (v) => (v > 0 ? 1 : v < 0 ? -1 : 0))), signal: rows(raw) };
  }
  cache.set(key, r);
  return r;
}

export const condsHeld = (p: Prepared, o: StrategyOptions, i: number): CondKey[] => {
  const a = condsAt(p, o, i);
  return COND_KEYS.filter((k) => a[k]);
};

/** One buy decision and its sell. gap: the buy K line opened beyond the take profit / stop, so the share is sold at
 *  that open (return 0). */
export interface StrategyTrade extends TradeCore {
  fired: CondKey[]; gap?: "above" | "below";
  /** shares bought */
  qty: number;
  /** first in, first out / sell all: the signal K line of the lot whose sell level sold this lot (FIFO, held: is
   *  waiting to); with FIFO target / stop are that lot's levels */
  sell_signal?: number;
}

export interface YearRow { year: string; s: BtStats }

export interface CondNow {
  key: CondKey; met: boolean; recent: boolean; near: boolean;
  /** the value now, in words */
  now: string;
}

export interface StrategyResult {
  options: StrategyOptions;
  chosen: CondKey[];
  /** K lines where the entry rules fired; each is a buy unless the max shares held were already held then
   *  (skipped). Take profit / stop / max hold / buy at only decide each sell and its return */
  signals: number; skipped: number; buys: number; trades: StrategyTrade[];
  /** the rules fired on the latest completed K line and "buy at" is the next open: that buy happens next */
  pending: { target: number | null; stop: number | null } | null;
  all: BtStats | null; halves: [BtStats | null, BtStats | null]; years: YearRow[];
  /** money (each buy sized by the options): closed trades' profit summed at their sells vs holding what one buy
   *  would get at the range's first close */
  equity: { time: number[]; strategy: number[]; hold: number[] };
  decisions: {
    /** positions still open at the latest K line */
    open: StrategyTrade[];
    closed: number; wins: number;
    /** sell everything: the sales (lots sold together) and how many made money */
    sales: { n: number; wins: number } | null;
    /** buy & hold over the range */
    hold: number;
    /** money: closed trades' sum, the open positions' so far; one buy's worth held over the range */
    pnl: number; pnl_open: number; pnl_hold: number;
  };
  /** money at the range's end (its last K line) */
  money: {
    /** lots still held at the range's end, their shares, and their profit so far (at that K line's close) */
    held: number; shares: number; unrealized: number;
    /** those lots (oldest first), what they cost (buy price x shares), and the range's last K line and close they are valued at */
    lots: StrategyTrade[]; cost: number; end: number; close: number;
    /** profit of the lots sold by the range's end */
    realized: number;
    total: number;
    /** capital tied up in held lots (their cost): the most at any K line, and the average over the range */
    capital_peak: number; capital_avg: number;
    /** the most shares held at once in the range (right after a buy), that K line's date and their cost then */
    shares_peak: number; shares_peak_date: string; shares_peak_cost: number;
    /** total / capital_peak (null = never bought) */
    roi: number | null;
  };
  /** the K lines whose signals are counted: the chart's selected range (clipped: it starts before the loaded
   *  history), or the whole history (whole) */
  range: { start: string; end: string; k: number; clipped: boolean; whole: boolean };
  verdict: { ok: boolean; label: string; text: string };
  /** the latest completed K line */
  latest: { state: "qualified" | "closer" | "far"; date: string; conds: CondNow[]; target: number | null; stop: number | null };
  counts: Record<CondKey, number>;
}

const MIN_EPISODES = 10;

/** First in, first out: the sells happen exactly as each lot's own levels say (same K line, same price), but each
 *  one sells the oldest lot still held - the k-th sell in time sells the k-th lot bought. Lots left held are paired
 *  with the sell levels still waiting, oldest with oldest. */
/** A sell, to find which of several lots' levels is hit first: K line, then within it the open (a gap), a stop
 *  (highest first), a take profit (lowest first), the close (max hold). exit = Infinity: none yet. */
interface SellEvent { exit: number; price: number; reason: ExitReason; signal: number; rank: number }
const eventOf = (t: StrategyTrade, c: Bars): SellEvent => ({
  exit: t.reason === "open" ? Infinity : t.exit, price: t.exit_price, reason: t.reason, signal: t.signal,
  rank: t.reason === "open" ? 9 : sellRank(t.reason, t.exit_price, c.open[t.exit]),
});

/** The position (shares held, their cost) right after the buy on K line k, or right after the sells on K line k.
 *  Within a K line: a buy at the open comes before its sells, a buy at the close after them. */
export function positionAt(trades: StrategyTrade[], entry: StrategyOptions["entry"], k: number, after: "buy" | "sell"): { shares: number; cost: number } {
  let shares = 0, cost = 0;
  for (const t of trades) {
    const bought = after === "buy" || entry === "next_open" ? t.entry <= k : t.entry < k;
    const gone = t.reason !== "open" && (after === "buy" && entry === "next_open" ? t.exit < k : t.exit <= k);
    if (bought && !gone) { shares += t.qty; cost += t.entry_price * t.qty; }
  }
  return { shares, cost };
}

function fifoMatch(trades: StrategyTrade[], c: Bars): StrategyTrade[] {
  const buys = [...trades].sort((a, b) => a.entry - b.entry || a.signal - b.signal);
  const sells = trades.filter((t) => t.reason !== "open").sort((a, b) => a.exit - b.exit || a.signal - b.signal);
  const waiting = trades.filter((t) => t.reason === "open").sort((a, b) => a.signal - b.signal);
  return buys.map((b, k) => {
    const s = k < sells.length ? sells[k] : waiting[k - sells.length];
    const { gap: _gap, ...lot } = b;
    return {
      ...lot, exit: s.exit, exit_price: s.exit_price, reason: s.reason, target: s.target, stop: s.stop, sell_signal: s.signal,
      net: s.exit_price / b.entry_price - 1, pnl: (s.exit_price - b.entry_price) * b.qty,
      r_atr: (s.exit_price - b.entry_price) / c.atr[b.signal], bars: s.exit - b.entry + 1,
      ...(s === b && b.gap ? { gap: b.gap } : {}),
    };
  });
}
const pct = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`;

/** The chart's selected date range (chart times, inclusive): only signals inside it are counted. */
export interface Span { from: number; to: number }

/** The chart rows lo..hi inside a date range (the whole history without one). */
export function spanRows(p: Prepared, span: Span | null): [number, number] {
  const t = p.chart.time, last = t.length - 1;
  let lo = 0, hi = last;
  if (span) {
    while (lo < last && t[lo] < span.from) lo++;
    while (hi > lo && t[hi] > span.to) hi--;
  }
  return [lo, hi];
}

/** The entry rules over the whole history: which conditions hold at each chart row, and where the rules fire. Depends
 *  only on the entry options (not on take profit / stop / max hold). */
export interface Signals {
  chosen: CondKey[];
  at: Record<CondKey, boolean>[];
  /** condition k held on one of the last `window` K lines up to row i */
  within: (k: CondKey, i: number) => boolean;
  /** the conditions that fire a buy at row i ([] = no buy) */
  fires: (i: number) => CondKey[];
}

export function signalsOf(p: Prepared, o: StrategyOptions): Signals {
  const c = p.chart, n = c.time.length;
  const chosen = COND_KEYS.filter((k) => o.conds[k]);
  const at: Record<CondKey, boolean>[] = Array.from({ length: n }, (_, i) => condsAt(p, o, i));
  const w = Math.max(1, o.window);
  const within = (k: CondKey, i: number) => { for (let j = Math.max(0, i - w + 1); j <= i; j++) if (at[j][k]) return true; return false; };
  const fires = (i: number): CondKey[] => {
    if (!chosen.length || !c.usable[i]) return [];
    const now = chosen.filter((k) => at[i][k]);
    if (o.combine === "any") return now;
    return now.length && chosen.every((k) => within(k, i)) ? chosen : [];
  };
  return { chosen, at, within, fires };
}

/** The buys of signals on rows lo..hi of chart `c` and their sells (up to c's last K line; pass a cut chart to end
 *  the simulation earlier). */
export interface Book { trades: StrategyTrade[]; signals: number; skipped: number; pending: StrategyResult["pending"] }

export function bookTrades(c: Bars, o: StrategyOptions, fires: Signals["fires"], lo: number, hi: number): Book {
  const last = c.time.length - 1;
  const series: Series = { chart: c, horizon: o.hold ?? Infinity };
  // every K line where the rules fire is a buy (sized by the options), each with its own sell - overlapping positions allowed
  const trades: StrategyTrade[] = [];
  let pending: StrategyResult["pending"] = null, signals = 0, skipped = 0;
  // lots held at a buy on K line e: bought earlier and not sold before it. A lot sold on the buy's own K line frees
  // its place for a buy at that close (the sell came first) but not for one at that open.
  const heldAt = (e: number) => trades.filter((t) => t.reason === "open" || (o.entry === "close" ? t.exit > e : t.exit >= e)).length;
  // sell all: the lots held together and the first of their sell levels to be hit; when it is, every one of them is
  // sold at that K line and price (a buy at that K line's open joins before the sell, one at its close comes after)
  const sellAll = o.sellOrder === "all";
  let group: StrategyTrade[] = [], first: SellEvent | null = null;
  const settle = () => {
    if (first && first.exit !== Infinity) {
      for (const t of group) {
        const own = t.signal === first.signal;
        Object.assign(t, {
          exit: first.exit, exit_price: first.price, reason: first.reason, net: first.price / t.entry_price - 1,
          pnl: (first.price - t.entry_price) * t.qty, r_atr: (first.price - t.entry_price) / c.atr[t.signal],
          bars: first.exit - t.entry + 1, ...(own ? {} : { sell_signal: first.signal, gap: undefined }),
        });
      }
    }
    group = []; first = null;
  };
  for (let i = lo; i <= hi; i++) {
    const fired = fires(i);
    if (!fired.length) continue;
    signals++;
    const tp = o.target === null ? null : c.close[i] + o.target * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
    const e = o.entry === "next_open" ? i + 1 : i;
    if (sellAll && first && (o.entry === "close" ? first.exit <= e : first.exit < e)) settle();
    if (o.maxLots !== null && (sellAll ? group.length : heldAt(e)) >= o.maxLots) { skipped++; continue; }
    if (e > last) { pending = { target: tp, stop: sl }; continue; }
    const px = o.entry === "next_open" ? c.open[e] : c.close[i];
    const s = simulate(series, i, e, px, tp ?? Infinity, sl, o.entry === "close");
    // opened beyond a level: bought and sold at that open (no gain, no loss) - the decision still counts
    const sim = typeof s === "string" ? { exit: e, price: px, reason: (s === "gap_above" ? "target" : "stop") as ExitReason } : s;
    const qty = qtyAt(o, px);
    trades.push({
      signal: i, entry: e, exit: sim.exit, entry_price: px, exit_price: sim.price, target: tp, stop: sl, qty,
      reason: sim.reason, net: sim.price / px - 1, pnl: (sim.price - px) * qty, r_atr: (sim.price - px) / c.atr[i],
      bars: sim.exit - e + 1, fired, ...(typeof s === "string" ? { gap: s === "gap_above" ? "above" as const : "below" as const } : {}),
    });
    if (sellAll) {
      const ev = eventOf(trades[trades.length - 1], c);
      group.push(trades[trades.length - 1]);
      if (!first || sellsFirst(ev, first)) first = ev;
    }
  }
  if (sellAll) settle();
  if (o.sellOrder === "fifo") trades.splice(0, trades.length, ...fifoMatch(trades, c));
  return { trades, signals, skipped, pending };
}

/** Money at row hi (the range's end) of the trades of rows lo..hi on chart `c`. */
export function moneyOf(c: Bars, o: StrategyOptions, trades: StrategyTrade[], lo: number, hi: number): StrategyResult["money"] {
  const n = c.time.length, last = n - 1;
  // lots held at each K line tie up their cost (a lot is held from its buy K line through its sell K line)
  const capDelta = new Float64Array(n + 1);
  for (const t of trades) { const k = t.entry_price * t.qty; capDelta[t.entry] += k; capDelta[(t.reason === "open" ? last : t.exit) + 1] -= k; }
  let cap = 0, capPeak = 0, capSum = 0;
  for (let i = 0; i <= hi; i++) { cap += capDelta[i]; if (i >= lo) { capPeak = Math.max(capPeak, cap); capSum += cap; } }
  // the most shares held at once: a position is largest right after a buy
  let sharesPeak = { shares: 0, cost: 0 }, sharesPeakAt = -1;
  for (const t of trades) {
    if (t.entry > hi) continue;
    const x = positionAt(trades, o.entry, t.entry, "buy");
    if (x.shares > sharesPeak.shares + 1e-9) { sharesPeak = x; sharesPeakAt = t.entry; }
  }
  const heldEnd = trades.filter((t) => t.entry <= hi && (t.reason === "open" || t.exit > hi));
  const realized = trades.filter((t) => t.reason !== "open" && t.exit <= hi).reduce((s, t) => s + t.pnl, 0);
  const unrealized = heldEnd.reduce((s, t) => s + (c.close[hi] - t.entry_price) * t.qty, 0);
  return {
    held: heldEnd.length, shares: heldEnd.reduce((s, t) => s + t.qty, 0), unrealized, lots: heldEnd,
    cost: heldEnd.reduce((s, t) => s + t.entry_price * t.qty, 0), end: hi, close: c.close[hi],
    realized, total: realized + unrealized,
    capital_peak: capPeak, capital_avg: capSum / (hi - lo + 1),
    shares_peak: sharesPeak.shares, shares_peak_date: sharesPeakAt >= 0 ? c.date[sharesPeakAt] : "", shares_peak_cost: sharesPeak.cost, roi: capPeak > 0 ? (realized + unrealized) / capPeak : null,
  };
}

export function runStrategy(p: Prepared, o: StrategyOptions, span: Span | null = null): StrategyResult {
  const c = p.chart, last = c.time.length - 1;
  // signals counted: K lines lo..hi (the selected range; the whole history without one)
  const [lo, hi] = spanRows(p, span);
  const series: Series = { chart: c, horizon: o.hold ?? Infinity };
  const { chosen, at, within, fires } = signalsOf(p, o);
  const counts = Object.fromEntries(COND_KEYS.map((k) => [k, at.filter((a, i) => i >= lo && i <= hi && c.usable[i] && a[k]).length])) as Record<CondKey, number>;
  const { trades, signals, skipped, pending } = bookTrades(c, o, fires, lo, hi);
  const so ={ ...o, mode: "every" as const, sellAll: o.sellOrder === "all" };
  const q = (price: number) => qtyAt(o, price);

  const rows = Array.from({ length: hi - lo + 1 }, (_, q) => lo + q);
  const half = lo + Math.floor(rows.length / 2);
  const mult = o.target ?? Infinity;      // no take profit: a level never reached
  const all = stats(series, trades, rows, so, mult, 11, q);
  const halves: StrategyResult["halves"] = [
    stats(series, trades.filter((t) => t.signal < half), rows.filter((i) => i < half), so, mult, 12, q),
    stats(series, trades.filter((t) => t.signal >= half), rows.filter((i) => i >= half), so, mult, 13, q),
  ];
  const intraday = c.date[0].length > 10;     // "YYYY-MM-DD HH:MM": split by month, daily and longer by year
  const yearOf = (i: number) => c.date[i].slice(0, intraday ? 7 : 4);
  const years: YearRow[] = [...new Set(rows.map(yearOf))].flatMap((y, j) => {
    const ry = rows.filter((i) => yearOf(i) === y);
    const s = stats(series, trades.filter((t) => yearOf(t.signal) === y), ry, so, mult, 100 + j, q);
    return s ? [{ year: y, s }] : [];
  });

  // money over the range: each closed trade's profit booked at its sell (a trade still running at the range's end at
  // its last K line) vs holding what one buy gets at the range's first close
  const equity = { time: [] as number[], strategy: [] as number[], hold: [] as number[] };
  const byExit = new Map<number, number>();
  for (const t of trades) if (t.reason !== "open") byExit.set(Math.min(t.exit, hi), (byExit.get(Math.min(t.exit, hi)) ?? 0) + t.pnl);
  let cum = 0;
  const holdQ = q(c.close[lo]);
  for (let i = lo; i <= hi; i++) {
    cum += byExit.get(i) ?? 0;
    equity.time.push(c.time[i]); equity.strategy.push(cum); equity.hold.push((c.close[i] - c.close[lo]) * holdQ);
  }

  // latest completed K line: which conditions hold, which are close
  const a = c.atr[last], px = o.bbPrice === "low" ? c.low[last] : c.close[last];
  const gap = smaSpread(p, last) / a;
  const condNow: CondNow[] = chosen.map((k) => {
    const near = k === "bb" ? px - p.lower[o.bbK][last] <= 0.5 * a : k === "rsi" ? p.rsi[last] <= o.rsiLevel + 5 || (o.rsiStay !== null && rsiRun(p, o.rsiStayTop, last, o.rsiStay) >= o.rsiStay)
      : k === "sma" ? gap <= 2 * o.smaGap && (o.smaTrend === null || p.sma5Above[o.smaTrend][last] === 1) && (o.smaMid === null || midGap(p, last) <= 2 * o.smaMid) : k === "vix" ? p.vixChg[o.vixDays][last] >= 0.6 * o.vixRise : false;
    return { key: k, met: at[last][k], recent: within(k, last), near, now: condValue(p, o, k, last) };
  });
  const firedNow = fires(last).length > 0;
  const score = condNow.reduce((s, q) => s + (q.met || (o.combine === "all" && q.recent) ? 1 : q.near ? 0.5 : 0), 0);
  const closer = o.combine === "any" ? condNow.some((q) => q.near) : chosen.length > 0 && score >= chosen.length - 1;
  const latest: StrategyResult["latest"] = {
    state: firedNow ? "qualified" : closer ? "closer" : "far", date: c.date[last], conds: condNow,
    target: o.target === null ? null : c.close[last] + o.target * a, stop: o.stop === null ? null : c.close[last] - o.stop * a,
  };

  const closed = trades.filter((t) => t.reason !== "open"), open = trades.filter((t) => t.reason === "open");
  const decisions: StrategyResult["decisions"] = {
    open, closed: closed.length, wins: closed.filter((t) => t.net > 0).length, sales: so.sellAll ? salesOf(closed) : null,
    hold: c.close[hi] / c.close[lo] - 1,
    pnl: closed.reduce((s, t) => s + t.pnl, 0), pnl_open: open.reduce((s, t) => s + t.pnl, 0), pnl_hold: (c.close[hi] - c.close[lo]) * holdQ,
  };

  const money = moneyOf(c, o, trades, lo, hi);

  const range = { start: c.date[lo], end: c.date[hi], k: hi - lo + 1, clipped: !!span && span.from < c.time[0], whole: !span };
  return { options: o, chosen, signals, skipped, buys: signals - skipped, trades, pending, all, halves, years, equity, decisions, money, range, verdict: verdictOf(all, halves, o, chosen.length, signals - skipped), latest, counts };
}

function verdictOf(all: BtStats | null, halves: [BtStats | null, BtStats | null], o: StrategyOptions, nChosen: number,
  signals: number): StrategyResult["verdict"] {
  if (!all || !all.trades) {
    const hint = signals ? "the only signal is on the latest K line (its trade starts at the next open)"
      : o.combine === "all" && nChosen > 1
        ? `the chosen conditions never held together${o.window > 1 ? ` within ${o.window} K lines` : ""}. Uncheck some conditions, allow them within the last 3-10 K lines, or turn off "All checked conditions must be met"`
        : "the chosen condition never held. Try a looser level or a longer range";
    return { ok: false, label: "No trades", text: `In this date range ${hint}.` };
  }
  const won = all.sales ? `${all.sales.wins} of ${all.sales.n} sales made money` : `${Math.round(all.win_rate * 100)}% won (sold at a profit within ${WIN_WITHIN} K lines)`;
  const res = `${all.trades} trade${all.trades === 1 ? "" : "s"} in ${all.clusters} separate episode${all.clusters === 1 ? "" : "s"} averaged ${pct(all.avg)} (${won})`
    + (all.base ? ` vs ${pct(all.base.avg)} for an entry at any K line` : "");
  if (all.trades < 10 || all.clusters < MIN_EPISODES) {
    return { ok: false, label: "Not enough trades", text: `${res}. Overlapping trades are one episode; at least ${MIN_EPISODES} separate episodes are needed before the result is statistically reliable.` };
  }
  const edge = all.base ? all.avg - all.base.avg : 0;
  const ciOk = !!all.ci && all.ci[0] > 0;
  const halvesOk = halves.every((h) => !!h && h.trades >= 3 && (!h.base || h.avg > h.base.avg));
  const ci = all.ci ? ` (95% interval ${pct(all.ci[0])} to ${pct(all.ci[1])})` : "";
  if (ciOk && edge > 0 && halvesOk) return { ok: true, label: "Worked in this date range", text: `${res}${ci}; better than a random entry in both halves of the range.` };
  const why = all.ci && all.ci[1] < 0 ? "the entries lost money (the whole interval is below zero)"
    : !ciOk ? "the interval of the average includes zero" : edge <= 0 ? "no better than entering at any K line"
    : "not better than a random entry in both halves of the range (not consistent)";
  return { ok: false, label: "No reliable edge", text: `${res}${ci}; ${why}.` };
}
