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
 * Dynamic searches only entry levels by SMA phase for combined dollar profit, with all exits fixed.
 * Other goals, below: optimizeWin (each card's level by its win rate), optimizeRoi (each card's level by its own
 * average return on pickYears' years; checked cards with no edge over a random entry turned off) and optimizeCombo
 * (every card combination at COMBO_QUALIFY or more, applied together as combination rules). The whole process is
 * written up in Optimization.MD at the repository root.
 *
 * Max profit, Dynamic, Win rate and Avg return judge on pickYears: PICKED_YEARS years - the worst, the best and the 3 nearest the average
 * annual yield - of the full calendar years before the last two (the year of the chart's selected range's end, usually
 * this one, and the year before it are left out; nothing after the years allowed is seen, not even by a lot still held).
 * Max profit runs the Back Test on each picked year on its own, a fresh start each year.
 * Long-term judges on pickRange: the PICK_YEARS full calendar years before the chart's end year, all of the
 * history before it if shorter. Everything comes from the loaded history whatever range the chart shows; lots still
 * held at a period's end are valued at its last close. The pick is chosen on these K lines, so it always looks at least
 * as good as yours on them.
 */
import { bookTrades, winSizer, condsAt, lineJudge, rulesFire, ruleText, type ComboRule, type LineVerdict, runStrategy, CONV_MINS, CONV_SET_KEYS, CONV_TRENDS, condWins, strongerGate, type StrongerGate, COND_KEYS, optsIn, PHASES, PHASE_KEYS, phaseSetOf, type Phase, type PhaseSet, MACD_PCTS, MACD_SET_KEYS, moneyOf, RSI_LEVELS, signalsOf, VIX_DAYS, spanRows, BB_KS, type CondKey, type CondWins, type Prepared, type Span, type StrategyOptions } from "./custom";
import { type Bars } from "./simulate";

/** max holds tried (max profit); the take profit and the stop are never tuned */
export const OPT_HOLDS: (number | null)[] = [5, 10, 20, 40, 60, 90, 120, 180, null];
/** Long-term judges on this many full calendar years before the year of the chart's selected range's end */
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
  /** the period judged on; short (long term): the loaded history has less than PICK_YEARS years */
  range: Period; short: boolean;
  /** max profit: the years judged on (range: their first to last K line, k: the K lines in them); null: long term */
  pick: YearPick | null;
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
    usable: Uint8Array.from(Array.from(c.usable).slice(0, b + 1)), phase: Uint8Array.from(Array.from(c.phase).slice(0, b + 1)),
  };
}

/** Every exit searched, with your take profit and stop: max profit, each max hold; long term, max hold indefinite. */
export const exitsGrid = (o: StrategyOptions, long: boolean): Exit[] => (long
  ? [{ target: o.target, stop: o.stop, hold: null }]
  : OPT_HOLDS.map((hold) => ({ target: o.target, stop: o.stop, hold })));

/** The settings the optimization searches (everything else is kept as set). */
const SEARCHED = ["conds", "combine", "window", "rules", ...PHASE_KEYS, "hold", "phases"] as const;
type Searched = Pick<StrategyOptions, (typeof SEARCHED)[number]>;
export const searchedOf = (o: StrategyOptions): Searched =>
  Object.fromEntries(SEARCHED.map((k) => [k, o[k]])) as Searched;
const keyOf = (o: StrategyOptions) => JSON.stringify(searchedOf(o));
/** The candidate's searched settings are the ones in o (it is applied). */
export const sameSearched = (a: StrategyOptions, b: StrategyOptions) => keyOf(a) === keyOf(b);
/** o with a candidate's searched settings. */
export const applyCandidate = (o: StrategyOptions, c: StrategyOptions): StrategyOptions =>
  o.optDyn ? { ...o, phases: c.phases } : { ...o, ...searchedOf(c) };

