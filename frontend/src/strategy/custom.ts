/**
 * Custom strategy backtest: user-chosen technical conditions -> entries on the selected symbol / interval's history
 * (up to 5,000 completed K lines from /api/strategy/data); exits and statistics in ./simulate. No model, nothing
 * fitted - the rules are the user's.
 *
 * Conditions, each known at the close of K line t (no look-ahead):
 *   bb   breaks the lower Bollinger band (20, 2): the low (or the close) is below the lower band
 *   rsi  RSI (14) at or below the chosen level (default 20)
 *   div  a regular bullish RSI divergence is confirmed at t (price lower low, RSI higher low; confirmed 3 K lines
 *        after the second swing low, never back-dated - see indicators.bullishDivergences)
 *   vix  the VIX jumped: its value at the K line's close is at least vixRise % above its value vixDays K lines
 *        earlier (daily and longer: the period's VIX close; intraday: Yahoo intraday VIX of the same interval,
 *        which only covers the recent past - older K lines have no VIX and never meet the condition)
 *   sma  SMA 5, SMA 10 and SMA 20 within a fraction of ATR of each other: highest - lowest <= gap x ATR
 *        (default 0.5 ATR)
 * Combine: "all" = every chosen condition held at some K line of the last `window` K lines (1 = the same K line) and
 * at least one of them at t itself (so a signal fires when the set completes); "any" = at least one holds at t.
 */
import { atr as atrF, bullishDivergences, lowerBand, rsi as rsiF, sma, type StrategyInput } from "./indicators";
import { stats, simulate, type Bars, type BtStats, type ExitReason, type Series, type TradeCore } from "./simulate";

export type CondKey = "bb" | "rsi" | "div" | "sma" | "vix";
export const COND_KEYS: CondKey[] = ["bb", "rsi", "div", "sma", "vix"];
export type VixDays = 1 | 3 | 5;

export interface StrategyOptions {
  conds: Record<CondKey, boolean>;
  combine: "all" | "any";
  /** "all": each chosen condition within the last `window` K lines (1 = the same K line) */
  window: number;
  bbPrice: "low" | "close";
  rsiLevel: number;
  /** SMA 5 / 10 / 20: "very close" = highest - lowest <= smaGap x ATR */
  smaGap: number;
  /** VIX jump: at least vixRise % over vixDays K lines */
  vixRise: number;
  vixDays: VixDays;
  /** take profit at close + target x ATR */
  target: number;
  /** time exit: the close of the hold-th K line after the signal */
  hold: number | null;     // null = indefinite: only the take profit / stop sells
  entry: "next_open" | "close";
  stop: number | null;
  /** most lots (1 share each) held at once: a signal while that many are held is skipped (null = no limit) */
  maxLots: number | null;
}

export const DEFAULT_STRATEGY: StrategyOptions = {
  conds: { bb: true, rsi: true, div: true, sma: true, vix: false }, combine: "all", window: 1, bbPrice: "low", rsiLevel: 20,
  smaGap: 0.5, vixRise: 15, vixDays: 1, target: 1.5, hold: 20, entry: "next_open", stop: null,
  maxLots: null,
};

export const COND_LABEL: Record<CondKey, string> = {
  bb: "Breaks the lower Bollinger band", rsi: "RSI reaches the level", div: "Bullish divergence", sma: "SMA 5, 10 and 20 very close",
  vix: "VIX jumps",
};

export const COND_SHORT: Record<CondKey, string> = { bb: "BB", rsi: "RSI", div: "Div", sma: "SMA", vix: "VIX" };

const BB_LEN = 20, BB_K = 2, WARM = 30;

