/**
 * Signal Analysis - logistic regression, Platt calibration and the evaluation statistics (ROC / PR, Brier,
 * calibration bins, Wilson and moving-block-bootstrap intervals, design effect of overlapping windows).
 */
import { rng, sigmoid } from "./trees";

// ---------------------------------------------------------------------------------------------- logistic

export interface Logistic { mean: Float64Array; sd: Float64Array; w: Float64Array; b: number }

/** Solves A x = b for a symmetric positive-definite A (Cholesky); A is n x n row-major. */
function solve(A: Float64Array, b: Float64Array, n: number): Float64Array {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
      L[i * n + j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j * n + j];
    }
  }
  const z = new Float64Array(n), x = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i * n + k] * z[k]; z[i] = s / L[i * n + i]; }
  for (let i = n - 1; i >= 0; i--) { let s = z[i]; for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]; x[i] = s / L[i * n + i]; }
  return x;
}

/** Inputs standardised with the training rows' mean / sd; a missing input = the training mean (0). */
export function standardize(x: Float64Array[], rows: ArrayLike<number>): { mean: Float64Array; sd: Float64Array } {
  const nf = x[0].length, mean = new Float64Array(nf), sd = new Float64Array(nf), cnt = new Float64Array(nf);
  for (let i = 0; i < rows.length; i++) for (let f = 0; f < nf; f++) { const v = x[rows[i]][f]; if (Number.isFinite(v)) { mean[f] += v; cnt[f]++; } }
  for (let f = 0; f < nf; f++) mean[f] /= cnt[f] || 1;
  for (let i = 0; i < rows.length; i++) for (let f = 0; f < nf; f++) { const v = x[rows[i]][f]; if (Number.isFinite(v)) sd[f] += (v - mean[f]) ** 2; }
  for (let f = 0; f < nf; f++) sd[f] = Math.sqrt(sd[f] / (cnt[f] || 1)) || 1;
  return { mean, sd };
}

export function zrow(m: { mean: Float64Array; sd: Float64Array }, row: Float64Array): Float64Array {
  const z = new Float64Array(row.length);
  for (let f = 0; f < row.length; f++) z[f] = Number.isFinite(row[f]) ? (row[f] - m.mean[f]) / m.sd[f] : 0;
  return z;
}

/** L2-penalised logistic regression by Newton steps (penalty `l2` x n on the weights, not the intercept). */
export function fitLogistic(x: Float64Array[], y: ArrayLike<number>, rows: ArrayLike<number>, l2: number): Logistic {
  const s = standardize(x, rows), nf = x[0].length, p = nf + 1, n = rows.length;
  const Z = Array.from({ length: n }, (_, i) => zrow(s, x[rows[i]]));
  const beta = new Float64Array(p);
  for (let it = 0; it < 25; it++) {
    const H = new Float64Array(p * p), gr = new Float64Array(p);
    for (let i = 0; i < n; i++) {
      const z = Z[i];
      let eta = beta[nf];
      for (let f = 0; f < nf; f++) eta += beta[f] * z[f];
      const pr = sigmoid(eta), wgt = Math.max(pr * (1 - pr), 1e-6), r = y[rows[i]] - pr;
      for (let a = 0; a < p; a++) {
        const za = a < nf ? z[a] : 1;
        gr[a] += r * za;
        for (let b = 0; b <= a; b++) H[a * p + b] += wgt * za * (b < nf ? z[b] : 1);
      }
    }
    for (let a = 0; a < p; a++) for (let b = 0; b < a; b++) H[b * p + a] = H[a * p + b];
    for (let f = 0; f < nf; f++) { H[f * p + f] += l2 * n; gr[f] -= l2 * n * beta[f]; }
    H[nf * p + nf] += 1e-6;
    const step = solve(H, gr, p);
    let mx = 0;
    for (let a = 0; a < p; a++) { beta[a] += step[a]; mx = Math.max(mx, Math.abs(step[a])); }
    if (mx < 1e-7) break;
  }
  return { mean: s.mean, sd: s.sd, w: beta.slice(0, nf), b: beta[nf] };
}

export function logitMargin(m: Logistic, row: Float64Array): number {
  let z = m.b;
  for (let f = 0; f < row.length; f++) z += m.w[f] * (Number.isFinite(row[f]) ? (row[f] - m.mean[f]) / m.sd[f] : 0);
  return z;
}

// ---------------------------------------------------------------------------------------------- calibration

const clampP = (p: number) => Math.min(1 - 1e-6, Math.max(1e-6, p));
export const logit = (p: number) => { const q = clampP(p); return Math.log(q / (1 - q)); };

