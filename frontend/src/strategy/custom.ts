/**
 * Custom strategy backtest: user-chosen technical conditions -> entries on the selected symbol / interval's history
 * (up to 5,000 completed K lines from /api/strategy/data); exits and statistics in ./simulate. No model, nothing
 * fitted - the rules are the user's.
 *
 * Conditions, each known at the close of K line t (no look-ahead):
 *   bb   breaks the lower Bollinger band (20, bbK = 2 / 2.5 / 3 standard deviations): the low (or the close) is below it
 *   rsi  RSI (14) on the close at or below the chosen level (15 - 40, default 30)
 *   macd buy into bearish momentum when the MACD gap is relatively large: the adaptive MACD (macdSet 5/13/4, 7/21/5, 8/21/5 or
 *        12/26/9) confirms a bearish state at t - the signal line above the MACD line (histogram < 0), the gap
 *        standardised (z-score vs the mean and standard deviation of the 252 K lines before t) at or below minus the
 *        macdPct percentile (80-95) of those K lines' bearish z-scores' magnitudes, histogram and MACD line still falling. One buy per bearish state (it ends when the
 *        histogram turns positive) - see indicators.adaptiveMacd
 *   vix  the VIX jumped: its value at the K line's close is at least vixRise % above the average of the previous vixDays K
 *        lines' VIX (daily and longer: the period's VIX close; intraday: Yahoo intraday VIX of the same interval,
 *        which only covers the recent past - older K lines have no VIX and never meet the condition)
 *   conv early bullish MA transition: a weighted score (CONV_FEATS, weights convW, default 100 in all) of the EMA
 *        set convSet (fast / medium / slow: 5-8-13, 5-10-20, 8-13-21 default) at or above convMin (default 80) - MA
 *        compression ((max - min EMA) / ATR 14) in the lowest 20% of the 252 K lines before, on this K line or one of
 *        the 4 before it (also required); the fast EMA's slope ((EMA[t] - EMA[t-3]) / (3 ATR)) turned positive within
 *        3 K lines; the medium EMA's slope accelerating; the negative medium - slow gap (/ ATR) narrowing; the slow
 *        EMA flat or rising (slope >= -0.03); MACD (5, 13, 4) histogram up 2 K lines in a row; RSI (14) 40 - 60 and
 *        rising; volume > 1.1 x its SMA 20; the close crossing above the medium EMA. It also needs the fast EMA
 *        rising, and the close above SMA 50 / SMA 200 if convTrend asks. One buy per setup: after a buy, none until
 *        the recent compression has ended. Full alignment, all slopes up, a MACD cross or ADX are not required.
 *        While it is checked the chart draws the three EMAs.
 * Combine: "all" = every chosen condition held at some K line of the last `window` K lines (1 = the same K line) and
 * at least one of them at t itself (so a signal fires when the set completes); "any" = at least one holds at t.
 * Phases (option phases, set by the Dynamic optimization): entry levels depend on where K line t
 * closed against its SMA 60 and SMA 200 - above both, between them, below both (Bars.phase; optsAt gives the settings
 * of a K line). The exit rules stay the same across phases.
 */
import { ADAPTIVE_DEFAULTS, adaptiveMacd, atr as atrF, ema as emaF, lowerBand, MACD_SETS, macdOf, percentileOf, rsi as rsiF, sma as smaF, type Macd, type MacdSet, type StrategyInput } from "./indicators";

export { MACD_SETS, type MacdSet };

import { salesOf, sellRank, sellsFirst, stats, simulate, type Bars, type BtStats, type ExitReason, type Series, type TradeCore } from "./simulate";

export type CondKey = "bb" | "rsi" | "macd" | "vix" | "conv";
export const COND_KEYS: CondKey[] = ["bb", "rsi", "macd", "vix", "conv"];
/** the adaptive MACD's choices: the MACD, and the percentile of the history its gap must reach */
export const MACD_SET_KEYS = Object.keys(MACD_SETS) as MacdSet[];
export const MACD_PCTS = [80, 85, 90, 95];
export const macdSetLabel = (k: MacdSet) => MACD_SETS[k].join("/");
export type VixDays = 1 | 3 | 5 | 7;
/** the VIX jump's look-backs offered: vs the average of the previous 1 / 3 / 5 / 7 K lines */
export const VIX_DAYS: VixDays[] = [1, 3, 5, 7];
export type BbK = 2 | 2.5 | 3;
export const BB_KS: BbK[] = [2, 2.5, 3];
/** the RSI levels offered */
export const RSI_LEVELS = [15, 20, 25, 30, 35, 40];
/** Early bullish MA transition: the EMA sets (fast, medium, slow) and their names */
export const CONV_SETS = { "5-8-13": [5, 8, 13], "5-10-20": [5, 10, 20], "8-13-21": [8, 13, 21] } as const;
export type ConvSet = keyof typeof CONV_SETS;
export const CONV_SET_KEYS = Object.keys(CONV_SETS) as ConvSet[];
export const CONV_SET_NAME: Record<ConvSet, string> = { "5-8-13": "aggressive", "5-10-20": "balanced", "8-13-21": "conservative" };
export const convSetLabel = (k: ConvSet) => CONV_SETS[k].join("/");
/** the scored features, their names and default weights (100 in all) */
export type ConvFeat = "comp" | "fastTurn" | "medAccel" | "gapNarrow" | "slowFlat" | "macdUp" | "rsiMid" | "relVol" | "closeCross";
export const CONV_FEATS: ConvFeat[] = ["comp", "fastTurn", "medAccel", "gapNarrow", "slowFlat", "macdUp", "rsiMid", "relVol", "closeCross"];
export const CONV_FEAT_NAME: Record<ConvFeat, string> = {
  comp: "MA compression in the lowest 20% of the last 252 K lines", fastTurn: "Fast EMA slope turns from negative to positive",
  medAccel: "Medium EMA slope accelerating", gapNarrow: "Negative medium - slow EMA gap narrowing", slowFlat: "Slow EMA flat or rising",
  macdUp: "MACD (5, 13, 4) histogram up 2 K lines in a row", rsiMid: "RSI (14) between 40 and 60 and rising",
  relVol: "Relative volume above 1.1", closeCross: "Close crosses above the medium EMA",
};
export const CONV_FEAT_SHORT: Record<ConvFeat, string> = {
  comp: "compression", fastTurn: "fast turn", medAccel: "medium accel.", gapNarrow: "gap narrowing", slowFlat: "slow flat/up",
  macdUp: "MACD up", rsiMid: "RSI 40-60 up", relVol: "volume", closeCross: "close > medium",
};
export const CONV_WEIGHTS: Record<ConvFeat, number> = { comp: 20, fastTurn: 15, medAccel: 15, gapNarrow: 10, slowFlat: 10, macdUp: 15, rsiMid: 5, relVol: 5, closeCross: 5 };
/** the minimum scores offered, and the trend filters (close above SMA 50 / SMA 200 / both) */
export const CONV_MINS = [50, 60, 70, 80, 90];
export type ConvTrend = "off" | "50" | "200" | "both";
export const CONV_TRENDS: ConvTrend[] = ["off", "50", "200", "both"];
/** compression: at or below this percentile of the CONV_COMP_HIST K lines before, on this K line or one of the
 *  CONV_COMP_RECENT - 1 before it; the fast slope turned positive within CONV_TURN K lines; the slow EMA counts as flat
 *  down to a slope of CONV_FLAT (ATR per K line); relative volume above CONV_VOL (volume / its SMA 20) */
export const CONV_COMP_PCT = 20, CONV_COMP_HIST = 252, CONV_COMP_RECENT = 5, CONV_TURN = 3, CONV_FLAT = -0.03, CONV_VOL = 1.1;
const CONV_MACD: MacdSet = "5-13-4";

/** One combination rule: these cards, all met within `window` K lines (one card: it alone). */
export interface ComboRule { cards: CondKey[]; window: number }

