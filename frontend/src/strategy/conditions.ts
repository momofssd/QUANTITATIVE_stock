/**
 * The entry conditions of the strategy backtest, one entry per condition: its group, card text, parameters (shown on
 * its card and searched by the optimal simulation) and its test. Each test reads K line i and earlier only (known
 * at i's close, no look-ahead).
 *
 * Fixed definitions (the parameters are the user's):
 *   MA compression    spread = highest - lowest of the chosen SMAs; compression = spread <= threshold x ATR (14)
 *   duration          compression on each of the last N K lines (the MA compression card's SMAs and threshold)
 *   reduction         the spread is at least r% narrower than 10 K lines earlier (the card's SMAs)
 *   SMA slope         SMA 20 now vs 5 K lines earlier, per K line, in ATR: > +0.05 rising, < -0.05 falling, else flat
 *   price decline     the close is at least x% below the highest close of the last 20 K lines
 *   ADX               ADX (14) at or below the level (a weak trend)
 *   MACD              12, 26, 9. Crossover: the MACD line crossed above the signal line within the last N K lines;
 *                     histogram recovery: the histogram rose on each of the last N K lines, from below zero;
 *                     divergence: see indicators.divergenceClasses (the chosen strength or stronger)
 *   volume            vs the average of the previous 20 K lines; OBV slope = OBV change over 10 K lines / (10 x
 *                     that average): > +0.1 rising, < -0.1 falling, else flat
 *   ATR 5 / ATR 20    Wilder ATRs; ATR percentile = ATR 14 / close ranked among the previous 252 K lines
 *   candles           of the K line's range (high - low): lower wick = below the body, body, close position
 *                     (close - low); hammer: lower wick >= 2 x body and >= half the range, upper wick <= a quarter;
 *                     doji: body <= 10% of the range; bullish engulfing: a red K line, then a green one whose body
 *                     covers it; consecutive red: the last N K lines (this one included) closed below their open
 */
import type { DivStrength } from "./indicators";
import type { Prepared, StrategyOptions } from "./custom";

export type CondKey =
  | "bb" | "rsi" | "div" | "vix"
  | "sma" | "maDur" | "maRed"
  | "slope" | "decline" | "adx"
  | "macdX" | "macdH" | "macdD"
  | "volSpike" | "volLow" | "obv"
  | "atrRatio" | "atrPct"
  | "wick" | "body" | "closePos" | "pattern" | "reds";

export type SmaSet = "3-5-10" | "5-10-20" | "5-10-20-30";
export const SMA_SETS: Record<SmaSet, number[]> = { "3-5-10": [3, 5, 10], "5-10-20": [5, 10, 20], "5-10-20-30": [5, 10, 20, 30] };
export type Dir = "up" | "down" | "flat";
export type VixDays = 1 | 3 | 5;

/** A parameter's choices: [value, button label, tooltip]. */
export type Choice = [string | number, string, string?];
export interface Param { key: keyof StrategyOptions; label: string; choices: Choice[] }

export interface CondMeta {
  group: string;
  label: string;
  /** in trade lists */
  short: string;
  desc: string;
  /** its own parameters (on its card) */
  params: Param[];
  /** other cards' parameters it reads (kept consistent with them in the optimal simulation) */
  uses?: (keyof StrategyOptions)[];
  /** data it needs beyond the K lines */
  needs?: "vix" | "volume";
  test: (p: Prepared, o: StrategyOptions, i: number) => boolean;
  /** its value at K line i, in words */
  value: (p: Prepared, o: StrategyOptions, i: number) => string;
  /** the condition at the options' levels: "RSI ≤ 25" */
  level: (o: StrategyOptions) => string;
  /** close to holding (the latest K line's state) */
  near?: (p: Prepared, o: StrategyOptions, i: number) => boolean;
}

