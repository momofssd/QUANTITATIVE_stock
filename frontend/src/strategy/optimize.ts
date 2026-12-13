/**
 * Optimization: searches the checked cards' levels (and, max profit, the max hold) for the combination with the highest
 * ROI on capital used (total profit, sold + held, / the most money tied up at once); ties: the higher total profit.
 *
 * Kept as the user set them: the take profit and the stop (the user's rule, 2026-12-13: never tune them), which cards
 * are checked and how they combine (no card is turned on or off), buy at, the size of each buy, max lots held and the
 * selling order. Searched:
 *   entry  each checked card's levels - Bollinger width x price, RSI level, MACD set x percentile, VIX rise x K lines,
 *          early MA transition EMA set x score x trend filter
 *   exit   max profit (o.optLong off): max hold OPT_HOLDS (or indefinite). Long term (o.optLong on): max hold indefinite,
 *          nothing else (a lot is sold only by your take profit or stop, or held).
 * Every combination of all of them would be many simulations, so the search is staged:
 *   1-2. each checked card's levels in turn (the others held), the best STAGE_KEEP kept at each step, twice over
 *   3. for those STAGE_KEEP entries, every max hold
 * Score: a candidate's percentile rank by ROI on peak capital among the candidates compared (ties: by total profit);
 * candidates with fewer than MIN_BUYS buys are ranked last.
 *
 * Other goals: optimizeWin (each card's level by its win rate) and optimizeRoi (each card's level by its own average
 * return), below. No goal turns a card on or off or changes how the cards combine.
 *
 * Every goal judges on the same period (pickRange): the PICK_YEARS full calendar years before the year of the chart's
 * selected range's end (usually this year, which is left out), from the loaded history whatever range the chart shows;
 * all of it before that year if shorter. Lots still held at its end are valued at its last close. No period is held back (the user's choice): the pick is chosen on these K
 * lines, so it always looks at least as good as yours on them.
 */
import { bookTrades, runStrategy, CONV_MINS, CONV_SET_KEYS, CONV_TRENDS, condWins, strongerGate, type StrongerGate, COND_KEYS, MACD_PCTS, MACD_SET_KEYS, moneyOf, RSI_LEVELS, signalsOf, VIX_DAYS, spanRows, BB_KS, type CondKey, type CondWins, type Prepared, type Span, type StrategyOptions } from "./custom";
import type { Bars } from "./simulate";

/** max holds tried (max profit); the take profit and the stop are never tuned */
export const OPT_HOLDS: (number | null)[] = [5, 10, 20, 40, null];
/** every goal judges on this many full calendar years before the year of the chart's selected range's end */
export const PICK_YEARS = 7;
/** fewer buys than this in the period: too few to judge (ranked last) */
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

export interface Candidate { o: StrategyOptions; search: Score; score: number }

export interface Period { start: string; end: string; k: number }

