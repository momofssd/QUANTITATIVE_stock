/**
 * Optimization: searches the entry conditions and the exits together for the combination with the highest ROI on
 * capital used (total profit, sold + held, / the most money tied up at once); ties: the higher total profit.
 *
 * Kept as the user set them: buy at, the size of each buy, max lots held and the selling
 * order. Searched:
 *   entry  which conditions are on (any of the 31 non-empty sets of the 5) and how they combine (any one / all within
 *          1, 3, 5 or 10 K lines); each condition's levels - Bollinger width x price, RSI level, MACD set x percentile,
 *          VIX rise x K lines, MACD merging RSI x gap closed
 *   exit   regular (o.optLong off): take profit OPT_TARGETS x ATR (always one) x stop OPT_STOPS x ATR (or none) x max
 *          hold OPT_HOLDS (or indefinite). Long term (o.optLong on): no take profit and max hold indefinite, x stop
 *          OPT_STOPS (none = a lot is never sold, held to the end). The user's rule: no take profit only in long term.
 * Every combination of all of them would be millions of simulations, so the search is staged:
 *   1. condition sets x combine, at the current levels and exit
 *   2. for the best STAGE_KEEP of them, each checked condition's levels in turn (the others held), twice over
 *   3. for the best STAGE_KEEP entries from 2, every exit
 * Score: a candidate's percentile rank by ROI on peak capital among the candidates compared (ties: by total profit);
 * candidates with fewer than MIN_BUYS buys are ranked last.
 *
 * Picking the best of many combinations on the same K lines flatters it, so the history is split in time: the check
 * period is the last CHECK_MONTHS months up to the end of the chart's selected range (usually today), the search period
 * the SEARCH_YEARS years before it (from the loaded history, whatever range the chart shows). The search never sees the
 * check period; its result there is shown beside it. A history too short for that (e.g. intraday) is split 70 / 30. Each period is simulated as if it ended at its own last K line (lots still held then are valued at
 * that close), so the search cannot peek into the check period.
 */
import { bookTrades, CONV_RSIS, MA_LENS, condWins, strongerGate, type StrongerGate, COND_KEYS, MACD_PCTS, MACD_SET_KEYS, moneyOf, RSI_LEVELS, signalsOf, VIX_DAYS, spanRows, BB_KS, type CondKey, type CondWins, type Prepared, type Span, type StrategyOptions } from "./custom";
import type { Bars } from "./simulate";

/** take profits tried: always one (the search never leaves a lot without a take profit) */
export const OPT_TARGETS: number[] = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7, 8, 9, 10];
export const OPT_STOPS: (number | null)[] = [null, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6];
export const OPT_HOLDS: (number | null)[] = [5, 10, 20, 40, null];
export const OPT_WINDOWS = [1, 3, 5, 10];
/** the check period: the last this many months; the search period: this many years before it */
export const CHECK_MONTHS = 24;
export const SEARCH_YEARS = 5;
/** a history too short for those: the search period is this share of it */
export const SEARCH_SHARE = 0.7;
/** fewer buys than this in the search period: too few to judge (ranked last) */
export const MIN_BUYS = 10;
/** entries carried from one stage to the next */
export const STAGE_KEEP = 3;
/** long term: entries carried from stage to stage (stage 3 has only OPT_STOPS.length exits, so more entries are compared) */
export const LONG_KEEP = 10;

export interface Exit { target: number | null; stop: number | null; hold: number | null }

/** One candidate's result in one period. */
export interface Score {
  buys: number; sold: number; held: number;
  /** average return per buy (sold: its sell; held: the period's last close), 0.012 = +1.2% */
  avg: number | null;
  /** sold + still held (valued at the period's last close) */
  profit: number;
  /** the most money tied up in lots at once; profit / capital (null = no buys) */
  capital: number; roi: number | null;
}

export interface Candidate { o: StrategyOptions; search: Score; check: Score; score: number }

export interface Period { start: string; end: string; k: number }

export interface OptimalResult {
  /** the final candidates (the best entries x every exit), best search score first */
  ranked: Candidate[];
  /** the current settings */
  current: Candidate;
  /** the pick's place among the final candidates by the check period's score (1 = best) */
  checkRank: number | null;
  /** simulations run */
  tried: number;
  /** "dated": the last CHECK_MONTHS months vs the SEARCH_YEARS years before; "share": the loaded history split
   *  SEARCH_SHARE / rest (too short for the dated split); short: the search period has less than SEARCH_YEARS years */
  split: "dated" | "share"; short: boolean;
  search: Period; check: Period;
  /** searched in long-term mode (no take profit) */
  long: boolean;
  ms: number;
}