/** Each condition's levels the search tries. */
export const LEVELS: Record<CondKey, Partial<PhaseSet>[]> = {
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

/** The period Long-term judges on: rows lo..hi, the PICK_YEARS full calendar years before the year of the chart's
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

/** A candidate's Score over the periods (rows lo..hi each), each simulated on its own: a fresh start, as if its hi were
 *  the last K line. Buys and profit are added up, capital is the most money tied up at once in any of them, ROI the
 *  profit / that capital. The entries' signals are computed once per entry setting. */
function scorer(p: Prepared, periods: { lo: number; hi: number }[]) {
  const c = p.chart, parts = periods.map((q) => ({ ...q, bars: cut(c, q.hi) }));
  let tried = 0;
  const fireCache = new Map<string, { fires: ReturnType<typeof signalsOf>["fires"]; gate: StrongerGate }>();
  const sigOf = (x: StrategyOptions) => {
    const { target: _t, stop: _s, hold: _h, ...entry } = x;
    const k = JSON.stringify(entry);
    let f = fireCache.get(k);
    if (!f) {
      // (worked out once per K line: the same entry is run with many exits)
      const sg = signalsOf(p, x), g = strongerGate(p, x, sg), fired: CondKey[][] = [], on: boolean[] = [];
      for (const { lo, hi } of periods) for (let i = lo; i <= hi; i++) { fired[i] = sg.fires(i); on[i] = g.active(i); }
      f = { fires: (i) => fired[i], gate: { ...g, active: (i) => on[i] } }; fireCache.set(k, f);
    }
    return f;
  };
  const search = (x: StrategyOptions): Score => {
    tried++;
    const sg = sigOf(x);
    let buys = 0, held = 0, nets = 0, profit = 0, capital = 0;
    for (const { bars, lo, hi } of parts) {
      const { trades } = bookTrades(bars, x, sg.fires, lo, hi, undefined, sg.gate);
      const m = moneyOf(bars, x, trades, lo, hi);
      for (const t of trades) {
        if (t.entry > hi) continue;
        buys++; nets += t.net;
        if (t.reason === "open" || t.exit > hi) held++;
      }
      profit += m.total; capital = Math.max(capital, m.capital_peak);
    }
    return { buys, sold: buys - held, held, avg: buys ? nets / buys : null, profit, capital, roi: capital > 0 ? profit / capital : null };
  };
  return { search, tried: () => tried };
}

export function optimize(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): OptimalResult | null {
  const t0 = performance.now(), c = p.chart;
  // max profit: the picked years, each on its own; long term: the PICK_YEARS years in one run
  const pick = o.optLong ? null : pickYears(p, span), per = o.optLong ? pickRange(p, span) : null;
  const periods = pick ? yearRows(c, pick) : per ? [{ lo: per.lo, hi: per.hi }] : null;
  if (!periods) return null;
  const { search, tried } = scorer(p, periods);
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
    ranked, current: { o, search: curSearch, score: curScore }, tried: tried(), short: !!per?.short, pick, long,
    range: { start: c.date[periods[0].lo], end: c.date[periods[periods.length - 1].hi], k: periods.reduce((t, q) => t + q.hi - q.lo + 1, 0) }, ms: performance.now() - t0,
  };
}

export interface DynScore {
  buys: number;
  realized: number;
  unrealized: number;
  profit: number;
}
export interface DynPhase {
  phase: Phase;
  k: number;
  was: PhaseSet;
  set: PhaseSet;
  current: DynScore;
  best: DynScore;
}
export interface DynOptimal {
  kind: "dyn";
  o: StrategyOptions;
  phases: DynPhase[];
  all: DynScore;
  current: DynScore;
  tried: number;
  pick: YearPick;
  range: Period;
  ms: number;
}

/** Search complete sets of phase entries. FIFO, lot limits, card sizing and the stronger-reading
 *  rule couple the phases, so a candidate must run as one portfolio in each training year. */
