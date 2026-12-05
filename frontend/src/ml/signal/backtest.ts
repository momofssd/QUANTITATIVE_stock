/**
 * The "Backtest" button: turns a finished Analysis into trades on the K lines it already predicted out of sample,
 * and checks what those entries actually returned. No retraining - it reads SignalResult.chart.
 *
 * Entry signal at K line t (known at its close):
 *   model          calibrated out-of-sample P(+m ATR) >= the model's "high probability" threshold
 *   setup          a discovered setup's conditions all hold (out of sample only in the test period and after it)
 *   model + setup  both
 * Execution: buy at the next K line's open (default) or at the signal K line's close. One position at a time.
 *   target  close[t] + m x ATR[t]   (the analysed target)       stop  close[t] - s x ATR[t] (optional)
 *   exit    the first K line whose high reaches the target / low reaches the stop; a gap through a level fills at
 *           the open; both in one K line = the stop (conservative); otherwise the close of K line t + 10
 *   costs   per side, on entry and exit
 * Validation: each period's average net return per trade vs entering at every K line of that period with the
 * same exits ("random entry"), a bootstrap interval of the average, and buy & hold over the same K lines.
 */
import { TARGETS } from "./features";
import type { SignalResult, TargetResult } from "./engine";
import { rng } from "./trees";

export type EntryRule = "model" | "setup" | "both";
export interface BtOptions {
  target: number;                 // index into TARGETS
  rule: EntryRule;
  setup: string | null;           // setup id (rule "setup" / "both")
  entry: "next_open" | "close";
  stop: number | null;            // ATR multiple below the signal close; null = no stop
  cost_bps: number;               // per side
}
export const DEFAULT_BT: BtOptions = { target: 0, rule: "model", setup: null, entry: "next_open", stop: null, cost_bps: 5 };

export type Period = "insample" | "val" | "test" | "live";
export const PERIOD_LABEL: Record<Period, string> = {
  insample: "In-sample (setup discovery)", val: "Walk-forward validation", test: "Test (untouched)", live: "Newest K lines",
};
export type ExitReason = "target" | "stop" | "time" | "open";

export interface Trade {
  signal: number; entry: number; exit: number;      // chart indices (exit = last K line seen for an open trade)
  entry_price: number; exit_price: number; target: number; stop: number | null;
  reason: ExitReason; period: Period;
  gross: number; net: number;                       // returns (0.012 = +1.2%)
  r_atr: number;                                    // (exit - entry) / ATR at the signal
  bars: number;                                     // K lines from entry to exit (inclusive of the exit K line)
  prob: number | null;                              // model probability at the signal
}

export interface BtStats {
  trades: number; wins: number; win_rate: number; targets: number; stops: number; times: number;
  avg: number; median: number; avg_win: number | null; avg_loss: number | null; best: number; worst: number;
  profit_factor: number | null; total: number; max_dd: number; avg_bars: number; avg_r: number;
  ci: [number, number] | null; p_le0: number | null;
  /** entering at every eligible K line of the same period with the same exits */
  base: { n: number; avg: number; hit: number } | null;
  hold: number | null;                              // buy & hold over the period's K lines
  exposure: number | null;                          // share of the period's K lines spent in a trade
  start: string; end: string;
}

export interface BtResult {
  options: BtOptions; mult: number; threshold: number;
  trades: Trade[];
  /** a signal on the latest completed K line: the entry happens at the next open */
  pending: { signal: number; target: number; stop: number | null; prob: number | null } | null;
  signals: number; skipped: { in_trade: number; gap_above: number; gap_below: number };
  stats: Partial<Record<Period, BtStats>>;
  oos: BtStats | null;                              // validation + test (+ newest, closed trades only)
  equity: { time: number[]; strategy: number[]; hold: number[] };
  verdict: { ok: boolean; text: string };
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);

function periodOf(seg: number, rule: EntryRule): Period | null {
  if (seg === 3) return "live";
  if (seg === 2) return "test";
  if (rule === "model") return seg === 1 ? "val" : null;      // no out-of-sample model prediction before that
  return "insample";                                          // setups were discovered on train + validation
}

/** Signal at chart row i? */
export function signalAt(r: SignalResult, T: TargetResult, o: BtOptions, setupRows: Set<number> | null, i: number): boolean {
  const c = r.chart;
  if (!c.usable[i]) return false;
  const p = c.oos[o.target][i];
  const model = p !== null && p >= T.threshold;
  const setup = !!setupRows?.has(i);
  return o.rule === "model" ? model : o.rule === "setup" ? setup : model && setup;
}