/** The chart cut after row b: a period simulated as if its last K line were the latest. */
export function cut(c: Bars, b: number): Bars {
  if (b >= c.time.length - 1) return c;
  const s = <T,>(a: T[]) => a.slice(0, b + 1);
  return {
    time: s(c.time), date: s(c.date), open: s(c.open), high: s(c.high), low: s(c.low), close: s(c.close), atr: s(c.atr),
    usable: Uint8Array.from(Array.from(c.usable).slice(0, b + 1)),
  };
}

/** Every exit searched: regular, take profit x stop x max hold; long term, no take profit, no max hold, x stop. */
export const exitsGrid = (long: boolean): Exit[] => (long
  ? OPT_STOPS.map((stop) => ({ target: null, stop, hold: null }))
  : OPT_TARGETS.flatMap((target) => OPT_STOPS.flatMap((stop) => OPT_HOLDS.map((hold) => ({ target, stop, hold })))));

/** The settings the optimization searches (everything else is kept as set). */
const SEARCHED = ["conds", "combine", "window", "bbK", "bbPrice", "rsiLevel", "macdSet", "macdPct", "vixRise", "vixDays", "convMas", "convMa", "convRise", "convRsi", "target", "stop", "hold"] as const;
type Searched = Pick<StrategyOptions, (typeof SEARCHED)[number]>;
export const searchedOf = (o: StrategyOptions): Searched =>
  Object.fromEntries(SEARCHED.map((k) => [k, o[k]])) as Searched;
const keyOf = (o: StrategyOptions) => JSON.stringify(searchedOf(o));
/** The candidate's searched settings are the ones in o (it is applied). */
export const sameSearched = (a: StrategyOptions, b: StrategyOptions) => keyOf(a) === keyOf(b);
/** o with a candidate's searched settings. */
export const applyCandidate = (o: StrategyOptions, c: StrategyOptions): StrategyOptions => ({ ...o, ...searchedOf(c) });

/** Each condition's levels the search tries. */
export const LEVELS: Record<CondKey, Partial<StrategyOptions>[]> = {
  bb: BB_KS.flatMap((bbK) => (["low", "close"] as const).map((bbPrice) => ({ bbK, bbPrice }))),
  rsi: RSI_LEVELS.map((rsiLevel) => ({ rsiLevel })),
  macd: MACD_SET_KEYS.flatMap((macdSet) => MACD_PCTS.map((macdPct) => ({ macdSet, macdPct }))),
  vix: [10, 15, 20, 30].flatMap((vixRise) => VIX_DAYS.map((vixDays) => ({ vixRise, vixDays }))),
  // MA bullish alignment: every two or three of the lengths x rising or not x RSI level (the type kept as set)
  conv: MA_LENS.flatMap((a, i) => MA_LENS.slice(i + 1).flatMap((b, j) => [[a, b], ...MA_LENS.slice(i + j + 2).map((c) => [a, b, c])]))
    .flatMap((convMas) => [true, false].flatMap((convRise) => CONV_RSIS.map((convRsi) => ({ convMas, convRise, convRsi })))),
};

/** Score of each candidate among `xs`: its percentile rank by ROI (0 worst .. 1 best; ties broken by total profit);
 *  fewer than MIN_BUYS buys = -1. */
function rankScores(xs: Score[]): number[] {
  const ok = xs.map((s) => s.buys >= MIN_BUYS);
  const pool = xs.filter((_, i) => ok[i]);
  const pr = (vals: number[], v: number) => (vals.length > 1 ? vals.filter((x) => x < v).length / (vals.length - 1) : 1);
  const roi = (s: Score) => s.roi ?? -Infinity;
  const rois = pool.map(roi), profits = pool.map((s) => s.profit);
  return xs.map((s, i) => (ok[i] ? pr(rois, roi(s)) + 1e-6 * pr(profits, s.profit) : -1));
}

/** The search period's first and last rows and the check period's last row (it starts right after the search's). */
export function periodsOf(p: Prepared, span: Span | null): { lo: number; b: number; hi: number; split: "dated" | "share"; short: boolean } | null {
  const t = p.chart.time, [, hi] = spanRows(p, span);
  const back = (sec: number, months: number) => { const d = new Date(sec * 1000); d.setUTCMonth(d.getUTCMonth() - months); return d.getTime() / 1000; };
  const checkFrom = back(t[hi], CHECK_MONTHS), searchFrom = back(checkFrom, 12 * SEARCH_YEARS);
  const firstAt = (sec: number) => { let i = 0; while (i < hi && t[i] < sec) i++; return i; };
  const c0 = firstAt(checkFrom), lo = firstAt(searchFrom);
  if (c0 - lo >= 50 && hi - c0 + 1 >= 5) return { lo, b: c0 - 1, hi, split: "dated", short: t[0] > searchFrom };
  if (hi + 1 < 50) return null;
  return { lo: 0, b: Math.floor((hi + 1) * SEARCH_SHARE) - 1, hi, split: "share", short: true };
}