export function optimizeDynamic(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): DynOptimal | null {
  const t0 = performance.now(), pick = pickYears(p, span, PICKED_YEARS);
  if (!pick) return null;
  const periods = yearRows(p.chart, pick).map(({ lo, hi }) => ({ lo, hi, bars: cut(p.chart, hi) }));
  const c = periods[periods.length - 1].bars, pc = { ...p, chart: c };
  const counts = PHASES.map(() => 0);
  for (const { lo, hi } of periods) for (let i = lo; i <= hi; i++) counts[c.phase[i]]++;

  type Entries = Record<Phase, PhaseSet>;
  const initial = Object.fromEntries(PHASES.map((ph) => [ph, phaseSetOf(optsIn(o, ph))])) as Entries;
  const score = (phases: Entries, details = false) => {
    const x = { ...o, phases }, sg = signalsOf(pc, x), gate = strongerGate(pc, x, sg);
    // As in the backtest, only verdicts settled by each signal's close affect its stake.
    const stake = x.sizeByWin ? winSizer(c, x, sg.at, sg.chosen) : undefined;
    const empty = (): DynScore => ({ buys: 0, realized: 0, unrealized: 0, profit: 0 });
    const all = empty(), byPhase = PHASES.map(empty);
    for (const { bars, lo, hi } of periods) {
      const { trades } = bookTrades(bars, x, sg.fires, lo, hi, stake, gate);
      const add = (s: DynScore, lots: typeof trades) => {
        const m = moneyOf(bars, x, lots, lo, hi);
        s.buys += lots.length;
        s.realized += m.realized;
        s.unrealized += m.unrealized;
        s.profit = s.realized + s.unrealized;
      };
      add(all, trades);
      // Attribute already matched sales and retained shares to the original buy signal.
      if (details) byPhase.forEach((s, j) => add(s, trades.filter((t) => c.phase[t.signal] === j)));
    }
    return { all, byPhase };
  };

  const before = score(initial, true);
  const profit = new Map([[JSON.stringify(initial), before.all.profit]]);
  const checked = COND_KEYS.filter((k) => o.conds[k]);
  const active = PHASES.filter((_, i) => counts[i] > 0);
  const steps = 2 * active.length * checked.length;
  let done = 0, beam = [initial];
  for (let pass = 0; pass < 2; pass++) for (const phase of active) for (const k of checked) {
    // Keep incumbents first on ties. Unobserved phases retain their original levels.
    const candidates = new Map<string, Entries>();
    const consider = (entries: Entries) => {
      const key = JSON.stringify(entries);
      if (!profit.has(key)) profit.set(key, score(entries).all.profit);
      candidates.set(key, entries);
    };
    beam.forEach(consider);
    for (const entries of beam) for (const lv of LEVELS[k]) {
      consider({ ...entries, [phase]: { ...entries[phase], ...lv } });
    }
    beam = [...candidates].sort(([a], [b]) => profit.get(b)! - profit.get(a)!).slice(0, STAGE_KEEP).map(([, entries]) => entries);
    progress?.(++done / steps);
  }
  const winner = beam[0], after = winner === initial ? before : score(winner, true);
  return {
    kind: "dyn", o: { ...o, phases: winner }, all: after.all, current: before.all, tried: profit.size, pick,
    phases: PHASES.map((phase, i) => ({
      phase, k: counts[i], was: initial[phase], set: winner[phase], current: before.byPhase[i], best: after.byPhase[i],
    })),
    range: { start: c.date[periods[0].lo], end: c.date[c.date.length - 1], k: counts.reduce((a, b) => a + b, 0) },
    ms: performance.now() - t0,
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
  /** the years the levels were judged on (pickYears); range: their first to last K line, k: the K lines in them */
  pick: YearPick; range: Period;
  ms: number;
}

/**
 * Win-rate goal: each entry card on its own - every level of the card (LEVELS) is judged by the card's win rate
 * (condWins: every K line where the condition held, as if bought there, with the exits as set) on the years of pickYears (as Avg return: nothing after them is seen); the best
 * (ties: more K lines judged) becomes the card's level if at least MIN_BUYS K lines were judged (else the card keeps
 * its level); one below WIN_MIN is marked. No card is turned on or off; exits, combine and everything else are kept.
 */
export function optimizeWin(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): WinOptimal | null {
  const t0 = performance.now();
  const pick = pickYears(p, span);
  if (!pick) return null;
  const { c, pc, lo, hi, keep, k: kLines } = pickedChart(p, pick);
  const total = COND_KEYS.reduce((s, k) => s + LEVELS[k].length, 0);
  let tried = 0;
  const cards: WinCard[] = COND_KEYS.map((k) => {
    const levels = LEVELS[k].map((lv): WinLevel => {
      const x = { ...o, ...lv }, at = signalsOf(pc, x).at;
      tried++; progress?.(tried / total);
      return { lv, search: condWins(c, x, at, lo, hi, keep)[k] };
    });
    const rate = (l: WinLevel) => winRate(l.search) ?? -1;
    levels.sort((a, z) => rate(z) - rate(a) || (z.search.won + z.search.lost) - (a.search.won + a.search.lost));
    const best = levels[0] && winRate(levels[0].search) !== null ? levels[0] : null;
    return { key: k, levels, best, on: !!best && winRate(best.search)! >= WIN_MIN };
  });
  let x: StrategyOptions = o;
  for (const q of cards) if (q.best) x = { ...x, ...q.best.lv };
  return { kind: "win", o: x, cards, tried, pick, range: { start: c.date[lo], end: c.date[hi], k: kLines }, ms: performance.now() - t0 };
}

/** Avg return goal: a level needs at least this many K lines where its card held (in the picked years) to rank. */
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
  /** the card is turned off (it was checked): no level with AVG_MIN K lines, or the best level's Avg return is no
   *  better than a random entry's (RoiOptimal.base) */
  off: boolean;
}
/** One year the Max profit, Dynamic, Win rate and Avg return goals judge on: its annual yield (buy and hold, last close to last close) and why it was
 *  picked. */