export interface StrategyOptions {
  conds: Record<CondKey, boolean>;
  combine: "all" | "any";
  /** "all": each chosen condition within the last `window` K lines (1 = the same K line) */
  window: number;
  /** combination rules (from the Best combo goal; null or [] = off): a buy when any one rule fires - a one-card rule
   *  when its card holds, a rule of 2 to 4 cards when one of them holds and every one held within its window. While
   *  set, it replaces combine / window and conds is the rules' cards. */
  rules: ComboRule[] | null;
  bbPrice: "low" | "close";
  /** lower Bollinger band: SMA 20 - bbK x standard deviation */
  bbK: BbK;
  rsiLevel: number;
  /** VIX jump: at least vixRise % over vixDays K lines */
  vixRise: number;
  vixDays: VixDays;
  /** adaptive MACD: which MACD, and the percentile (80-95) of the history's positive gaps a bullish gap must reach */
  macdSet: MacdSet;
  macdPct: number;
  /** early bullish MA transition: the EMA set, the score needed, each feature's weight, and the trend filter */
  convSet: ConvSet;
  convMin: number;
  convW: Record<ConvFeat, number>;
  convTrend: ConvTrend;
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
   *  held, at that sell's price (their other levels are dropped; later buys start a new position); "cost" = like "own",
   *  but a take profit sells only the shares worth the lot's cost and keeps the rest (the profit), held with no sell level;
   *  "profit" = like "own", but a take profit sells only the shares worth the lot's gain and keeps shares worth its cost;
   *  "fifo_cost" = like "fifo", but when the oldest lot sells at a gain only the shares worth its cost are sold and the
   *  rest (the profit) are kept, held with no sell level; at a loss (or no gain) the whole lot is sold */
  sellOrder: "own" | "fifo" | "all" | "cost" | "profit" | "fifo_cost";
  /** the Optimization's mode: false = regular (every exit has a take profit); true = long term (no take profit, max
   *  hold indefinite: a lot is sold only by its stop, or held) */
  optLong: boolean;
  /** optimization goal: each card's best levels by its win rate (cards under WIN_MIN off); exits kept */
  optWin: boolean;
  /** optimization goal: each card's best levels by the card's own average return in the chart's date range; no card
   *  turned on or off, combine and exits kept */
  optRoi: boolean;
  /** optimization goal: entry levels by phase, fixed exits (optimize.ts optimizeDynamic) */
  optDyn: boolean;
  /** settings by phase (null: the same everywhere): they replace the fields of PHASE_KEYS on the K lines of each phase.
   *  Read them with optsAt / optsIn */
  phases: Record<Phase, PhaseSet> | null;
  /** optimization goal: the combination of entry cards (one alone, or 2 to 4 all met) with the highest win rate over the
   *  whole history before the current year (optimize.ts optimizeCombo); levels and exits kept */
  optCombo: boolean;
  /** size each buy by its card's win rate (see winSizer): the checked cards ranked by win rate get 1.5 / 1 / 0.5 /
   *  0.25 times the buy amount; a buy takes the best share of the cards that fired it */
  sizeByWin: boolean;
  /** a max budget that moves with the profit (the Backtest Benchmark; unset elsewhere): at each buy the budget is
   *  this + the profit realized so far (losses take it down), and a buy that would tie up more than that in lots held,
   *  at cost (as capital_peak counts it), is skipped */
  budget?: number | null;
  /** stronger reading: after a buy, the next buy needs a condition it fires on to read at least one step
   *  (STRONGER_STEP x this) stronger than it did at the last buy; it resets (any signal buys again) once STRONGER_QUIET
   *  K lines in a row have passed with no checked condition met
   *  (null = off: every signal buys) */
  stronger: number | null;
  /** dynamic stronger reading: a signal on a K line that closed below its SMA 200 needs STRONGER_BELOW (much stronger)
   *  instead of `stronger`, whatever that is set to (the user's rule, 2026-12-14) */
  strongerBelow: boolean;
  /** and one that closed below its SMA 60 (but not below its SMA 200, if strongerBelow) at least STRONGER_BELOW60
   *  (stronger); a larger `stronger` stays (the user's rule, 2026-12-15) */
  strongerBelow60: boolean;
}

/** Where a K line closed: above both its SMA 60 and SMA 200, between the two (whichever is higher), or below both. */
export type Phase = "above" | "between" | "below";
export const PHASES: Phase[] = ["above", "between", "below"];
export const PHASE_NAME: Record<Phase, string> = { above: "Above SMA 60", between: "Between SMA 60 & 200", below: "Below SMA 200" };
export const PHASE_TEXT: Record<Phase, string> = {
  above: "closed above both its SMA 60 and its SMA 200", between: "closed between its SMA 60 and its SMA 200 (above one, below the other)",
  below: "closed below both its SMA 60 and its SMA 200",
};
/** Only entry levels vary by phase. All orders use the same exit and sizing rules. */
export const PHASE_KEYS = ["bbK", "bbPrice", "rsiLevel", "macdSet", "macdPct", "vixRise", "vixDays", "convSet", "convMin", "convTrend"] as const;
export type PhaseSet = Pick<StrategyOptions, (typeof PHASE_KEYS)[number]>;
export const phaseSetOf = (o: PhaseSet): PhaseSet => Object.fromEntries(PHASE_KEYS.map((k) => [k, o[k]])) as unknown as PhaseSet;
export const phaseOf = (b: BelowSma): Phase => (b.s60 && b.s200 ? "below" : b.s60 || b.s200 ? "between" : "above");
const phaseCache = new WeakMap<StrategyOptions, Record<Phase, StrategyOptions>>();
/** The settings in force in a phase (o itself without settings by phase). */
export function optsIn(o: StrategyOptions, ph: Phase): StrategyOptions {
  if (!o.phases) return o;
  let hit = phaseCache.get(o);
  if (!hit) {
    hit = Object.fromEntries(PHASES.map((q) => [q, { ...o, ...phaseSetOf(o.phases![q]), phases: null }])) as Record<Phase, StrategyOptions>;
    phaseCache.set(o, hit);
  }
  return hit[ph];
}
/** The settings in force on K line i of chart c. */
export const optsAt = (o: StrategyOptions, c: Pick<Bars, "phase">, i: number): StrategyOptions => (o.phases ? optsIn(o, PHASES[c.phase[i]]) : o);

/** Stronger reading: one step per condition - BB: 0.5 ATR further below the band, RSI: 5 points lower, MACD: gap z 0.5
 *  further past its threshold, VIX: a rise 10 percentage points larger. */
export const STRONGER_STEP: Record<CondKey, number> = { bb: 0.5, rsi: 5, macd: 0.5, vix: 10, conv: 5 };  // conv: score points
/** stronger reading: K lines in a row with no checked condition met that reset it */
export const STRONGER_QUIET = 7;
/** the step sizes offered (times STRONGER_STEP) */
export const STRONGER_SCALES = [0.5, 1, 2];
/** the step size below the SMA 200 (option strongerBelow): much stronger */
export const STRONGER_BELOW = 2;
/** the smallest step size below the SMA 60 (option strongerBelow60): stronger */
export const STRONGER_BELOW60 = 1;
/** a close below its SMA 60 / its SMA 200 */
export interface BelowSma { s60: boolean; s200: boolean }
/** "A bit stronger" etc. of a step size (null: off) */
export const strongerName = (x: number | null) => (x === null ? "Any signal" : x === 0.5 ? "A bit stronger" : x === 1 ? "Stronger" : "Much stronger");
/** The average that sets the step size (null: neither, the one set applies). */
export const strongerBy = (o: Pick<StrategyOptions, "strongerBelow" | "strongerBelow60">, b: BelowSma): 60 | 200 | null =>
  (o.strongerBelow && b.s200 ? 200 : o.strongerBelow60 && b.s60 ? 60 : null);
/** The step size in force: STRONGER_BELOW below the SMA 200 (option strongerBelow), at least STRONGER_BELOW60 below the
 *  SMA 60 (option strongerBelow60), else the one set (null: every signal buys). */
export const strongerScale = (o: Pick<StrategyOptions, "stronger" | "strongerBelow" | "strongerBelow60">, b: BelowSma): number | null => {
  const by = strongerBy(o, b);
  return by === 200 ? STRONGER_BELOW : by === 60 ? Math.max(o.stronger ?? 0, STRONGER_BELOW60) : o.stronger;
};
/** "RSI 5 points lower" etc. for scale x */
export const strongerText = (k: CondKey, x: number) => {
  const v = STRONGER_STEP[k] * x, n = Number.isInteger(v) ? String(v) : v.toFixed(v * 10 % 1 ? 2 : 1);
  return k === "bb" ? `${n} ATR further below the band` : k === "rsi" ? `RSI ${n} points lower`
    : k === "macd" ? `MACD gap z ${n} lower` : k === "conv" ? `score ${n} points higher` : `VIX rise ${n} points larger`;
};

/** The stronger reading's steps in words, by where the K line closed (null: never asked for). */
export function strongerRuleText(o: StrategyOptions, keys: CondKey[]): string | null {
  const at = (s60: boolean, s200: boolean) => strongerScale(o, { s60, s200 }), steps = (x: number | null) => (x === null ? "none needed" : `${strongerName(x).toLowerCase()}: ${keys.map((k) => strongerText(k, x)).join(", ")}`);
  const parts = [...(o.stronger !== null || o.strongerBelow60 || o.strongerBelow ? [steps(o.stronger)] : []),
    ...(o.strongerBelow60 && at(true, false) !== o.stronger ? [`on a K line that closed below its SMA 60, ${steps(at(true, false))}`] : []),
    ...(o.strongerBelow && at(false, true) !== o.stronger ? [`below its SMA 200, ${steps(at(false, true))}`] : [])];
  return parts.length ? parts.join("; ") : null;
}

/** Shares one buy gets at `price`. */
export const qtyAt = (o: Pick<StrategyOptions, "sizeBy" | "shares" | "dollars">, price: number) =>
  (o.sizeBy === "dollars" ? o.dollars / price : o.shares);
/** "1 share" / "10 shares" / "$1,000" - what each buy is. */
export const sizeText = (o: Pick<StrategyOptions, "sizeBy" | "shares" | "dollars">) =>
  (o.sizeBy === "dollars" ? `$${o.dollars.toLocaleString("en-US")}` : `${o.shares.toLocaleString("en-US")} share${o.shares === 1 ? "" : "s"}`);

const DEFAULT_OPTIMIZATION = {
  optLong: false, optWin: false, optRoi: false, optCombo: false, optDyn: true, phases: null,
};

/** Keep the shared strategy controls, but never reuse a ticker's trained phase levels. */
export const strategyForNewTicker = (o: StrategyOptions): StrategyOptions => ({ ...o, ...DEFAULT_OPTIMIZATION });

