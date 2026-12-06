/**
 * Optimal simulation: every combination of
 *   entry conditions  each subset of the five, with "all must be met" and "any one", and each condition's level:
 *                     band break by the low / close; RSI <= 15 / 20 / 25 / 30; SMA spread <= 0.25 / 0.5 / 1 ATR;
 *                     VIX +10 / 15 / 20 / 30% over 1 / 3 / 5 K lines (the divergence keeps its swing length)
 *   exits             take profit x stop x max hold
 * buying at the signal K line's close. Kept as the user set them (not searched): the "all" window, the divergence's
 * swing length, the max lots held, the size of each buy and the selling order.
 *
 * Picking the best of ~760,000 combinations on the same K lines finds luck as easily as an edge, so the selected
 * range is split in time: the combinations are ranked on its first 70% ("search") only, and each one's result on
 * the last 30% ("check"), which the ranking never saw, is shown beside it. Each period is simulated as if it ended
 * at its own last K line: lots still held then are valued at that close (the search cannot peek into the check
 * period). Money: each buy sized as in the backtest. Condition setups that make exactly the same buys are scored
 * once (the simplest one stands for them).
 */
import { COND_KEYS, condsAt, qtyAt, spanRows, type CondKey, type Prepared, type Span, type StrategyOptions, type VixDays } from "./custom";
import { sellRank, simulate, type Bars, type Series } from "./simulate";

export const OPT_TARGETS = [1, 1.5, 2, 3];
export const OPT_STOPS: (number | null)[] = [null, 0.5, 1, 1.5, 2, 2.5, 3];
export const OPT_HOLDS: (number | null)[] = [5, 10, 20, 40, null];
/** the condition levels searched (the same choices as on the cards) */
export const OPT_LEVELS = {
  bbPrice: ["low", "close"] as const, rsiLevel: [15, 20, 25, 30], smaGap: [0.25, 0.5, 1], smaTrend: [null, 20] as (5 | 10 | 20 | null)[],
  vixRise: [10, 15, 20, 30], vixDays: [1, 3, 5] as VixDays[],
};
export const SEARCH_SHARE = 0.7;
/** a combination is ranked only with at least this many closed trades and separate episodes in the search period */
export const OPT_MIN_TRADES = 10;
const TOP = 30;
/** the user's choice of how many sold trades a ranked combination needs in the search period (10 = the minimum) */
export const OPT_MIN_SOLD = [10, 30, 100, 300];

export type RankBy = "roi" | "profit" | "avg";
export const RANK_BY: RankBy[] = ["roi", "profit", "avg"];

/** A condition's level: the options it reads. */
export type Levels = Partial<Pick<StrategyOptions, "bbPrice" | "rsiLevel" | "smaGap" | "smaTrend" | "vixRise" | "vixDays" | "divSwing">>;

/** One combination's result in one period (each buy sized by the user's setting). */
export interface PeriodScore {
  buys: number; closed: number; wins: number;
  /** average return of the closed trades (null = none) and its edge over entering at every K line, same exits */
  avg: number | null; edge: number | null;
  /** average return of every buy, lots still held valued at the period's last close (null = no buys): unlike avg it
   *  also counts the losers a setup without stop / time limit is still holding */
  avg_all: number | null;
  /** separate episodes of overlapping closed trades */
  episodes: number;
  /** lots held at the period's end; profit sold + held; most capital tied up at once; profit / that capital */
  held: number; profit: number; capital: number; roi: number | null;
}

export interface Candidate {
  id: string;
  conds: CondKey[]; combine: "all" | "any";
  /** the levels of the chosen conditions */
  levels: Levels;
  target: number; stop: number | null; hold: number | null;
  search: PeriodScore; check: PeriodScore;
  /** other condition setups with exactly the same buys (in both periods) */
  twins: number;
}

export interface Period { start: string; end: string; k: number }

/** The ranking among the combinations with at least `min` sold trades in the search period. */
export interface MinView {
  min: number;
  /** combinations ranked */
  ranked: number;
  /** best first on the search period, per ranking */
  top: Record<RankBy, Candidate[]>;
  /** the check period's value of the ranking measure: median of all ranked combinations */
  median: Record<RankBy, number | null>;
  /** the current settings' rank (null = not ranked here) */
  rank: Record<RankBy, number | null>;
}