export function optimize(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): OptimalResult | null {
  const t0 = performance.now();
  const per = periodsOf(p, span);
  if (!per) return null;
  const { lo, b, hi } = per;
  const c = p.chart, cSearch = cut(c, b), cCheck = cut(c, hi);
  let tried = 0;

  const fireCache = new Map<string, { fires: ReturnType<typeof signalsOf>["fires"]; gate: StrongerGate }>();
  const sigOf = (x: StrategyOptions) => {
    const { target: _t, stop: _s, hold: _h, ...entry } = x;
    const k = JSON.stringify(entry);
    let f = fireCache.get(k);
    if (!f) { const sg = signalsOf(p, x); f = { fires: sg.fires, gate: strongerGate(p, x, sg) }; fireCache.set(k, f); }
    return f;
  };
  const scoreIn = (bars: Bars, x: StrategyOptions, from: number, to: number): Score => {
    tried++;
    const sg = sigOf(x), { trades } = bookTrades(bars, x, sg.fires, from, to, undefined, sg.gate);
    const m = moneyOf(bars, x, trades, from, to);
    const bought = trades.filter((t) => t.entry <= to);
    const avg = bought.length ? bought.reduce((s, t) => s + t.net, 0) / bought.length : null;
    const held = bought.filter((t) => t.reason === "open" || t.exit > to).length;
    return { buys: bought.length, sold: bought.length - held, held, avg, profit: m.total, capital: m.capital_peak, roi: m.roi };
  };
  const search = (x: StrategyOptions) => scoreIn(cSearch, x, lo, b);
  const check = (x: StrategyOptions) => scoreIn(cCheck, x, b + 1, hi);
  /** the best `keep` of xs (distinct), by search score among them */
  const best = (xs: StrategyOptions[], keep: number) => {
    const seen = new Set<string>(), uniq = xs.filter((x) => { const k = keyOf(x); return seen.has(k) ? false : (seen.add(k), true); });
    const sc = uniq.map(search), r = rankScores(sc);
    return uniq.map((x, i) => ({ x, s: r[i] })).sort((a, z) => z.s - a.s).slice(0, keep).map((q) => q.x);
  };

  // 1. which conditions, how they combine (current levels and exit)
  // stages 1-2 use the current exit, made to fit the mode: regular, a take profit (+3 ATR) if it has none; long term,
  // no take profit and no max hold
  const long = o.optLong, grid = exitsGrid(long), keepEntries = long ? LONG_KEEP : STAGE_KEEP;
  const base: StrategyOptions = long ? { ...o, target: null, hold: null } : o.target === null ? { ...o, target: 3 } : o;
  const sets: StrategyOptions[] = [];
  for (let mask = 1; mask < 1 << COND_KEYS.length; mask++) {
    const conds = Object.fromEntries(COND_KEYS.map((k, j) => [k, !!(mask & (1 << j))])) as Record<CondKey, boolean>;
    const n = COND_KEYS.filter((k) => conds[k]).length;
    sets.push({ ...base, conds, combine: "any", window: 1 });
    if (n > 1) for (const window of OPT_WINDOWS) sets.push({ ...base, conds, combine: "all", window });
  }
  const stage1 = best(sets, keepEntries);
  const total1 = sets.length, est = total1 + keepEntries * 2 * Object.values(LEVELS).reduce((s, l) => s + l.length, 0) + keepEntries * grid.length;
  progress?.(total1 / est);

  // 2. each checked condition's levels in turn, the others held, two passes
  let done = total1;
  const stage2 = stage1.map((start) => {
    let x = start;
    for (let pass = 0; pass < 2; pass++) {
      for (const k of COND_KEYS) {
        if (!x.conds[k]) continue;
        const tries = LEVELS[k].map((lv) => ({ ...x, ...lv }));
        x = best([x, ...tries], 1)[0];
        done += tries.length; progress?.(Math.min(0.95, done / est));
      }
    }
    return x;
  });
  const entries = best(stage2, keepEntries);

  // 3. every exit for the best entries; the final candidates are scored together
  const finals: StrategyOptions[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    for (const x of grid) {
      const cand = { ...e, ...x }, k = keyOf(cand);
      if (!seen.has(k)) { seen.add(k); finals.push(cand); }
    }
  }
  const sScores = finals.map((x, i) => { if (i % 20 === 0) progress?.(Math.min(0.99, (done + i) / est)); return search(x); });
  const cScores = finals.map(check);
  const sRank = rankScores(sScores), cRank = rankScores(cScores);
  const all: Candidate[] = finals.map((x, i) => ({ o: x, search: sScores[i], check: cScores[i], score: sRank[i] }));
  const ranked = [...all].sort((a, z) => z.score - a.score || z.search.profit - a.search.profit);
  const pick = ranked[0];
  const pickC = cRank[finals.indexOf(pick.o)];
  const checkRank = pick && pick.score >= 0 ? cRank.filter((v) => v > pickC).length + 1 : null;

  const curSearch = search(o), curCheck = check(o);
  const withCur = rankScores([...sScores, curSearch]), curScore = withCur[withCur.length - 1];
  const period = (from: number, to: number): Period => ({ start: c.date[from], end: c.date[to], k: to - from + 1 });
  return {
    ranked, current: { o, search: curSearch, check: curCheck, score: curScore }, checkRank, tried, split: per.split, short: per.short, long,
    search: period(lo, b), check: period(b + 1, hi), ms: performance.now() - t0,
  };
}

