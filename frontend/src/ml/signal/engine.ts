/**
 * Analysis pipeline (runs in the Web Worker):
 *
 *   scan                   up to HISTORICAL_SCAN_LIMIT completed K lines (warm-up K lines extra); each is eligible
 *                          when its prices / ATR are valid, its indicator inputs exist and its 10-K outcome window
 *                          is complete - otherwise it is counted under its exclusion reason
 *   features + labels      features.ts (10 indicator groups; 4 binary targets: high >= close + m ATR within 10 K)
 *   split (time order)     train = 70% of the eligible K lines capped at MAX_TRAINING_SAMPLES; the rest split evenly
 *                          into validation and test; a 10-K purge before each boundary
 *   walk-forward CV        3 folds: validation windows [T-2V, T-V), [T-V, T), [T, T+V) (the last = the validation
 *                          segment), each trained on the most recent <= MAX_TRAINING_SAMPLES K lines before it
 *   per fold               feature selection on that fold's training rows only (select.ts), then logistic
 *                          regression / random forest / XGBoost-style / LightGBM-style boosting; boosting round
 *                          counts are chosen on the validation folds (early stopping by checkpoints)
 *   selection              lowest mean CV log loss; a more complex family must beat a simpler one by > 0.002
 *   calibration            Platt scaling on the CV out-of-fold predictions; "high probability" = their top 20%
 *   test                   each family refitted on the <= MAX_TRAINING_SAMPLES K lines before the test period, scored
 *                          once on the untouched test period
 *   importance             permutation (single inputs and whole indicator groups) and SHAP on the test period;
 *                          ALE of the most important inputs; profiles, ranges, setups from train + validation,
 *                          checked on test (discover.ts)
 *   current K line         selected family refitted on the most recent <= MAX_TRAINING_SAMPLES labelled K lines;
 *                          calibrated with all out-of-sample predictions; P(1.5) >= P(2) >= P(2.5) >= P(3) enforced.
 *                          The newest K lines without a known outcome (the last 10) are predicted by this model too:
 *                          it never trained on them, so those predictions are out of sample.
 */
import { ML_CONFIG } from "./config";
import {
  type Cond, type DiscoveryContext, type Interaction, type ProfileBin, type RangeFinding, type Setup, type Shape,
  bestRange, consistency, cutsFor, discoverSetups, matchConds, profile, redundancy, shapeOf, interactionCells,
} from "./discover";
import {
  DIV_ACTIVE, EXCLUDE_REASONS, FEATURE_VERSION, FIDX, GROUPS, GROUP_FEATURES, NF, SIGNAL_FEATURES, TARGETS,
  buildSignalTable, type SignalInput, type SignalTable,
} from "./features";
import { SelectionBase, type Selection } from "./select";
import {
  type CalBin, type Logistic, type Metrics, applyPlatt, calibrationBins, curves, designEffect,
  fitLogistic, fitPlatt, logLoss, logitMargin, metrics, nonIncreasing, rocAuc, spearman, topShareThreshold,
} from "./stats";
import {
  Binner, type BoostConfig, type ForestConfig, type TreeModel, fitBoost, fitForest, predictTree, rng, shapRow, sigmoid,
  splitInteractions,
} from "./trees";

export const MODEL_VERSION = "sig-m2";
export type Family = "logistic" | "forest" | "xgb" | "lgbm";
export const FAMILIES: Family[] = ["logistic", "forest", "xgb", "lgbm"];   // simple -> complex
export const FAMILY_LABEL: Record<Family, string> = {
  logistic: "Logistic regression", forest: "Random forest", xgb: "Gradient boosting (XGBoost-style)",
  lgbm: "Gradient boosting (LightGBM-style)",
};
const SIMPLER_BY = 0.002;
const SHAP_ROWS = 300;
const ALE_ROWS = 1200;
const MAX_TRAIN = ML_CONFIG.MAX_TRAINING_SAMPLES;
export const TOP_SHARE = ML_CONFIG.TOP_SHARE;
/** inputs shown in the chart tooltip of a marked K line */
export const TIP_KEYS = ["rsi", "bb_pos", "sma_spread", "rel_vol", "macd_hist", "atr_r_5_14", "vix", "d60"];

type BoostFam = "xgb" | "lgbm";
type Cfg = { family: "logistic"; l2: number }
  | { family: "forest"; c: Omit<ForestConfig, "seed" | "mtry"> }
  | { family: BoostFam; c: Omit<BoostConfig, "seed" | "maxRounds" | "rounds">; rounds: number };

