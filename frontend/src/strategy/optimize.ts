/**
 * Optimization: searches the entry conditions and the exits together for the combination with the best average return
 * per trade, ROI on capital used and total profit (the three weighted equally).
 *
 * Kept as the user set them: the RSI "stays low" option, buy at, the size of each buy, max lots held and the selling
 * order. Searched:
 *   entry  which conditions are on (any of the 15 non-empty sets) and how they combine (any one / all within
 *          1, 3, 5 or 10 K lines); each condition's levels - Bollinger width x price, RSI level, MACD set x percentile,
 *          VIX rise x K lines
 *   exit   take profit OPT_TARGETS x ATR (or none) x stop OPT_STOPS x ATR (or none) x max hold OPT_HOLDS (or indefinite)
 * Every combination of all of them would be millions of simulations, so the search is staged:
 *   1. condition sets x combine, at the current levels and exit
 *   2. for the best STAGE_KEEP of them, each checked condition's levels in turn (the others held), twice over
 *   3. for the best STAGE_KEEP entries from 2, every exit
 * Score: a candidate's average of its percentile ranks, among the candidates compared, by average return per trade,
 * ROI on peak capital and total profit (sold + held); candidates with fewer than MIN_BUYS buys are ranked last.
 *
 * Picking the best of many combinations on the same K lines flatters it, so the chart's selected range is split in
 * time: the search uses its first 70% only, and the result on the last 30% ("check"), which the search never saw, is
 * shown beside it. Each period is simulated as if it ended at its own last K line (lots still held then are valued at
 * that close), so the search cannot peek into the check period.
 */
import { bookTrades, COND_KEYS, MACD_PCTS, MACD_SET_KEYS, moneyOf, RSI_LEVELS, signalsOf, spanRows, BB_KS, type CondKey, type Prepared, type Span, type StrategyOptions } from "./custom";
import type { Bars } from "./simulate";

export const OPT_TARGETS: (number | null)[] = [1, 1.5, 2, 2.5, 3, null];
export const OPT_STOPS: (number | null)[] = [null, 0.5, 1, 1.5, 2, 2.5, 3];
export const OPT_HOLDS: (number | null)[] = [5, 10, 20, 40, null];
export const OPT_WINDOWS = [1, 3, 5, 10];
export const SEARCH_SHARE = 0.7;
/** fewer buys than this in the search period: too few to judge (ranked last) */
export const MIN_BUYS = 10;
/** entries carried from one stage to the next */
export const STAGE_KEEP = 3;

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
  search: Period; check: Period;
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

/** Every exit, except no take profit + no stop + indefinite hold: it never sells (buy and hold every lot). */
export const exitsGrid = (): Exit[] =>
  OPT_TARGETS.flatMap((target) => OPT_STOPS.flatMap((stop) => OPT_HOLDS.map((hold) => ({ target, stop, hold }))))
    .filter((x) => x.target !== null || x.stop !== null || x.hold !== null);

/** The settings the optimization searches (everything else is kept as set). */
const SEARCHED = ["conds", "combine", "window", "bbK", "bbPrice", "rsiLevel", "macdSet", "macdPct", "vixRise", "vixDays", "target", "stop", "hold"] as const;
type Searched = Pick<StrategyOptions, (typeof SEARCHED)[number]>;
export const searchedOf = (o: StrategyOptions): Searched =>
  Object.fromEntries(SEARCHED.map((k) => [k, o[k]])) as Searched;
const keyOf = (o: StrategyOptions) => JSON.stringify(searchedOf(o));
/** The candidate's searched settings are the ones in o (it is applied). */
export const sameSearched = (a: StrategyOptions, b: StrategyOptions) => keyOf(a) === keyOf(b);
/** o with a candidate's searched settings. */
export const applyCandidate = (o: StrategyOptions, c: StrategyOptions): StrategyOptions => ({ ...o, ...searchedOf(c) });