export interface OptimalResult {
  /** per choice of OPT_MIN_SOLD */
  views: MinView[];
  /** the current settings, if they are in the grid */
  current: Candidate | null;
  /** combinations: all, scored (distinct buys) */
  tested: number; scored: number;
  setups: number;
  search: Period; check: Period;
  /** kept as the user set them */
  fixed: Pick<StrategyOptions, "window" | "maxLots" | "sizeBy" | "shares" | "dollars" | "sellOrder">;
  ms: number;
}

/** The chart cut after row b: a period simulated as if its last K line were the latest. */
export function cut(c: Bars, b: number): Bars {
  const s = <T,>(a: T[]) => a.slice(0, b + 1);
  return {
    time: s(c.time), date: s(c.date), open: s(c.open), high: s(c.high), low: s(c.low), close: s(c.close), atr: s(c.atr),
    usable: Uint8Array.from(Array.from(c.usable).slice(0, b + 1)),
  };
}

/** Outcome of a buy at the close of every usable row a..b, for one exit setting (index = row - a). */
interface Outcomes { net: Float64Array; pnl: Float64Array; exit: Int32Array; open: Uint8Array; rank: Uint8Array; base: number | null }

function outcomes(bars: Bars, a: number, target: number, stop: number | null, hold: number | null, sellAll = false): Outcomes {
  const b = bars.time.length - 1, len = b - a + 1;
  const r: Series = { chart: bars, horizon: hold ?? Infinity };
  const net = new Float64Array(len), pnl = new Float64Array(len), exit = new Int32Array(len), open = new Uint8Array(len), rank = new Uint8Array(len);
  let bs = 0, bn = 0;
  for (let i = a; i <= b; i++) {
    if (!bars.usable[i]) continue;
    const px = bars.close[i], tp = px + target * bars.atr[i], sl = stop === null ? null : px - stop * bars.atr[i];
    const s = simulate(r, i, i, px, tp, sl, true);
    const q = i - a;
    if (typeof s === "string") { exit[q] = i; continue; }       // cannot happen at the close (ATR > 0); return 0
    net[q] = s.price / px - 1; pnl[q] = s.price - px; exit[q] = s.exit; open[q] = s.reason === "open" ? 1 : 0;
    rank[q] = s.reason === "open" ? 9 : sellRank(s.reason, s.price, bars.open[s.exit]);
    // random entry, as in the backtest's statistics: closed outcomes of K lines whose whole window is known
    if (!open[q] && (hold === null || i + hold <= b)) { bs += net[q]; bn++; }
  }
  if (sellAll) {
    // random entry sold like the strategy: bought at every usable close, all sold together at the first level any of
    // them hits (lots never sold are left out)
    bs = 0; bn = 0;
    let g0 = -1, fx = Infinity, fr = 0, fp = 0;
    const settle = (upTo: number) => {
      if (fx !== Infinity) for (let j = g0; j < upTo; j++) if (bars.usable[j]) { bs += fp / bars.close[j] - 1; bn++; }
      g0 = -1; fx = Infinity;
    };
    for (let i = a; i <= b; i++) {
      if (!bars.usable[i]) continue;
      if (fx <= i) settle(i);
      if (g0 < 0) g0 = i;
      const q = i - a;
      if (open[q]) continue;
      const x = exit[q], r = rank[q], px = bars.close[i] + pnl[q];
      if (x < fx || (x === fx && (r < fr || (r === fr && (r === 1 ? px > fp : px < fp))))) { fx = x; fr = r; fp = px; }
    }
    if (g0 >= 0) settle(b + 1);
  }
  return { net, pnl, exit, open, rank, base: bn ? bs / bn : null };
}