const CHECKPOINTS = [25, 50, 75, 100, 150];
function grids(nTrain: number): Record<Family, Cfg[]> {
  return {
    logistic: [0.001, 0.01, 0.1].map((l2) => ({ family: "logistic" as const, l2 })),
    forest: [
      { family: "forest" as const, c: { trees: 80, maxDepth: 4, minLeaf: Math.max(20, Math.round(nTrain * 0.02)) } },
      { family: "forest" as const, c: { trees: 80, maxDepth: 6, minLeaf: Math.max(15, Math.round(nTrain * 0.01)) } },
    ],
    xgb: [2, 3].flatMap((d) => CHECKPOINTS.map((rounds) => ({
      family: "xgb" as const, rounds,
      c: { eta: 0.1, maxDepth: d, lambda: 5, gamma: 0, minHess: 5, subsample: 0.8, colsample: 0.8 },
    }))),
    lgbm: [7, 15].flatMap((leaves) => CHECKPOINTS.map((rounds) => ({
      family: "lgbm" as const, rounds,
      c: { eta: 0.1, maxDepth: 6, numLeaves: leaves, minLeaf: 20, lambda: 5, gamma: 0, minHess: 1, subsample: 0.8,
        colsample: 0.8 },
    }))),
  };
}

export function cfgLabel(c: Cfg): string {
  if (c.family === "logistic") return `L2 ${c.l2}`;
  if (c.family === "forest") return `${c.c.trees} trees, depth ≤ ${c.c.maxDepth}, ≥ ${c.c.minLeaf} per leaf`;
  if (c.family === "lgbm") return `${c.rounds} rounds, ${c.c.numLeaves} leaves, ≥ ${c.c.minLeaf} per leaf, η ${c.c.eta}`;
  return `${c.rounds} rounds, depth ≤ ${c.c.maxDepth}, η ${c.c.eta}`;
}

/** One training set's preprocessing: its selected inputs, their values, and quantile bins fitted on it. */
class Prepared {
  readonly xs: Float64Array[]; readonly binner: Binner; readonly B: Uint8Array[]; readonly nb: number[];
  constructor(x: Float64Array[], readonly train: number[], readonly sel: Selection) {
    const feats = sel.feats;
    this.xs = x.map((row) => Float64Array.from(feats, (f) => row[f]));
    this.binner = Binner.fit(this.xs, train, 32);
    this.B = this.binner.transform(this.xs);
    this.nb = this.binner.cuts.map((_, f) => this.binner.bins(f));
  }
  get feats(): number[] { return this.sel.feats; }
}

interface Fitted { family: Family; lr?: Logistic; tree?: TreeModel; p: Prepared }

function predict(m: Fitted, r: number): number {
  return m.family === "logistic" ? sigmoid(logitMargin(m.lr!, m.p.xs[r])) : predictTree(m.tree!, m.p.B, r);
}

function fit(c: Cfg, y: Int8Array, p: Prepared, seed: number): Fitted {
  const rows = Int32Array.from(p.train);
  if (c.family === "logistic") return { family: "logistic", lr: fitLogistic(p.xs, y, p.train, c.l2), p };
  if (c.family === "forest") {
    const mtry = Math.max(2, Math.round(Math.sqrt(p.feats.length)));
    return { family: "forest", tree: fitForest(p.B, p.nb, p.binner, rows, y, { ...c.c, mtry, seed }), p };
  }
  const { model } = fitBoost(p.B, p.nb, p.binner, rows, y, { ...c.c, maxRounds: c.rounds, rounds: c.rounds, seed });
  return { family: c.family, tree: model, p };
}

/** Boosting predictions after each checkpoint round count, from one fit with the largest count. */
function boostStaged(m: TreeModel, B: Uint8Array[], rows: number[]): Map<number, number[]> {
  const z = rows.map(() => m.base), out = new Map<number, number[]>();
  m.trees.forEach((t, i) => {
    rows.forEach((r, q) => {
      let k = 0;
      while (t.feat[k] >= 0) k = B[t.feat[k]][r] <= t.split[k] ? t.left[k] : t.right[k];
      z[q] += m.eta * t.value[k];
    });
    if (CHECKPOINTS.includes(i + 1)) out.set(i + 1, z.map(sigmoid));
  });
  return out;
}

/** SHAP values of row r in the full input space (zeros for inputs the model does not use) and the base value. */
function shapFull(m: Fitted, r: number): [Float64Array, number] {
  const full = new Float64Array(NF), feats = m.p.feats;
  if (m.family === "logistic") {
    const lr = m.lr!, row = m.p.xs[r];
    feats.forEach((f, j) => { full[f] = lr.w[j] * (Number.isFinite(row[j]) ? (row[j] - lr.mean[j]) / lr.sd[j] : 0); });
    return [full, lr.b];
  }
  const [phi, e] = shapRow(m.tree!, m.p.B, r, feats.length);
  feats.forEach((f, j) => { full[f] = phi[j]; });
  return [full, e];
}

/** Calibrated predictions of `rows` with the model inputs at positions `pos` taken from row order[q] instead. */
function permuted(m: Fitted, rows: number[], pos: number[], order: number[], cal: (p: number) => number): number[] {
  if (m.family === "logistic") {
    return rows.map((r, q) => {
      const row = Float64Array.from(m.p.xs[r]);
      for (const j of pos) row[j] = m.p.xs[rows[order[q]]][j];
      return cal(sigmoid(logitMargin(m.lr!, row)));
    });
  }
  const B = m.p.B, saved = pos.map((j) => Uint8Array.from(rows, (r) => B[j][r]));
  rows.forEach((r, q) => pos.forEach((j, a) => { B[j][r] = saved[a][order[q]]; }));
  const out = rows.map((r) => cal(predictTree(m.tree!, B, r)));
  rows.forEach((r, q) => pos.forEach((j, a) => { B[j][r] = saved[a][q]; }));
  return out;
}