export const DEFAULT_STRATEGY: StrategyOptions = {
  conds: { bb: true, rsi: true, macd: true, vix: true, conv: true }, combine: "any", window: 1, rules: null,
  bbPrice: "close", bbK: 2.5, rsiLevel: 30, vixRise: 30, vixDays: 7, convSet: "8-13-21", convMin: 80, convW: CONV_WEIGHTS, convTrend: "off",
  macdSet: "7-21-5", macdPct: 90, target: 3.5, hold: null, entry: "close", stop: 10,
  maxLots: null, sizeBy: "dollars", shares: 1, dollars: 100, sellOrder: "fifo_cost", ...DEFAULT_OPTIMIZATION,
  sizeByWin: true, stronger: 0.5, strongerBelow: true, strongerBelow60: true,
};

export const COND_LABEL: Record<CondKey, string> = {
  bb: "Breaks the lower Bollinger band", rsi: "RSI reaches the level", macd: "MACD bearish gap",
  vix: "VIX jumps", conv: "Early bullish MA transition",
};

export const COND_SHORT: Record<CondKey, string> = { bb: "BB", rsi: "RSI", macd: "MACD", vix: "VIX", conv: "Early MA" };

/** The combination rules in force (null: none - the checked cards and combine decide). */
export const rulesOf = (o: Pick<StrategyOptions, "rules">): ComboRule[] | null => (o.rules && o.rules.length ? o.rules : null);
/** each card's number, as marked on the cards (COND_KEYS order: 1 BB ... 5 Early MA) */
export const condNum = (k: CondKey) => COND_KEYS.indexOf(k) + 1;
/** a combination by the cards' numbers: "2" (alone) / "1+2 (same K line)" / "1+2+4 (within 5 K)" */
export const ruleText = (r: ComboRule) =>
  r.cards.length === 1 ? `${condNum(r.cards[0])}`
    : `${r.cards.map(condNum).join("+")} (${r.window === 1 ? "same K line" : `within ${r.window} K`})`;
/** The longest window of the multi-card rules with card k (1: none - k counts only on the K line itself). */
export const ruleWindow = (rules: ComboRule[], k: CondKey) =>
  rules.reduce((w, r) => (r.cards.length > 1 && r.cards.includes(k) ? Math.max(w, r.window) : w), 1);
/** Combination rules: the cards of the rules that fire (in COND_KEYS order; [] = no buy). now(k): card k holds on the
 *  K line; within(k, w): it held on it or one of the w - 1 before. */
export function rulesFire(rules: ComboRule[], now: (k: CondKey) => boolean, within: (k: CondKey, w: number) => boolean): CondKey[] {
  const on = new Set<CondKey>();
  for (const r of rules) {
    const ok = r.cards.length === 1 ? now(r.cards[0]) : r.cards.some(now) && r.cards.every((k) => within(k, Math.max(1, r.window)));
    if (ok) for (const k of r.cards) on.add(k);
  }
  return COND_KEYS.filter((k) => on.has(k));
}
/** The entry in words: "any checked condition" / "all checked conditions within 5 K lines" / "any of 3 rules: ...". */
export function entryWords(o: StrategyOptions): string {
  const rules = rulesOf(o);
  if (rules) return rules.length === 1 ? `the rule ${ruleText(rules[0])}` : `any of ${rules.length} combination rules: ${rules.map(ruleText).join(" · ")}`;
  return o.combine === "all" ? `all checked conditions${o.window > 1 ? ` within ${o.window} K lines` : ""}` : "any checked condition";
}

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
  /** VIX value known at each row's close and its % change over 1 / 3 / 5 K lines (NaN = unavailable) */
  vix: number[];
  /** per N: % the VIX is above the average of the previous N K lines' VIX (NaN = one of them unavailable) */
  vixChg: Record<VixDays, number[]>;
  /** share of rows with a VIX value (0 = the server sent none) */
  vixAvailable: number;
  /** where the VIX comes from ("Yahoo 5-minute VIX") and the first analysed row date with a value */
  vixSource: string; vixFrom: string | null;
  /** each MACD over the whole loaded data (index = data index; chart row r is data index start + r): the adaptive
   *  MACD's history and state run from the first K line */
  macd: { sets: Record<MacdSet, Macd> };
  /** over the whole loaded data (index = data index), for the early MA transition: close, ATR (14), RSI (14), volume
   *  (NaN when the server sent none), EMAs of the close (every CONV_SETS length), SMA 50 and SMA 200; SMA 60 and 200 also set the stronger reading */
  full: { close: number[]; atr: number[]; rsi: number[]; vol: number[]; ema: Record<number, number[]>; sma50: number[]; sma60: number[]; sma200: number[] };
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
  const lowerAll = Object.fromEntries(BB_KS.map((k) => [k, lowerBand(d.close, BB_LEN, k)])) as Record<BbK, number[]>;
  const start = Math.max(WARM, n - d.limit);
  const rows = Array.from({ length: Math.max(0, n - start) }, (_, q) => start + q);
  const pick = <T,>(a: T[]) => rows.map((i) => a[i]);
  const vixCol = (a: (number | null)[] | undefined) => rows.map((i) => a?.[i] ?? NaN);
  const sma60 = smaF(d.close, 60), sma200 = smaF(d.close, 200);
  const usable = Uint8Array.from(rows, (i) => (A[i] > 0 && [lowerAll[2][i], R[i]].every(Number.isFinite) ? 1 : 0));
  return {
    symbol: d.symbol, timeframe: d.timeframe, extended: d.extended, start,
    chart: {
      time: pick(d.time), date: pick(d.date), open: pick(d.open), high: pick(d.high), low: pick(d.low),
      close: pick(d.close), atr: pick(A), usable,
      phase: Uint8Array.from(rows, (i) => PHASES.indexOf(phaseOf({ s60: d.close[i] < sma60[i], s200: d.close[i] < sma200[i] }))),
    },
    lower: Object.fromEntries(BB_KS.map((k) => [k, pick(lowerAll[k])])) as Record<BbK, number[]>, rsi: pick(R),
    macd: { sets: Object.fromEntries(MACD_SET_KEYS.map((k) => [k, macdOf(d.close, MACD_SETS[k][0], MACD_SETS[k][1], MACD_SETS[k][2])])) as Record<MacdSet, Macd> },
    full: {
      close: d.close, atr: A, rsi: R, vol: d.volume ?? d.close.map(() => NaN),
      ema: Object.fromEntries([...new Set(Object.values(CONV_SETS).flat())].map((n) => [n, emaF(d.close, n)])), sma50: smaF(d.close, 50), sma60, sma200,
    },
    scanned: rows.length,
    vix: vixCol(d.vix), vixChg: Object.fromEntries(VIX_DAYS.map((n) => [n, vixCol(vixVsAvg(d.vix, n))])) as Record<VixDays, number[]>,
    vixAvailable: rows.length ? rows.filter((i) => Number.isFinite(d.vix?.[i] ?? NaN)).length / rows.length : 0,
    vixSource: d.vix_source ?? "VIX",
    vixFrom: (() => { const i = rows.find((r) => Number.isFinite(d.vix?.[r] ?? NaN)); return i === undefined ? null : d.date[i]; })(),
  };
}

/** Which conditions hold at chart row i (with the options' levels). */
export function condsAt(p: Prepared, set: StrategyOptions, i: number): Record<CondKey, boolean> {
  const c = p.chart, o = optsAt(set, c, i), px = o.bbPrice === "low" ? c.low[i] : c.close[i];
  return {
    bb: px < p.lower[o.bbK][i],
    rsi: p.rsi[i] <= o.rsiLevel,
    macd: macdRows(p, o).signal[i] === -1,
    vix: p.vixChg[o.vixDays][i] >= o.vixRise,
    conv: convRows(p, o)[i] === 1,
  };
}

/** A condition's value at chart row i, in words. */
export function condValue(p: Prepared, set: StrategyOptions, k: CondKey, i: number): string {
  const c = p.chart, a = c.atr[i], o = optsAt(set, c, i);
  if (k === "bb") {
    const d = ((o.bbPrice === "low" ? c.low[i] : c.close[i]) - p.lower[o.bbK][i]) / a;
    return `${o.bbPrice} ${Math.abs(d).toFixed(2)} ATR ${d >= 0 ? "above" : "below"} the band (20, ${o.bbK})`;
  }
  if (k === "rsi") return `${p.rsi[i].toFixed(1)} (level ${o.rsiLevel})`;
  if (k === "vix") {
    const v = p.vix[i], ch = p.vixChg[o.vixDays][i];
    if (!Number.isFinite(v)) return "no VIX data";
    return `${v.toFixed(2)}, ${Number.isFinite(ch) ? `${ch >= 0 ? "+" : "−"}${Math.abs(ch).toFixed(1)}%` : "—"} vs the average of the previous ${o.vixDays === 1 ? "K line" : `${o.vixDays} K lines`} (≥ ${o.vixRise}%)`;
  }
  if (k === "conv") return convText(o, convReadRow(p, o, i), convState(p, o).armed[i - 1] !== 0, convState(p, o).fires[i] === 1);
  const m = macdRows(p, o), d = p.start + i, ad = m.adaptive;
  const z = ad.z[d], thr = ad.bearThr[d], h = p.macd.sets[o.macdSet].hist[d];
  let last = "no entry yet";
  for (let j = i; j >= 0; j--) if (m.signal[j] === -1) { last = j === i ? "entry on this K line" : `last entry ${i - j} K lines earlier`; break; }
  const side = !Number.isFinite(h) ? "—" : h < 0 ? "signal above MACD" : "MACD above signal";
  return `${macdSetLabel(o.macdSet)} ${m.state[i] < 0 ? "bearish" : m.state[i] > 0 ? "bullish" : "neutral"} · ${side}, gap z ${Number.isFinite(z) ? z.toFixed(2) : "—"}`
    + ` (entry needs signal above and z ≤ ${Number.isFinite(thr) ? (-thr).toFixed(2) : "— (not enough history)"}, P${o.macdPct}) · ${last}`;
}