/** Indicators of one data load (computed once; options only re-combine them). */
export interface Prepared {
  symbol: string; timeframe: string; extended: boolean;
  /** first data index analysed (indicators available) */
  start: number;
  chart: Bars;
  /** per chart row */
  lower: number[]; rsi: number[];
  /** SMA 5, 10, 20 */
  sma5: number[]; sma10: number[]; sma20: number[];
  /** VIX value known at each row's close and its % change over 1 / 3 / 5 K lines (NaN = unavailable) */
  vix: number[]; vixChg: Record<VixDays, number[]>;
  /** share of rows with a VIX value (0 = the server sent none) */
  vixAvailable: number;
  /** where the VIX comes from ("Yahoo 5-minute VIX") and the first analysed row date with a value */
  vixSource: string; vixFrom: string | null;
  /** chart rows where a regular bullish divergence was confirmed */
  divRows: Set<number>;
  scanned: number;
}

export function prepare(d: StrategyInput): Prepared {
  const n = d.close.length;
  const A = atrF(d.high, d.low, d.close, 14), R = rsiF(d.close, 14);
  const s5 = sma(d.close, 5), s10 = sma(d.close, 10), s20 = sma(d.close, 20), lowerAll = lowerBand(d.close, BB_LEN, BB_K);
  const start = Math.max(WARM, n - d.limit);
  const rows = Array.from({ length: Math.max(0, n - start) }, (_, q) => start + q);
  const pick = <T,>(a: T[]) => rows.map((i) => a[i]);
  const vixCol = (a: (number | null)[] | undefined) => rows.map((i) => a?.[i] ?? NaN);
  const divRows = new Set(bullishDivergences(d.low, R, A).filter((at) => at >= start).map((at) => at - start));
  const usable = Uint8Array.from(rows, (i) => (A[i] > 0 && [lowerAll[i], R[i], s5[i], s10[i], s20[i]].every(Number.isFinite) ? 1 : 0));
  return {
    symbol: d.symbol, timeframe: d.timeframe, extended: d.extended, start,
    chart: {
      time: pick(d.time), date: pick(d.date), open: pick(d.open), high: pick(d.high), low: pick(d.low),
      close: pick(d.close), atr: pick(A), usable,
    },
    lower: pick(lowerAll), rsi: pick(R), sma5: pick(s5), sma10: pick(s10), sma20: pick(s20), divRows, scanned: rows.length,
    vix: vixCol(d.vix), vixChg: { 1: vixCol(d.vix_chg1), 3: vixCol(d.vix_chg3), 5: vixCol(d.vix_chg5) },
    vixAvailable: rows.length ? rows.filter((i) => Number.isFinite(d.vix?.[i] ?? NaN)).length / rows.length : 0,
    vixSource: d.vix_source ?? "VIX",
    vixFrom: (() => { const i = rows.find((r) => Number.isFinite(d.vix?.[r] ?? NaN)); return i === undefined ? null : d.date[i]; })(),
  };
}

/** Highest minus lowest of SMA 5, 10 and 20 at chart row i (price units). */
const smaSpread = (p: Prepared, i: number) =>
  Math.max(p.sma5[i], p.sma10[i], p.sma20[i]) - Math.min(p.sma5[i], p.sma10[i], p.sma20[i]);

/** Which conditions hold at chart row i (with the options' levels). */
export function condsAt(p: Prepared, o: StrategyOptions, i: number): Record<CondKey, boolean> {
  const c = p.chart, px = o.bbPrice === "low" ? c.low[i] : c.close[i];
  return {
    bb: px < p.lower[i],
    rsi: p.rsi[i] <= o.rsiLevel,
    div: p.divRows.has(i),
    sma: smaSpread(p, i) <= o.smaGap * c.atr[i],
    vix: p.vixChg[o.vixDays][i] >= o.vixRise,
  };
}