/** Win-rate goal: a card is turned on only if its best level wins at least this share in the search period. */
export const WIN_MIN = 0.7;

/** A card's win rate (null: fewer than MIN_BUYS K lines judged - too few to tell). */
export const winRate = (w: CondWins): number | null => (w.won + w.lost >= MIN_BUYS ? w.won / (w.won + w.lost) : null);

export interface WinLevel { lv: Partial<StrategyOptions>; search: CondWins; check: CondWins }
export interface WinCard {
  key: CondKey;
  /** every level tried, best search win rate first (too few judged: last) */
  levels: WinLevel[];
  /** the best level, and whether it reaches WIN_MIN in the search period (the card is turned on) */
  best: WinLevel | null; on: boolean;
}
export interface WinOptimal {
  kind: "win";
  /** the settings found: each card on with its best level, or off; everything else as set */
  o: StrategyOptions;
  cards: WinCard[];
  tried: number;
  split: "dated" | "share"; short: boolean;
  search: Period; check: Period;
  ms: number;
}

/**
 * Win-rate goal: each entry card on its own - every level of the card (LEVELS) is judged by the card's win rate
 * (condWins: every K line where the condition held, as if bought there, with the exits as set) in the search period;
 * the best (ties: more K lines judged) turns the card on if it wins at least WIN_MIN of at least MIN_BUYS K lines,
 * otherwise the card is turned off. Exits, combine and everything else are kept. The check period's win rate of
 * the same level is shown beside it (never used to choose).
 */
export function optimizeWin(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): WinOptimal | null {
  const t0 = performance.now();
  const per = periodsOf(p, span);
  if (!per) return null;
  const { lo, b, hi } = per;
  const c = p.chart, cSearch = cut(c, b), cCheck = cut(c, hi);
  const total = COND_KEYS.reduce((s, k) => s + LEVELS[k].length, 0);
  let tried = 0;
  const cards: WinCard[] = COND_KEYS.map((k) => {
    const levels = LEVELS[k].map((lv): WinLevel => {
      const x = { ...o, ...lv }, at = signalsOf(p, x).at;
      tried++; progress?.(tried / total);
      return { lv, search: condWins(cSearch, x, at, lo, b)[k], check: condWins(cCheck, x, at, b + 1, hi)[k] };
    });
    const rate = (l: WinLevel) => winRate(l.search) ?? -1;
    levels.sort((a, z) => rate(z) - rate(a) || (z.search.won + z.search.lost) - (a.search.won + a.search.lost));
    const best = levels[0] && winRate(levels[0].search) !== null ? levels[0] : null;
    return { key: k, levels, best, on: !!best && winRate(best.search)! >= WIN_MIN };
  });
  let x: StrategyOptions = { ...o, conds: Object.fromEntries(cards.map((q) => [q.key, q.on])) as Record<CondKey, boolean> };
  for (const q of cards) if (q.on && q.best) x = { ...x, ...q.best.lv };
  const period = (from: number, to: number): Period => ({ start: c.date[from], end: c.date[to], k: to - from + 1 });
  return { kind: "win", o: x, cards, tried, split: per.split, short: per.short, search: period(lo, b), check: period(b + 1, hi), ms: performance.now() - t0 };
}