/** What the early MA transition reads, over the whole data (index = data index): the set's three EMAs (fast, medium,
 *  slow), ATR (14), close, RSI (14), the MACD (5, 13, 4) histogram, volume, SMA 50 and SMA 200. */
export interface ConvSrc {
  F: ArrayLike<number>; M: ArrayLike<number>; S: ArrayLike<number>; A: ArrayLike<number>; close: ArrayLike<number>;
  rsi: ArrayLike<number>; hist: ArrayLike<number>; vol: ArrayLike<number>; sma50: ArrayLike<number>; sma200: ArrayLike<number>;
}
/** MA compression at data index d: (max - min of the three EMAs) / ATR (14). */
export const convComp = (s: Pick<ConvSrc, "F" | "M" | "S" | "A">, d: number) =>
  (Math.max(s.F[d], s.M[d], s.S[d]) - Math.min(s.F[d], s.M[d], s.S[d])) / s.A[d];
/** an EMA's slope at d: (EMA[d] - EMA[d-3]) / (3 x ATR[d]) */
const convSlope = (x: ArrayLike<number>, a: ArrayLike<number>, d: number) => (x[d] - x[d - 3]) / (3 * a[d]);
/** The CONV_COMP_PCT percentile of the compression over the CONV_COMP_HIST K lines before d (NaN: fewer of them). */
export function convCompThr(comp: (j: number) => number, d: number): number {
  if (d < CONV_COMP_HIST) return NaN;
  const v: number[] = [];
  for (let j = d - CONV_COMP_HIST; j < d; j++) { const c = comp(j); if (!Number.isFinite(c)) return NaN; v.push(c); }
  return percentileOf(v.sort((a, b) => a - b), CONV_COMP_PCT);
}
/** The early MA transition's reading at one K line. */
export interface ConvRead {
  ok: boolean; comp: number; thr: number;
  /** compression in the lowest 20% on this K line or one of the CONV_COMP_RECENT - 1 before (required) */
  recent: boolean;
  /** the fast EMA rising (required) */
  momentum: boolean;
  above50: boolean; above200: boolean;
  hits: Record<ConvFeat, boolean>;
}
/** The reading at data index d. thr: convCompThr at d; compBefore: compression in the lowest 20% on one of the
 *  CONV_COMP_RECENT - 1 K lines before d. Shared by the backtest and the hover so both judge alike. */
export function convRead(s: ConvSrc, d: number, thr: number, compBefore: boolean): ConvRead {
  const comp = convComp(s, d), recent = (Number.isFinite(thr) && comp <= thr) || compBefore;
  const sF = convSlope(s.F, s.A, d), sM = convSlope(s.M, s.A, d), sM1 = convSlope(s.M, s.A, d - 1), sS = convSlope(s.S, s.A, d);
  let turned = false;
  for (let k = 1; k <= CONV_TURN; k++) if (s.F[d - k] - s.F[d - k - 3] <= 0) turned = true;
  const gap = (s.M[d] - s.S[d]) / s.A[d], gap1 = (s.M[d - 1] - s.S[d - 1]) / s.A[d - 1];
  let vs = 0;
  for (let j = d - 19; j <= d; j++) vs += s.vol[j];
  const h = s.hist, r = s.rsi;
  return {
    ok: d >= 30 && [comp, sF, sM, sM1, sS, gap, gap1].every(Number.isFinite), comp, thr, recent, momentum: sF > 0,
    above50: s.close[d] > s.sma50[d], above200: s.close[d] > s.sma200[d],
    hits: {
      comp: recent, fastTurn: sF > 0 && turned, medAccel: sM > sM1, gapNarrow: gap < 0 && gap > gap1, slowFlat: sS >= CONV_FLAT,
      macdUp: h[d] > h[d - 1] && h[d - 1] > h[d - 2], rsiMid: r[d] >= 40 && r[d] <= 60 && r[d] > r[d - 1],
      relVol: s.vol[d] > CONV_VOL * (vs / 20), closeCross: s.close[d] > s.M[d] && s.close[d - 1] <= s.M[d - 1],
    },
  };
}
type ConvOpts = Pick<StrategyOptions, "convSet" | "convMin" | "convW" | "convTrend">;
/** The score: the weights of the features that hold. */
export const convScore = (o: Pick<ConvOpts, "convW">, q: ConvRead) => CONV_FEATS.reduce((t, f) => t + (q.hits[f] ? o.convW[f] : 0), 0);
export const convTrendOk = (o: Pick<ConvOpts, "convTrend">, q: ConvRead) =>
  o.convTrend === "off" || (o.convTrend === "50" ? q.above50 : o.convTrend === "200" ? q.above200 : q.above50 && q.above200);
/** Whether it buys: a new setup (armed: no buy since the last compression ended), recent compression, the fast EMA
 *  rising, the trend filter, and the score at or above the minimum. */
export const convBuys = (o: ConvOpts, q: ConvRead, armed: boolean) =>
  armed && q.ok && q.recent && q.momentum && convTrendOk(o, q) && convScore(o, q) >= o.convMin;
/** The reading in words. */
export function convText(o: ConvOpts, q: ConvRead, armed: boolean, fires: boolean): string {
  if (!q.ok) return "not enough data yet";
  const sc = convScore(o, q), got = CONV_FEATS.filter((f) => q.hits[f] && o.convW[f] > 0).map((f) => `${CONV_FEAT_SHORT[f]} ${o.convW[f]}`);
  const why = [!q.recent && "no MA compression in the lowest 20% within 5 K lines", q.recent && !armed && "already bought this setup",
    !q.momentum && "fast EMA not rising", !convTrendOk(o, q) && `close not above SMA ${o.convTrend === "both" ? "50 and 200" : o.convTrend}`].filter(Boolean);
  return `EMA ${convSetLabel(o.convSet)} · compression ${Number.isFinite(q.comp) ? q.comp.toFixed(2) : "—"} ATR (lowest 20% ≤ ${Number.isFinite(q.thr) ? q.thr.toFixed(2) : "—"})`
    + ` · score ${sc} (needs ${o.convMin})${got.length ? `: ${got.join(", ")}` : ""}${why.length ? ` · ${why.join(" · ")}` : ""}${fires ? " · entry on this K line" : ""}`;
}

/** The set's inputs over the whole data. */
export const convSrc = (p: Prepared, set: ConvSet): ConvSrc => {
  const [f, m, s] = CONV_SETS[set], x = p.full;
  return { F: x.ema[f], M: x.ema[m], S: x.ema[s], A: x.atr, close: x.close, rsi: x.rsi, hist: p.macd.sets[CONV_MACD].hist, vol: x.vol, sma50: x.sma50, sma200: x.sma200 };
};
/** Per data index: the compression, its lowest-20% threshold, and whether it was in the lowest 20% (per set). */
interface ConvBase { comp: Float64Array; thr: Float64Array; low: Uint8Array }
const convBaseCache = new WeakMap<Prepared, Map<ConvSet, ConvBase>>();
function convBase(p: Prepared, set: ConvSet): ConvBase {
  let cache = convBaseCache.get(p);
  if (!cache) { cache = new Map(); convBaseCache.set(p, cache); }
  const hit = cache.get(set);
  if (hit) return hit;
  const s = convSrc(p, set), n = p.full.close.length, comp = new Float64Array(n), thr = new Float64Array(n), low = new Uint8Array(n);
  for (let d = 0; d < n; d++) comp[d] = convComp(s, d);
  for (let d = 0; d < n; d++) { thr[d] = convCompThr((j) => comp[j], d); low[d] = comp[d] <= thr[d] ? 1 : 0; }
  const b = { comp, thr, low };
  cache.set(set, b);
  return b;
}
/** compression in the lowest 20% on one of the CONV_COMP_RECENT - 1 data indexes before d */
const convBefore = (low: ArrayLike<number>, d: number) => { for (let j = d - CONV_COMP_RECENT + 1; j < d; j++) if (low[j]) return true; return false; };
/** The reading at chart row r. */
export function convReadRow(p: Prepared, o: ConvOpts, r: number): ConvRead {
  const b = convBase(p, o.convSet), d = p.start + r;
  return convRead(convSrc(p, o.convSet), d, b.thr[d], convBefore(b.low, d));
}

/** Early MA transition per chart row: armed (after the row: no buy since the last compression ended) and fires (1 where
 *  it buys). (Computed once per history and setting.) */
