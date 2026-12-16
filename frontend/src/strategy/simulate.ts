/**
 * Trade simulation and statistics of the strategy backtest.
 *   entry   the next K line's open, or the signal K line's close
 *   target  close[t] + m x ATR[t]          stop  close[t] - s x ATR[t] (optional)
 *   exit    the first K line whose high reaches the target / low reaches the stop; a gap through a level fills at
 *           the open; both in one K line = the stop (conservative); otherwise the close of K line t + hold
 * Statistics compare the trades with entering at every K line of the same rows with the same exits ("random
 * entry"), with a bootstrap interval of the average that resamples whole episodes of overlapping trades.
 */

export type ExitReason = "target" | "stop" | "time" | "open";

export interface Bars {
  time: number[]; date: string[]; open: number[]; high: number[]; low: number[]; close: number[]; atr: number[];
  /** 1 = a signal may be taken at this K line (inputs valid) */
  usable: ArrayLike<number>;
  /** where the K line closed against its SMA 60 and SMA 200 (index into custom.ts PHASES), known at its close */
  phase: ArrayLike<number>;
}
/** A candle series plus the time exit (K lines after the signal). */
export interface Series { chart: Bars; horizon: number }

export interface ExecOptions {
  entry: "next_open" | "close";
  stop: number | null;
  mode: "every" | "single";
  /** sell everything: the first sell level hit by any lot held sells every lot held (win rate per sale; random
   *  entry sold the same way) */
  sellAll?: boolean;
}

/** Order of sells within one K line, to find which of several lots' levels is hit first: the open (a gap), a stop
 *  (highest first), a take profit (lowest first), the close (max hold). */
export const sellRank = (reason: ExitReason, price: number, open: number) =>
  (reason !== "time" && price === open ? 0 : reason === "stop" ? 1 : reason === "target" ? 2 : 3);
export const sellsFirst = (a: { exit: number; rank: number; price: number }, b: { exit: number; rank: number; price: number }) =>
  a.exit !== b.exit ? a.exit < b.exit : a.rank !== b.rank ? a.rank < b.rank : a.rank === 1 ? a.price > b.price : a.price < b.price;

/** Sell everything: each sale (the lots sold together on one K line) and how many made money in total. */
export function salesOf(closed: TradeCore[]): { n: number; wins: number } {
  const by = new Map<number, number>();
  for (const t of closed) by.set(t.exit, (by.get(t.exit) ?? 0) + t.pnl);
  let wins = 0;
  for (const v of by.values()) if (v > 0) wins++;
  return { n: by.size, wins };
}

/** One simulated trade. */
export interface TradeCore {
  signal: number; entry: number; exit: number;      // chart indices (exit = last K line seen for an open trade)
  entry_price: number; exit_price: number; target: number | null; stop: number | null;
  reason: ExitReason;
  net: number;                                      // return, sell / buy - 1 (0.012 = +1.2%)
  pnl: number;                                      // money made on the trade's shares: (sell - buy) x shares
  r_atr: number;                                    // (exit - entry) / ATR at the signal
  bars: number;                                     // K lines from entry to exit (inclusive of the exit K line)
}

/** A lot still held is judged (by its unrealized profit or loss) once it has been held longer than this many K lines. */
export const WIN_WITHIN = 40;

/** Each buy judged: sold - "win" at a profit, "loss" at a loss (realized, whenever it was sold); still held - judged
 *  once, at the close of its WIN_WITHIN-th K line after the buy: "win" if that close is above its buy price (no
 *  unrealized loss then), "loss" if not, whatever it does later; before that K line "pending" (not counted).
 *  close: the chart's closes (an open lot's exit is the latest K line). */
export function judge(t: TradeCore, close: number[]): "win" | "loss" | "pending" {
  if (t.reason !== "open") return t.net > 0 ? "win" : "loss";
  const at = t.entry + WIN_WITHIN;
  if (at > t.exit) return "pending";
  return close[at] > t.entry_price ? "win" : "loss";
}