/** Scores the buys fire[0..m) (ascending rows) of one period. */
function score(fire: Int32Array, m: number, o: Outcomes, bars: Bars, a: number, cap: Float64Array, maxLots: number | null,
  qn: Float64Array): PeriodScore {
  const b = bars.time.length - 1, len = b - a + 1;
  let closed = 0, wins = 0, sumNet = 0, sumAll = 0, realized = 0, unreal = 0, held = 0, episodes = 0, until = -1, buys = 0;
  let first = -1;
  // max lots held (the user's setting): sell K lines of the lots held (a lot held to the end: Infinity)
  let active: number[] = [];
  for (let f = 0; f < m; f++) {
    const i = fire[f], q = i - a, px = bars.close[i];
    if (maxLots !== null) {
      active = active.filter((x) => x > i);         // sold on this K line: before its close, so the place is free
      if (active.length >= maxLots) continue;
      active.push(o.open[q] ? Infinity : o.exit[q]);
    }
    if (first < 0) { first = q; cap.fill(0, q, len + 1); }
    buys++;
    const n = qn[i];
    cap[q] += px * n; cap[(o.open[q] ? b : o.exit[q]) - a + 1] -= px * n;
    sumAll += o.net[q];
    if (o.open[q]) { held++; unreal += o.pnl[q] * n; continue; }
    closed++; sumNet += o.net[q]; realized += o.pnl[q] * n;
    if (o.net[q] > 0) wins++;
    if (i > until) episodes++;
    until = Math.max(until, o.exit[q]);
  }
  let run = 0, peak = 0;
  if (first >= 0) for (let q = first; q < len; q++) { run += cap[q]; if (run > peak) peak = run; }
  const avg = closed ? sumNet / closed : null, profit = realized + unreal;
  return {
    buys, closed, wins, avg, avg_all: buys ? sumAll / buys : null, edge: avg !== null && o.base !== null ? avg - o.base : null,
    episodes, held, profit, capital: peak, roi: peak > 0 ? profit / peak : null,
  };
}

/** score() with first in, first out: the k-th sell in time (a lot's own level firing) sells the k-th lot bought. */
function scoreFifo(fire: Int32Array, m: number, o: Outcomes, bars: Bars, a: number, cap: Float64Array, maxLots: number | null,
  qn: Float64Array): PeriodScore {
  const b = bars.time.length - 1, len = b - a + 1;
  const rows: number[] = [];
  let active: number[] = [];
  for (let f = 0; f < m; f++) {
    const i = fire[f], q = i - a;
    if (maxLots !== null) {
      active = active.filter((x) => x > i);
      if (active.length >= maxLots) continue;
      active.push(o.open[q] ? Infinity : o.exit[q]);
    }
    rows.push(i);
  }
  // the sells, in time: K line and price of each closed lot's own exit (stable sort: buy order on ties)
  const sells = rows.filter((i) => !o.open[i - a]).map((i) => ({ x: o.exit[i - a], px: bars.close[i] + o.pnl[i - a] }))
    .sort((u, v) => u.x - v.x);
  let closed = 0, wins = 0, sumNet = 0, sumAll = 0, realized = 0, unreal = 0, held = 0, episodes = 0, until = -1;
  if (rows.length) cap.fill(0, rows[0] - a, len + 1);
  rows.forEach((i, k) => {
    const bp = bars.close[i], n = qn[i];
    cap[i - a] += bp * n;
    if (k >= sells.length) {
      held++; unreal += (bars.close[b] - bp) * n; sumAll += bars.close[b] / bp - 1; cap[len] -= bp * n;
      return;
    }
    const s = sells[k], net = s.px / bp - 1;
    cap[s.x - a + 1] -= bp * n;
    closed++; sumNet += net; sumAll += net; realized += (s.px - bp) * n;
    if (net > 0) wins++;
    if (i > until) episodes++;
    until = Math.max(until, s.x);
  });
  let run = 0, peak = 0;
  if (rows.length) for (let q = rows[0] - a; q < len; q++) { run += cap[q]; if (run > peak) peak = run; }
  const avg = closed ? sumNet / closed : null, profit = realized + unreal, buys = rows.length;
  return {
    buys, closed, wins, avg, avg_all: buys ? sumAll / buys : null, edge: avg !== null && o.base !== null ? avg - o.base : null,
    episodes, held, profit, capital: peak, roi: peak > 0 ? profit / peak : null,
  };
}

let groupBuf = new Int32Array(1024);

/** score() selling everything held when the first of the held lots' levels is hit (at that K line and price; the
 *  same order within a K line as sellsFirst in ./custom). */