export interface ConvState { armed: Uint8Array; fires: Int8Array }
const convCache = new WeakMap<Prepared, Map<string, ConvState>>();
/** the last one asked for: it is read K line by K line */
let convLast: { p: Prepared; o: ConvOpts; st: ConvState } | null = null;
export function convState(p: Prepared, o: ConvOpts): ConvState {
  if (convLast && convLast.p === p && convLast.o === o) return convLast.st;
  const st = convStateOf(p, o);
  convLast = { p, o, st };
  return st;
}
/** each K line's reading, per EMA set (it does not depend on the score, the weights or the trend filter) */
const convReads = new WeakMap<Prepared, Map<ConvSet, ConvRead[]>>();
function convStateOf(p: Prepared, o: ConvOpts): ConvState {
  const key = JSON.stringify([o.convSet, o.convMin, o.convW, o.convTrend]);
  let cache = convCache.get(p);
  if (!cache) { cache = new Map(); convCache.set(p, cache); }
  const hit = cache.get(key);
  if (hit) return hit;
  const c = p.chart, n = c.time.length;
  const st: ConvState = { armed: new Uint8Array(n), fires: new Int8Array(n) };
  let sets = convReads.get(p);
  if (!sets) { sets = new Map(); convReads.set(p, sets); }
  let reads = sets.get(o.convSet);
  if (!reads) { reads = Array.from({ length: n }, (_, r) => convReadRow(p, o, r)); sets.set(o.convSet, reads); }
  let armed = true;
  for (let r = 0; r < n; r++) {
    const q = reads[r];
    if (!q.recent) armed = true;
    if (c.usable[r] && convBuys(o, q, armed)) { st.fires[r] = 1; armed = false; }
    st.armed[r] = armed ? 1 : 0;
  }
  cache.set(key, st);
  return st;
}
/** Early MA transition per chart row: 1 where it buys (convState.fires). */
export const convRows = (p: Prepared, o: ConvOpts) => convState(p, o).fires;

/** The adaptive MACD per chart row (state, signals) and over the whole data (z-scored gap, thresholds). */
export interface MacdRows { state: Int8Array; signal: Int8Array; adaptive: ReturnType<typeof adaptiveMacd> }
const macdCache = new WeakMap<Prepared, Map<string, MacdRows>>();

/** The "macd" condition's adaptive MACD for the options' MACD and percentile (computed once per history and setting). */
export function macdRows(p: Prepared, o: Pick<StrategyOptions, "macdSet" | "macdPct">): MacdRows {
  const key = `${o.macdSet}-${o.macdPct}`;
  let cache = macdCache.get(p);
  if (!cache) { cache = new Map(); macdCache.set(p, cache); }
  const hit = cache.get(key);
  if (hit) return hit;
  const n = p.chart.time.length, rows = (x: Int8Array) => x.slice(p.start, p.start + n);
  const ad = adaptiveMacd(p.macd.sets[o.macdSet], { ...ADAPTIVE_DEFAULTS, percentile: o.macdPct });
  const r = { state: rows(ad.state), signal: rows(ad.signal), adaptive: ad };
  cache.set(key, r);
  return r;
}

/** How far past its entry level condition k reads at chart row i (> 0: met; NaN: no value), in the units of
 *  STRONGER_STEP: BB - ATR below the band; RSI - points below the level; MACD - gap z past the threshold; VIX - % points
 *  past the rise needed. as: with settings by phase, read against the levels in force on K line `as` (default: i). */
export function depthAt(p: Prepared, set: StrategyOptions, k: CondKey, i: number, as = i): number {
  const c = p.chart, o = optsAt(set, c, as);
  if (k === "bb") return (p.lower[o.bbK][i] - (o.bbPrice === "low" ? c.low[i] : c.close[i])) / c.atr[i];
  if (k === "rsi") return o.rsiLevel - p.rsi[i];
  if (k === "macd") { const ad = macdRows(p, o).adaptive, d = p.start + i; return -ad.z[d] - ad.bearThr[d]; }
  if (k === "conv") return convScore(o, convReadRow(p, o, i)) - o.convMin;
  return p.vixChg[o.vixDays][i] - o.vixRise;
}

/** Chart row i closed below its SMA 60 / SMA 200 (too few K lines loaded by then: no). */
export const belowSma = (p: Prepared, i: number): BelowSma => {
  const c = p.chart.close[i], d = p.start + i;
  return { s60: c < p.full.sma60[d], s200: c < p.full.sma200[d] };
};

/** Stronger reading: each condition's reading (depthAt; as: the K line whose levels count) at a K line, whether any checked condition held on it, and the
 *  step size a signal on it needs (strongerScale; null: none). */
export interface StrongerGate { depth: (k: CondKey, i: number, as?: number) => number; active: (i: number) => boolean; scale: (i: number) => number | null }
export const strongerGate = (p: Prepared, o: StrategyOptions, s: Pick<Signals, "chosen" | "at">): StrongerGate => ({
  depth: (k, i, as) => depthAt(p, o, k, i, as),
  active: (i) => s.chosen.some((k) => s.at[i][k]),
  scale: (i) => strongerScale(o, belowSma(p, i)),
});

/** Stronger reading: the depth (depthAt) each condition must reach for a buy, the last buy having been on K line
 *  `last` - its reading there (a condition not met there: its level) plus one step x scale (strongerScale). quiet: K lines in a row with no
 *  checked condition met just before the one judged; STRONGER_QUIET of them reset it. null: no gate (scale null,
 *  no buy yet, or reset). */
export function strongerNeed(scale: number | null, last: number | null, quiet: number, depth: (k: CondKey, i: number) => number): Record<CondKey, number> | null {
  if (scale === null || last === null || quiet >= STRONGER_QUIET) return null;
  return Object.fromEntries(COND_KEYS.map((k) => {
    const d = depth(k, last);
    return [k, (Number.isFinite(d) ? Math.max(0, d) : 0) + STRONGER_STEP[k] * scale];
  })) as Record<CondKey, number>;
}

export const condsHeld = (p: Prepared, o: StrategyOptions, i: number): CondKey[] => {
  const a = condsAt(p, o, i);
  return COND_KEYS.filter((k) => a[k]);
};

/** One buy decision and its sell. gap: the buy K line opened beyond the take profit / stop, so the share is sold at
 *  that open (return 0). */
export interface StrategyTrade extends TradeCore {
  fired: CondKey[]; gap?: "above" | "below";
  /** the max hold of its sell level (with target / stop; FIFO: the lot's whose level sells it) */
  hold: number | null;
  /** shares bought */
  qty: number;
  /** sized by win rate: the share of the buy amount and the card that set it */
  stake?: Stake;
  /** first in, first out / sell all: the signal K line of the lot whose sell level sold this lot (FIFO, held: is
   *  waiting to); with FIFO target / stop are that lot's levels */
  sell_signal?: number;
  /** sell the cost / the profit: the shares kept when the take profit sold part of the lot (qty - kept were sold; pnl
   *  is the realized profit). Kept shares are held to the end with no sell level. */
  kept?: number;
  /** what a kept share counts as costing: the buy price (sell the cost: average cost) or the take profit price (sell
   *  the profit: the kept shares carry the lot's whole cost) */
  kept_basis?: number;
  /** money the kept shares still tie up: 0 (sell the cost: it came back) or the lot's cost (sell the profit) */
  kept_capital?: number;
  /** a held lot of kept shares (money.lots only; entry_price is then kept_basis): the K line of the partial sell */
  kept_at?: number;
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
   *  (skipped), or not stronger than the last buy (weaker). Take profit / stop / max hold / buy at only decide each sell and its return */
  signals: number; skipped: number; weaker: number; buys: number; trades: StrategyTrade[];
  /** the rules fired on the latest completed K line and "buy at" is the next open: that buy happens next */
  pending: { target: number | null; stop: number | null; stake?: Stake } | null;
  all: BtStats | null; halves: [BtStats | null, BtStats | null]; years: YearRow[];
  /** money (each buy sized by the options): closed trades' profit summed at their sells vs holding what one buy
   *  would get at the close before the range (the chart's range change) */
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
  latest: { state: "qualified" | "weaker" | "closer" | "far"; date: string; conds: CondNow[]; target: number | null; stop: number | null };
  counts: Record<CondKey, number>;
  /** the lowest RSI (14) in the range and its K line (null: none usable) - shows how close RSI came to the level */
  rsiLow: { value: number; date: string } | null;
  /** per condition: its K lines in the range judged as entries (see condWins) */
  wins: Record<CondKey, CondWins>;
  /** settings by phase: the range's K lines of each phase, and counts / wins / rsiLow over them alone (null: none set) */
  byPhase: Record<Phase, { k: number; buys: number } & Pick<StrategyResult, "counts" | "wins" | "rsiLow">> | null;
}

/** Win rule of a condition's K lines, each judged as if bought there at the options' entry price (levels in ATR (14)
 *  of the signal K line from the entry price; K lines counted from the one after a close entry, from the entry K line
 *  for a next-open entry): won if the price reaches +WIN_REACH ATR within WIN_SHORT K lines or the lot's own take
 *  profit sells it at a profit (with the options' stop and max hold); else won if it never goes below
 *  -WIN_DROP_SHORT ATR within WIN_SHORT K lines and never below -WIN_DROP_LONG ATR within WIN_LONG K lines;
 *  otherwise lost - as of the latest K line (a lot still held may be sold at its take profit later). Open (not
 *  counted) while the history after it is too short to tell. */