export interface BtStats {
  /** trades: closed lots. wins / win_rate: buys judged (see judge) - won / (won + lost); with sell everything,
   *  sales that made money (see sales) */
  trades: number; wins: number; win_rate: number; targets: number; stops: number; times: number;
  /** buys judged (see judge): won, lost, and still held for fewer than WIN_WITHIN K lines (not counted) */
  judged: { won: number; lost: number; pending: number };
  /** sell everything: the sales (lots sold together) and how many made money; lot_win_rate: buys judged won */
  sales: { n: number; wins: number } | null; lot_win_rate: number;
  avg: number; median: number; avg_win: number | null; avg_loss: number | null; best: number; worst: number;
  profit_factor: number | null; avg_bars: number; avg_r: number;
  /** compounded return and trade-to-trade drawdown: one position at a time only (null for "every signal") */
  total: number | null; max_dd: number | null;
  /** groups of trades that overlap in time - the number of really separate episodes */
  clusters: number;
  ci: [number, number] | null; p_le0: number | null;
  /** entering at every eligible K line of the same rows with the same exits (sell everything: sold together, the
   *  same way) */
  base: { n: number; avg: number; hit: number } | null;
  hold: number | null;                              // buy & hold over the rows
  /** money (each trade's own shares): the closed trades' sum, average, best and worst; buy & hold over the same rows
   *  of what one buy would get at their first close (see `qty`) */
  pnl: number; pnl_avg: number; pnl_best: number; pnl_worst: number; pnl_hold: number;
  exposure: number | null;                          // share of the rows spent in a trade
  start: string; end: string;
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);

/** Seeded uniform [0, 1) generator (mulberry32): the same result on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Sim { exit: number; price: number; reason: ExitReason }

/** Walks forward from the entry; a string when the entry gaps through a level (no trade). */
export function simulate(r: Series, i: number, e: number, entryPrice: number, tp: number, sl: number | null, closeEntry: boolean): Sim | "gap_above" | "gap_below" {
  const c = r.chart, last = c.time.length - 1, end = Math.min(i + r.horizon, last);
  if (entryPrice >= tp) return "gap_above";
  if (sl !== null && entryPrice <= sl) return "gap_below";
  for (let j = closeEntry ? i + 1 : e; j <= end; j++) {
    if (j !== e) {                                         // a gap at this K line's open
      if (sl !== null && c.open[j] <= sl) return { exit: j, price: c.open[j], reason: "stop" };
      if (c.open[j] >= tp) return { exit: j, price: c.open[j], reason: "target" };
    }
    const hitSl = sl !== null && c.low[j] <= sl, hitTp = c.high[j] >= tp;
    if (hitSl) return { exit: j, price: sl!, reason: "stop" };          // both in one K line: the stop first
    if (hitTp) return { exit: j, price: tp, reason: "target" };
  }
  if (i + r.horizon <= last) return { exit: end, price: c.close[end], reason: "time" };
  return { exit: last, price: c.close[last], reason: "open" };
}

/** Bootstrap interval of the mean return, resampling whole clusters of overlapping trades (they are not independent). */
function bootstrapMean(v: number[], cluster: number[], seed: number, reps = 2000): { ci: [number, number] | null; p: number | null } {
  if (v.length < 5) return { ci: null, p: null };
  const groups: number[][] = [];
  v.forEach((x, i) => { (groups[cluster[i]] ??= []).push(x); });
  if (groups.length < 2) return { ci: null, p: null };
  const sums = groups.map((g) => g.reduce((a, b) => a + b, 0)), ns = groups.map((g) => g.length);
  const rand = rng(seed), ms: number[] = [];
  for (let k = 0; k < reps; k++) {
    let s = 0, n = 0;
    for (let i = 0; i < groups.length; i++) { const j = Math.floor(rand() * groups.length); s += sums[j]; n += ns[j]; }
    ms.push(s / n);
  }
  ms.sort((a, b) => a - b);
  return { ci: [ms[Math.floor(0.025 * reps)], ms[Math.floor(0.975 * reps)]], p: ms.filter((m) => m <= 0).length / reps };
}