function scoreAll(fire: Int32Array, m: number, o: Outcomes, bars: Bars, a: number, _cap: Float64Array, maxLots: number | null,
  qn: Float64Array): PeriodScore {
  // hot loop (once per combination): plain numbers and a reused buffer, no objects per buy. The capital in use is
  // the cost of the lots held together (all sold at once), so its peak is tracked as they are bought; as in score(),
  // a group sold on a K line still counts on it, beside a buy at that K line's close
  const b = bars.time.length - 1, close = bars.close, endPx = close[b];
  let cost = 0, peak = 0, soldAt = -1, soldCost = 0;
  let closed = 0, wins = 0, sumNet = 0, sumAll = 0, realized = 0, unreal = 0, held = 0, episodes = 0, until = -1, buys = 0;
  if (groupBuf.length < m) groupBuf = new Int32Array(Math.max(m, 2 * groupBuf.length));
  const grp = groupBuf;
  let gn = 0;                                         // the lots held together: rows grp[0..gn)
  let fx = Infinity, fr = 0, fp = 0;                  // the first of their sell levels: K line (none: Infinity), rank, price
  // f = m: the period's end, where the lots still together are settled (no closure: the totals stay local)
  for (let f = 0; f <= m; f++) {
    const i = f < m ? fire[f] : Infinity, q = i - a;
    if (fx <= i || f === m) {                         // sold by this close (the buy comes after), or the end
      for (let k = 0; k < gn; k++) {
        const gi = grp[k], bp = close[gi], n = qn[gi];
        if (fx === Infinity) {                        // none of their levels hit by the period's end: still held
          held++; unreal += (endPx - bp) * n; sumAll += endPx / bp - 1;
          continue;
        }
        const net = fp / bp - 1;
        closed++; sumNet += net; sumAll += net; realized += (fp - bp) * n;
        if (net > 0) wins++;
        if (gi > until) episodes++;
        if (fx > until) until = fx;
      }
      soldAt = fx; soldCost = cost; cost = 0;
      gn = 0; fx = Infinity;
      if (f === m) break;
    }
    if (maxLots !== null && gn >= maxLots) continue;
    const bp = close[i];
    buys++;
    cost += bp * qn[i];
    const inUse = cost + (i === soldAt ? soldCost : 0);
    if (inUse > peak) peak = inUse;
    grp[gn++] = i;
    if (!o.open[q]) {
      const x = o.exit[q], r = o.rank[q], px = bp + o.pnl[q];
      if (x < fx || (x === fx && (r < fr || (r === fr && (r === 1 ? px > fp : px < fp))))) { fx = x; fr = r; fp = px; }
    }
  }
  const avg = closed ? sumNet / closed : null, profit = realized + unreal;
  return {
    buys, closed, wins, avg, avg_all: buys ? sumAll / buys : null, edge: avg !== null && o.base !== null ? avg - o.base : null,
    episodes, held, profit, capital: peak, roi: peak > 0 ? profit / peak : null,
  };
}

/** One level of one condition, with where it holds. */
interface Variant { key: CondKey; levels: Levels; at: Uint8Array; within: Uint8Array }
interface Setup { conds: CondKey[]; combine: "all" | "any"; vars: Variant[] }

function variants(p: Prepared, o: StrategyOptions): Record<CondKey, Variant[]> {
  const n = p.chart.time.length, w = Math.max(1, o.window);
  const make = (key: CondKey, levels: Levels): Variant => {
    const oo = { ...o, ...levels }, at = new Uint8Array(n), within = new Uint8Array(n);
    let seen = -Infinity;
    for (let i = 0; i < n; i++) {
      if (condsAt(p, oo, i)[key]) { at[i] = 1; seen = i; }
      within[i] = i - seen < w ? 1 : 0;              // held on one of the last w K lines
    }
    return { key, levels, at, within };
  };
  const L = OPT_LEVELS;
  return {
    bb: L.bbPrice.map((bbPrice) => make("bb", { bbPrice })),
    rsi: L.rsiLevel.map((rsiLevel) => make("rsi", { rsiLevel })),
    div: [make("div", { divSwing: o.divSwing })],
    sma: L.smaTrend.flatMap((smaTrend) => L.smaGap.map((smaGap) => make("sma", { smaGap, smaTrend }))),
    vix: L.vixDays.flatMap((vixDays) => L.vixRise.map((vixRise) => make("vix", { vixRise, vixDays }))),
  };
}

/** Every condition setup: fewer conditions first, "all" before "any", then the levels. */
function setups(V: Record<CondKey, Variant[]>): Setup[] {
  const subsets: CondKey[][] = [];
  for (let m = 1; m < 1 << COND_KEYS.length; m++) subsets.push(COND_KEYS.filter((_, j) => m & (1 << j)));
  subsets.sort((x, y) => x.length - y.length);
  const out: Setup[] = [];
  for (const conds of subsets) {
    let combos: Variant[][] = [[]];
    for (const k of conds) combos = combos.flatMap((c) => V[k].map((v) => [...c, v]));
    for (const combine of conds.length > 1 ? ["all", "any"] as const : ["all"] as const) {
      for (const vars of combos) out.push({ conds, combine, vars });
    }
  }
  return out;
}