interface Sim { exit: number; price: number; reason: ExitReason }

/** Walks forward from the entry; null when the entry gaps through a level (no trade). */
function simulate(r: SignalResult, i: number, e: number, entryPrice: number, tp: number, sl: number | null, closeEntry: boolean): Sim | "gap_above" | "gap_below" {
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

function bootstrapMean(v: number[], seed: number, reps = 2000): { ci: [number, number] | null; p: number | null } {
  if (v.length < 5) return { ci: null, p: null };
  const rand = rng(seed), ms: number[] = [];
  for (let k = 0; k < reps; k++) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[Math.floor(rand() * v.length)];
    ms.push(s / v.length);
  }
  ms.sort((a, b) => a - b);
  return { ci: [ms[Math.floor(0.025 * reps)], ms[Math.floor(0.975 * reps)]], p: ms.filter((m) => m <= 0).length / reps };
}

function stats(r: SignalResult, trades: Trade[], rows: number[], o: BtOptions, mult: number, seed: number): BtStats | null {
  const c = r.chart;
  if (!rows.length) return null;
  const closed = trades.filter((t) => t.reason !== "open");
  const net = closed.map((t) => t.net);
  const wins = net.filter((v) => v > 0), losses = net.filter((v) => v <= 0);
  let eq = 1, peak = 1, dd = 0;
  for (const v of net) { eq *= 1 + v; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); }
  const sumL = -losses.reduce((a, b) => a + b, 0);
  // random entry: every usable K line in these rows, same exits, overlapping allowed
  const cost = o.cost_bps / 1e4, base: number[] = [];
  let baseHit = 0;
  for (const i of rows) {
    if (!c.usable[i]) continue;
    const e = o.entry === "next_open" ? i + 1 : i;
    if (e >= c.time.length || i + r.horizon >= c.time.length) continue;
    const px = o.entry === "next_open" ? c.open[e] : c.close[i];
    const tp = c.close[i] + mult * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
    const s = simulate(r, i, e, px, tp, sl, o.entry === "close");
    if (typeof s === "string") continue;
    base.push((s.price * (1 - cost)) / (px * (1 + cost)) - 1);
    if (s.reason === "target") baseHit++;
  }
  const bs = bootstrapMean(net, seed);
  const inTrade = closed.reduce((s, t) => s + t.bars, 0);
  return {
    trades: closed.length, wins: wins.length, win_rate: closed.length ? wins.length / closed.length : 0,
    targets: closed.filter((t) => t.reason === "target").length, stops: closed.filter((t) => t.reason === "stop").length,
    times: closed.filter((t) => t.reason === "time").length,
    avg: mean(net), median: net.length ? median(net) : 0,
    avg_win: wins.length ? mean(wins) : null, avg_loss: losses.length ? mean(losses) : null,
    best: net.length ? Math.max(...net) : 0, worst: net.length ? Math.min(...net) : 0,
    profit_factor: sumL > 0 ? wins.reduce((a, b) => a + b, 0) / sumL : null,
    total: eq - 1, max_dd: dd, avg_bars: mean(closed.map((t) => t.bars)), avg_r: mean(closed.map((t) => t.r_atr)),
    ci: bs.ci, p_le0: bs.p,
    base: base.length ? { n: base.length, avg: mean(base), hit: baseHit / base.length } : null,
    hold: c.close[rows[rows.length - 1]] / c.close[rows[0]] - 1,
    exposure: rows.length ? Math.min(1, inTrade / rows.length) : null,
    start: c.date[rows[0]], end: c.date[rows[rows.length - 1]],
  };
}