export interface PickedYear { year: number; ret: number; role: "worst" | "best" | "average" }
export interface YearPick {
  /** the picked years, oldest first (fewer than PICKED_YEARS when the history has fewer such years) */
  years: PickedYear[];
  /** the average annual yield of every year picked from, and how many there are */
  avg: number; of: number;
  /** the first and last year picked from, and the chart's end year: it and the year before it are left out */
  first: number; last: number; end: number;
}
export interface RoiOptimal {
  kind: "roi";
  /** the settings found: each card's best level; which cards are on, the combine and everything else as set */
  o: StrategyOptions;
  cards: RoiCard[];
  tried: number;
  /** the years the levels were judged on (pickYears); range: their first to last K line, k: the K lines in them */
  pick: YearPick; range: Period;
  /** a random entry: the average return of a lot bought at every K line of those years, with your exits (as a card's
   *  Avg return) - a card must beat it to stay on */
  base: number | null;
  ms: number;
}
/** Max profit, Dynamic, Win rate and Avg return judge on this many years: the worst, the best and the rest nearest the average annual yield */
export const PICKED_YEARS = 5;
/** with a shorter history, all the years there are - at least this many (the worst, the best and one between) */
export const PICKED_MIN = 3;

/** "2025 and 2026" - the years a pick leaves out: the year before the chart's end year, and that year. */
export const leftText = (end: number) => `${end - 1} and ${end}`;

/**
 * The years Max profit, Dynamic, Win rate and Avg return judge on, picked from every full calendar year before the last two (the chart's
 * end year and the year before it are left out - the user's rule) with an annual yield: its last close / the year
 * before's last close - 1 (buy and hold; the history's first year has no close before it). Picked: the worst year, the
 * best year, and the PICKED_YEARS - 2 others nearest the average of all of them. Fewer than PICKED_YEARS such years: all
 * of them unless fewer than min (Dynamic requires all five).
 */