/** Statistics of the closed trades over chart rows `rows` (+ random entry at every usable row of them, same exits). */
export function stats(r: Series, trades: TradeCore[], rows: number[], o: ExecOptions,
  mult: number, seed: number, qty: (price: number) => number = () => 1): BtStats | null {
  const c = r.chart;
  if (!rows.length) return null;
  const closed = trades.filter((t) => t.reason !== "open").sort((a, b) => a.entry - b.entry);
  const net = closed.map((t) => t.net);
  const cluster: number[] = [];
  const single = o.mode === "single";
  let cid = -1, until = -1;
  // one at a time: every trade is its own episode (a re-entry on the previous exit's K line comes after that sell)
  for (const t of closed) { if (t.entry > until || single) cid++; until = Math.max(until, t.exit); cluster.push(cid); }
  const wins = net.filter((v) => v > 0), losses = net.filter((v) => v <= 0);
  let eq = 1, peak = 1, dd = 0;
  for (const v of net) { eq *= 1 + v; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); }
  const sumL = -losses.reduce((a, b) => a + b, 0);
  // random entry: every usable K line in these rows, same exits, overlapping allowed
  const base: number[] = [];
  let baseHit = 0;
  if (o.sellAll) {
    // bought at every K line and, like the strategy, all sold together at the first level any of them hits; lots
    // never sold (still held at the end) are left out, as with the indefinite hold below
    let grp: number[] = [], first: { exit: number; rank: number; price: number; reason: ExitReason } | null = null;
    const settle = () => {
      if (first) for (const px of grp) { base.push(first.price / px - 1); if (first.reason === "target") baseHit++; }
      grp = []; first = null;
    };
    for (const i of rows) {
      if (!c.usable[i]) continue;
      const e = o.entry === "next_open" ? i + 1 : i;
      if (e >= c.time.length) continue;
      if (first && (o.entry === "close" ? first.exit <= e : first.exit < e)) settle();
      const px = o.entry === "next_open" ? c.open[e] : c.close[i];
      const tp = c.close[i] + mult * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
      const s = simulate(r, i, e, px, tp, sl, o.entry === "close");
      const ev = typeof s === "string" ? { exit: e, price: px, reason: (s === "gap_above" ? "target" : "stop") as ExitReason } : s;
      grp.push(px);
      if (ev.reason === "open") continue;
      const cand = { exit: ev.exit, price: ev.price, reason: ev.reason, rank: sellRank(ev.reason, ev.price, c.open[ev.exit]) };
      if (!first || sellsFirst(cand, first)) first = cand;
    }
    settle();
  }
  for (const i of o.sellAll ? [] : rows) {
    if (!c.usable[i]) continue;
    const e = o.entry === "next_open" ? i + 1 : i;
    // finite max hold: only K lines whose whole window is known; indefinite: the ones that were sold (below)
    if (e >= c.time.length || (Number.isFinite(r.horizon) && i + r.horizon >= c.time.length)) continue;
    const px = o.entry === "next_open" ? c.open[e] : c.close[i];
    const tp = c.close[i] + mult * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
    const s = simulate(r, i, e, px, tp, sl, o.entry === "close");
    if (typeof s === "string" || s.reason === "open") continue;
    base.push(s.price / px - 1);
    if (s.reason === "target") baseHit++;
  }
  const bs = bootstrapMean(net, cluster, seed);
  const judged = { won: 0, lost: 0, pending: 0 };
  for (const t of trades) { const j = judge(t, c.close); if (j === "win") judged.won++; else if (j === "loss") judged.lost++; else judged.pending++; }
  const sales = o.sellAll ? salesOf(closed) : null;
  const lotRate = judged.won + judged.lost ? judged.won / (judged.won + judged.lost) : 0;
  const inTrade = closed.reduce((s, t) => s + t.bars, 0);
  return {
    trades: closed.length, wins: sales ? sales.wins : judged.won, win_rate: sales ? (sales.n ? sales.wins / sales.n : 0) : lotRate,
    judged, sales, lot_win_rate: lotRate,
    targets: closed.filter((t) => t.reason === "target").length, stops: closed.filter((t) => t.reason === "stop").length,
    times: closed.filter((t) => t.reason === "time").length,
    avg: mean(net), median: net.length ? median(net) : 0,
    avg_win: wins.length ? mean(wins) : null, avg_loss: losses.length ? mean(losses) : null,
    best: net.length ? Math.max(...net) : 0, worst: net.length ? Math.min(...net) : 0,
    profit_factor: sumL > 0 ? wins.reduce((a, b) => a + b, 0) / sumL : null,
    total: single ? eq - 1 : null, max_dd: single ? dd : null, clusters: cid + 1, avg_bars: mean(closed.map((t) => t.bars)), avg_r: mean(closed.map((t) => t.r_atr)),
    ci: bs.ci, p_le0: bs.p,
    base: base.length ? { n: base.length, avg: mean(base), hit: baseHit / base.length } : null,
    // buy & hold, as the chart's range change: bought at the close before the rows (the first row's close if none)
    hold: c.close[rows[rows.length - 1]] / c.close[Math.max(0, rows[0] - 1)] - 1,
    pnl: closed.reduce((s, t) => s + t.pnl, 0), pnl_avg: mean(closed.map((t) => t.pnl)),
    pnl_best: closed.length ? Math.max(...closed.map((t) => t.pnl)) : 0, pnl_worst: closed.length ? Math.min(...closed.map((t) => t.pnl)) : 0,
    pnl_hold: (c.close[rows[rows.length - 1]] - c.close[Math.max(0, rows[0] - 1)]) * qty(c.close[Math.max(0, rows[0] - 1)]),
    exposure: single && rows.length ? Math.min(1, inTrade / rows.length) : null,
    start: c.date[rows[0]], end: c.date[rows[rows.length - 1]],
  };
}