/** A condition's value at chart row i, in words. */
export function condValue(p: Prepared, o: StrategyOptions, k: CondKey, i: number): string {
  const c = p.chart, a = c.atr[i];
  if (k === "bb") {
    const d = ((o.bbPrice === "low" ? c.low[i] : c.close[i]) - p.lower[i]) / a;
    return `${o.bbPrice} ${Math.abs(d).toFixed(2)} ATR ${d >= 0 ? "above" : "below"} the band`;
  }
  if (k === "rsi") return `${p.rsi[i].toFixed(1)} (level ${o.rsiLevel})`;
  if (k === "sma") {
    return `spread ${(smaSpread(p, i) / a).toFixed(2)} ATR (≤ ${o.smaGap})`;
  }
  if (k === "vix") {
    const v = p.vix[i], ch = p.vixChg[o.vixDays][i];
    if (!Number.isFinite(v)) return "no VIX data";
    return `${v.toFixed(2)}, ${Number.isFinite(ch) ? `${ch >= 0 ? "+" : "−"}${Math.abs(ch).toFixed(1)}%` : "—"} over ${o.vixDays} K line${o.vixDays === 1 ? "" : "s"} (≥ ${o.vixRise}%)`;
  }
  for (let j = i; j >= 0; j--) if (p.divRows.has(j)) return j === i ? "confirmed on this K line" : `last one ${i - j} K lines earlier`;
  return "none in this history";
}

export const condsHeld = (p: Prepared, o: StrategyOptions, i: number): CondKey[] => {
  const a = condsAt(p, o, i);
  return COND_KEYS.filter((k) => a[k]);
};

/** One buy decision and its sell. gap: the buy K line opened beyond the take profit / stop, so the share is sold at
 *  that open (return 0). */
export interface StrategyTrade extends TradeCore { fired: CondKey[]; gap?: "above" | "below" }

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
  pending: { target: number; stop: number | null } | null;
  all: BtStats | null; halves: [BtStats | null, BtStats | null]; years: YearRow[];
  /** money, 1 share at every buy: closed trades' profit summed at their sells vs holding 1 share from the range's start */
  equity: { time: number[]; strategy: number[]; hold: number[] };
  decisions: {
    /** positions still open at the latest K line */
    open: StrategyTrade[];
    closed: number; wins: number;
    /** buy & hold over the range */
    hold: number;
    /** money buying 1 share each time: closed trades' sum, the open positions' so far; 1 share held over the range */
    pnl: number; pnl_open: number; pnl_hold: number;
  };
  /** money at the range's end (its last K line), 1 share per lot */
  money: {
    /** lots still held at the range's end, and their profit so far (at that K line's close) */
    held: number; unrealized: number;
    /** those lots (oldest first), what they cost (sum of buy prices), and the range's last K line and close they are valued at */
    lots: StrategyTrade[]; cost: number; end: number; close: number;
    /** profit of the lots sold by the range's end */
    realized: number;
    total: number;
    /** capital tied up in held lots (sum of their buy prices): the most at any K line, and the average over the range */
    capital_peak: number; capital_avg: number;
    /** total / capital_peak (null = never bought) */
    roi: number | null;
  };
  /** the K lines whose signals are counted: the chart's selected range (clipped: it starts before the loaded
   *  history), or the whole history (whole) */
  range: { start: string; end: string; k: number; clipped: boolean; whole: boolean };
  verdict: { ok: boolean; label: string; text: string };
  /** the latest completed K line */
  latest: { state: "qualified" | "closer" | "far"; date: string; conds: CondNow[]; target: number; stop: number | null };
  counts: Record<CondKey, number>;
}

const MIN_EPISODES = 10;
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