/** Rows a..b where a setup fires, into buf; returns the count. */
function fireRows(s: Setup, usable: ArrayLike<number>, a: number, b: number, buf: Int32Array): number {
  let m = 0;
  const vs = s.vars, all = s.combine === "all";
  for (let i = a; i <= b; i++) {
    if (!usable[i]) continue;
    let now = false;
    for (const v of vs) if (v.at[i]) { now = true; break; }
    if (!now) continue;
    if (all) { let ok = true; for (const v of vs) if (!v.within[i]) { ok = false; break; } if (!ok) continue; }
    buf[m++] = i;
  }
  return m;
}

/** Fingerprint of a buy list (two 32-bit hashes and the count). */
function hashRows(buf: Int32Array, m: number): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ m;
  for (let f = 0; f < m; f++) {
    h1 = Math.imul(h1 ^ buf[f], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ Math.imul(buf[f], 0x9e3779b1), 0x85ebca6b) >>> 0;
  }
  return `${m}:${h1}:${h2}`;
}

const levelsOf = (s: Setup): Levels => Object.assign({}, ...s.vars.map((v) => v.levels));

export const metric = (s: PeriodScore, by: RankBy): number | null => (by === "roi" ? s.roi : by === "profit" ? s.profit : s.avg_all);
const better = (x: Candidate, y: Candidate, by: RankBy) => (metric(x.search, by)! - metric(y.search, by)!) || (x.search.profit - y.search.profit);
const rankable = (s: PeriodScore) => s.closed >= OPT_MIN_TRADES && s.episodes >= OPT_MIN_TRADES && s.roi !== null;