export function runBacktest(r: SignalResult, o: BtOptions): BtResult {
  const c = r.chart, T = r.targets[o.target], mult = TARGETS[o.target];
  const setup = o.rule !== "model" ? T.setups.find((s) => s.id === o.setup) ?? null : null;
  const setupRows = setup ? new Set(setup.match) : null;
  const cost = o.cost_bps / 1e4, last = c.time.length - 1;
  const trades: Trade[] = [];
  const skipped = { in_trade: 0, gap_above: 0, gap_below: 0 };
  let pending: BtResult["pending"] = null, signals = 0, busyUntil = -1;
  if (o.rule === "model" || setupRows) {
    for (let i = 0; i <= last; i++) {
      const period = periodOf(c.seg[i], o.rule);
      if (!period || !signalAt(r, T, o, setupRows, i)) continue;
      signals++;
      const tp = c.close[i] + mult * c.atr[i], sl = o.stop === null ? null : c.close[i] - o.stop * c.atr[i];
      const e = o.entry === "next_open" ? i + 1 : i;
      if (e <= busyUntil) { skipped.in_trade++; continue; }
      if (e > last) { pending = { signal: i, target: tp, stop: sl, prob: c.oos[o.target][i] }; continue; }
      const px = o.entry === "next_open" ? c.open[e] : c.close[i];
      const s = simulate(r, i, e, px, tp, sl, o.entry === "close");
      if (s === "gap_above") { skipped.gap_above++; continue; }
      if (s === "gap_below") { skipped.gap_below++; continue; }
      const gross = s.price / px - 1;
      trades.push({
        signal: i, entry: e, exit: s.exit, entry_price: px, exit_price: s.price, target: tp, stop: sl,
        reason: s.reason, period, gross, net: (s.price * (1 - cost)) / (px * (1 + cost)) - 1,
        r_atr: (s.price - px) / c.atr[i], bars: s.exit - e + 1, prob: c.oos[o.target][i],
      });
      busyUntil = s.exit;
    }
  }

  const rowsOf = (p: Period) => c.seg.flatMap((sg, i) => (periodOf(sg, o.rule) === p ? [i] : []));
  const st: Partial<Record<Period, BtStats>> = {};
  (["insample", "val", "test", "live"] as Period[]).forEach((p, q) => {
    const rows = rowsOf(p);
    const s = stats(r, trades.filter((t) => t.period === p), rows, o, mult, 41 + q);
    if (s) st[p] = s;
  });
  const oosRows = c.seg.flatMap((sg, i) => (sg >= 1 && periodOf(sg, o.rule) !== "insample" ? [i] : []));
  const oosTrades = trades.filter((t) => t.period !== "insample");
  const oos = stats(r, oosTrades, oosRows, o, mult, 97);

  // equity (closed out-of-sample trades, stepped at each exit) vs buy & hold, from the first out-of-sample K line
  const equity = { time: [] as number[], strategy: [] as number[], hold: [] as number[] };
  if (oosRows.length) {
    const from = oosRows[0], byExit = new Map<number, number[]>();
    for (const t of oosTrades) if (t.reason !== "open") byExit.set(t.exit, [...(byExit.get(t.exit) ?? []), t.net]);
    let eq = 1;
    for (let i = from; i <= last; i++) {
      for (const v of byExit.get(i) ?? []) eq *= 1 + v;
      equity.time.push(c.time[i]); equity.strategy.push(eq); equity.hold.push(c.close[i] / c.close[from]);
    }
  }

  return { options: o, mult, threshold: T.threshold, trades, pending, signals, skipped, stats: st, oos, equity, verdict: verdict(oos, st.test) };
}