export interface OptimalResult {
  /** the final candidates (the best entries x every exit), best search score first */
  ranked: Candidate[];
  /** the current settings */
  current: Candidate;
  /** simulations run */
  tried: number;
  /** the period judged on; short: the loaded history has less than PICK_YEARS years */
  range: Period; short: boolean;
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

/** Every exit searched, with your take profit and stop: max profit, each max hold; long term, max hold indefinite. */
export const exitsGrid = (o: StrategyOptions, long: boolean): Exit[] => (long
  ? [{ target: o.target, stop: o.stop, hold: null }]
  : OPT_HOLDS.map((hold) => ({ target: o.target, stop: o.stop, hold })));

/** The settings the optimization searches (everything else is kept as set). */
const SEARCHED = ["conds", "combine", "window", "bbK", "bbPrice", "rsiLevel", "macdSet", "macdPct", "vixRise", "vixDays", "convSet", "convMin", "convTrend", "hold"] as const;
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
  // early MA transition: EMA set x minimum score x trend filter (the weights kept as set)
  conv: CONV_SET_KEYS.flatMap((convSet) => CONV_MINS.flatMap((convMin) => CONV_TRENDS.map((convTrend) => ({ convSet, convMin, convTrend })))),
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

/** The period every goal judges on: rows lo..hi, the PICK_YEARS full calendar years before the year of the chart's
 *  selected range's end - that year (usually this one) is left out (all the loaded history before it if shorter:
 *  short); null if fewer than 50 K lines. span: the same rows as a date range. */
export function pickRange(p: Prepared, span: Span | null): { lo: number; hi: number; short: boolean; span: Span } | null {
  const t = p.chart.time, [, end] = spanRows(p, span);
  const year = new Date(t[end] * 1000).getUTCFullYear();
  const until = Date.UTC(year, 0, 1) / 1000, from = Date.UTC(year - PICK_YEARS, 0, 1) / 1000;
  let hi = end; while (hi >= 0 && t[hi] >= until) hi--;
  let lo = 0; while (lo < hi && t[lo] < from) lo++;
  if (hi < 0 || hi - lo + 1 < 50) return null;
  return { lo, hi, short: t[0] > from, span: { from: t[lo], to: t[hi] } };
}

/** "the 7 full years before 2026 (2026 left out)" / "all the loaded history before 2026 - less than 7 years" */
export const pickText = (r: { range: Period; short: boolean }) => {
  const year = Number(r.range.end.slice(0, 4)) + 1;
  return r.short ? `all the loaded history before ${year} - less than ${PICK_YEARS} years` : `the ${PICK_YEARS} full years before ${year} (${year} left out)`;
};

/** A candidate's Score in rows lo..hi, simulated as if hi were the last K line; the entries' signals are computed once
 *  per entry setting. */
function scorer(p: Prepared, lo: number, hi: number) {
  const c = p.chart, cSearch = cut(c, hi);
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
  return { search: (x: StrategyOptions) => scoreIn(cSearch, x, lo, hi), tried: () => tried };
}

export function optimize(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): OptimalResult | null {
  const t0 = performance.now();
  const per = pickRange(p, span);
  if (!per) return null;
  const { lo, hi } = per;
  const c = p.chart, { search, tried } = scorer(p, lo, hi);
  /** the best `keep` of xs (distinct), by search score among them */
  const best = (xs: StrategyOptions[], keep: number) => {
    const seen = new Set<string>(), uniq = xs.filter((x) => { const k = keyOf(x); return seen.has(k) ? false : (seen.add(k), true); });
    const sc = uniq.map(search), r = rankScores(sc);
    return uniq.map((x, i) => ({ x, s: r[i] })).sort((a, z) => z.s - a.s).slice(0, keep).map((q) => q.x);
  };

  // stages 1-2 use your exit (long term: max hold indefinite). The take profit, the stop, the cards checked and how they
  // combine are kept as set: only the cards' levels (and, max profit, the max hold) are searched.
  const long = o.optLong, grid = exitsGrid(o, long), keepEntries = long ? LONG_KEEP : STAGE_KEEP;
  const base: StrategyOptions = long ? { ...o, hold: null } : o;
  const checked = COND_KEYS.filter((k) => o.conds[k]);
  const est = 1 + keepEntries * 2 * checked.reduce((t, k) => t + LEVELS[k].length + 1, 0) + keepEntries * grid.length;

  // 1-2. each checked card's levels in turn (the others held), the best keepEntries kept at each step, two passes
  let beam = [base], done = 1;
  for (let pass = 0; pass < 2; pass++) {
    for (const k of checked) {
      const tries = beam.flatMap((x) => [x, ...LEVELS[k].map((lv) => ({ ...x, ...lv }))]);
      beam = best(tries, keepEntries);
      done += tries.length; progress?.(Math.min(0.95, done / est));
    }
  }
  const entries = beam;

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
  const sRank = rankScores(sScores);
  const all: Candidate[] = finals.map((x, i) => ({ o: x, search: sScores[i], score: sRank[i] }));
  const ranked = [...all].sort((a, z) => z.score - a.score || z.search.profit - a.search.profit);

  const curSearch = search(o);
  const withCur = rankScores([...sScores, curSearch]), curScore = withCur[withCur.length - 1];
  return {
    ranked, current: { o, search: curSearch, score: curScore }, tried: tried(), short: per.short, long,
    range: { start: c.date[lo], end: c.date[hi], k: hi - lo + 1 }, ms: performance.now() - t0,
  };
}

/** Win-rate goal: a best level below this win rate is marked (no card is turned on or off). */
export const WIN_MIN = 0.7;

/** A card's win rate (null: fewer than MIN_BUYS K lines judged - too few to tell). */
export const winRate = (w: CondWins): number | null => (w.won + w.lost >= MIN_BUYS ? w.won / (w.won + w.lost) : null);

export interface WinLevel { lv: Partial<StrategyOptions>; search: CondWins }
export interface WinCard {
  key: CondKey;
  /** every level tried, best search win rate first (too few judged: last) */
  levels: WinLevel[];
  /** the best level, and whether it reaches WIN_MIN (a mark only: no card is turned on or off) */
  best: WinLevel | null; on: boolean;
}
export interface WinOptimal {
  kind: "win";
  /** the settings found: each card with its best level; which cards are checked and everything else as set */
  o: StrategyOptions;
  cards: WinCard[];
  tried: number;
  /** the period judged on (pickRange); short: the loaded history has less than PICK_YEARS years */
  range: Period; short: boolean;
  ms: number;
}

/**
 * Win-rate goal: each entry card on its own - every level of the card (LEVELS) is judged by the card's win rate
 * (condWins: every K line where the condition held, as if bought there, with the exits as set) on pickRange; the best
 * (ties: more K lines judged) becomes the card's level if at least MIN_BUYS K lines were judged (else the card keeps
 * its level); one below WIN_MIN is marked. No card is turned on or off; exits, combine and everything else are kept.
 */
export function optimizeWin(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): WinOptimal | null {
  const t0 = performance.now();
  const per = pickRange(p, span);
  if (!per) return null;
  const { lo, hi } = per;
  const c = p.chart, cSearch = cut(c, hi);
  const total = COND_KEYS.reduce((s, k) => s + LEVELS[k].length, 0);
  let tried = 0;
  const cards: WinCard[] = COND_KEYS.map((k) => {
    const levels = LEVELS[k].map((lv): WinLevel => {
      const x = { ...o, ...lv }, at = signalsOf(p, x).at;
      tried++; progress?.(tried / total);
      return { lv, search: condWins(cSearch, x, at, lo, hi)[k] };
    });
    const rate = (l: WinLevel) => winRate(l.search) ?? -1;
    levels.sort((a, z) => rate(z) - rate(a) || (z.search.won + z.search.lost) - (a.search.won + a.search.lost));
    const best = levels[0] && winRate(levels[0].search) !== null ? levels[0] : null;
    return { key: k, levels, best, on: !!best && winRate(best.search)! >= WIN_MIN };
  });
  let x: StrategyOptions = o;
  for (const q of cards) if (q.best) x = { ...x, ...q.best.lv };
  return { kind: "win", o: x, cards, tried, short: per.short, range: { start: c.date[lo], end: c.date[hi], k: hi - lo + 1 }, ms: performance.now() - t0 };
}

/** Avg return goal: a level needs at least this many K lines where its card held (in pickRange) to rank. */
export const AVG_MIN = 5;
/** A level: the card's own numbers (as the card shows them: every K line where it held, as a lot with your exits) and
 *  the Back Test with only that card checked. */
export interface RoiLevel { lv: Partial<StrategyOptions>; card: CondWins; search: Score }
export interface RoiCard {
  key: CondKey;
  /** every level tried, best average return first (fewer than AVG_MIN K lines: last) */
  levels: RoiLevel[];
  /** the best level (null: no level had AVG_MIN K lines - the card's level is kept), and the card's level as it was */
  best: RoiLevel | null; current: RoiLevel | null;
}
export interface RoiOptimal {
  kind: "roi";
  /** the settings found: each card's best level; which cards are on, the combine and everything else as set */
  o: StrategyOptions;
  cards: RoiCard[];
  tried: number;
  /** the period the levels were judged on (pickRange); short: the loaded history has less than PICK_YEARS years */
  range: Period; short: boolean;
  ms: number;
}
/** a level ranks if its card held on at least AVG_MIN K lines with an average return */
export const avgOk = (w: CondWins) => w.n >= AVG_MIN && w.avg !== null;
const rateOf = (w: CondWins) => (w.won + w.lost ? w.won / (w.won + w.lost) : 0);

/**
 * Avg return goal (option optRoi): each entry card on its own - every level of the card (LEVELS) is run through the
 * Back Test (runStrategy) on pickRange (the PICK_YEARS full years before the chart's end year), with only that card checked and
 * the exits and everything else as set, and ranked by the card's own average return (condWins: every K line where it
 * held, as a lot with your exits - the Avg return the card shows); ties: the higher win rate, then more K lines. A
 * level with fewer than AVG_MIN K lines ranks last; a card with no level reaching that keeps its level. Each card gets
 * its best level; no card is turned on or off, and the combine ("any" / "all") is kept. No period is held back.
 */
export function optimizeRoi(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): RoiOptimal | null {
  const t0 = performance.now();
  const per = pickRange(p, span), c = p.chart;
  if (!per) return null;
  const { lo, hi } = per, range = per.span;
  const total = COND_KEYS.reduce((t, k) => t + LEVELS[k].length, 0);
  let tried = 0;
  const run = (k: CondKey, lv: Partial<StrategyOptions>, alone: StrategyOptions): RoiLevel => {
    tried++; progress?.(tried / total);
    const r = runStrategy(p, { ...alone, ...lv }, range), m = r.money;
    // the Back Test's average return per buy, sold or still held (valued at the range's last close)
    const avg = r.trades.length ? r.trades.reduce((t, q) => t + q.net, 0) / r.trades.length : null;
    return { lv, card: r.wins[k], search: { buys: r.buys, sold: r.buys - m.held, held: m.held, avg, profit: m.total, capital: m.capital_peak, roi: m.roi } };
  };
  const cards: RoiCard[] = COND_KEYS.map((k) => {
    const alone = { ...o, conds: Object.fromEntries(COND_KEYS.map((q) => [q, q === k])) as Record<CondKey, boolean>, combine: "any" as const, window: 1 };
    const levels = LEVELS[k].map((lv) => run(k, lv, alone));
    const key = (l: RoiLevel) => [avgOk(l.card) ? 1 : 0, l.card.avg ?? -Infinity, rateOf(l.card), l.card.n];
    const order = [...levels].sort((a, z) => { const x = key(a), y = key(z); for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return y[j] - x[j]; return 0; });
    const same = (lv: Partial<StrategyOptions>) => Object.entries(lv).every(([f, v]) => o[f as keyof StrategyOptions] === v);
    return { key: k, levels: order, best: order[0] && avgOk(order[0].card) ? order[0] : null, current: levels.find((l) => same(l.lv)) ?? null };
  });
  let x: StrategyOptions = o;
  for (const q of cards) if (q.best) x = { ...x, ...q.best.lv };
  return { kind: "roi", o: x, cards, tried, range: { start: c.date[lo], end: c.date[hi], k: hi - lo + 1 }, short: per.short, ms: performance.now() - t0 };
}
