/**
 * In-fold preprocessing and feature selection (fitted on one training set only, never on its validation / test rows):
 *   1. missing-value filter      more than 30% missing on the training rows -> dropped
 *   2. low-variance filter       one value on >= 98% of the training rows -> dropped
 *   3. mutual information        I(x; y) with x in up to 10 quantile bins (+ a missing bin), Miller-Madow corrected
 *   4. redundancy                greedy by mutual information: an input whose |rank correlation| with an already kept
 *                                one exceeds MAX_CORRELATION is dropped (the two carry the same information)
 *   5. cap                       at most MAX_FEATURES inputs are kept
 * Steps 1, 2, the bins and the ranks do not depend on the target, so SelectionBase computes them once per training
 * set and `select(y)` only scores and prunes. Scaling (standardisation for the logistic model, quantile binning for
 * the trees) happens later, also on the training rows only.
 */
import { ML_CONFIG } from "./config";

export interface Selection {
  /** kept inputs, most informative first */
  feats: number[];
  /** mutual information (nats) per input over the training rows; NaN = filtered out before scoring */
  mi: Float64Array;
  dropped: { missing: number; low_variance: number; redundant: number; capped: number };
}

const MAX_MISSING = 0.3, MAX_MODE_SHARE = 0.98, MI_BINS = 10;

/** Average ranks (ties share their mean rank); missing values get the mean rank. */
export function ranks(v: Float64Array): Float64Array {
  const idx: number[] = [];
  for (let i = 0; i < v.length; i++) if (Number.isFinite(v[i])) idx.push(i);
  idx.sort((a, b) => v[a] - v[b]);
  const r = new Float64Array(v.length).fill((idx.length - 1) / 2);
  for (let s = 0; s < idx.length;) {
    let e = s;
    while (e + 1 < idx.length && v[idx[e + 1]] === v[idx[s]]) e++;
    for (let k = s; k <= e; k++) r[idx[k]] = (s + e) / 2;
    s = e + 1;
  }
  return r;
}

/** Pearson correlation of two equally long vectors (on ranks = Spearman). */
export function corr(a: Float64Array, b: Float64Array): number {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** Quantile bin (0 = missing) of every training row, for the mutual information. */
function binColumn(col: Float64Array): { bins: Uint8Array; nb: number } {
  const v = Array.from(col).filter(Number.isFinite).sort((a, b) => a - b);
  const uniq: number[] = [];
  for (const z of v) if (!uniq.length || z !== uniq[uniq.length - 1]) uniq.push(z);
  let cuts: number[];
  if (uniq.length <= MI_BINS) cuts = uniq.slice(0, -1).map((z, i) => (z + uniq[i + 1]) / 2);
  else {
    cuts = [];
    for (let q = 1; q < MI_BINS; q++) {
      const z = v[Math.floor((q / MI_BINS) * (v.length - 1))];
      if (!cuts.length || z > cuts[cuts.length - 1]) cuts.push(z);
    }
  }
  const bins = new Uint8Array(col.length);
  for (let i = 0; i < col.length; i++) {
    const z = col[i];
    if (!Number.isFinite(z)) continue;
    let lo = 0, hi = cuts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (z > cuts[m]) lo = m + 1; else hi = m; }
    bins[i] = lo + 1;
  }
  return { bins, nb: cuts.length + 2 };
}

/** Miller-Madow-corrected mutual information between binned values and a 0/1 label, in nats. */
function mutualInfo(bins: Uint8Array, nb: number, y: Uint8Array): number {
  const n = bins.length, cnt = new Float64Array(nb * 2);
  for (let i = 0; i < n; i++) cnt[bins[i] * 2 + y[i]]++;
  let py1 = 0;
  for (let b = 0; b < nb; b++) py1 += cnt[b * 2 + 1];
  py1 /= n;
  const py = [1 - py1, py1];
  let mi = 0, used = 0;
  for (let b = 0; b < nb; b++) {
    const nbv = cnt[b * 2] + cnt[b * 2 + 1];
    if (!nbv) continue;
    used++;
    for (let c = 0; c < 2; c++) {
      const pj = cnt[b * 2 + c] / n;
      if (pj > 0 && py[c] > 0) mi += pj * Math.log(pj / ((nbv / n) * py[c]));
    }
  }
  return mi - (used - 1) / (2 * n);
}

/** The target-independent part of the selection for one training set. */
export class SelectionBase {
  private readonly cols: (Float64Array | null)[];
  private readonly binned: ({ bins: Uint8Array; nb: number } | null)[];
  private readonly rk = new Map<number, Float64Array>();
  private readonly base = { missing: 0, low_variance: 0 };

  constructor(x: Float64Array[], readonly rows: number[]) {
    const nf = x[0].length, n = rows.length;
    this.cols = new Array(nf).fill(null);
    this.binned = new Array(nf).fill(null);
    for (let f = 0; f < nf; f++) {
      const col = Float64Array.from(rows, (r) => x[r][f]);
      let miss = 0;
      const freq = new Map<number, number>();
      for (const v of col) { if (!Number.isFinite(v)) miss++; else freq.set(v, (freq.get(v) ?? 0) + 1); }
      if (miss > MAX_MISSING * n) { this.base.missing++; continue; }
      let top = 0;
      for (const c of freq.values()) top = Math.max(top, c);
      if (freq.size < 2 || top >= MAX_MODE_SHARE * (n - miss)) { this.base.low_variance++; continue; }
      this.cols[f] = col;
      this.binned[f] = binColumn(col);
    }
  }

  private rankOf(f: number): Float64Array {
    let r = this.rk.get(f);
    if (!r) { r = ranks(this.cols[f]!); this.rk.set(f, r); }
    return r;
  }

  select(y: ArrayLike<number>, max: number = ML_CONFIG.MAX_FEATURES, maxCorr: number = ML_CONFIG.MAX_CORRELATION): Selection {
    const nf = this.cols.length;
    const yy = Uint8Array.from(this.rows, (r) => (y[r] ? 1 : 0));
    const mi = new Float64Array(nf).fill(NaN);
    for (let f = 0; f < nf; f++) { const b = this.binned[f]; if (b) mi[f] = mutualInfo(b.bins, b.nb, yy); }
    const order = Array.from({ length: nf }, (_, f) => f).filter((f) => this.cols[f]).sort((a, b) => mi[b] - mi[a]);
    const dropped = { ...this.base, redundant: 0, capped: 0 };
    const feats: number[] = [];
    for (const f of order) {
      if (feats.length >= max) { dropped.capped++; continue; }
      const rf = this.rankOf(f);
      if (feats.some((k) => Math.abs(corr(rf, this.rankOf(k))) > maxCorr)) { dropped.redundant++; continue; }
      feats.push(f);
    }
    return { feats, mi, dropped };
  }
}

export function selectFeatures(x: Float64Array[], y: ArrayLike<number>, rows: number[]): Selection {
  return new SelectionBase(x, rows).select(y);
}