export function runStrategy(p: Prepared, o: StrategyOptions, span: Span | null = null): StrategyResult {
  const c = p.chart, n = c.time.length, last = n - 1;
  // signals counted: K lines lo..hi (the selected range; the whole history without one)
  const [lo, hi] = spanRows(p, span);
  const series: Series = { chart: c, horizon: o.hold ?? Infinity };
  const chosen = COND_KEYS.filter((k) => o.conds[k]);
  const at: Record<CondKey, boolean>[] = Array.from({ length: n }, (_, i) => condsAt(p, o, i));
  const counts = Object.fromEntries(COND_KEYS.map((k) => [k, at.filter((a, i) => i >= lo && i <= hi && c.usable[i] && a[k]).length])) as Record<CondKey, number>;
  const w = Math.max(1, o.window);
  const within = (k: CondKey, i: number) => { for (let j = Math.max(0, i - w + 1); j <= i; j++) if (at[j][k]) return true; return false; };
  const fires = (i: number): CondKey[] => {
    if (!chosen.length || !c.usable[i]) return [];
    const now = chosen.filter((k) => at[i][k]);
    if (o.combine === "any") return now;
    return now.length && chosen.every((k) => within(k, i)) ? chosen : [];
  };

  // every K line where the rules fire is a buy (1 share), each with its own sell - overlapping positions allowed
  const trades: StrategyTrade[] = [];
  let pending: StrategyResult["pending"] = null, signals = 0, skipped = 0;
  // lots held at a buy on K line e: bought earlier and not sold before it. A lot sold on the buy's own K line frees
  // its place for a buy at that close (the sell came first) but not for one at that open.
  const heldAt = (e: number) => trades.filter((t) => t.reason === "open" || (o.entry === "close" ? t.exit > e : t.exit >= e)).length;
  for (let i = lo; i <= hi; i++) {
    const fired = fires(i);
    if (!fired.length) continue;
    signals++;
    const tp = c.close[i] + o.target * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
    const e = o.entry === "next_open" ? i + 1 : i;
    if (o.maxLots !== null && heldAt(e) >= o.maxLots) { skipped++; continue; }
    if (e > last) { pending = { target: tp, stop: sl }; continue; }
    const px = o.entry === "next_open" ? c.open[e] : c.close[i];
    const s = simulate(series, i, e, px, tp, sl, o.entry === "close");
    // opened beyond a level: bought and sold at that open (no gain, no loss) - the decision still counts
    const sim = typeof s === "string" ? { exit: e, price: px, reason: (s === "gap_above" ? "target" : "stop") as ExitReason } : s;
    trades.push({
      signal: i, entry: e, exit: sim.exit, entry_price: px, exit_price: sim.price, target: tp, stop: sl,
      reason: sim.reason, net: sim.price / px - 1, pnl: sim.price - px, r_atr: (sim.price - px) / c.atr[i],
      bars: sim.exit - e + 1, fired, ...(typeof s === "string" ? { gap: s === "gap_above" ? "above" as const : "below" as const } : {}),
    });
  }
  const so = { ...o, mode: "every" as const };

  const rows = Array.from({ length: hi - lo + 1 }, (_, q) => lo + q);
  const half = lo + Math.floor(rows.length / 2);
  const all = stats(series, trades, rows, so, o.target, 11);
  const halves: StrategyResult["halves"] = [
    stats(series, trades.filter((t) => t.signal < half), rows.filter((i) => i < half), so, o.target, 12),
    stats(series, trades.filter((t) => t.signal >= half), rows.filter((i) => i >= half), so, o.target, 13),
  ];
  const intraday = c.date[0].length > 10;     // "YYYY-MM-DD HH:MM": split by month, daily and longer by year
  const yearOf = (i: number) => c.date[i].slice(0, intraday ? 7 : 4);
  const years: YearRow[] = [...new Set(rows.map(yearOf))].flatMap((y, q) => {
    const ry = rows.filter((i) => yearOf(i) === y);
    const s = stats(series, trades.filter((t) => yearOf(t.signal) === y), ry, so, o.target, 100 + q);
    return s ? [{ year: y, s }] : [];
  });

  // money over the range: each closed trade's profit (1 share) booked at its sell (a trade still running at the
  // range's end at its last K line) vs holding 1 share bought at the range's first close
  const equity = { time: [] as number[], strategy: [] as number[], hold: [] as number[] };
  const byExit = new Map<number, number>();
  for (const t of trades) if (t.reason !== "open") byExit.set(Math.min(t.exit, hi), (byExit.get(Math.min(t.exit, hi)) ?? 0) + t.pnl);
  let cum = 0;
  for (let i = lo; i <= hi; i++) {
    cum += byExit.get(i) ?? 0;
    equity.time.push(c.time[i]); equity.strategy.push(cum); equity.hold.push(c.close[i] - c.close[lo]);
  }

  // latest completed K line: which conditions hold, which are close
  const a = c.atr[last], px = o.bbPrice === "low" ? c.low[last] : c.close[last];
  const gap = smaSpread(p, last) / a;
  const condNow: CondNow[] = chosen.map((k) => {
    const near = k === "bb" ? px - p.lower[last] <= 0.5 * a : k === "rsi" ? p.rsi[last] <= o.rsiLevel + 5
      : k === "sma" ? gap <= 2 * o.smaGap : k === "vix" ? p.vixChg[o.vixDays][last] >= 0.6 * o.vixRise : false;
    return { key: k, met: at[last][k], recent: within(k, last), near, now: condValue(p, o, k, last) };
  });
  const firedNow = fires(last).length > 0;
  const score = condNow.reduce((s, q) => s + (q.met || (o.combine === "all" && q.recent) ? 1 : q.near ? 0.5 : 0), 0);
  const closer = o.combine === "any" ? condNow.some((q) => q.near) : chosen.length > 0 && score >= chosen.length - 1;
  const latest: StrategyResult["latest"] = {
    state: firedNow ? "qualified" : closer ? "closer" : "far", date: c.date[last], conds: condNow,
    target: c.close[last] + o.target * a, stop: o.stop === null ? null : c.close[last] - o.stop * a,
  };

  const closed = trades.filter((t) => t.reason !== "open"), open = trades.filter((t) => t.reason === "open");
  const decisions: StrategyResult["decisions"] = {
    open, closed: closed.length, wins: closed.filter((t) => t.net > 0).length, hold: c.close[hi] / c.close[lo] - 1,
    pnl: closed.reduce((s, t) => s + t.pnl, 0), pnl_open: open.reduce((s, t) => s + t.pnl, 0), pnl_hold: c.close[hi] - c.close[lo],
  };

  // money at the range's end: lots held at each K line tie up their buy price (a lot is held from its buy K line
  // through its sell K line)
  const capDelta = new Float64Array(n + 1);
  for (const t of trades) { capDelta[t.entry] += t.entry_price; capDelta[(t.reason === "open" ? last : t.exit) + 1] -= t.entry_price; }
  let cap = 0, capPeak = 0, capSum = 0;
  for (let i = 0; i <= hi; i++) { cap += capDelta[i]; if (i >= lo) { capPeak = Math.max(capPeak, cap); capSum += cap; } }
  const heldEnd = trades.filter((t) => t.entry <= hi && (t.reason === "open" || t.exit > hi));
  const realized = trades.filter((t) => t.reason !== "open" && t.exit <= hi).reduce((s, t) => s + t.pnl, 0);
  const unrealized = heldEnd.reduce((s, t) => s + c.close[hi] - t.entry_price, 0);
  const money: StrategyResult["money"] = {
    held: heldEnd.length, unrealized, lots: heldEnd, cost: heldEnd.reduce((s, t) => s + t.entry_price, 0), end: hi, close: c.close[hi],
    realized, total: realized + unrealized,
    capital_peak: capPeak, capital_avg: capSum / (hi - lo + 1), roi: capPeak > 0 ? (realized + unrealized) / capPeak : null,
  };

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
  const res = `${all.trades} trade${all.trades === 1 ? "" : "s"} in ${all.clusters} separate episode${all.clusters === 1 ? "" : "s"} averaged ${pct(all.avg)} (${Math.round(all.win_rate * 100)}% won)`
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