export const WIN_REACH = 3.5, WIN_SHORT = 20, WIN_DROP_SHORT = 2, WIN_LONG = 60, WIN_DROP_LONG = 5;
/** won = reach + tp + safe: reached +3.5 ATR in time, sold by its take profit at a profit (later), or held up.
 *  avg: average return of the same K lines as lots with the options' own exits (take profit / stop / max hold): sold
 *  at its sell, or still held (held of them) at the latest close; null = none bought yet.
 *  dip: the average pullback of the same lots - each lot's deepest drop below its buy price while held (0 = never
 *  below it), a sale at a loss included; dipMax: the deepest one; atLoss: how many were sold at a loss */
export interface CondWins {
  won: number; lost: number; open: number; reach: number; tp: number; safe: number; avg: number | null; n: number; held: number;
  dip: number | null; dipMax: number | null; atLoss: number;
  /** the pullbacks' 25th percentile (the deeper quarter starts here) and 75th (the shallower quarter); null: none */
  dipP25: number | null; dipP75: number | null;
}
/** the q-th percentile (0-1) of ascending xs, linear between neighbours */
const quantile = (xs: number[], q: number) => {
  const at = (xs.length - 1) * q, j = Math.floor(at);
  return j + 1 < xs.length ? xs[j] + (xs[j + 1] - xs[j]) * (at - j) : xs[j];
};
export type WinVerdict = "reach" | "tp" | "safe" | "lost" | "open";

/** c: the chart (cut after a period's last K line to judge that period as if it ended there); at: per row of c. */
/** One K line judged by the win rule: verdict, its return as a lot with the options' exits, still held, and the K line
 *  by whose close the verdict was settled (Infinity: not yet - open, or lost while a held lot may still reach its take
 *  profit). dip(): the lot's deepest drop below its buy price while held, <= 0 (worked out only when asked for). */
export interface LineVerdict { v: WinVerdict; ret: number; held: boolean; settled: number; dip: () => number }

export function lineJudge(c: Bars, o: StrategyOptions): (i: number) => LineVerdict | null {
  const last = c.time.length - 1, series = { chart: c, horizon: o.hold ?? Infinity };
  const judge = (i: number): LineVerdict | null => {
    const e = o.entry === "next_open" ? i + 1 : i;
    if (e > last) return null;                                // bought at the next open, which hasn't come yet
    const px = o.entry === "next_open" ? c.open[e] : c.close[i], a = c.atr[i];
    // the lot with its own exits: its return (opened beyond a level: sold at that open, 0; still held: the latest close)
    const tp = o.target === null ? Infinity : c.close[i] + o.target * a, sl = o.stop === null ? null : c.close[i] - o.stop * a;
    const s = simulate(series, i, e, px, tp, sl, o.entry === "close");
    const ret = typeof s === "string" ? 0 : s.price / px - 1, held = typeof s !== "string" && s.reason === "open";
    return { ...verdictAt(i, e, px, a, s), ret, held, dip: () => dipOf(i, e, px, s) };
  };
  // the lows from the buy to the sell; on the sell's own K line only what was seen before the sell: a stop (or a sell
  // at the open) is out at its price, a take profit or max hold may have seen that K line's low first
  const dipOf = (i: number, e: number, px: number, s: ReturnType<typeof simulate>): number => {
    if (typeof s === "string") return 0;                       // bought and sold at the same open
    let low = Math.min(px, s.price);
    const out = s.reason === "stop" || (s.reason === "target" && s.exit > e && s.price === c.open[s.exit]);
    for (let j = o.entry === "close" ? i + 1 : e; j <= s.exit; j++) if (!(out && j === s.exit)) low = Math.min(low, c.low[j]);
    return low / px - 1;
  };
  const verdictAt = (i: number, e: number, px: number, a: number, s: ReturnType<typeof simulate>): { v: WinVerdict; settled: number } => {
    const j0 = o.entry === "close" ? i + 1 : e;
    // when each part of the rule is decided (Infinity: never / not yet)
    let reachJ = Infinity, dropJ = Infinity;
    // the upside: +3.5 ATR within 20 K lines
    for (let j = j0; j <= Math.min(j0 + WIN_SHORT - 1, last); j++) if (c.high[j] >= px + WIN_REACH * a) { reachJ = j; break; }
    // or its own take profit sells it at a profit
    const tpJ = typeof s !== "string" && s.reason === "target" && s.price > px ? s.exit : Infinity;
    // else the drawdown: never below -2 ATR within 20 K lines and never below -5 ATR within 60
    for (let j = j0; j <= Math.min(j0 + WIN_LONG - 1, last); j++) {
      if (c.low[j] < px - WIN_DROP_LONG * a || (j < j0 + WIN_SHORT && c.low[j] < px - WIN_DROP_SHORT * a)) { dropJ = j; break; }
    }
    const safeJ = dropJ === Infinity && j0 + WIN_LONG - 1 <= last ? j0 + WIN_LONG - 1 : Infinity;
    // a win is settled by the first of its ways to win
    const won = Math.min(reachJ, tpJ, safeJ);
    if (won !== Infinity) return { v: reachJ !== Infinity ? "reach" : tpJ !== Infinity ? "tp" : "safe", settled: won };
    if (dropJ === Infinity || j0 + WIN_SHORT - 1 > last) return { v: "open", settled: Infinity };
    // dropped, and +3.5 ATR did not come within its 20 K lines: lost - settled once its lot can no longer be sold at a
    // profit by its take profit (it was sold, or there is no take profit)
    const sold = o.target === null ? 0 : typeof s === "string" ? e : s.reason === "open" ? Infinity : s.exit;
    return { v: "lost", settled: Math.max(dropJ, j0 + WIN_SHORT - 1, sold) };
  };
  return judge;
}

/** keep: only rows it accepts (e.g. the Avg return goal's picked years); default: every row lo..hi */
export function condWins(c: Bars, o: StrategyOptions, at: Record<CondKey, boolean>[], lo: number, hi: number, keep?: (i: number) => boolean): Record<CondKey, CondWins> {
  const out = Object.fromEntries(COND_KEYS.map((k) => [k, { won: 0, lost: 0, open: 0, reach: 0, tp: 0, safe: 0, avg: null, n: 0, held: 0, dip: null, dipMax: null, atLoss: 0, dipP25: null, dipP75: null }])) as Record<CondKey, CondWins>;
  const dips = Object.fromEntries(COND_KEYS.map((k) => [k, [] as number[]])) as Record<CondKey, number[]>;
  const sum = Object.fromEntries(COND_KEYS.map((k) => [k, 0])) as Record<CondKey, number>;
  const judge = lineJudge(c, o);
  for (let i = lo; i <= hi; i++) {
    if (!c.usable[i] || !COND_KEYS.some((k) => at[i][k]) || (keep && !keep(i))) continue;
    const r = judge(i);
    if (!r) continue;
    const dip = r.dip();
    for (const k of COND_KEYS) {
      if (!at[i][k]) continue;
      const w = out[k];
      w[r.v]++;
      if (r.v === "reach" || r.v === "tp" || r.v === "safe") w.won++;
      w.n++; sum[k] += r.ret; if (r.held) w.held++;
      w.dip = (w.dip ?? 0) + dip; w.dipMax = Math.min(w.dipMax ?? 0, dip); dips[k].push(dip);
      if (!r.held && r.ret < 0) w.atLoss++;
    }
  }
  for (const k of COND_KEYS) {
    const w = out[k], xs = dips[k].sort((a, b) => a - b);
    w.avg = w.n ? sum[k] / w.n : null;
    if (w.dip !== null) w.dip /= w.n;
    if (xs.length) { w.dipP25 = quantile(xs, 0.25); w.dipP75 = quantile(xs, 0.75); }
  }
  return out;
}

/** Sizing by win rate: the buy's share of the amount, the card that set it, that card's win rate and its rank among
 *  the checked cards (0 = best) as known at the buy (null rate: too few settled K lines yet). */
export interface Stake { frac: number; card: CondKey; rate: number | null; rank: number; of: number; judged: number }

/** settled K lines a card needs before its win rate ranks it (fewer: ranked last) */
export const STAKE_MIN = 5;
export const STAKE_FRACS = [1.5, 1, 0.5, 0.25];
/** the largest share a buy can get (the Benchmark keeps its budget with every buy at this) */
export const STAKE_MAX = STAKE_FRACS[0];

/** The stake of a buy on row i fired by `fired`: each checked card's win rate (the win rule of condWins) over the
 *  whole loaded history, counting only K lines whose verdict was settled by row i's close - what was known when
 *  buying (no look-ahead). The cards are ranked by it (ties share the better rank; a card with fewer than STAKE_MIN
 *  settled K lines ranks last) and the ranks spread over 1.5 / 1 / 0.5 / 0.25 times the amount (best 1.5, worst 0.25;
 *  one card: 1).
 *  A buy takes the best share of the cards that fired it. */
