/**
 * Backtests: the Analysis model (same inputs, same 13-bucket label, same forest) run walk-forward, so every K line
 * is predicted by a forest that only knew K lines whose result was already in before it - never by the final model,
 * which has seen those very K lines' outcomes.
 *
 *   walkForward()  (worker)  first 40% of the known K lines = the first training set; the rest is cut into steps of
 *                  STEP K lines; each step gets a forest trained on every earlier K line whose label resolved before
 *                  the step began (at most `train_bars`), and its 13 probabilities are stored for every K line,
 *                  up to the newest one
 *   evaluate()     (main thread, instant)  P(close >= +X ATR in `horizon` K lines) >= threshold -> entry at that
 *                  close, exit at the close `horizon` K lines later; one trade at a time. Threshold "auto" = how
 *                  often the event happened in that step's training rows + 10 points.
 */
import type { MlInput } from "./analyze";
import { BUCKETS, buildFeatures, bucketOf, complete } from "./features";
import { Forest, DEFAULT_FOREST } from "./forest";

const TREES = 100;              // per step (the Analysis uses 150 for its single model)
const FIRST_TRAIN_SHARE = 0.4;
const MIN_FIRST_TRAIN = 300;
const MIN_TEST = 100;
const STEP = 250;
const K = BUCKETS.length;
export const AUTO_MARGIN = 0.10;

export interface Fold {
  train_rows: number; train_start: string; train_end: string; test_start: string; test_end: string;
  /** How often each bucket happened in this step's training rows. */
  base: number[];
}

export interface WalkForward {
  symbol: string;
  timeframe: string;
  extended: boolean;
  horizon: number;
  /** Every K line from the first out-of-sample one to the newest. */
  bars: {
    time: number[]; date: string[]; close: number[]; atr: number[];
    /** realized move in ATR `horizon` K lines later (null = not known yet) */
    move: (number | null)[];
    /** 13 probabilities (null where the inputs were incomplete) */
    probs: (number[] | null)[];
    fold: number[];
  };
  folds: Fold[];
  elapsed_ms: number;
}

export function walkForward(d: MlInput, progress?: (done: number, total: number) => void): WalkForward {
  const t0 = performance.now();
  const h = d.horizon;
  const ft = buildFeatures(d, h);
  const n = d.close.length;
  const known: number[] = [];
  for (let i = 0; i < n; i++) if (ft.y[i] >= 0 && complete(ft.x[i])) known.push(i);
  const rows = known.slice(-d.train_bars);
  const firstTrain = Math.max(MIN_FIRST_TRAIN, Math.floor(rows.length * FIRST_TRAIN_SHARE));
  if (rows.length - firstTrain < MIN_TEST) {
    throw new Error(`Only ${rows.length} K lines with a known result on this interval; a walk-forward backtest needs at `
      + `least ${MIN_FIRST_TRAIN + MIN_TEST}. Try a shorter interval.`);
  }
  const start = rows[firstTrain];                       // first out-of-sample K line
  const steps: number[] = [];
  for (let s = start; s < n; s += STEP) steps.push(s);

  const bars: WalkForward["bars"] = { time: [], date: [], close: [], atr: [], move: [], probs: [], fold: [] };
  const folds: Fold[] = [];
  steps.forEach((s, f) => {
    progress?.(f, steps.length);
    const end = Math.min(n, s + STEP);
    // trained only on K lines whose label (h K lines later) was in before this step began
    const train = rows.filter((r) => r + h < s).slice(-d.train_bars);
    const X = train.map((r) => ft.x[r]);
    const Y = Int8Array.from(train.map((r) => ft.y[r]));
    const model = Forest.fit(X, Y, K, { ...DEFAULT_FOREST, trees: TREES, seed: 7 + f });
    const base = new Array<number>(K).fill(0);
    for (const v of Y) base[v] += 1 / Y.length;
    folds.push({ train_rows: train.length, train_start: d.date[train[0]], train_end: d.date[train[train.length - 1]],
      test_start: d.date[s], test_end: d.date[end - 1], base });
    for (let i = s; i < end; i++) {
      bars.time.push(d.time[i]); bars.date.push(d.date[i]); bars.close.push(d.close[i]); bars.atr.push(ft.atr[i]);
      bars.move.push(Number.isFinite(ft.move[i]) ? ft.move[i] : null);
      bars.probs.push(complete(ft.x[i]) ? Array.from(model.predict(ft.x[i]), (v) => Math.round(v * 1e4) / 1e4) : null);
      bars.fold.push(f);
    }
  });
  progress?.(steps.length, steps.length);
  return { symbol: d.symbol, timeframe: d.timeframe, extended: d.extended, horizon: h, bars, folds,
    elapsed_ms: Math.round(performance.now() - t0) };
}