const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const sgn = (v: number, d = 1) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}` : "—");
const range = (p: Prepared, i: number) => p.chart.high[i] - p.chart.low[i];
const body = (p: Prepared, i: number) => Math.abs(p.chart.close[i] - p.chart.open[i]);
const lowWick = (p: Prepared, i: number) => Math.min(p.chart.open[i], p.chart.close[i]) - p.chart.low[i];
const upWick = (p: Prepared, i: number) => p.chart.high[i] - Math.max(p.chart.open[i], p.chart.close[i]);
const ratio = (x: number, r: number) => (r > 0 ? x / r : NaN);
const red = (p: Prepared, i: number) => p.chart.close[i] < p.chart.open[i];
const dirOf = (v: number, eps: number): Dir | null => (!Number.isFinite(v) ? null : v > eps ? "up" : v < -eps ? "down" : "flat");
const DIR: Choice[] = [["up", "Positive", "rising"], ["down", "Negative", "falling"], ["flat", "Flat"]];
const DIR_TEXT: Record<Dir, string> = { up: "positive", down: "negative", flat: "flat" };
const STRENGTH: Record<StrategyOptions["macdDivMin"], DivStrength> = { weak: 1, moderate: 2, strong: 3 };
const PATTERN_TEXT: Record<StrategyOptions["pattern"], string> = { hammer: "Hammer", doji: "Doji", engulfing: "Bullish engulfing" };
const plural = (n: number, w = "K line") => `${n} ${w}${n === 1 ? "" : "s"}`;

/** MA compression: the spread of the chosen SMAs in ATR at K line i. */
export const spreadAtr = (p: Prepared, s: SmaSet, i: number) => p.smaSpread[s][i] / p.chart.atr[i];
const compressed = (p: Prepared, o: StrategyOptions, i: number) => spreadAtr(p, o.smaSet, i) <= o.smaGap;

function isPattern(p: Prepared, o: StrategyOptions, i: number): boolean {
  const r = range(p, i);
  if (!(r > 0)) return false;
  if (o.pattern === "doji") return body(p, i) <= 0.1 * r;
  if (o.pattern === "hammer") return lowWick(p, i) >= 2 * body(p, i) && lowWick(p, i) >= 0.5 * r && upWick(p, i) <= 0.25 * r;
  const c = p.chart;
  return i > 0 && red(p, i - 1) && c.close[i] > c.open[i] && c.open[i] <= c.close[i - 1] && c.close[i] >= c.open[i - 1];
}

function lastRun(i: number, ok: (j: number) => boolean): number {
  let n = 0;
  for (let j = i; j >= 0 && ok(j); j--) n++;
  return n;
}

export const COND: Record<CondKey, CondMeta> = {
  // ---- price / momentum (the original four)
  bb: {
    group: "Price & momentum", label: "Breaks the lower Bollinger band", short: "BB",
    desc: "the K line breaks below the lower Bollinger band (20, 2)",
    params: [{ key: "bbPrice", label: "Price that breaks the band", choices: [["low", "Low", "the K line's low goes below the band"], ["close", "Close", "the K line closes below the band"]] }],
    test: (p, o, i) => (o.bbPrice === "low" ? p.chart.low[i] : p.chart.close[i]) < p.lower[i],
    value: (p, o, i) => {
      const d = ((o.bbPrice === "low" ? p.chart.low[i] : p.chart.close[i]) - p.lower[i]) / p.chart.atr[i];
      return `${o.bbPrice} ${Math.abs(d).toFixed(2)} ATR ${d >= 0 ? "above" : "below"} the band`;
    },
    level: (o) => `BB (${o.bbPrice})`,
    near: (p, o, i) => (o.bbPrice === "low" ? p.chart.low[i] : p.chart.close[i]) - p.lower[i] <= 0.5 * p.chart.atr[i],
  },
  rsi: {
    group: "Price & momentum", label: "RSI reaches the level", short: "RSI", desc: "RSI (14) at or below the level",
    params: [{ key: "rsiLevel", label: "RSI level", choices: [[15, "≤ 15"], [20, "≤ 20"], [25, "≤ 25"], [30, "≤ 30"]] }],
    test: (p, o, i) => p.rsi[i] <= o.rsiLevel,
    value: (p, o, i) => `${f(p.rsi[i], 1)} (level ${o.rsiLevel})`,
    level: (o) => `RSI ≤ ${o.rsiLevel}`,
    near: (p, o, i) => p.rsi[i] <= o.rsiLevel + 5,
  },
  div: {
    group: "Price & momentum", label: "Bullish RSI divergence", short: "Div",
    desc: "two successive swing lows 5–60 K lines apart: price lower low, RSI higher low (confirmed 3 K lines after the low)",
    params: [],
    test: (p, _o, i) => p.divRows.has(i),
    value: (p, _o, i) => {
      for (let j = i; j >= 0; j--) if (p.divRows.has(j)) return j === i ? "confirmed on this K line" : `last one ${i - j} K lines earlier`;
      return "none in this history";
    },
    level: () => "RSI divergence",
  },
  vix: {
    group: "Price & momentum", label: "VIX jumps", short: "VIX", needs: "vix",
    desc: "the VIX at the K line's close is at least the margin above its value 1, 3 or 5 K lines earlier (intraday: VIX of the same interval)",
    params: [
      { key: "vixRise", label: "VIX increase at least", choices: [[10, "+10%"], [15, "+15%"], [20, "+20%"], [30, "+30%"]] },
      { key: "vixDays", label: "Over K lines", choices: [[1, "1 K line", "vs the previous K line's VIX"], [3, "3"], [5, "5"]] },
    ],
    test: (p, o, i) => p.vixChg[o.vixDays][i] >= o.vixRise,
    value: (p, o, i) => {
      const v = p.vix[i], ch = p.vixChg[o.vixDays][i];
      if (!Number.isFinite(v)) return "no VIX data";
      return `${v.toFixed(2)}, ${Number.isFinite(ch) ? `${sgn(ch)}%` : "—"} over ${plural(o.vixDays, "K line")} (≥ ${o.vixRise}%)`;
    },
    level: (o) => `VIX +${o.vixRise}% / ${o.vixDays} K`,
    near: (p, o, i) => p.vixChg[o.vixDays][i] >= 0.6 * o.vixRise,
  },

  // ---- MA compression
  sma: {
    group: "MA compression", label: "MA compression", short: "MA",
    desc: "the chosen short-term SMAs bunched together: highest minus lowest within the threshold x ATR",
    params: [
      { key: "smaSet", label: "Short-term SMAs", choices: [["3-5-10", "3/5/10"], ["5-10-20", "5/10/20"], ["5-10-20-30", "5/10/20/30"]] },
      { key: "smaGap", label: "Compression threshold", choices: [[0.25, "≤ 0.25 ATR"], [0.5, "≤ 0.5"], [0.75, "≤ 0.75"], [1, "≤ 1"]] },
    ],
    test: compressed,
    value: (p, o, i) => `spread ${f(spreadAtr(p, o.smaSet, i))} ATR (≤ ${o.smaGap})`,
    level: (o) => `SMA ${o.smaSet.replace(/-/g, "/")} ≤ ${o.smaGap} ATR`,
    near: (p, o, i) => spreadAtr(p, o.smaSet, i) <= 2 * o.smaGap,
  },
  maDur: {
    group: "MA compression", label: "Compression duration", short: "MA dur", uses: ["smaSet", "smaGap"],
    desc: "the MA compression (the SMAs and threshold of the MA compression card) held on each of the last N K lines",
    params: [{ key: "maDurN", label: "Compressed for", choices: [[3, "3 K"], [5, "5"], [10, "10"], [15, "15"]] }],
    test: (p, o, i) => { if (i < o.maDurN - 1) return false; for (let j = i - o.maDurN + 1; j <= i; j++) if (!compressed(p, o, j)) return false; return true; },
    value: (p, o, i) => `compressed for the last ${plural(lastRun(i, (j) => compressed(p, o, j)))} (need ${o.maDurN})`,
    level: (o) => `SMA ${o.smaSet.replace(/-/g, "/")} ≤ ${o.smaGap} ATR for ${o.maDurN} K`,
    near: (p, o, i) => lastRun(i, (j) => compressed(p, o, j)) >= o.maDurN / 2,
  },
  maRed: {
    group: "MA compression", label: "Compression reduction", short: "MA red", uses: ["smaSet"],
    desc: "the spread of the MA compression card's SMAs is at least r% narrower than 10 K lines earlier",
    params: [{ key: "maRedPct", label: "Narrower by at least", choices: [[20, "20%"], [30, "30%"], [50, "50%"]] }],
    test: (p, o, i) => i >= 10 && p.smaSpread[o.smaSet][i] <= (1 - o.maRedPct / 100) * p.smaSpread[o.smaSet][i - 10],
    value: (p, o, i) => {
      if (i < 10) return "—";
      const r = 1 - p.smaSpread[o.smaSet][i] / p.smaSpread[o.smaSet][i - 10];
      return `${sgn(-r * 100, 0)}% vs 10 K lines earlier (need −${o.maRedPct}%)`;
    },
    level: (o) => `SMA ${o.smaSet.replace(/-/g, "/")} spread −${o.maRedPct}% / 10 K`,
  },

  // ---- trend
  slope: {
    group: "Trend", label: "SMA slope", short: "Slope",
    desc: "SMA 20 now vs 5 K lines earlier, per K line: above +0.05 ATR positive, below −0.05 ATR negative, otherwise flat",
    params: [{ key: "slopeDir", label: "SMA 20 slope", choices: DIR }],
    test: (p, o, i) => dirOf(p.slope20[i], 0.05) === o.slopeDir,
    value: (p, _o, i) => `${sgn(p.slope20[i], 3)} ATR per K line (${DIR_TEXT[dirOf(p.slope20[i], 0.05) ?? "flat"]})`,
    level: (o) => `SMA slope ${DIR_TEXT[o.slopeDir]}`,
  },
  decline: {
    group: "Trend", label: "Price decline", short: "Decline",
    desc: "the close is at least the chosen % below the highest close of the last 20 K lines",
    params: [{ key: "declinePct", label: "Down at least", choices: [[2, "−2%"], [3, "−3%"], [5, "−5%"], [10, "−10%"]] }],
    test: (p, o, i) => p.chart.close[i] <= (1 - o.declinePct / 100) * p.high20[i],
    value: (p, o, i) => `${sgn((p.chart.close[i] / p.high20[i] - 1) * 100)}% from the 20 K line high (need −${o.declinePct}%)`,
    level: (o) => `Down ${o.declinePct}% from 20 K high`,
    near: (p, o, i) => p.chart.close[i] <= (1 - o.declinePct / 200) * p.high20[i],
  },
  adx: {
    group: "Trend", label: "ADX (weak trend)", short: "ADX", desc: "ADX (14) at or below the level: no strong trend",
    params: [{ key: "adxMax", label: "ADX at most", choices: [[15, "≤ 15"], [20, "≤ 20"], [25, "≤ 25"]] }],
    test: (p, o, i) => p.adx[i] <= o.adxMax,
    value: (p, o, i) => `${f(p.adx[i], 1)} (≤ ${o.adxMax})`,
    level: (o) => `ADX ≤ ${o.adxMax}`,
    near: (p, o, i) => p.adx[i] <= o.adxMax + 5,
  },

  // ---- MACD
  macdX: {
    group: "MACD", label: "MACD bullish crossover", short: "MACD X",
    desc: "the MACD line (12, 26) crossed above its signal line (9) within the last N K lines",
    params: [{ key: "macdXWithin", label: "Within", choices: [[1, "1 K", "on this K line"], [3, "3"], [5, "5"]] }],
    test: (p, o, i) => {
      for (let j = i; j > i - o.macdXWithin && j > 0; j--) if (p.macdHist[j] > 0 && p.macdHist[j - 1] <= 0) return true;
      return false;
    },
    value: (p, _o, i) => {
      for (let j = i; j > 0 && j > i - 60; j--) if (p.macdHist[j] > 0 && p.macdHist[j - 1] <= 0) return j === i ? "crossed up on this K line" : `crossed up ${plural(i - j)} ago`;
      return p.macdHist[i] > 0 ? "above the signal line" : "below the signal line";
    },
    level: (o) => `MACD cross ≤ ${o.macdXWithin} K`,
  },
  macdH: {
    group: "MACD", label: "MACD histogram recovery", short: "MACD hist",
    desc: "the MACD histogram rose on each of the last N K lines, starting from below zero",
    params: [{ key: "macdHN", label: "Rising K lines", choices: [[2, "2"], [3, "3"], [5, "5"]] }],
    test: (p, o, i) => {
      const n = o.macdHN;
      if (i < n || !(p.macdHist[i - n] < 0)) return false;
      for (let j = i - n + 1; j <= i; j++) if (!(p.macdHist[j] > p.macdHist[j - 1])) return false;
      return true;
    },
    value: (p, o, i) => `${f(p.macdHist[i], 3)}, rising ${plural(lastRun(i, (j) => j > 0 && p.macdHist[j] > p.macdHist[j - 1]))} (need ${o.macdHN} from below 0)`,
    level: (o) => `MACD hist up ${o.macdHN} K`,
    near: (p, o, i) => lastRun(i, (j) => j > 0 && p.macdHist[j] > p.macdHist[j - 1]) >= o.macdHN - 1,
  },
  macdD: {
    group: "MACD", label: "MACD bullish divergence", short: "MACD div",
    desc: "swing lows 5–60 K lines apart - strong: price lower low, MACD higher low; moderate: price about the same low, MACD higher; weak: price lower low, MACD about the same (this strength or stronger)",
    params: [{ key: "macdDivMin", label: "At least", choices: [["weak", "Weak"], ["moderate", "Moderate"], ["strong", "Strong"]] }],
    test: (p, o, i) => (p.macdDiv.get(i) ?? 0) >= STRENGTH[o.macdDivMin],
    value: (p, _o, i) => {
      for (let j = i; j >= 0 && j > i - 250; j--) {
        const s = p.macdDiv.get(j);
        if (s) return `${["", "weak", "moderate", "strong"][s]} ${j === i ? "on this K line" : `${plural(i - j)} ago`}`;
      }
      return "none recently";
    },
    level: (o) => `MACD div ${o.macdDivMin}+`,
  },

  // ---- volume
  volSpike: {
    group: "Volume", label: "Volume spike", short: "Vol spike", needs: "volume",
    desc: "volume at least the multiple of the previous 20 K lines' average",
    params: [{ key: "volSpikeX", label: "At least", choices: [[1.2, "1.2×"], [1.5, "1.5×"], [2, "2×"], [3, "3×"]] }],
    test: (p, o, i) => p.volume[i] >= o.volSpikeX * p.volAvg[i],
    value: (p, o, i) => `${f(p.volume[i] / p.volAvg[i])}× average (≥ ${o.volSpikeX}×)`,
    level: (o) => `Volume ≥ ${o.volSpikeX}×`,
    near: (p, o, i) => p.volume[i] >= 0.75 * o.volSpikeX * p.volAvg[i],
  },
  volLow: {
    group: "Volume", label: "Volume compression", short: "Vol low", needs: "volume",
    desc: "volume at most the multiple of the previous 20 K lines' average (quiet trading)",
    params: [{ key: "volLowX", label: "At most", choices: [[0.5, "≤ 0.5×"], [0.7, "≤ 0.7×"], [0.8, "≤ 0.8×"]] }],
    test: (p, o, i) => p.volume[i] <= o.volLowX * p.volAvg[i],
    value: (p, o, i) => `${f(p.volume[i] / p.volAvg[i])}× average (≤ ${o.volLowX}×)`,
    level: (o) => `Volume ≤ ${o.volLowX}×`,
  },
  obv: {
    group: "Volume", label: "OBV slope", short: "OBV", needs: "volume",
    desc: "on-balance volume over the last 10 K lines, per K line vs the average volume: above +0.1 positive, below −0.1 negative, otherwise flat",
    params: [{ key: "obvDir", label: "OBV slope", choices: DIR }],
    test: (p, o, i) => dirOf(p.obvSlope[i], 0.1) === o.obvDir,
    value: (p, _o, i) => `${sgn(p.obvSlope[i], 2)} (${DIR_TEXT[dirOf(p.obvSlope[i], 0.1) ?? "flat"]})`,
    level: (o) => `OBV ${DIR_TEXT[o.obvDir]}`,
  },

  // ---- volatility
  atrRatio: {
    group: "Volatility", label: "ATR 5 / ATR 20", short: "ATR 5/20",
    desc: "the last 5 K lines' range (ATR 5) at most the ratio of the last 20's (ATR 20): volatility contracting",
    params: [{ key: "atrRatioMax", label: "At most", choices: [[0.5, "≤ 0.5"], [0.7, "≤ 0.7"], [0.9, "≤ 0.9"]] }],
    test: (p, o, i) => p.atr5[i] / p.atr20[i] <= o.atrRatioMax,
    value: (p, o, i) => `${f(p.atr5[i] / p.atr20[i])} (≤ ${o.atrRatioMax})`,
    level: (o) => `ATR 5/20 ≤ ${o.atrRatioMax}`,
    near: (p, o, i) => p.atr5[i] / p.atr20[i] <= o.atrRatioMax + 0.1,
  },
  atrPct: {
    group: "Volatility", label: "ATR historical percentile", short: "ATR pct",
    desc: "ATR (14) as a share of the close is lower than at least (100 − x)% of the previous 252 K lines",
    params: [{ key: "atrPctMax", label: "Percentile at most", choices: [[10, "≤ 10%"], [20, "≤ 20%"], [30, "≤ 30%"]] }],
    test: (p, o, i) => p.atrPct[i] <= o.atrPctMax,
    value: (p, o, i) => (Number.isFinite(p.atrPct[i]) ? `${p.atrPct[i].toFixed(0)}th percentile (≤ ${o.atrPctMax})` : "needs 252 earlier K lines"),
    level: (o) => `ATR pct ≤ ${o.atrPctMax}%`,
    near: (p, o, i) => p.atrPct[i] <= o.atrPctMax + 10,
  },

  // ---- candlestick
  wick: {
    group: "Candlestick", label: "Lower wick ratio", short: "Wick",
    desc: "the wick below the body is at least the share of the K line's range (buyers pushed back)",
    params: [{ key: "wickMin", label: "Lower wick at least", choices: [[40, "≥ 40%"], [50, "≥ 50%"], [60, "≥ 60%"], [70, "≥ 70%"]] }],
    test: (p, o, i) => ratio(lowWick(p, i), range(p, i)) * 100 >= o.wickMin,
    value: (p, o, i) => `${f(ratio(lowWick(p, i), range(p, i)) * 100, 0)}% of the range (≥ ${o.wickMin}%)`,
    level: (o) => `Lower wick ≥ ${o.wickMin}%`,
  },
  body: {
    group: "Candlestick", label: "Body ratio", short: "Body",
    desc: "the body (open to close) is at most the share of the K line's range (indecision)",
    params: [{ key: "bodyMax", label: "Body at most", choices: [[10, "≤ 10%"], [20, "≤ 20%"], [30, "≤ 30%"]] }],
    test: (p, o, i) => ratio(body(p, i), range(p, i)) * 100 <= o.bodyMax,
    value: (p, o, i) => `${f(ratio(body(p, i), range(p, i)) * 100, 0)}% of the range (≤ ${o.bodyMax}%)`,
    level: (o) => `Body ≤ ${o.bodyMax}%`,
  },
  closePos: {
    group: "Candlestick", label: "Closing position", short: "Close pos",
    desc: "the close is in the top share of the K line's range",
    params: [{ key: "closeTop", label: "Close in the upper", choices: [[20, "20%"], [30, "30%"], [40, "40%"]] }],
    test: (p, o, i) => ratio(p.chart.close[i] - p.chart.low[i], range(p, i)) * 100 >= 100 - o.closeTop,
    value: (p, o, i) => `at ${f(ratio(p.chart.close[i] - p.chart.low[i], range(p, i)) * 100, 0)}% of the range (≥ ${100 - o.closeTop}%)`,
    level: (o) => `Close in top ${o.closeTop}%`,
  },
  pattern: {
    group: "Candlestick", label: "Candlestick pattern", short: "Pattern",
    desc: "hammer: lower wick ≥ 2× the body and ≥ half the range, small upper wick; doji: body ≤ 10% of the range; bullish engulfing: a green body covering the previous red one",
    params: [{ key: "pattern", label: "Pattern", choices: [["hammer", "Hammer"], ["doji", "Doji"], ["engulfing", "Bullish engulfing"]] }],
    test: isPattern,
    value: (p, o, i) => (isPattern(p, o, i) ? `${PATTERN_TEXT[o.pattern]} on this K line` : `no ${PATTERN_TEXT[o.pattern].toLowerCase()}`),
    level: (o) => PATTERN_TEXT[o.pattern],
  },
  reds: {
    group: "Candlestick", label: "Consecutive red candles", short: "Reds",
    desc: "the last N K lines (this one included) each closed below its open",
    params: [{ key: "redsN", label: "Red K lines in a row", choices: [[2, "2"], [3, "3"], [4, "4"], [5, "5"]] }],
    test: (p, o, i) => { if (i < o.redsN - 1) return false; for (let j = i - o.redsN + 1; j <= i; j++) if (!red(p, j)) return false; return true; },
    value: (p, o, i) => `${plural(lastRun(i, (j) => red(p, j)), "red K line")} in a row (need ${o.redsN})`,
    level: (o) => `${o.redsN} red K in a row`,
    near: (p, o, i) => lastRun(i, (j) => red(p, j)) === o.redsN - 1,
  },
};

export const COND_KEYS = Object.keys(COND) as CondKey[];
export const COND_GROUPS = [...new Set(COND_KEYS.map((k) => COND[k].group))];
export const COND_LABEL = Object.fromEntries(COND_KEYS.map((k) => [k, COND[k].label])) as Record<CondKey, string>;
export const COND_SHORT = Object.fromEntries(COND_KEYS.map((k) => [k, COND[k].short])) as Record<CondKey, string>;

/** Every parameter by option key (a condition's own and the ones it uses). */
export const PARAM: Partial<Record<keyof StrategyOptions, Param>> = Object.fromEntries(
  COND_KEYS.flatMap((k) => COND[k].params.map((q) => [q.key, q])),
);