const pct = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`;

function verdict(oos: BtStats | null, test: BtStats | undefined): { ok: boolean; text: string } {
  if (!oos || oos.trades < 10) {
    return { ok: false, text: `Too few out-of-sample trades (${oos?.trades ?? 0}) to validate the entries. Not statistically reliable.` };
  }
  const edge = oos.base ? oos.avg - oos.base.avg : null;
  const ciOk = !!oos.ci && oos.ci[0] > 0;
  const beats = edge !== null && edge > 0;
  const testOk = !!test && test.trades >= 5 && test.avg > 0 && (!test.base || test.avg > test.base.avg);
  const parts = [
    `${oos.trades} out-of-sample trades averaged ${pct(oos.avg)} net per trade`,
    oos.ci ? `(95% interval ${pct(oos.ci[0])} to ${pct(oos.ci[1])})` : "",
    oos.base ? `vs ${pct(oos.base.avg)} for an entry at any K line` : "",
  ].filter(Boolean).join(" ");
  if (ciOk && beats && testOk) return { ok: true, text: `Validated: ${parts}; positive on the untouched test period as well.` };
  const why = !ciOk ? "the interval includes zero" : !beats ? "no better than entering at any K line" : "not confirmed on the untouched test period";
  return { ok: false, text: `Not validated: ${parts}; ${why}.` };
}

// ---------------------------------------------------------------------------------------------- entry status

export type EntryState = "qualified" | "closer" | "cooling" | "far";
export interface EntryStatus {
  state: EntryState; target: number; mult: number; rule: EntryRule;
  date: string; time: number; close: number; atr: number;
  prob: number | null; threshold: number; base: number;
  /** 0 = baseline odds, 1 = at the entry threshold */
  readiness: number | null;
  /** probability change over the last 3 K lines (points), null if unknown */
  trend: number | null;
  /** recent out-of-sample probabilities, oldest first (the newest K lines are predicted by the live model) */
  history: { time: number; date: string; prob: number | null; seg: number }[];
  setup: { id: string; text: string[]; met: boolean[]; status: string } | null;
  target_price: number; stop_price: number | null;
  summary: string;
}

export function entryStatus(r: SignalResult, o: BtOptions): EntryStatus {
  const c = r.chart, T = r.targets[o.target], k = o.target, last = c.time.length - 1, mult = TARGETS[k];
  const thr = T.threshold, base = T.base_all;
  const p = c.oos[k][last];
  const prob = p ?? T.current.prob;
  const readiness = thr > base ? Math.min(1, Math.max(0, (prob - base) / (thr - base))) : prob >= thr ? 1 : 0;
  const back = (n: number) => (last - n >= 0 ? c.oos[k][last - n] : null);
  const p3 = back(3), p1 = back(1), p2 = back(2);
  const trend = p3 !== null ? prob - p3 : null;
  const rising = p1 !== null && p2 !== null && prob > p1 && p1 >= p2;
  const history: EntryStatus["history"] = [];
  for (let i = Math.max(0, last - 11); i <= last; i++) history.push({ time: c.time[i], date: c.date[i], prob: c.oos[k][i], seg: c.seg[i] });

  const sObj = o.rule !== "model" ? T.setups.find((s) => s.id === o.setup) ?? null : null;
  let setup: EntryStatus["setup"] = null, setupNow = false, setupRecent = false, setupNear = false;
  if (sObj) {
    const met = sObj.conds.map((cd) => { const v = r.current.features[cd.f]; return Number.isFinite(v) && v > cd.lo && v <= cd.hi; });
    setup = { id: sObj.id, text: sObj.text, met, status: sObj.status };
    const rows = new Set(sObj.match);
    setupNow = rows.has(last);
    setupRecent = [1, 2, 3].some((q) => rows.has(last - q));
    setupNear = met.filter(Boolean).length >= Math.max(1, met.length - 1);
  }
  const modelNow = prob >= thr;
  const modelRecent = [p1, p2, p3].some((v) => v !== null && v >= thr);
  const modelNear = readiness >= 0.75 || (readiness >= 0.4 && (trend ?? 0) > 0 && rising);

  const now = o.rule === "model" ? modelNow : o.rule === "setup" ? setupNow : modelNow && setupNow;
  const recent = o.rule === "model" ? modelRecent : o.rule === "setup" ? setupRecent : modelRecent && setupRecent;
  const near = o.rule === "model" ? modelNear
    : o.rule === "setup" ? setupNear
    : (modelNow || modelNear) && (setupNow || setupNear);
  const state: EntryState = now ? "qualified" : recent ? "cooling" : near ? "closer" : "far";

  const ptxt = `P(+${mult} ATR) ${(prob * 100).toFixed(0)}% vs entry threshold ${(thr * 100).toFixed(0)}%`;
  const stxt = setup ? `setup ${setup.met.filter(Boolean).length}/${setup.met.length} conditions` : "";
  const summary = {
    qualified: `Qualified for entry: ${[o.rule !== "setup" ? ptxt : "", stxt].filter(Boolean).join(" · ")}`,
    cooling: `Was qualified in the last 3 K lines, not now: ${[ptxt, stxt].filter(Boolean).join(" · ")}`,
    closer: `Getting closer: ${[o.rule !== "setup" ? ptxt : "", stxt].filter(Boolean).join(" · ")}`,
    far: `Not qualified: ${[o.rule !== "setup" ? ptxt : "", stxt].filter(Boolean).join(" · ")}`,
  }[state];
  return {
    state, target: k, mult, rule: o.rule, date: c.date[last], time: c.time[last], close: c.close[last], atr: c.atr[last],
    prob, threshold: thr, base, readiness, trend, history, setup,
    target_price: c.close[last] + mult * c.atr[last],
    stop_price: o.stop === null ? null : c.close[last] - o.stop * c.atr[last], summary,
  };
}