/** Runs the whole grid over the selected range (chart rows of `span`). `progress`: share done, 0..1. */
export function optimize(p: Prepared, o: StrategyOptions, span: Span | null, progress?: (done: number) => void): OptimalResult | null {
  const t0 = performance.now();
  const c = p.chart, n = c.time.length;
  const [lo, hi] = spanRows(p, span);
  const k = hi - lo + 1;
  if (k < 50) return null;
  const sEnd = lo + Math.floor(k * SEARCH_SHARE) - 1;
  const periods = [{ a: lo, bars: cut(c, sEnd) }, { a: sEnd + 1, bars: cut(c, hi) }];
  const exits = OPT_TARGETS.flatMap((target) => OPT_STOPS.flatMap((stop) => OPT_HOLDS.map((hold) => ({ target, stop, hold }))));
  const outs = exits.map(({ target, stop, hold }) => periods.map(({ a, bars }) => outcomes(bars, a, target, stop, hold, o.sellOrder === "all")));

  const all = setups(variants(p, o));
  const cap = new Float64Array(n + 2);
  const bufs = periods.map(({ a, bars }) => new Int32Array(bars.time.length - a));
  // shares one buy gets at each K line's close (the grid buys at the close)
  const qn = Float64Array.from(c.close, (px) => qtyAt(o, px));
  const seen = new Map<string, number>();
  const rep = new Int32Array(all.length), twins = new Int32Array(all.length);
  const tops = OPT_MIN_SOLD.map((): Record<RankBy, Candidate[]> => ({ roi: [], profit: [], avg: [] }));
  // ranked combinations' measures (search, check) and sold trades, for the medians and the current settings' rank
  const size = all.length * exits.length;
  const sm = RANK_BY.map(() => new Float64Array(size)), cm = RANK_BY.map(() => new Float64Array(size));
  const sold = new Int32Array(size);
  let ranked = 0, scored = 0;
  const push = (x: Candidate, by: RankBy) => OPT_MIN_SOLD.forEach((min, mi) => {
    if (x.search.closed < min) return;
    const t = tops[mi][by];
    if (t.length < TOP || better(x, t[t.length - 1], by) > 0) {
      t.push(x); t.sort((u, v) => better(v, u, by));
      if (t.length > TOP) t.pop();
    }
  });

  const fill = (si: number) => periods.map(({ a, bars }, pi) => fireRows(all[si], c.usable, a, bars.time.length - 1, bufs[pi]));
  const scoreSetup = (si: number, ms: number[], xi: number): Candidate => {
    const s = all[si], { target, stop, hold } = exits[xi];
    const [search, check] = periods.map(({ a, bars }, pi) => (o.sellOrder === "fifo" ? scoreFifo : o.sellOrder === "all" ? scoreAll : score)(bufs[pi], ms[pi], outs[xi][pi], bars, a, cap, o.maxLots, qn));
    return { id: `${si}-${xi}`, conds: s.conds, combine: s.combine, levels: levelsOf(s), target, stop, hold, search, check, twins: 0 };
  };

  for (let si = 0; si < all.length; si++) {
    if (progress && si % 100 === 0) progress(si / all.length);
    const ms = fill(si);
    const key = ms.map((m, pi) => hashRows(bufs[pi], m)).join("|");
    const r = seen.get(key);
    if (r !== undefined) { rep[si] = r; twins[r]++; continue; }
    seen.set(key, si); rep[si] = si;
    for (let xi = 0; xi < exits.length; xi++) {
      const x = scoreSetup(si, ms, xi);
      scored++;
      if (!rankable(x.search)) continue;
      sold[ranked] = x.search.closed;
      RANK_BY.forEach((by, j) => {
        sm[j][ranked] = metric(x.search, by) ?? NaN; cm[j][ranked] = metric(x.check, by) ?? NaN;
        push(x, by);
      });
      ranked++;
    }
  }
  for (const t of tops) for (const by of RANK_BY) for (const x of t[by]) x.twins = twins[Number(x.id.split("-")[0])];

  // the current settings, if they are a grid combination (buy at the close)
  let current: Candidate | null = null;
  const ci = all.findIndex((s) => sameConds(o, s.conds, s.combine, levelsOf(s)));
  const xi = exits.findIndex((x) => x.target === o.target && x.stop === o.stop && x.hold === o.hold);
  if (o.entry === "close" && ci >= 0 && xi >= 0) current = { ...scoreSetup(ci, fill(ci), xi), twins: twins[rep[ci]] };

  const views: MinView[] = OPT_MIN_SOLD.map((min, mi) => {
    let count = 0;
    for (let q = 0; q < ranked; q++) if (sold[q] >= min) count++;
    const median: Record<RankBy, number | null> = { roi: null, profit: null, avg: null };
    const rank: Record<RankBy, number | null> = { roi: null, profit: null, avg: null };
    const curOk = !!current && rankable(current.search) && current.search.closed >= min;
    const med = (all: Float64Array, n: number, s: Int32Array) => {
      const v = all.slice(0, n).filter((x, q) => s[q] >= min && Number.isFinite(x)).sort();
      return v.length ? (v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
    };
    const above = (all: Float64Array, n: number, s: Int32Array, mine: number) => {
      let a = 0;
      for (let q = 0; q < n; q++) if (s[q] >= min && all[q] > mine) a++;
      return a + 1;
    };
    RANK_BY.forEach((by, j) => {
      median[by] = med(cm[j], ranked, sold);
      if (curOk) rank[by] = above(sm[j], ranked, sold, metric(current!.search, by)!);
    });
    return { min, ranked: count, top: tops[mi], median, rank };
  });

  const per = (a: number, b: number): Period => ({ start: c.date[a], end: c.date[b], k: b - a + 1 });
  progress?.(1);
  return {
    views, current, tested: size, scored, setups: all.length,
    search: per(lo, sEnd), check: per(sEnd + 1, hi), fixed: { window: o.window, maxLots: o.maxLots, sizeBy: o.sizeBy, shares: o.shares, dollars: o.dollars, sellOrder: o.sellOrder },
    ms: performance.now() - t0,
  };
}

/** Do the options choose these conditions, combined this way, at these levels? */
function sameConds(o: StrategyOptions, conds: CondKey[], combine: "all" | "any", levels: Levels): boolean {
  const on = COND_KEYS.filter((key) => o.conds[key]);
  return on.length === conds.length && on.every((key) => conds.includes(key))
    && (conds.length === 1 || o.combine === combine)
    && (Object.keys(levels) as (keyof Levels)[]).every((key) => o[key] === levels[key]);
}

/** The options that reproduce a combination in the backtest (buy at the signal close). */
export function applyCandidate(o: StrategyOptions, x: Candidate): StrategyOptions {
  return {
    ...o, ...x.levels, conds: Object.fromEntries(COND_KEYS.map((key) => [key, x.conds.includes(key)])) as Record<CondKey, boolean>,
    combine: x.combine, target: x.target, stop: x.stop, hold: x.hold, entry: "close",
  };
}

/** Is the current setup this combination? */
export function sameSetup(o: StrategyOptions, x: Candidate): boolean {
  return o.entry === "close" && o.target === x.target && o.stop === x.stop && o.hold === x.hold && sameConds(o, x.conds, x.combine, x.levels);
}