export function winSizer(c: Bars, o: StrategyOptions, at: Record<CondKey, boolean>[], chosen: CondKey[]): (i: number, fired: CondKey[]) => Stake | null {
  if (!chosen.length) return () => null;
  const judge = lineJudge(c, o), n = c.time.length;
  // per card: settle K line of each judged K line (ascending) and the running count of wins
  const ev: Record<string, { at: number; won: number }[]> = Object.fromEntries(chosen.map((k) => [k, []]));
  for (let i = 0; i < n; i++) {
    if (!c.usable[i] || !chosen.some((k) => at[i][k])) continue;
    const r = judge(i);
    if (!r || r.v === "open" || !Number.isFinite(r.settled)) continue;
    const won = r.v === "lost" ? 0 : 1;
    for (const k of chosen) if (at[i][k]) ev[k].push({ at: r.settled, won });
  }
  const cum: Record<string, { at: number[]; won: number[] }> = {};
  for (const k of chosen) {
    const xs = ev[k].sort((a, b) => a.at - b.at);
    let w = 0;
    cum[k] = { at: xs.map((x) => x.at), won: xs.map((x) => (w += x.won)) };
  }
  const known = (k: CondKey, i: number) => {          // settled by row i's close: count and wins
    const a = cum[k].at;
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= i) lo = m + 1; else hi = m; }
    return { judged: lo, rate: lo >= STAKE_MIN ? cum[k].won[lo - 1] / lo : null };
  };
  const N = chosen.length;
  return (i, fired) => {
    const kn = Object.fromEntries(chosen.map((k) => [k, known(k, i)])) as Record<CondKey, { judged: number; rate: number | null }>;
    const rankOf = (k: CondKey) => {
      const r = kn[k].rate;
      return r === null ? N - 1 : chosen.filter((x) => kn[x].rate !== null && kn[x].rate! > r).length;
    };
    const fracOf = (rank: number) => (N === 1 ? 1 : STAKE_FRACS[Math.round((rank * 3) / (N - 1))]);
    let best: Stake | null = null;
    for (const k of fired) {
      const rank = rankOf(k), st: Stake = { frac: fracOf(rank), card: k, rate: kn[k].rate, rank, of: N, judged: kn[k].judged };
      if (!best || st.frac > best.frac || (st.frac === best.frac && (st.rate ?? -1) > (best.rate ?? -1))) best = st;
    }
    return best;
  };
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
    else if (bought && t.kept) { shares += t.kept; cost += (t.kept_basis ?? t.entry_price) * t.kept; }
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
      ...lot, exit: s.exit, exit_price: s.exit_price, reason: s.reason, target: s.target, stop: s.stop, hold: s.hold, sell_signal: s.signal,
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
  const c = p.chart, n = c.time.length, rules = rulesOf(o);
  const chosen = COND_KEYS.filter((k) => (rules ? rules.some((r) => r.cards.includes(k)) : o.conds[k]));
  const at: Record<CondKey, boolean>[] = Array.from({ length: n }, (_, i) => condsAt(p, o, i));
  const heldIn = (k: CondKey, i: number, w: number) => { for (let j = Math.max(0, i - w + 1); j <= i; j++) if (at[j][k]) return true; return false; };
  // combination rules: a card's window is the longest of its multi-card rules
  const within = (k: CondKey, i: number) => heldIn(k, i, rules ? ruleWindow(rules, k) : Math.max(1, o.window));
  const fires = (i: number): CondKey[] => {
    if (!chosen.length || !c.usable[i]) return [];
    if (rules) return rulesFire(rules, (k) => at[i][k], (k, w) => heldIn(k, i, w));
    const now = chosen.filter((k) => at[i][k]);
    if (o.combine === "any") return now;
    return now.length && chosen.every((k) => within(k, i)) ? chosen : [];
  };
  return { chosen, at, within, fires };
}

/** The buys of signals on rows lo..hi of chart `c` and their sells (up to c's last K line; pass a cut chart to end
 *  the simulation earlier). */
export interface Book {
  trades: StrategyTrade[]; signals: number; skipped: number; pending: StrategyResult["pending"];
  /** stronger reading: signals not bought because they were not stronger than the last buy, and their K lines */
  weaker: number; weakRows: number[];
}

export function bookTrades(c: Bars, o: StrategyOptions, fires: Signals["fires"], lo: number, hi: number,
  stakeOf?: (i: number, fired: CondKey[]) => Stake | null, gate?: StrongerGate): Book {
  const last = c.time.length - 1, series = { chart: c, horizon: o.hold ?? Infinity };
  // every K line where the rules fire is a buy (sized by the options), each with its own sell - overlapping positions allowed
  const trades: StrategyTrade[] = [];
  let pending: StrategyResult["pending"] = null, signals = 0, skipped = 0, weaker = 0;
  const weakRows: number[] = [];
  // lots held at a buy on K line e: bought earlier and not sold before it. A lot sold on the buy's own K line frees
  // its place for a buy at that close (the sell came first) but not for one at that open.
  const heldAt = (e: number) => trades.filter((t) => t.reason === "open" || (o.entry === "close" ? t.exit > e : t.exit >= e)).length;
  // sell all: the lots held together and the first of their sell levels to be hit; when it is, every one of them is
  // sold at that K line and price (a buy at that K line's open joins before the sell, one at its close comes after)
  const sellAll = o.sellOrder === "all";
  const fifo = o.sellOrder === "fifo" || o.sellOrder === "fifo_cost";
  const matched = (ts: StrategyTrade[]) => (fifo ? fifoSells(ts, c, o) : ts);
  // a max budget that moves with the profit: at K line e, the money tied up, counted as capital_peak counts it (a lot
  // ties up its cost from its buy K line through its sell K line; sell the profit: the kept cost stays tied up after),
  // and the budget then: the start + the profit of the sells before e (a sale counts once its lot is no longer tied
  // up). The sells are the same whatever is bought later (FIFO: the k-th sell sells the k-th lot), so the lots bought
  // so far tell them.
  const cap = o.budget != null && o.budget > 0 ? o.budget : null;
  const moneyAt = (e: number) => {
    let tied = 0, budget = cap!;
    for (const t of matched(trades)) {
      const sold = t.reason !== "open" && t.exit < e;
      if (t.entry <= e && !sold) tied += t.entry_price * t.qty;
      if (sold) { budget += t.pnl; if (t.kept_capital) tied += t.kept_capital; }
    }
    return { tied, budget };
  };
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
  // stronger reading: the last K line (before the one judged) on which a checked condition held
  let active = -1;
  const useGate = !!gate && (o.stronger != null || o.strongerBelow || o.strongerBelow60);
  for (let i = lo; i <= hi; i++) {
    const fired = fires(i), quiet = i - active - 1;
    if (useGate && gate!.active(i)) active = i;
    if (!fired.length) continue;
    signals++;
    const tp = o.target === null ? null : c.close[i] + o.target * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
    const e = o.entry === "next_open" ? i + 1 : i;
    if (sellAll && first && (o.entry === "close" ? first.exit <= e : first.exit < e)) settle();
    if (o.maxLots !== null && (sellAll ? group.length : heldAt(e)) >= o.maxLots) { skipped++; continue; }
    // stronger reading: after a buy (until STRONGER_QUIET quiet K lines in a row), a condition it fires on must read a
    // step past its reading at the last buy - a larger step below the SMA 60 / SMA 200 (strongerScale)
    const need = useGate && trades.length ? strongerNeed(gate!.scale(i), trades[trades.length - 1].signal, quiet, (k, j) => gate!.depth(k, j, i)) : null;
    if (need && !fired.some((k) => gate!.depth(k, i) >= need[k])) { weaker++; weakRows.push(i); continue; }
    const stake = stakeOf?.(i, fired) ?? undefined;
    if (e > last) { pending = { target: tp, stop: sl, ...(stake ? { stake } : {}) }; continue; }
    const px = o.entry === "next_open" ? c.open[e] : c.close[i];
    // a max budget: the budget by then and the money tied up in lots held
    const m = cap === null ? null : moneyAt(e);
    // sized by win rate: that share of the amount (shares: whole shares, at least 1)
    const qty = !stake ? qtyAt(o, px) : o.sizeBy === "dollars" ? qtyAt(o, px) * stake.frac : Math.max(1, Math.round(o.shares * stake.frac));
    // a max budget: skipped if this buy would tie up more than the budget is by then (or nothing is left of it)
    if (m && (!(qty > 0) || m.tied + qty * px > m.budget * (1 + 1e-9))) { skipped++; continue; }
    const s = simulate(series, i, e, px, tp ?? Infinity, sl, o.entry === "close");
    // opened beyond a level: bought and sold at that open (no gain, no loss) - the decision still counts
    const sim = typeof s === "string" ? { exit: e, price: px, reason: (s === "gap_above" ? "target" : "stop") as ExitReason } : s;
    // sell the cost: a take profit sells only the shares that bring back what the lot cost, the rest (the profit) are
    // kept; sell the profit: it sells only the shares worth the gain, the rest (worth the cost) are kept
    const part = (o.sellOrder === "cost" || o.sellOrder === "profit") && sim.reason === "target" && sim.price > px;
    const sold = !part ? qty : o.sellOrder === "cost" ? (px * qty) / sim.price : (qty * (sim.price - px)) / sim.price;
    const keep = o.sellOrder === "cost" ? { kept_basis: px, kept_capital: 0 } : { kept_basis: sim.price, kept_capital: px * qty };
    trades.push({
      signal: i, entry: e, exit: sim.exit, entry_price: px, exit_price: sim.price, target: tp, stop: sl, hold: o.hold, qty,
      reason: sim.reason, net: sim.price / px - 1, pnl: (sim.price - px) * (part && o.sellOrder === "profit" ? qty : sold), r_atr: (sim.price - px) / c.atr[i],
      bars: sim.exit - e + 1, fired, ...(stake ? { stake } : {}), ...(typeof s === "string" ? { gap: s === "gap_above" ? "above" as const : "below" as const } : {}),
      ...(part ? { kept: qty - sold, ...keep } : {}),
    });
    if (sellAll) {
      const ev = eventOf(trades[trades.length - 1], c);
      group.push(trades[trades.length - 1]);
      if (!first || sellsFirst(ev, first)) first = ev;
    }
  }
  if (sellAll) settle();
  if (fifo) trades.splice(0, trades.length, ...matched(trades));
  return { trades, signals, skipped, pending, weaker, weakRows };
}