/** Platt scaling: p' = sigmoid(a * logit(p) + b), fitted by Newton steps (lightly regularised toward identity). */
export function fitPlatt(p: ArrayLike<number>, y: ArrayLike<number>): { a: number; b: number } {
  let a = 1, b = 0;
  const n = p.length;
  if (n < 30) return { a, b };
  for (let it = 0; it < 50; it++) {
    let g0 = 0, g1 = 0, h00 = 1e-3, h01 = 0, h11 = 1e-3;
    for (let i = 0; i < n; i++) {
      const z = logit(p[i]), q = sigmoid(a * z + b), r = y[i] - q, w = q * (1 - q);
      g0 += r * z; g1 += r; h00 += w * z * z; h01 += w * z; h11 += w;
    }
    g0 -= 1e-3 * (a - 1); g1 -= 1e-3 * b;
    const det = h00 * h11 - h01 * h01;
    if (det <= 0) break;
    const da = (h11 * g0 - h01 * g1) / det, db = (h00 * g1 - h01 * g0) / det;
    a += da; b += db;
    if (Math.abs(da) + Math.abs(db) < 1e-9) break;
  }
  return { a, b };
}

export const applyPlatt = (c: { a: number; b: number }, p: number) => sigmoid(c.a * logit(p) + c.b);

/** Non-increasing fit to v (pool adjacent violators), equal weights. */
export function nonIncreasing(v: number[]): number[] {
  const blocks: { s: number; n: number }[] = [];
  for (const x of v) {
    blocks.push({ s: x, n: 1 });
    while (blocks.length > 1) {
      const a = blocks[blocks.length - 2], b = blocks[blocks.length - 1];
      if (a.s / a.n >= b.s / b.n) break;
      blocks.splice(blocks.length - 2, 2, { s: a.s + b.s, n: a.n + b.n });
    }
  }
  return blocks.flatMap((b) => Array(b.n).fill(b.s / b.n));
}

// ---------------------------------------------------------------------------------------------- metrics

export function logLoss(p: ArrayLike<number>, y: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) { const q = clampP(p[i]); s -= y[i] ? Math.log(q) : Math.log(1 - q); }
  return s / Math.max(1, p.length);
}

export function brier(p: ArrayLike<number>, y: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) s += (p[i] - y[i]) ** 2;
  return s / Math.max(1, p.length);
}

export function rocAuc(p: ArrayLike<number>, y: ArrayLike<number>): number | null {
  const idx = Array.from({ length: p.length }, (_, i) => i).sort((a, b) => p[a] - p[b]);
  let pos = 0, neg = 0, rs = 0;
  for (let r = 0; r < idx.length;) {
    let e = r;
    while (e + 1 < idx.length && p[idx[e + 1]] === p[idx[r]]) e++;
    const avg = (r + e) / 2 + 1;
    for (let k = r; k <= e; k++) if (y[idx[k]]) rs += avg;
    r = e + 1;
  }
  for (let i = 0; i < y.length; i++) (y[i] ? pos++ : neg++);
  if (!pos || !neg) return null;
  return (rs - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** ROC and precision-recall curves (at most ~60 points each) and the PR-AUC (average precision). */
export function curves(p: ArrayLike<number>, y: ArrayLike<number>) {
  const idx = Array.from({ length: p.length }, (_, i) => i).sort((a, b) => p[b] - p[a]);
  let P = 0;
  for (let i = 0; i < y.length; i++) P += y[i];
  const N = p.length - P;
  const roc: [number, number][] = [[0, 0]], pr: [number, number][] = [];
  let tp = 0, fp = 0, ap = 0, prevR = 0;
  const every = Math.max(1, Math.floor(idx.length / 60));
  for (let k = 0; k < idx.length; k++) {
    if (y[idx[k]]) tp++; else fp++;
    const last = k === idx.length - 1 || p[idx[k + 1]] !== p[idx[k]];
    if (!last) continue;
    const rec = P ? tp / P : 0, prec = tp / (tp + fp);
    ap += (rec - prevR) * prec; prevR = rec;
    if (k % every === 0 || k === idx.length - 1) {
      roc.push([N ? fp / N : 0, rec]);
      pr.push([rec, prec]);
    }
  }
  return { roc, pr, prAuc: P ? ap : null };
}

export interface Confusion { tp: number; fp: number; tn: number; fn: number }

export interface Metrics {
  n: number; pos: number; neg: number; base: number;
  accuracy: number; precision: number | null; recall: number | null; f1: number | null;
  auc: number | null; pr_auc: number | null; brier: number; brier_base: number; logloss: number;
  confusion: Confusion;
  /** success rate of the K lines the model selected (p >= threshold) and its lift over the base rate */
  selected: number; selected_rate: number | null; lift: number | null;
}

export function metrics(p: ArrayLike<number>, y: ArrayLike<number>, thr: number, base?: number): Metrics {
  const n = p.length;
  const c: Confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  let pos = 0;
  for (let i = 0; i < n; i++) {
    pos += y[i];
    const hit = p[i] >= thr;
    if (hit && y[i]) c.tp++; else if (hit) c.fp++; else if (y[i]) c.fn++; else c.tn++;
  }
  const rate = n ? pos / n : 0, b = base ?? rate;
  const precision = c.tp + c.fp ? c.tp / (c.tp + c.fp) : null, recall = pos ? c.tp / pos : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  let bb = 0;
  for (let i = 0; i < n; i++) bb += (b - y[i]) ** 2;
  return {
    n, pos, neg: n - pos, base: rate,
    accuracy: n ? (c.tp + c.tn) / n : 0, precision, recall, f1,
    auc: rocAuc(p, y), pr_auc: curves(p, y).prAuc, brier: brier(p, y), brier_base: n ? bb / n : 0, logloss: logLoss(p, y),
    confusion: c, selected: c.tp + c.fp, selected_rate: precision, lift: precision === null ? null : precision - rate,
  };
}

/**
 * "High probability" threshold: the value that puts the top `share` of the (out-of-fold) predictions at or above
 * it - a precision-oriented cut that adapts to the class balance (a 50% cut or a best-F1 cut tends to select
 * nearly every K line when the target is common).
 */
export function topShareThreshold(p: ArrayLike<number>, share: number): number {
  if (!p.length) return 0.5;
  const s = Array.from(p).sort((a, b) => b - a);
  return s[Math.max(0, Math.min(s.length - 1, Math.ceil(share * s.length) - 1))];
}

export interface CalBin { lo: number; hi: number; n: number; avg_p: number; rate: number }

export function calibrationBins(p: ArrayLike<number>, y: ArrayLike<number>, bins = 10): CalBin[] {
  const acc = Array.from({ length: bins }, (_, k) => ({ lo: k / bins, hi: (k + 1) / bins, n: 0, sp: 0, sy: 0 }));
  for (let i = 0; i < p.length; i++) {
    const b = acc[Math.min(bins - 1, Math.floor(p[i] * bins))];
    b.n++; b.sp += p[i]; b.sy += y[i];
  }
  return acc.filter((b) => b.n > 0).map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, avg_p: b.sp / b.n, rate: b.sy / b.n }));
}