// ---------------------------------------------------------------------------------------------- evaluation

export interface BtOptions {
  /** the event: close >= +minAtr ATR `horizon` K lines later (a bucket boundary: 0.5, 1, ... 3) */
  minAtr: number;
  /** null = auto (that step's training frequency of the event + AUTO_MARGIN) */
  threshold: number | null;
}

export interface BtTrade {
  i: number;                  // index into wf.bars
  entry_time: number; entry_date: string; entry: number;
  prob: number; threshold: number;
  exit_time: number | null; exit_date: string | null; exit: number;
  status: "closed" | "open";
  return_pct: number; move_atr: number;
  hit: boolean | null;        // the event happened (closed trades only)
}

export interface BtStats {
  n: number; win_rate: number | null; avg_pct: number | null; median_pct: number | null; sum_pct: number;
  avg_atr: number | null; best_pct: number | null; worst_pct: number | null; profit_factor: number | null;
}

export interface BtEval {
  kMin: number;
  signals: number;            // K lines at or above the threshold (before one-trade-at-a-time)
  trades: BtTrade[];
  closed: BtStats;
  every: BtStats;             // entering at every out-of-sample K line, same exit
  event_rate_signals: number | null;   // how often the event happened after the entries
  event_rate_all: number | null;       // ... after every K line
  avg_prob_signals: number | null;
  auc: number | null;
  /** predicted P(event) in 10-point bins vs how often it happened (K lines with a known result) */
  calibration: { lo: number; hi: number; n: number; avg_prob: number; rate: number }[];
  /** closed trades compounded, and the share of out-of-sample K lines spent in a trade */
  compound_pct: number;
  exposure: number;
  buy_hold_pct: number;
  first: string; last: string;
}

const median = (v: number[]) => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function stats(r: number[], atr: number[]): BtStats {
  if (!r.length) return { n: 0, win_rate: null, avg_pct: null, median_pct: null, sum_pct: 0, avg_atr: null,
    best_pct: null, worst_pct: null, profit_factor: null };
  const gains = r.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const losses = -r.filter((v) => v < 0).reduce((a, b) => a + b, 0);
  return {
    n: r.length,
    win_rate: r.filter((v) => v > 0).length / r.length,
    avg_pct: r.reduce((a, b) => a + b, 0) / r.length,
    median_pct: median(r),
    sum_pct: r.reduce((a, b) => a + b, 0),
    avg_atr: atr.reduce((a, b) => a + b, 0) / atr.length,
    best_pct: Math.max(...r), worst_pct: Math.min(...r),
    profit_factor: losses > 0 ? gains / losses : null,
  };
}

