/**
 * The ML analysis pipeline (runs in a Web Worker, see worker.ts):
 *   1. x / y for every bar (features.ts); training rows = the last `train_bars` bars whose y is known
 *   2. feature importance, honestly: a forest trained on the first 80% of those rows, scored on the last 20%
 *      (after a gap of `horizon` bars so no training label overlaps them); shuffling one input at a time and
 *      measuring how much worse the predictions get (log loss)
 *   3. the final forest on all training rows -> the probability of each y bucket for the newest K line
 */
import { BUCKETS, FEATURES, buildFeatures, complete, type Bars } from "./features";
import { Forest, rng } from "./forest";

export interface MlInput extends Bars {
  symbol: string;
  timeframe: string;
  extended: boolean;
  horizon: number;
  train_bars: number;
  vix_rule: string;
}

export interface MlResult {
  symbol: string;
  timeframe: string;
  extended: boolean;
  horizon: number;
  vix_rule: string;
  train: { rows: number; start: string; end: string };
  current: {
    date: string; close: number; atr: number; features: number[];
    probs: number[];
    expected_atr: number; expected_price: number; expected_pct: number;
    p_up: number; p_down: number; p_flat: number; likeliest: number;
  };
  /** How often each bucket happened over the training rows. */
  base: number[];
  importance: { key: string; label: string; weight: number }[];
  holdout: {
    rows: number; start: string; end: string;
    logloss_model: number; logloss_base: number;
    dir_hit: number | null; dir_base: number | null;
  } | null;
  elapsed_ms: number;
}

export const MIN_ROWS = 300;
const HOLDOUT_SHARE = 0.2;
const MIN_HOLDOUT = 100;
const SHUFFLES = 3;
const K = BUCKETS.length;
const EPS = 1e-6;

function logLoss(model: Forest, X: Float64Array[], y: Int8Array): number {
  let s = 0;
  for (let i = 0; i < X.length; i++) s -= Math.log(Math.max(EPS, model.predict(X[i])[y[i]]));
  return s / X.length;
}

function frequencies(y: Int8Array): number[] {
  const f = new Array<number>(K).fill(0);
  for (const v of y) f[v] += 1;
  return f.map((v) => v / y.length);
}

const expected = (p: ArrayLike<number>) => BUCKETS.reduce((s, b, k) => s + b * p[k], 0);

export function analyze(d: MlInput): MlResult {
  const t0 = performance.now();
  const ft = buildFeatures(d, d.horizon);
  const n = d.close.length;
  const known: number[] = [];
  for (let i = 0; i < n; i++) if (ft.y[i] >= 0 && complete(ft.x[i])) known.push(i);
  const rows = known.slice(-d.train_bars);
  if (rows.length < MIN_ROWS) {
    throw new Error(`Only ${rows.length} K lines with a known result ${d.horizon} K lines later on this interval; the `
      + `analysis needs at least ${MIN_ROWS}. Try a shorter interval.`);
  }
  const now = n - 1;
  if (!complete(ft.x[now])) throw new Error("The newest K line's inputs are not complete (missing VIX or too little history).");

  const X = rows.map((i) => ft.x[i]);
  const Y = Int8Array.from(rows.map((i) => ft.y[i]));

  // 2. importance on a held-out tail
  let importance = FEATURES.map((f) => ({ key: f.key as string, label: f.label as string, weight: 0 }));
  let holdout: MlResult["holdout"] = null;
  const cut = Math.floor(rows.length * (1 - HOLDOUT_SHARE));
  const testFrom = cut + d.horizon;
  if (rows.length - testFrom >= MIN_HOLDOUT) {
    const trainX = X.slice(0, cut), trainY = Y.slice(0, cut);
    const testX = X.slice(testFrom), testY = Y.slice(testFrom);
    const m = Forest.fit(trainX, trainY, K);
    const base = frequencies(trainY);
    const llModel = logLoss(m, testX, testY);
    const llBase = testY.reduce((s, v) => s - Math.log(Math.max(EPS, base[v])), 0) / testY.length;
    // direction: sign of the expected move vs the real move (flat moves left out)
    let hit = 0, decided = 0, ups = 0;
    for (let j = 0; j < testX.length; j++) {
      const real = ft.move[rows[testFrom + j]];
      if (Math.abs(real) < 1e-9) continue;
      decided += 1;
      if (real > 0) ups += 1;
      if (Math.sign(expected(m.predict(testX[j]))) === Math.sign(real)) hit += 1;
    }
    const rand = rng(11);
    const drops = FEATURES.map((_, f) => {
      let s = 0;
      for (let r = 0; r < SHUFFLES; r++) {
        const col = testX.map((row) => row[f]);
        for (let j = col.length - 1; j > 0; j--) {
          const k = Math.floor(rand() * (j + 1));
          [col[j], col[k]] = [col[k], col[j]];
        }
        const shuffled = testX.map((row, j) => {
          const c = Float64Array.from(row);
          c[f] = col[j];
          return c;
        });
        s += logLoss(m, shuffled, testY) - llModel;
      }
      return Math.max(0, s / SHUFFLES);
    });
    const total = drops.reduce((a, b) => a + b, 0);
    importance = FEATURES.map((f, j) => ({ key: f.key, label: f.label, weight: total > 0 ? (100 * drops[j]) / total : 0 }));
    holdout = {
      rows: testX.length, start: d.date[rows[testFrom]], end: d.date[rows[rows.length - 1]],
      logloss_model: llModel, logloss_base: llBase,
      dir_hit: decided ? hit / decided : null, dir_base: decided ? Math.max(ups, decided - ups) / decided : null,
    };
  }
  importance.sort((a, b) => b.weight - a.weight);

  // 3. the final model on every training row -> the newest K line
  const model = Forest.fit(X, Y, K);
  const probs = Array.from(model.predict(ft.x[now]));
  const e = expected(probs);
  const close = d.close[now], a = ft.atr[now];
  let likeliest = 0;
  probs.forEach((p, k) => { if (p > probs[likeliest]) likeliest = k; });
  const zero = BUCKETS.indexOf(0);
  return {
    symbol: d.symbol, timeframe: d.timeframe, extended: d.extended, horizon: d.horizon, vix_rule: d.vix_rule,
    train: { rows: rows.length, start: d.date[rows[0]], end: d.date[rows[rows.length - 1]] },
    current: {
      date: d.date[now], close, atr: a, features: Array.from(ft.x[now]), probs,
      expected_atr: e, expected_price: close + e * a, expected_pct: ((e * a) / close) * 100,
      p_up: probs.slice(zero + 1).reduce((s, p) => s + p, 0),
      p_down: probs.slice(0, zero).reduce((s, p) => s + p, 0),
      p_flat: probs[zero], likeliest,
    },
    base: frequencies(Y),
    importance, holdout,
    elapsed_ms: Math.round(performance.now() - t0),
  };
}