/** FIFO sells of `trades` (the k-th sell sells the k-th lot bought); FIFO, keep the profit: a sale of the oldest lot at
 *  a gain sells only the shares worth its cost (its take profit, stop or max hold alike); at a loss the whole lot goes. */
function fifoSells(trades: StrategyTrade[], c: Bars, o: StrategyOptions): StrategyTrade[] {
  const out = fifoMatch(trades, c);
  if (o.sellOrder === "fifo_cost") {
    for (const t of out) {
      if (t.reason === "open" || !(t.exit_price > t.entry_price)) continue;
      const sold = (t.entry_price * t.qty) / t.exit_price;
      Object.assign(t, { kept: t.qty - sold, kept_basis: t.entry_price, kept_capital: 0, pnl: (t.exit_price - t.entry_price) * sold });
    }
  }
  return out;
}

/** Money at row hi (the range's end) of the trades of rows lo..hi on chart `c`. */
export function moneyOf(c: Bars, o: StrategyOptions, trades: StrategyTrade[], lo: number, hi: number): StrategyResult["money"] {
  const n = c.time.length, last = n - 1;
  // lots held at each K line tie up their cost (a lot is held from its buy K line through its sell K line)
  const capDelta = new Float64Array(n + 1);
  for (const t of trades) {
    const k = t.entry_price * t.qty; capDelta[t.entry] += k; capDelta[(t.reason === "open" ? last : t.exit) + 1] -= k;
    if (t.kept_capital) { capDelta[t.exit + 1] += t.kept_capital; capDelta[last + 1] -= t.kept_capital; }     // sell the profit: the cost stays in
  }
  let cap = 0, capPeak = 0, capSum = 0;
  for (let i = lo; i <= hi; i++) { cap += capDelta[i]; capPeak = Math.max(capPeak, cap); capSum += cap; }     // (no lot is bought before lo)
  // the most shares held at once: a position is largest right after a buy
  let sharesPeak = { shares: 0, cost: 0 }, sharesPeakAt = -1;
  for (const t of trades) {
    if (t.entry > hi) continue;
    const x = positionAt(trades, o.entry, t.entry, "buy");
    if (x.shares > sharesPeak.shares + 1e-9) { sharesPeak = x; sharesPeakAt = t.entry; }
  }
  // held: lots not sold by the range's end, and the shares kept by lots whose take profit sold part of them
  const heldEnd = trades.flatMap((t): StrategyTrade[] => (t.entry > hi ? []
    : t.reason === "open" || t.exit > hi ? [t]
      : t.kept ? [{ ...t, qty: t.kept, entry_price: t.kept_basis ?? t.entry_price, kept_at: t.exit, target: null, stop: null }] : []));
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
  const { trades, signals, skipped, pending, weaker, weakRows } = bookTrades(c, o, fires, lo, hi, o.sizeByWin ? winSizer(c, o, at, chosen) : undefined, strongerGate(p, o, { chosen, at }));
  const wins = condWins(c, o, at, lo, hi);
  const rsiLowOf = (keep: (i: number) => boolean) => {
    let low: StrategyResult["rsiLow"] = null;
    for (let i = lo; i <= hi; i++) if (c.usable[i] && keep(i) && (!low || p.rsi[i] < low.value)) low = { value: p.rsi[i], date: c.date[i] };
    return low;
  };
  const rsiLow = rsiLowOf(() => true);
  const byPhase = !o.phases ? null : Object.fromEntries(PHASES.map((ph, q) => {
    const keep = (i: number) => c.phase[i] === q;
    let k = 0; for (let i = lo; i <= hi; i++) if (keep(i)) k++;
    return [ph, { k, buys: trades.filter((t) => keep(t.signal)).length, wins: condWins(c, o, at, lo, hi, keep), rsiLow: rsiLowOf(keep),
      counts: Object.fromEntries(COND_KEYS.map((z) => [z, at.filter((a, i) => i >= lo && i <= hi && keep(i) && c.usable[i] && a[z]).length])) }];
  })) as StrategyResult["byPhase"];
  const so = { ...o, mode: "every" as const, sellAll: o.sellOrder === "all" };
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
  // its last K line) vs holding what one buy gets at the close before the range (as the chart's range change)
  const equity = { time: [] as number[], strategy: [] as number[], hold: [] as number[] };
  const byExit = new Map<number, number>();
  for (const t of trades) if (t.reason !== "open") byExit.set(Math.min(t.exit, hi), (byExit.get(Math.min(t.exit, hi)) ?? 0) + t.pnl);
  let cum = 0;
  // buy & hold, as the chart's range change: bought at the close before the range (the first K line's if none loaded)
  const base = c.close[Math.max(0, lo - 1)], holdQ = q(base);
  for (let i = lo; i <= hi; i++) {
    cum += byExit.get(i) ?? 0;
    equity.time.push(c.time[i]); equity.strategy.push(cum); equity.hold.push((c.close[i] - base) * holdQ);
  }

  // latest completed K line: which conditions hold, which are close
  const a = c.atr[last], ol = optsAt(o, c, last), px = ol.bbPrice === "low" ? c.low[last] : c.close[last];
  const condNow: CondNow[] = chosen.map((k) => {
    const near = k === "bb" ? px - p.lower[ol.bbK][last] <= 0.5 * a : k === "rsi" ? p.rsi[last] <= ol.rsiLevel + 5
      : k === "vix" ? p.vixChg[ol.vixDays][last] >= 0.6 * ol.vixRise
      : k === "conv" ? (() => { const q = convReadRow(p, ol, last); return !convState(p, ol).fires[last] && q.recent && convScore(ol, q) >= ol.convMin - 15; })() : false;
    return { key: k, met: at[last][k], recent: within(k, last), near, now: condValue(p, o, k, last) };
  });
  // stronger reading: a signal on it that was not stronger than the last buy is no buy
  const firedNow = fires(last).length > 0, weakNow = weakRows.includes(last);
  const rules = rulesOf(o);
  const scoreOf = (qs: CondNow[]) => qs.reduce((s, q) => s + (q.met || q.recent ? 1 : q.near ? 0.5 : 0), 0);
  // combination rules: closer when a one-card rule's card is near, or a multi-card rule is at most one card short
  const closer = rules ? rules.some((r) => {
    const qs = condNow.filter((q) => r.cards.includes(q.key));
    return r.cards.length === 1 ? qs.some((q) => q.near) : scoreOf(qs) >= r.cards.length - 1;
  }) : o.combine === "any" ? condNow.some((q) => q.near) : chosen.length > 0 && scoreOf(condNow) >= chosen.length - 1;
  const latest: StrategyResult["latest"] = {
    state: weakNow ? "weaker" : firedNow ? "qualified" : closer ? "closer" : "far", date: c.date[last], conds: condNow,
    target: o.target === null ? null : c.close[last] + o.target * a, stop: o.stop === null ? null : c.close[last] - o.stop * a,
  };

  const closed = trades.filter((t) => t.reason !== "open"), open = trades.filter((t) => t.reason === "open");
  const decisions: StrategyResult["decisions"] = {
    open, closed: closed.length, wins: closed.filter((t) => t.net > 0).length, sales: so.sellAll ? salesOf(closed) : null,
    hold: c.close[hi] / base - 1,
    pnl: closed.reduce((s, t) => s + t.pnl, 0), pnl_open: open.reduce((s, t) => s + t.pnl, 0), pnl_hold: (c.close[hi] - base) * holdQ,
  };

  const money = moneyOf(c, o, trades, lo, hi);

  const range = { start: c.date[lo], end: c.date[hi], k: hi - lo + 1, clipped: !!span && span.from < c.time[0], whole: !span };
  return { options: o, chosen, signals, skipped, weaker, buys: signals - skipped - weaker, trades, pending, all, halves, years, equity, decisions, money, range, verdict: verdictOf(all, halves, o, chosen.length, signals - skipped - weaker), latest, counts, rsiLow, wins, byPhase };
}

function verdictOf(all: BtStats | null, halves: [BtStats | null, BtStats | null], o: StrategyOptions, nChosen: number,
  signals: number): StrategyResult["verdict"] {
  if (!all || !all.trades) {
    const hint = signals ? "the only signal is on the latest K line (its trade starts at the next open)"
      : rulesOf(o) ? "none of the combination rules fired. Try a longer range, or go back to the checked cards"
      : o.combine === "all" && nChosen > 1
        ? `the chosen conditions never held together${o.window > 1 ? ` within ${o.window} K lines` : ""}. Uncheck some conditions, allow them within the last 3-10 K lines, or turn off "All checked conditions must be met"`
        : "the chosen condition never held. Try a looser level or a longer range";
    return { ok: false, label: "No trades", text: `In this date range ${hint}.` };
  }
  const won = all.sales ? `${all.sales.wins} of ${all.sales.n} sales made money` : `${Math.round(all.win_rate * 100)}% won`;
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