export function pickYears(p: Prepared, span: Span | null, min = PICKED_MIN): YearPick | null {
  const c = p.chart, [, end] = spanRows(p, span);
  if (!c.date.length) return null;
  const endYear = Number(c.date[end].slice(0, 4));
  const lastClose = new Map<number, number>();
  for (let i = 0; i <= end; i++) { const y = Number(c.date[i].slice(0, 4)); if (y < endYear - 1) lastClose.set(y, c.close[i]); }
  const all = [...lastClose.keys()].sort((a, b) => a - b).flatMap((y) => (lastClose.has(y - 1) ? [{ year: y, ret: lastClose.get(y)! / lastClose.get(y - 1)! - 1 }] : []));
  if (all.length < min) return null;
  const avg = all.reduce((t, x) => t + x.ret, 0) / all.length;
  const byRet = [...all].sort((a, b) => a.ret - b.ret);
  const worst = byRet[0], best = byRet[byRet.length - 1];
  const near = all.filter((x) => x !== worst && x !== best)
    .sort((a, b) => Math.abs(a.ret - avg) - Math.abs(b.ret - avg) || b.year - a.year).slice(0, PICKED_YEARS - 2);
  const years: PickedYear[] = [{ ...worst, role: "worst" as const }, { ...best, role: "best" as const }, ...near.map((x) => ({ ...x, role: "average" as const }))]
    .sort((a, b) => a.year - b.year);
  return { years, avg, of: all.length, first: all[0].year, last: all[all.length - 1].year, end: endYear };
}

/** Each picked year's rows of the chart. */
const yearRows = (c: Bars, pick: YearPick) => pick.years.map((y) => {
  const at = (i: number) => Number(c.date[i].slice(0, 4));
  let lo = 0; while (at(lo) < y.year) lo++;
  let hi = lo; while (hi + 1 < c.date.length && at(hi + 1) === y.year) hi++;
  return { lo, hi };
});
/** The chart the cards are judged on for picked years: cut after the last year picked from, so nothing later is seen (a
 *  lot still held then is valued at that year's last close). spans: each picked year's rows; lo..hi: from the first
 *  picked year to the last, keep: a row in one of them; k: the K lines in them. */
function pickedChart(p: Prepared, pick: YearPick) {
  let end = p.chart.date.length - 1; while (Number(p.chart.date[end].slice(0, 4)) > pick.last) end--;
  const c = cut(p.chart, end), pc: Prepared = { ...p, chart: c }, spans = yearRows(c, pick);
  const picked = new Set(pick.years.map((y) => y.year));
  return { c, pc, spans, lo: spans[0].lo, hi: spans[spans.length - 1].hi, keep: (i: number) => picked.has(Number(c.date[i].slice(0, 4))),
    k: spans.reduce((t, sp) => t + sp.hi - sp.lo + 1, 0) };
}
/** a level ranks if its card held on at least AVG_MIN K lines with an average return */
export const avgOk = (w: CondWins) => w.n >= AVG_MIN && w.avg !== null;
const rateOf = (w: CondWins) => (w.won + w.lost ? w.won / (w.won + w.lost) : 0);

/**
 * Avg return goal (option optRoi): each entry card on its own - every level of the card (LEVELS), with only that card
 * checked and the exits and everything else as set, judged on the years of pickYears (the worst, the best and the
 * near-average ones; the chart is cut after the last year allowed, so no lot sees the two years left out), ranked by the card's own average return there (condWins over the
 * K lines of those years: every K line where it held, as a lot with your exits - the Avg return the card shows); ties:
 * the higher win rate, then more K lines. A level with fewer than AVG_MIN K lines ranks last; a card with no level
 * reaching that keeps its level. Beside it the Back Test with that card alone, each picked year run on its own. Each
 * card gets its best level; a checked card is turned off when no level reaches AVG_MIN K lines or its best Avg return
 * is no better than a random entry's in those years (base). No card is turned on. No period is held back.
 */