/** Calibrated prediction of row r with model input `pos` set to value v. */
function predictAt(m: Fitted, r: number, pos: number, v: number, cal: (p: number) => number): number {
  if (m.family === "logistic") {
    const row = m.p.xs[r], old = row[pos];
    row[pos] = v;
    const p = cal(sigmoid(logitMargin(m.lr!, row)));
    row[pos] = old;
    return p;
  }
  const col = m.p.B[pos], old = col[r];
  col[r] = m.p.binner.bin(pos, v);
  const p = cal(predictTree(m.tree!, m.p.B, r));
  col[r] = old;
  return p;
}

// ---------------------------------------------------------------------------------------------- result types

export interface SegmentInfo { n: number; start: string; end: string }
export interface ModelRow {
  family: Family; config: string; cv_logloss: number; cv_auc: (number | null)[];
  cv_auc_mean: number | null; cv_auc_sd: number | null; base_logloss: number;
  train: Metrics; val: Metrics; test: Metrics; threshold: number; selected: boolean; n_feats: number;
}
export interface Importance {
  f: number; perm: number; perm_sd: number; shap: number; shap_share: number; perm_share: number;
  /** + = higher values raise the probability (Spearman of value vs SHAP on the test K lines) */
  direction: number; shape: Shape; consistency: (number | null)[]; consistent: "consistent" | "inconsistent" | "no effect";
  useless: boolean;
  /** the test-period model uses this input (it passed the in-fold filters) */
  used: boolean;
  /** mutual information with the target on the test model's training rows (nats); null = filtered before scoring */
  mi: number | null;
}
export interface AleCurve { f: number; x: number[]; y: number[]; n: number[] }
export interface TargetResult {
  mult: number;
  base_dev: number; base_test: number; base_all: number; pos: number; neg: number;
  selected: Family; selection_note: string; shap_units: string; beats_base: boolean;
  models: ModelRow[];
  threshold: number;
  test: Metrics & { roc: [number, number][]; pr: [number, number][]; calibration: CalBin[] };
  importance: Importance[];
  groups: { group: string; perm_share: number; perm: number; shap_share: number; n_used: number }[];
  profiles: ProfileBin[][];
  ranges: RangeFinding[];
  setups: Setup[];
  interactions: Interaction[];
  ale: AleCurve[];
  selection: { feats: number[]; dropped: Selection["dropped"]; candidates: number };
  current: {
    prob_raw: number; prob_cal: number; prob: number; target: number;
    contributions: { f: number; value: number; contrib: number }[];
    in_range: (boolean | null)[];
  };
}
export interface SignalResult {
  symbol: string; timeframe: string; extended: boolean; intraday: boolean; horizon: number;
  feature_version: string; model_version: string; created_at: string; elapsed_ms: number;
  summary: {
    scanned: number; scan_limit: number; warmup_bars: number; eligible: number;
    excluded: { reason: string; n: number }[];
    labelled: number; train: SegmentInfo; val: SegmentInfo; test: SegmentInfo; purge: number; warmup: number;
    max_train: number; fit_window: SegmentInfo; live_window: SegmentInfo;
    folds: { train: SegmentInfo; val: SegmentInfo }[];
    vix_available: number; vix_rule: string; dropped_incomplete: number; deff: number; min_n: number;
    features: number; missing: { f: number; share: number }[];
  };
  targets: TargetResult[];
  redundancy: { a: number; b: number; rho: number }[];
  current: {
    bar: number; time: number; date: string; close: number; atr: number; features: number[];
    probs: number[]; reconciled: boolean;
    similar: { k: number; independent: number; p: number[]; bars: (number | null)[]; mfe: number; mae: number; from: string; to: string };
  };
  /**
   * Every K line from the first eligible one to the latest completed one (chart overlays, tooltips, Backtest).
   * oos[k][i]: calibrated out-of-sample P(+m ATR), null where none exists.
   * seg[i]: 0 = no out-of-sample prediction (first training K lines, excluded K lines), 1 = walk-forward validation,
   *         2 = test period, 3 = newest K lines after the last known outcome (live model, never trained on them).
   */
  chart: {
    time: number[]; date: string[]; open: number[]; high: number[]; low: number[]; close: number[]; atr: number[];
    y: number[][]; bars: number[][]; mfe: (number | null)[]; mae: (number | null)[];
    oos: (number | null)[][]; seg: number[];
    /** TIP_KEYS inputs per K line (null = missing) */
    tip: (number | null)[][];
    /** K line usable for a prediction (all core inputs present) */
    usable: number[];
  };
  divergences: { time: number; date: string; kind: "regular" | "hidden"; price_atr: number; rsi_diff: number; span: number; strength: number }[];
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const r4n = (v: number) => (Number.isFinite(v) ? r4(v) : null);
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
const sd = (v: number[]) => { const m = mean(v); return Math.sqrt(mean(v.map((x) => (x - m) ** 2))); };

export type Progress = (done: number, total: number, step: string) => void;

export function signalAnalysis(d: SignalInput, progress: Progress = () => {}): SignalResult {
  const t0 = performance.now();
  const H = d.horizon, K = TARGETS.length;
  const t = buildSignalTable(d);
  const x = t.x, n = t.n;

  // ------------------------------------------------------------------ scan + eligibility
  const scanStart = Math.max(n - d.scan_limit, Math.min(d.warmup, n));
  const excl = new Array<number>(EXCLUDE_REASONS.length).fill(0);
  const rows: number[] = [];
  for (let i = scanStart; i < n; i++) {
    const why = t.reason[i] || (t.out.y[0][i] < 0 ? 3 : 0);
    if (why) excl[why]++; else rows.push(i);
  }
  if (rows.length < ML_CONFIG.MIN_ELIGIBLE) {
    throw new Error(`Only ${rows.length} of ${n - scanStart} scanned K lines are eligible (valid data, all inputs and a full `
      + `${H}-K outcome); the Analysis needs at least ${ML_CONFIG.MIN_ELIGIBLE}. Try a shorter interval.`);
  }
  const current = n - 1;
  if (!t.usable[current]) throw new Error("The latest completed K line is missing inputs (not enough history for SMA 200).");

  // ------------------------------------------------------------------ split
  const N = rows.length;
  const T = Math.min(Math.round(N * ML_CONFIG.TRAIN_SHARE), MAX_TRAIN);
  const V = Math.floor((N - T) / 2);
  const before = (rs: number[], bar: number) => rs.filter((r) => r + H < bar);       // purge: outcome ends before `bar`
  const cap = (rs: number[]) => rs.slice(-MAX_TRAIN);
  const testStart = rows[T + V];
  const dev = before(rows, testStart), test = rows.slice(T + V);
  const trainSeg = before(rows.slice(0, T), rows[T]), valSeg = rows.slice(T, T + V).filter((r) => r + H < testStart);
  const fitRows = cap(dev), liveRows = cap(rows);
  const seg = (rs: number[]): SegmentInfo => ({ n: rs.length, start: d.date[rs[0]] ?? "", end: d.date[rs[rs.length - 1]] ?? "" });

  const folds = ([[T - 2 * V, T - V], [T - V, T], [T, T + V]] as const).map(([a, b], fi) => {
    const val = rows.slice(a, b).filter((r) => fi < 2 || r + H < testStart);
    return { train: cap(before(rows, rows[a])), val };
  });

  const STEPS = folds.length * K + 5 * K + 2;
  let done = 0;
  const tick = (step: string) => progress(done++, STEPS, step);

  const deff = designEffect(dev.map((r) => t.out.y[0][r]), H);
  const minN = Math.max(30, Math.round(dev.length * 0.05));

  // ------------------------------------------------------------------ walk-forward CV (inputs, hyper-parameters)
  const G = grids(Math.round(N * 0.55));
  // cvPred[k][family][cfgIndex][fold] = predictions on that fold's validation rows
  const cvPred: number[][][][][] = TARGETS.map(() => FAMILIES.map((fam) => G[fam].map(() => folds.map(() => []))));
  const foldBase: number[][] = TARGETS.map(() => folds.map(() => 0));
  folds.forEach((fold, fi) => {
    const sb = new SelectionBase(x, fold.train);
    TARGETS.forEach((m, k) => {
      tick(`Walk-forward fold ${fi + 1} of ${folds.length} · ${m} ATR`);
      const y = t.out.y[k];
      foldBase[k][fi] = fold.train.reduce((s, r) => s + y[r], 0) / fold.train.length;
      const p = new Prepared(x, fold.train, sb.select(y));
      FAMILIES.forEach((fam, fq) => {
        if (fam === "xgb" || fam === "lgbm") {
          const groups = new Map<string, number[]>();
          G[fam].forEach((c, ci) => { const key = JSON.stringify((c as Extract<Cfg, { family: BoostFam }>).c); groups.set(key, [...(groups.get(key) ?? []), ci]); });
          let gi = 0;
          for (const cis of groups.values()) {
            const c0 = { ...(G[fam][cis[0]] as Extract<Cfg, { family: BoostFam }>), rounds: Math.max(...CHECKPOINTS) };
            const f = fit(c0, y, p, 101 + fi * 7 + k + gi++ * 13);
            const staged = boostStaged(f.tree!, p.B, fold.val);
            for (const ci of cis) cvPred[k][fq][ci][fi] = staged.get((G[fam][ci] as Extract<Cfg, { family: BoostFam }>).rounds)!;
          }
        } else {
          G[fam].forEach((c, ci) => {
            const f = fit(c, y, p, 11 + fi * 7 + k + ci);
            cvPred[k][fq][ci][fi] = fold.val.map((r) => predict(f, r));
          });
        }
      });
    });
  });

  // ------------------------------------------------------------------ per target: select, calibrate, test
  const results: TargetResult[] = [];
  const oosAll: (number | null)[][] = TARGETS.map(() => new Array<number | null>(n).fill(null));
  const segOf = new Array<number>(n).fill(0);
  folds.forEach((f) => f.val.forEach((r) => { segOf[r] = 1; }));
  test.forEach((r) => { segOf[r] = 2; });
  const shapRows = test.filter((_, i) => i % Math.max(1, Math.ceil(test.length / SHAP_ROWS)) === 0);
  const aleRows = fitRows.filter((_, i) => i % Math.max(1, Math.ceil(fitRows.length / ALE_ROWS)) === 0);
  const liveProbs: number[] = [];
  const devCtx: DiscoveryContext = { t, dev, test, deff, minN };
  const cutsAll = Array.from({ length: NF }, (_, f) => cutsFor(x, dev, f));
  const permAvg = new Float64Array(NF);
  const newest: number[] = [];
  for (let i = rows[N - 1] + 1; i < n; i++) if (t.usable[i]) newest.push(i);
  const newestProbs: number[][] = TARGETS.map(() => []);
  const fitBase = new SelectionBase(x, fitRows), liveBase = new SelectionBase(x, liveRows);

  TARGETS.forEach((mult, k) => {
    const y = t.out.y[k];
    const yv = (rs: number[]) => rs.map((r) => y[r]);
    const foldY = folds.map((f) => yv(f.val));
    const baseLL = mean(folds.map((f, fi) => logLoss(f.val.map(() => foldBase[k][fi]), foldY[fi])));
    const best = FAMILIES.map((fam, fq) => {
      let bi = 0, bl = Infinity;
      G[fam].forEach((_, ci) => {
        const ll = mean(folds.map((_, fi) => logLoss(cvPred[k][fq][ci][fi], foldY[fi])));
        if (ll < bl) { bl = ll; bi = ci; }
      });
      const auc = folds.map((_, fi) => rocAuc(cvPred[k][fq][bi][fi], foldY[fi]));
      const oof = folds.flatMap((_, fi) => cvPred[k][fq][bi][fi]);
      const oofY = foldY.flat();
      const platt = fitPlatt(oof, oofY);
      const cal = oof.map((p) => applyPlatt(platt, p));
      return { fam, ci: bi, cfg: G[fam][bi], ll: bl, auc, oof, oofY, platt, thr: topShareThreshold(cal, TOP_SHARE) };
    });
    const bestLL = Math.min(...best.map((b) => b.ll));
    const sel = best.find((b) => b.ll <= bestLL + SIMPLER_BY)!;
    const selNote = sel.ll === bestLL
      ? `Lowest walk-forward log loss (${sel.ll.toFixed(4)})`
      : `Within ${SIMPLER_BY} of the best walk-forward log loss (${bestLL.toFixed(4)}), so the simpler model is kept`;
    const beatsBase = sel.ll < baseLL;
    const selCal = (p: number) => applyPlatt(sel.platt, p);

    folds.forEach((f, fi) => {
      const fq = FAMILIES.indexOf(sel.fam);
      f.val.forEach((r, q) => { oosAll[k][r] = selCal(cvPred[k][fq][sel.ci][fi][q]); });
    });

    tick(`Test period · ${mult} ATR`);
    const yTest = yv(test), yFit = yv(fitRows);
    const baseDev = mean(yv(dev)), baseTest = mean(yTest);
    const fitSel = fitBase.select(y);
    const fp = new Prepared(x, fitRows, fitSel);
    const models: ModelRow[] = [];
    const fitted = new Map<Family, Fitted>();
    let selTestRaw: number[] = [];
    best.forEach((b, fq) => {
      const f = fit(b.cfg, y, fp, 301 + k * 4 + fq);
      fitted.set(b.fam, f);
      const cal = (rs: number[]) => rs.map((r) => applyPlatt(b.platt, predict(f, r)));
      const pTest = cal(test);
      const last = folds.length - 1;
      const pVal = cvPred[k][fq][b.ci][last].map((p) => applyPlatt(b.platt, p));
      const aucs = b.auc.filter((v): v is number => v !== null);
      models.push({
        family: b.fam, config: cfgLabel(b.cfg), cv_logloss: b.ll, cv_auc: b.auc,
        cv_auc_mean: aucs.length ? mean(aucs) : null, cv_auc_sd: aucs.length ? sd(aucs) : null, base_logloss: baseLL,
        train: metrics(cal(fitRows), yFit, b.thr), val: metrics(pVal, foldY[last], b.thr),
        test: metrics(pTest, yTest, b.thr), threshold: b.thr, selected: b === sel, n_feats: fp.feats.length,
      });
      if (b === sel) selTestRaw = test.map((r) => predict(f, r));
    });
    test.forEach((r, q) => { oosAll[k][r] = selCal(selTestRaw[q]); });
    const selTest = test.map((r) => oosAll[k][r]!);
    const cv = curves(selTest, yTest);
    const testM = { ...metrics(selTest, yTest, sel.thr), roc: cv.roc, pr: cv.pr, calibration: calibrationBins(selTest, yTest) };
    const sm = fitted.get(sel.fam)!;

    // ------------------------------------------------------------------ importance (test period)
    tick(`Importance · ${mult} ATR`);
    const llTest = logLoss(selTest, yTest);
    const rand = rng(500 + k);
    const shuffleOrder = () => {
      const o = test.map((_, i) => i);
      for (let i = o.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [o[i], o[j]] = [o[j], o[i]]; }
      return o;
    };
    const permOf = (pos: number[]) => {
      if (!pos.length) return { m: 0, s: 0 };
      const inc: number[] = [];
      for (let rep = 0; rep < 3; rep++) inc.push(logLoss(permuted(sm, test, pos, shuffleOrder(), selCal), yTest) - llTest);
      return { m: mean(inc), s: sd(inc) };
    };
    const posOf = new Map(sm.p.feats.map((f, j) => [f, j]));
    const perm = Array.from({ length: NF }, (_, f) => (posOf.has(f) ? permOf([posOf.get(f)!]) : { m: 0, s: 0 }));
    const groupPerm = GROUP_FEATURES.map((fs) => permOf(fs.filter((f) => posOf.has(f)).map((f) => posOf.get(f)!)));
    const shapVals = shapRows.map((r) => shapFull(sm, r)[0]);
    const shapAbs = Array.from({ length: NF }, (_, f) => mean(shapVals.map((v) => Math.abs(v[f]))));
    const permPos = perm.map((p) => Math.max(0, p.m));
    const sumPerm = permPos.reduce((a, b) => a + b, 0) || 1, sumShap = shapAbs.reduce((a, b) => a + b, 0) || 1;
    permPos.forEach((v, f) => { permAvg[f] += v / sumPerm / K; });
    const gPos = groupPerm.map((g) => Math.max(0, g.m)), sumG = gPos.reduce((a, b) => a + b, 0) || 1;

    // ------------------------------------------------------------------ discovery (train + validation)
    tick(`Ranges, setups and ALE · ${mult} ATR`);
    const profiles = cutsAll.map((c, f) => profile(devCtx, f, k, c, shapRows, shapVals));
    const importance: Importance[] = Array.from({ length: NF }, (_, f) => {
      const cons = consistency(devCtx, f, k);
      const used = posOf.has(f);
      return {
        f, perm: perm[f].m, perm_sd: perm[f].s, shap: shapAbs[f], shap_share: shapAbs[f] / sumShap,
        perm_share: permPos[f] / sumPerm,
        direction: used ? spearman(shapRows.map((r) => x[r][f]), shapVals.map((v) => v[f])) : 0,
        shape: shapeOf(profiles[f], baseDev), consistency: cons.auc, consistent: cons.verdict,
        useless: !used || perm[f].m <= Math.max(1e-5, 2 * perm[f].s / Math.sqrt(3)),
        used, mi: Number.isFinite(fitSel.mi[f]) ? r4(fitSel.mi[f]) : null,
      };
    }).sort((a, b) => b.perm - a.perm || b.shap - a.shap || (b.mi ?? -1) - (a.mi ?? -1));
    const groups = GROUPS.map((g, gi) => ({
      group: g, perm: groupPerm[gi].m, perm_share: gPos[gi] / sumG,
      shap_share: GROUP_FEATURES[gi].reduce((s, f) => s + shapAbs[f], 0) / sumShap,
      n_used: GROUP_FEATURES[gi].filter((f) => posOf.has(f)).length,
    })).sort((a, b) => b.perm_share - a.perm_share || b.shap_share - a.shap_share);

    // the inputs examined for ranges / setups: the model's (by importance), then the most informative others
    const pool: number[] = importance.filter((i) => i.used).map((i) => i.f);
    for (const i of [...importance].filter((q) => !q.used && q.mi !== null).sort((a, b) => b.mi! - a.mi!)) {
      if (pool.length >= ML_CONFIG.DISCOVERY_FEATURES) break;
      pool.push(i.f);
    }
    pool.splice(ML_CONFIG.DISCOVERY_FEATURES);
    const ranges = pool.map((f) => bestRange(devCtx, f, k, cutsAll[f], 900 + k * 50 + f))
      .filter((r): r is RangeFinding => r !== null)
      .sort((a, b) => Number(b.reliable) - Number(a.reliable) || b.lift - a.lift);
    const setups = discoverSetups(devCtx, k, current, 2000 + k * 100, pool);
    const treeForInter = (sm.tree ? sm : fitted.get("xgb") ?? fitted.get("lgbm"))!;
    const nfs = treeForInter.p.feats.length;
    const inter = splitInteractions(treeForInter.tree!, nfs);
    const pairs: { a: number; b: number; g: number }[] = [];
    for (let a = 0; a < nfs; a++) for (let b = a + 1; b < nfs; b++) if (inter[a * nfs + b] > 0) pairs.push({ a, b, g: inter[a * nfs + b] });
    const gsum = pairs.reduce((s, p) => s + p.g, 0) || 1;
    const interactions: Interaction[] = pairs.sort((p, q) => q.g - p.g).slice(0, 8).map((p) => {
      const fa = treeForInter.p.feats[p.a], fb = treeForInter.p.feats[p.b];
      return { a: fa, b: fb, share: p.g / gsum, ...interactionCells(devCtx, k, fa, fb) };
    });
    // ALE (accumulated local effects) of the model's most important inputs, in calibrated probability
    const ale: AleCurve[] = importance.filter((i) => i.used && i.perm > 0).slice(0, ML_CONFIG.ALE_FEATURES).map((imp) => {
      const f = imp.f, pos = posOf.get(f)!;
      const vals = aleRows.map((r) => x[r][f]).filter(Number.isFinite).sort((a, b) => a - b);
      const edges = [vals[0], ...cutsAll[f].filter((c) => c > vals[0] && c < vals[vals.length - 1]), vals[vals.length - 1]];
      const acc = [0], cnt: number[] = [];
      for (let b = 0; b + 1 < edges.length; b++) {
        const lo = edges[b], hi = edges[b + 1];
        let s = 0, m = 0;
        for (const r of aleRows) {
          const v = x[r][f];
          if (!Number.isFinite(v) || !(b === 0 ? v >= lo && v <= hi : v > lo && v <= hi)) continue;
          s += predictAt(sm, r, pos, hi, selCal) - predictAt(sm, r, pos, lo, selCal);
          m++;
        }
        cnt.push(m);
        acc.push(acc[b] + (m ? s / m : 0));
      }
      const tot = cnt.reduce((a, b) => a + b, 0) || 1;
      const centre = cnt.reduce((s, m, b) => s + m * (acc[b] + acc[b + 1]) / 2, 0) / tot;
      return { f, x: edges.map(r4), y: acc.map((v) => r4(v - centre)), n: cnt };
    });

    // ------------------------------------------------------------------ live model (most recent labelled K lines)
    tick(`Current K line · ${mult} ATR`);
    const live = fit(sel.cfg, y, new Prepared(x, liveRows, liveBase.select(y)), 701 + k);
    const livePlatt = fitPlatt([...sel.oof, ...selTestRaw], [...sel.oofY, ...yTest]);
    const liveCal = (p: number) => applyPlatt(livePlatt, p);
    const raw = predict(live, current);
    const pc = liveCal(raw);
    liveProbs.push(pc);
    newest.forEach((r) => newestProbs[k].push(liveCal(predict(live, r))));
    const [phi, e] = shapFull(live, current);
    const sumPhi = phi.reduce((a, b) => a + b, 0);
    const p0 = liveCal(live.family === "forest" ? Math.min(1, Math.max(0, e)) : sigmoid(e));
    const ratio = Math.abs(sumPhi) > 1e-9 ? (pc - p0) / sumPhi : 0;

    results.push({
      mult, base_dev: baseDev, base_test: baseTest, base_all: mean(yv(rows)),
      pos: rows.reduce((s, r) => s + y[r], 0), neg: rows.reduce((s, r) => s + 1 - y[r], 0),
      selected: sel.fam, beats_base: beatsBase,
      selection_note: selNote + (beatsBase ? "" : "; note: no model beat the plain base rate in walk-forward validation"),
      shap_units: sm.family === "forest" ? "probability" : "log-odds",
      models, threshold: sel.thr, test: testM,
      importance, groups, profiles, ranges, setups, interactions, ale,
      selection: { feats: fitSel.feats, dropped: fitSel.dropped, candidates: NF },
      current: {
        prob_raw: raw, prob_cal: pc, prob: pc, target: d.close[current] + mult * t.atr[current],
        contributions: Array.from(phi, (v, f) => ({ f, value: x[current][f], contrib: v * ratio }))
          .filter((c) => c.contrib !== 0).sort((a, b) => Math.abs(b.contrib) - Math.abs(a.contrib)),
        in_range: Array.from({ length: NF }, (_, f) => {
          const rg = ranges.find((q) => q.f === f);
          return rg ? matchCond(rg.cond, x[current]) : null;
        }),
      },
    });
  });

  // monotone across targets: P(1.5) >= P(2) >= P(2.5) >= P(3)
  const rec = nonIncreasing(liveProbs);
  const reconciled = rec.some((v, i) => Math.abs(v - liveProbs[i]) > 1e-9);
  results.forEach((r, k) => { r.current.prob = rec[k]; });
  for (const r of rows) {
    const v = oosAll.map((o) => o[r]);
    if (v.every((p) => p !== null)) nonIncreasing(v as number[]).forEach((p, k) => { oosAll[k][r] = p; });
  }
  newest.forEach((r, q) => {
    nonIncreasing(TARGETS.map((_, k) => newestProbs[k][q])).forEach((p, k) => { oosAll[k][r] = p; });
    segOf[r] = 3;
  });

  tick("Similar K lines");
  const similar = nearest(t, rows, current, permAvg, d, deff);

  // per-K-line arrays for the chart and the Backtest: first eligible K line .. latest completed one
  const span: number[] = [];
  for (let i = rows[0]; i < n; i++) span.push(i);
  const tipIdx = TIP_KEYS.map((key) => FIDX[key]);
  for (const res of results) {
    for (const s of res.setups) s.match = span.flatMap((r, i) => (t.usable[r] && matchConds(s.conds, x[r]) ? [i] : []));
  }
  const missing = SIGNAL_FEATURES.map((_, f) => ({ f, share: rows.reduce((s, r) => s + (Number.isFinite(x[r][f]) ? 0 : 1), 0) / N }))
    .filter((m) => m.share > 0).sort((a, b) => b.share - a.share).map((m) => ({ f: m.f, share: r4(m.share) }));

  progress(STEPS, STEPS, "Done");
  return {
    symbol: d.symbol, timeframe: d.timeframe, extended: d.extended, intraday: d.intraday, horizon: H,
    feature_version: FEATURE_VERSION, model_version: MODEL_VERSION, created_at: new Date().toISOString(),
    elapsed_ms: Math.round(performance.now() - t0),
    summary: {
      scanned: n - scanStart, scan_limit: d.scan_limit, warmup_bars: scanStart, eligible: N,
      excluded: excl.map((c, i) => ({ reason: EXCLUDE_REASONS[i], n: c })).filter((e) => e.n > 0),
      labelled: N, train: seg(trainSeg), val: seg(valSeg), test: seg(test), purge: H, warmup: d.warmup,
      max_train: MAX_TRAIN, fit_window: seg(fitRows), live_window: seg(liveRows),
      folds: folds.map((f) => ({ train: seg(f.train), val: seg(f.val) })),
      vix_available: d.vix_available, vix_rule: d.vix_rule, dropped_incomplete: d.dropped_incomplete,
      deff: r4(deff), min_n: minN, features: NF, missing,
    },
    targets: results,
    redundancy: redundancy(x, dev),
    current: {
      bar: current, time: d.time[current], date: d.date[current], close: d.close[current], atr: t.atr[current],
      features: Array.from(x[current]), probs: rec, reconciled, similar,
    },
    chart: {
      time: span.map((r) => d.time[r]), date: span.map((r) => d.date[r]),
      open: span.map((r) => d.open[r]), high: span.map((r) => d.high[r]), low: span.map((r) => d.low[r]),
      close: span.map((r) => d.close[r]), atr: span.map((r) => r4(t.atr[r])),
      y: TARGETS.map((_, k) => span.map((r) => t.out.y[k][r])),
      bars: TARGETS.map((_, k) => span.map((r) => t.out.bars[k][r])),
      mfe: span.map((r) => r4n(t.out.mfe[r])), mae: span.map((r) => r4n(t.out.mae[r])),
      oos: TARGETS.map((_, k) => span.map((r) => (oosAll[k][r] === null ? null : r4(oosAll[k][r]!)))),
      seg: span.map((r) => segOf[r]),
      tip: span.map((r) => tipIdx.map((f) => r4n(x[r][f]))),
      usable: span.map((r) => t.usable[r]),
    },
    divergences: t.divergences.filter((v) => v.at >= rows[0] - DIV_ACTIVE).map((v) => ({
      time: d.time[v.at], date: d.date[v.at], kind: v.kind, price_atr: r4(v.price_atr), rsi_diff: r4(v.rsi_diff),
      span: v.span, strength: r4(v.strength),
    })),
  };
}

function matchCond(c: Cond, row: ArrayLike<number>): boolean {
  const v = row[c.f];
  return Number.isFinite(v) && v > c.lo && v <= c.hi;
}

function nearest(t: SignalTable, rows: number[], cur: number, w: Float64Array, d: SignalInput, deff: number) {
  const KN = 50;
  const mu = new Float64Array(NF), s = new Float64Array(NF);
  for (let f = 0; f < NF; f++) {
    const v = rows.map((r) => t.x[r][f]).filter(Number.isFinite);
    mu[f] = mean(v); s[f] = sd(v) || 1;
  }
  // inputs that mattered to the models count; the rest only break ties
  const wt = Array.from(w, (v) => v + 0.001);
  const dist = rows.map((r) => {
    let q = 0;
    for (let f = 0; f < NF; f++) {
      const a = t.x[r][f], b = t.x[cur][f];
      if (Number.isFinite(a) && Number.isFinite(b)) q += wt[f] * ((a - b) / s[f]) ** 2;
    }
    return [q, r] as [number, number];
  }).sort((a, b) => a[0] - b[0]).slice(0, KN).map((p) => p[1]);
  const times = dist.slice().sort((a, b) => a - b);
  return {
    k: dist.length, independent: Math.round(dist.length / Math.max(1, Math.min(deff, 3))),
    p: TARGETS.map((_, k) => mean(dist.map((r) => t.out.y[k][r]))),
    bars: TARGETS.map((_, k) => {
      const hits = dist.filter((r) => t.out.y[k][r] === 1);
      return hits.length ? mean(hits.map((r) => t.out.bars[k][r])) : null;
    }),
    mfe: mean(dist.map((r) => t.out.mfe[r])), mae: mean(dist.map((r) => t.out.mae[r])),
    from: d.date[times[0]], to: d.date[times[times.length - 1]],
  };
}