/** Each condition's levels the search tries. */
const LEVELS: Record<CondKey, Partial<StrategyOptions>[]> = {
  bb: BB_KS.flatMap((bbK) => (["low", "close"] as const).map((bbPrice) => ({ bbK, bbPrice }))),
  rsi: RSI_LEVELS.map((rsiLevel) => ({ rsiLevel })),
  macd: MACD_SET_KEYS.flatMap((macdSet) => MACD_PCTS.map((macdPct) => ({ macdSet, macdPct }))),
  vix: [10, 15, 20, 30].flatMap((vixRise) => ([1, 3, 5] as const).map((vixDays) => ({ vixRise, vixDays }))),
};

/** Score of each candidate among `xs`: the average of its percentile ranks by average return, ROI and total profit
 *  (0 worst .. 1 best); fewer than MIN_BUYS buys = -1. */
function rankScores(xs: Score[]): number[] {
  const ok = xs.map((s) => s.buys >= MIN_BUYS);
  const pool = xs.filter((_, i) => ok[i]);
  const pr = (vals: number[], v: number) => (vals.length > 1 ? vals.filter((x) => x < v).length / (vals.length - 1) : 1);
  const keys: ((s: Score) => number)[] = [(s) => s.avg ?? -Infinity, (s) => s.roi ?? -Infinity, (s) => s.profit];
  const cols = keys.map((k) => pool.map(k));
  return xs.map((s, i) => (ok[i] ? keys.reduce((a, k, j) => a + pr(cols[j], k(s)), 0) / keys.length : -1));
}

export function optimize(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): OptimalResult | null {
  const t0 = performance.now();
  const [lo, hi] = spanRows(p, span);
  const len = hi - lo + 1;
  if (len < 50) return null;
  const b = lo + Math.floor(len * SEARCH_SHARE) - 1;     // last row of the search period
  const c = p.chart, cSearch = cut(c, b), cCheck = cut(c, hi);
  let tried = 0;

  const fireCache = new Map<string, ReturnType<typeof signalsOf>["fires"]>();
  const firesOf = (x: StrategyOptions) => {
    const { target: _t, stop: _s, hold: _h, ...entry } = x;
    const k = JSON.stringify(entry);
    let f = fireCache.get(k);
    if (!f) { f = signalsOf(p, x).fires; fireCache.set(k, f); }
    return f;
  };
  const scoreIn = (bars: Bars, x: StrategyOptions, from: number, to: number): Score => {
    tried++;
    const { trades } = bookTrades(bars, x, firesOf(x), from, to);
    const m = moneyOf(bars, x, trades, from, to);
    const bought = trades.filter((t) => t.entry <= to);
    const avg = bought.length ? bought.reduce((s, t) => s + t.net, 0) / bought.length : null;
    return { buys: bought.length, sold: bought.length - m.held, held: m.held, avg, profit: m.total, capital: m.capital_peak, roi: m.roi };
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
  const sets: StrategyOptions[] = [];
  for (let mask = 1; mask < 1 << COND_KEYS.length; mask++) {
    const conds = Object.fromEntries(COND_KEYS.map((k, j) => [k, !!(mask & (1 << j))])) as Record<CondKey, boolean>;
    const n = COND_KEYS.filter((k) => conds[k]).length;
    sets.push({ ...o, conds, combine: "any", window: 1 });
    if (n > 1) for (const window of OPT_WINDOWS) sets.push({ ...o, conds, combine: "all", window });
  }
  const stage1 = best(sets, STAGE_KEEP);
  const total1 = sets.length, est = total1 + STAGE_KEEP * 2 * 38 + STAGE_KEEP * 210;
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
  const entries = best(stage2, STAGE_KEEP);

  // 3. every exit for the best entries; the final candidates are scored together
  const finals: StrategyOptions[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    for (const x of exitsGrid()) {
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
    ranked, current: { o, search: curSearch, check: curCheck, score: curScore }, checkRank, tried,
    search: period(lo, b), check: period(b + 1, hi), ms: performance.now() - t0,
  };
}