export function optimizeRoi(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): RoiOptimal | null {
  const t0 = performance.now();
  const pick = pickYears(p, span);
  if (!pick) return null;
  const { c, pc, spans, lo, hi, keep, k: kLines } = pickedChart(p, pick);
  // a random entry: every usable K line of the picked years as a lot with your exits (as a card's Avg return)
  const lj = lineJudge(c, o);
  let baseSum = 0, baseN = 0;
  for (let i = lo; i <= hi; i++) { if (!c.usable[i] || !keep(i)) continue; const v = lj(i); if (v) { baseSum += v.ret; baseN++; } }
  const base = baseN ? baseSum / baseN : null;
  const total = COND_KEYS.reduce((t, k) => t + LEVELS[k].length, 0);
  let tried = 0;
  const run = (k: CondKey, lv: Partial<StrategyOptions>, alone: StrategyOptions): RoiLevel => {
    tried++; progress?.(tried / total);
    const x = { ...alone, ...lv }, card = condWins(c, x, signalsOf(pc, x).at, lo, hi, keep)[k];
    // the Back Test with this card alone, each picked year on its own (a fresh start each year): buys and profit added
    // up, the most money tied up in any year, ROI the average of the years with a buy
    let buys = 0, held = 0, profit = 0, capital = 0, sum = 0, nets = 0, rois: number[] = [];
    for (const sp of spans) {
      const r = runStrategy(pc, x, { from: c.time[sp.lo], to: c.time[sp.hi] }), m = r.money;
      buys += r.buys; held += m.held; profit += m.total; capital = Math.max(capital, m.capital_peak);
      for (const q of r.trades) { sum += q.net; nets++; }
      if (m.roi !== null) rois.push(m.roi);
    }
    const roi = rois.length ? rois.reduce((t, v) => t + v, 0) / rois.length : null;
    return { lv, card, search: { buys, sold: buys - held, held, avg: nets ? sum / nets : null, profit, capital, roi } };
  };
  const cards: RoiCard[] = COND_KEYS.map((k) => {
    const alone = { ...o, conds: Object.fromEntries(COND_KEYS.map((q) => [q, q === k])) as Record<CondKey, boolean>, combine: "any" as const, window: 1, rules: null };
    const levels = LEVELS[k].map((lv) => run(k, lv, alone));
    const key = (l: RoiLevel) => [avgOk(l.card) ? 1 : 0, l.card.avg ?? -Infinity, rateOf(l.card), l.card.n];
    const order = [...levels].sort((a, z) => { const x = key(a), y = key(z); for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return y[j] - x[j]; return 0; });
    const same = (lv: Partial<StrategyOptions>) => Object.entries(lv).every(([f, v]) => o[f as keyof StrategyOptions] === v);
    const best = order[0] && avgOk(order[0].card) ? order[0] : null;
    const off = o.conds[k] && (!best || base === null || !(best.card.avg! > base));
    return { key: k, levels: order, best, current: levels.find((l) => same(l.lv)) ?? null, off };
  });
  let x: StrategyOptions = o;
  for (const q of cards) if (q.best) x = { ...x, ...q.best.lv };
  // a checked card with no edge over a random entry is turned off (the combination rules, if any, are dropped with it)
  if (cards.some((q) => q.off)) x = { ...x, conds: Object.fromEntries(COND_KEYS.map((k) => [k, x.conds[k] && !cards.find((q) => q.key === k)!.off])) as Record<CondKey, boolean>, rules: null };
  return { kind: "roi", o: x, cards, tried, pick, base, range: { start: c.date[lo], end: c.date[hi], k: kLines }, ms: performance.now() - t0 };
}