// ---------------------------------------------------------------------------------------------- intervals

/** Wilson score interval for k successes out of n (n may be an effective, fractional size). */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n <= 0) return [0, 1];
  const p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

/**
 * Design effect of overlapping outcome windows: 1 + 2 sum_{k<L} (1 - k/L) rho_k of the 0/1 label series,
 * so n / deff is the effective number of independent observations. At least 1.
 */
export function designEffect(y: ArrayLike<number>, L: number): number {
  const n = y.length;
  if (n < 3 * L) return 1;
  let m = 0;
  for (let i = 0; i < n; i++) m += y[i];
  m /= n;
  let v = 0;
  for (let i = 0; i < n; i++) v += (y[i] - m) ** 2;
  if (v <= 0) return 1;
  let d = 1;
  for (let k = 1; k < L; k++) {
    let c = 0;
    for (let i = k; i < n; i++) c += (y[i] - m) * (y[i - k] - m);
    d += 2 * (1 - k / L) * (c / v);
  }
  return Math.max(1, d);
}

/**
 * 95% moving-block-bootstrap interval of the success rate among the matched rows: the series (in time order) is
 * resampled in blocks of `block` consecutive K lines, so overlapping windows are not treated as independent.
 */
export function blockBootstrap(match: Uint8Array, y: ArrayLike<number>, block: number, reps: number, seed: number): [number, number] | null {
  const n = match.length;
  if (n < block * 2) return null;
  const rand = rng(seed), nb = Math.ceil(n / block), stats: number[] = [];
  const cm = new Float64Array(n + 1), cy = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) { cm[i + 1] = cm[i] + match[i]; cy[i + 1] = cy[i] + (match[i] ? y[i] : 0); }
  for (let r = 0; r < reps; r++) {
    let m = 0, k = 0;
    for (let b = 0; b < nb; b++) {
      const s = Math.floor(rand() * (n - block + 1));
      m += cm[s + block] - cm[s]; k += cy[s + block] - cy[s];
    }
    if (m > 0) stats.push(k / m);
  }
  if (stats.length < reps * 0.5) return null;
  stats.sort((a, b) => a - b);
  return [stats[Math.floor(0.025 * (stats.length - 1))], stats[Math.ceil(0.975 * (stats.length - 1))]];
}

/** Spearman rank correlation (average ranks for ties); NaN pairs skipped. */
export function spearman(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const idx: number[] = [];
  for (let i = 0; i < a.length; i++) if (Number.isFinite(a[i]) && Number.isFinite(b[i])) idx.push(i);
  const rank = (v: ArrayLike<number>) => {
    const o = idx.map((i, k) => [v[i], k] as [number, number]).sort((x, y) => x[0] - y[0]);
    const r = new Float64Array(o.length);
    for (let s = 0; s < o.length;) {
      let e = s;
      while (e + 1 < o.length && o[e + 1][0] === o[s][0]) e++;
      for (let k = s; k <= e; k++) r[o[k][1]] = (s + e) / 2;
      s = e + 1;
    }
    return r;
  };
  const ra = rank(a), rb = rank(b), n = idx.length;
  if (n < 3) return 0;
  const ma = (n - 1) / 2;
  let num = 0, da = 0, db = 0;
  for (let k = 0; k < n; k++) { num += (ra[k] - ma) * (rb[k] - ma); da += (ra[k] - ma) ** 2; db += (rb[k] - ma) ** 2; }
  return da && db ? num / Math.sqrt(da * db) : 0;
}