/** Rank AUC of scores against 0/1 outcomes (null if one class is missing). */
function auc(score: number[], y: boolean[]): number | null {
  const idx = score.map((_, i) => i).sort((a, b) => score[a] - score[b]);
  let pos = 0, neg = 0, rankSum = 0;
  for (let r = 0; r < idx.length;) {
    let e = r;
    while (e + 1 < idx.length && score[idx[e + 1]] === score[idx[r]]) e++;
    const avgRank = (r + e) / 2 + 1;
    for (let k = r; k <= e; k++) if (y[idx[k]]) rankSum += avgRank;
    r = e + 1;
  }
  for (const v of y) (v ? pos++ : neg++);
  if (!pos || !neg) return null;
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

export function eventIndex(minAtr: number): number {
  return BUCKETS.findIndex((b) => b >= minAtr - 1e-9);
}

export function probOf(p: number[], kMin: number): number {
  let s = 0;
  for (let k = kMin; k < p.length; k++) s += p[k];
  return s;
}

export function autoThreshold(wf: WalkForward, fold: number, kMin: number): number {
  return Math.min(0.99, probOf(wf.folds[fold].base, kMin) + AUTO_MARGIN);
}

export function evaluate(wf: WalkForward, o: BtOptions): BtEval {
  const b = wf.bars, h = wf.horizon, n = b.close.length;
  const kMin = eventIndex(o.minAtr);
  const happened = (move: number) => bucketOf(move) >= kMin;
  const trades: BtTrade[] = [];
  let signals = 0, free = 0;
  const allR: number[] = [], allA: number[] = [], scores: number[] = [], events: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const p = b.probs[i];
    if (!p) continue;
    const prob = probOf(p, kMin);
    const thr = o.threshold ?? autoThreshold(wf, b.fold[i], kMin);
    const m = b.move[i];
    if (m !== null && i + h < n) {
      allR.push((b.close[i + h] / b.close[i] - 1) * 100);
      allA.push(m);
      scores.push(prob);
      events.push(happened(m));
    }
    if (prob < thr) continue;
    signals += 1;
    if (i < free) continue;                      // one trade at a time
    const closed = i + h < n;
    const j = closed ? i + h : n - 1;
    const ret = (b.close[j] / b.close[i] - 1) * 100;
    trades.push({
      i, entry_time: b.time[i], entry_date: b.date[i], entry: b.close[i], prob, threshold: thr,
      exit_time: closed ? b.time[j] : null, exit_date: closed ? b.date[j] : null, exit: b.close[j],
      status: closed ? "closed" : "open", return_pct: ret, move_atr: (b.close[j] - b.close[i]) / b.atr[i],
      hit: closed && m !== null ? happened(m) : null,
    });
    free = i + h;
  }
  const done = trades.filter((t) => t.status === "closed");
  const bins = Array.from({ length: 10 }, (_, k) => ({ lo: k / 10, hi: (k + 1) / 10, n: 0, sp: 0, se: 0 }));
  scores.forEach((s, k) => {
    const bin = bins[Math.min(9, Math.floor(s * 10))];
    bin.n += 1; bin.sp += s; bin.se += events[k] ? 1 : 0;
  });
  const held = trades.reduce((s, t) => s + ((t.exit_time !== null ? t.i + h : n - 1) - t.i), 0);
  const hits = done.filter((t) => t.hit !== null);
  return {
    kMin, signals, trades,
    closed: stats(done.map((t) => t.return_pct), done.map((t) => t.move_atr)),
    every: stats(allR, allA),
    event_rate_signals: hits.length ? hits.filter((t) => t.hit).length / hits.length : null,
    event_rate_all: events.length ? events.filter(Boolean).length / events.length : null,
    avg_prob_signals: done.length ? done.reduce((s, t) => s + t.prob, 0) / done.length : null,
    auc: auc(scores, events),
    calibration: bins.filter((x) => x.n > 0).map((x) => ({ lo: x.lo, hi: x.hi, n: x.n, avg_prob: x.sp / x.n, rate: x.se / x.n })),
    compound_pct: (done.reduce((g, t) => g * (1 + t.return_pct / 100), 1) - 1) * 100,
    exposure: n > 1 ? held / (n - 1) : 0,
    buy_hold_pct: (b.close[n - 1] / b.close[0] - 1) * 100,
    first: b.date[0], last: b.date[n - 1],
  };
}