/** Best combo goal: the windows tried for 2 or more cards ("all met within N K lines"; 1 = the same K line). */
export const COMBO_WINDOWS = [1, 3, 5, 10];
/** a combination needs at least this many K lines judged (won + lost) to rank - fewer: too few to trust a win rate */
export const COMBO_MIN = 20;
/** a combination qualifies (joins the rules applied) at this win rate or more, with COMBO_MIN judged */
export const COMBO_QUALIFY = 0.85;
/** One combination of entry cards and how it did. */
export interface ComboRow {
  cards: CondKey[]; window: number;
  /** the settings: this combination as the only combination rule (your own settings: as set) */
  o: StrategyOptions;
  /** K lines where it fires (lines), judged by the cards' win rule: won, lost, open (too recent to tell) */
  lines: number; won: number; lost: number; open: number;
  /** won / (won + lost); null: none judged */
  rate: number | null;
  /** average return of those K lines as lots with your exits, sold or still held (at the period's last close) - as the
   *  cards' Avg return */
  avg: number | null;
}
export interface ComboOptimal {
  kind: "combo";
  /** the settings found: every qualified combination as a combination rule (a buy when any one fires); levels, exits
   *  and everything else as set. No combination qualified: no card checked (no buys). */
  o: StrategyOptions;
  /** every combination tried, best first (fewer than COMBO_MIN judged: last); best: the first if it has COMBO_MIN */
  rows: ComboRow[]; best: ComboRow | null;
  /** the rows that qualify (COMBO_QUALIFY or more, COMBO_MIN judged), best first; rules: them as combination rules
   *  (a card set qualified at several windows: its longest; one the other rules cover - it adds no K line - left out);
   *  combined: the rules together, judged the same way */
  qualified: ComboRow[]; rules: ComboRule[]; combined: ComboRow | null;
  /** your settings, judged the same way */
  current: ComboRow;
  tried: number;
  /** the whole loaded history up to the last K line before the chart's end year (that year left out) */
  range: Period;
  ms: number;
}
/** "RSI alone" / "RSI + MACD, same K line" / "BB + RSI + VIX, within 5 K" */
export const comboText = (cards: CondKey[], window: number) => ruleText({ cards, window });

/** Every set of 1 to maxCards of the cards (in COND_KEYS order). */
function subsets(maxCards: number): CondKey[][] {
  const out: CondKey[][] = [];
  const rec = (from: number, cur: CondKey[]) => {
    if (cur.length) out.push(cur);
    if (cur.length === maxCards) return;
    for (let j = from; j < COND_KEYS.length; j++) rec(j + 1, [...cur, COND_KEYS[j]]);
  };
  rec(0, []);
  return out.sort((a, z) => a.length - z.length);
}

/**
 * Best combo goal (option optCombo): which entry cards to use - one card alone, or 2 to 4 cards met together (on the
 * same K line or within 3 / 5 / 10 K lines: one of them on the K line, every one on it or one of the window - 1 before)
 * - judged as the cards' own win rate is (custom.ts lineJudge / condWins: every K line where it fires, as if bought
 * there with your exits: won if +WIN_REACH ATR came within WIN_SHORT K lines, the take profit sold it at a profit, or it
 * never dropped deep), over the whole loaded history before the chart's end year (the chart cut there, so that year
 * decides nothing). The cards' levels and the exits are kept. Ranked by win rate; ties: more K lines judged; fewer than
 * COMBO_MIN judged rank last. Every combination at COMBO_QUALIFY or more qualifies; the result is all of them as
 * combination rules (a buy when any one fires). Unlike the other goals it turns cards on and off - its purpose.
 */
export function optimizeCombo(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): ComboOptimal | null {
  const t0 = performance.now();
  const t = p.chart.time, [, end] = spanRows(p, span);
  const until = Date.UTC(new Date(t[end] * 1000).getUTCFullYear(), 0, 1) / 1000;
  let hi = end; while (hi >= 0 && t[hi] >= until) hi--;
  const lo = 0;
  if (hi - lo + 1 < 50) return null;
  const c = cut(p.chart, hi);
  const at = Array.from({ length: hi + 1 }, (_, i) => condsAt(p, o, i));
  const heldIn = (k: CondKey, i: number, w: number) => { for (let j = Math.max(0, i - w + 1); j <= i; j++) if (at[j][k]) return true; return false; };
  // each K line's verdict once (it is the same whichever combination fires there)
  const lj = lineJudge(c, o), memo = new Map<number, LineVerdict | null>();
  const verdict = (i: number) => { if (!memo.has(i)) memo.set(i, lj(i)); return memo.get(i)!; };
  const judgeOf = (cards: CondKey[], window: number, x: StrategyOptions, fires: (i: number) => boolean): ComboRow => {
    let lines = 0, won = 0, lost = 0, open = 0, sum = 0;
    for (let i = lo; i <= hi; i++) {
      if (!c.usable[i] || !fires(i)) continue;
      const r = verdict(i);
      if (!r) continue;
      lines++; sum += r.ret;
      if (r.v === "lost") lost++; else if (r.v === "open") open++; else won++;
    }
    return { cards, window, o: x, lines, won, lost, open, rate: won + lost ? won / (won + lost) : null, avg: lines ? sum / lines : null };
  };
  const mask = (cards: CondKey[]) => Object.fromEntries(COND_KEYS.map((k) => [k, cards.includes(k)])) as Record<CondKey, boolean>;
  const ruleFires = (rules: ComboRule[]) => (i: number) => rulesFire(rules, (k) => at[i][k], (k, w) => heldIn(k, i, w)).length > 0;
  const tries: ComboRule[] = subsets(4).flatMap((cards) => (cards.length === 1 ? [{ cards, window: 1 }] : COMBO_WINDOWS.map((window) => ({ cards, window }))));
  const rows = tries.map((rule, j) => {
    progress?.((j + 1) / tries.length);
    const x: StrategyOptions = { ...o, conds: mask(rule.cards), combine: "any", window: 1, rules: [rule] };
    return judgeOf(rule.cards, rule.window, x, ruleFires([rule]));
  });
  const ok = (r: ComboRow) => r.won + r.lost >= COMBO_MIN && r.rate !== null;
  rows.sort((a, z) => Number(ok(z)) - Number(ok(a)) || (z.rate ?? -1) - (a.rate ?? -1) || (z.won + z.lost) - (a.won + a.lost));
  const best = rows[0] && ok(rows[0]) ? rows[0] : null;
  const qualified = rows.filter((r) => ok(r) && r.rate! >= COMBO_QUALIFY - 1e-12);
  // the qualified combinations as rules: a card set that qualified at several windows once, at its longest (it fires
  // on every K line a shorter one does)
  const longest = new Map<string, ComboRule>();
  for (const r of qualified) {
    const id = r.cards.join("+"), had = longest.get(id);
    if (!had || r.window > had.window) longest.set(id, { cards: r.cards, window: r.window });
  }
  // a rule another one covers adds no K line: S (fewer cards, all of them in R, a window at least R's - or one card)
  // fires whenever R's card that holds now is one of S's, and every other card of R is a one-card rule
  const kept = [...longest.values()], single = new Set(kept.filter((r) => r.cards.length === 1).map((r) => r.cards[0]));
  const covers = (S: ComboRule, R: ComboRule) => S.cards.length < R.cards.length && S.cards.every((k) => R.cards.includes(k))
    && (S.cards.length === 1 || S.window >= R.window) && R.cards.every((k) => S.cards.includes(k) || single.has(k));
  const num = (r: ComboRule) => r.cards.map((k) => COND_KEYS.indexOf(k) + 1).join("+");
  const rules = kept.filter((R) => !kept.some((S) => S !== R && covers(S, R)))
    .sort((a, z) => num(a).localeCompare(num(z)) || a.window - z.window);     // by card number: 1, 1+2, 2, 4 ...
  const union = COND_KEYS.filter((k) => rules.some((r) => r.cards.includes(k)));
  const ro: StrategyOptions | null = rules.length ? { ...o, conds: mask(union), combine: "any", window: 1, rules } : null;
  const combined = ro ? judgeOf(union, 0, ro, ruleFires(rules)) : null;
  const mine = COND_KEYS.filter((k) => o.conds[k]), sg = signalsOf(p, o);
  const current = judgeOf(mine, o.window, o, (i) => sg.fires(i).length > 0);
  return {
    // nothing qualifies: no card is checked (no buys) - the cards of an earlier search or another ticker are not kept,
    // as they would look like this search's result
    kind: "combo", o: ro ?? { ...o, conds: mask([]), combine: "any", window: 1, rules: null }, rows, best, qualified, rules, combined, current,
    tried: rows.length + 1, range: { start: p.chart.date[lo], end: p.chart.date[hi], k: hi - lo + 1 }, ms: performance.now() - t0,
  };
}
