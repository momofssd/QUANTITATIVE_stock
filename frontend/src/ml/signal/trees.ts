/**
 * Histogram decision trees for the Analysis: one builder for
 *   - the random forest (g = -y, h = 1, lambda = 0: the split gain is the variance / Gini reduction, leaf = mean y)
 *   - gradient boosting, XGBoost-style (logistic loss: g = p - y, h = p(1 - p); gain with L2 lambda and gamma,
 *     min child hessian, shrinkage, row and column subsampling, early stopping on a validation set; depth-wise trees)
 *   - gradient boosting, LightGBM-style (same loss; leaf-wise best-first trees limited by num_leaves and
 *     min_data_in_leaf). Re-implementations for the browser, not the xgboost / lightgbm libraries.
 * plus exact path-dependent TreeSHAP (Lundberg et al., Algorithm 2) and a split-interaction measure.
 *
 * Inputs are binned once per training set (quantile cut points fitted on the training rows only); bin 0 = missing.
 */

export type Rng = () => number;
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------- binning

export class Binner {
  /** cut points per feature: bin b (1-based) holds cuts[b-2] < v <= cuts[b-1] */
  constructor(readonly cuts: Float64Array[]) {}

  static fit(x: Float64Array[], rows: ArrayLike<number>, maxBins = 32): Binner {
    const nf = x[0].length, cuts: Float64Array[] = [];
    for (let f = 0; f < nf; f++) {
      const v: number[] = [];
      for (let i = 0; i < rows.length; i++) { const z = x[rows[i]][f]; if (Number.isFinite(z)) v.push(z); }
      v.sort((a, b) => a - b);
      const uniq: number[] = [];
      for (const z of v) if (!uniq.length || z !== uniq[uniq.length - 1]) uniq.push(z);
      let c: number[];
      if (uniq.length <= maxBins - 1) {
        c = uniq.slice(0, -1).map((z, i) => (z + uniq[i + 1]) / 2);
      } else {
        c = [];
        for (let q = 1; q < maxBins - 1; q++) {
          const z = v[Math.floor((q / (maxBins - 1)) * (v.length - 1))];
          if (!c.length || z > c[c.length - 1]) c.push(z);
        }
      }
      cuts.push(Float64Array.from(c));
    }
    return new Binner(cuts);
  }

  bins(f: number): number { return this.cuts[f].length + 2; }

  bin(f: number, v: number): number {
    if (!Number.isFinite(v)) return 0;
    const c = this.cuts[f];
    let lo = 0, hi = c.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (v > c[m]) lo = m + 1; else hi = m; }
    return lo + 1;
  }

  /** column-major bins for every row of x */
  transform(x: Float64Array[]): Uint8Array[] {
    const nf = x[0].length, n = x.length, out: Uint8Array[] = [];
    for (let f = 0; f < nf; f++) {
      const col = new Uint8Array(n);
      for (let i = 0; i < n; i++) col[i] = this.bin(f, x[i][f]);
      out.push(col);
    }
    return out;
  }

  /** value threshold of "bin <= s" (s >= 1) */
  threshold(f: number, s: number): number {
    return this.cuts[f][s - 1];
  }
}

// ---------------------------------------------------------------------------------------------- tree

export interface Tree {
  feat: Int16Array;      // -1 = leaf
  split: Uint8Array;     // go left when bin <= split
  left: Int32Array; right: Int32Array;
  value: Float64Array;   // leaf output
  cover: Float64Array;   // hessian sum (rows for the forest) reaching the node
  gain: Float64Array;
  depth: number;
}

export interface GrowOptions {
  maxDepth: number;
  minLeaf: number;          // rows
  minHess: number;          // hessian sum per child
  lambda: number;
  gamma: number;
  mtry: number;             // features tried per node (forest) - per tree for boosting via `features`
  features?: number[];      // allowed features (column subsample)
  noMissingSplit?: boolean; // never split "missing vs present" (rule mining)
  /** leaf-wise growth (LightGBM-style): split the leaf with the largest gain until there are this many leaves */
  numLeaves?: number;
  rand: Rng;
}

/**
 * One histogram tree. Depth-wise (XGBoost / forest) by default; with `numLeaves`, best-first leaf-wise growth
 * (LightGBM): always split the leaf whose best split gains the most, up to numLeaves leaves and maxDepth.
 */
export function growTree(B: Uint8Array[], nb: number[], rowsIn: Int32Array, g: Float64Array, h: Float64Array,
  o: GrowOptions): Tree {
  const feat: number[] = [], split: number[] = [], left: number[] = [], right: number[] = [];
  const value: number[] = [], cover: number[] = [], gain: number[] = [];
  const rows = Int32Array.from(rowsIn);
  const nf = B.length, pool = o.features ?? Array.from({ length: nf }, (_, f) => f);
  const maxB = Math.max(...nb), W = 3 * maxB;          // histogram layout: [gradient | hessian | count] per bin
  // A fixed candidate set for the whole tree (boosting): keep each node's histograms and get the larger child's as
  // parent minus the smaller child's (LightGBM's histogram subtraction). Forests draw candidates per node: no reuse.
  const reuse = o.mtry >= pool.length;
  const tmp = new Float64Array(W);
  let maxDepthSeen = 0;

  interface Pending { id: number; from: number; to: number; depth: number; gain: number; f: number; s: number; hist?: Float64Array[] }

  const splittable = (cnt: number, depth: number) => depth < o.maxDepth && cnt >= 2 * o.minLeaf;
  const fillHist = (a: Float64Array, f: number, from: number, to: number) => {
    a.fill(0);
    const col = B[f];
    for (let i = from; i < to; i++) { const r = rows[i], b = col[r]; a[b] += g[r]; a[maxB + b] += h[r]; a[2 * maxB + b]++; }
  };
  const histOf = (from: number, to: number) => pool.map((f) => { const a = new Float64Array(W); fillHist(a, f, from, to); return a; });

  /** Best split of feature f from its histogram a (updates p). */
  const scan = (p: Pending, f: number, a: Float64Array, G: number, Hs: number, parent: number) => {
    const m = nb[f], cnt = p.to - p.from;
    let gl = 0, hl = 0, cl = 0;
    for (let s = 0; s < m - 1; s++) {
      gl += a[s]; hl += a[maxB + s]; cl += a[2 * maxB + s];
      if (s === 0 && o.noMissingSplit) continue;
      const cr = cnt - cl;
      if (cl < o.minLeaf) continue;
      if (cr < o.minLeaf) break;
      const hr = Hs - hl;
      if (hl < o.minHess || hr < o.minHess) continue;
      const gr = G - gl;
      const gn = 0.5 * ((gl * gl) / (hl + o.lambda) + (gr * gr) / (hr + o.lambda) - parent) - o.gamma;
      if (gn > p.gain) { p.gain = gn; p.f = f; p.s = s; }
    }
  };

  /** Creates a leaf for rows[from, to) and finds its best split (not applied). */
  const makeNode = (from: number, to: number, depth: number, hist?: Float64Array[]): Pending => {
    const id = feat.length;
    let G = 0, Hs = 0;
    for (let i = from; i < to; i++) { G += g[rows[i]]; Hs += h[rows[i]]; }
    feat.push(-1); split.push(0); left.push(-1); right.push(-1);
    value.push(-G / (Hs + o.lambda)); cover.push(Hs); gain.push(0);
    maxDepthSeen = Math.max(maxDepthSeen, depth);
    const p: Pending = { id, from, to, depth, gain: 0, f: -1, s: -1 };
    if (!splittable(to - from, depth)) return p;
    const parent = (G * G) / (Hs + o.lambda);
    if (reuse) {
      p.hist = hist ?? histOf(from, to);
      pool.forEach((f, q) => scan(p, f, p.hist![q], G, Hs, parent));
      return p;
    }
    let cand = pool;
    if (o.mtry < pool.length) {
      const q = pool.slice();
      for (let k = 0; k < o.mtry; k++) {
        const j = k + Math.floor(o.rand() * (q.length - k));
        [q[k], q[j]] = [q[j], q[k]];
      }
      cand = q.slice(0, o.mtry);
    }
    for (const f of cand) { fillHist(tmp, f, from, to); scan(p, f, tmp, G, Hs, parent); }
    return p;
  };

  /** Applies p's split: partitions its rows, creates both children (returned, splits not applied). */
  const apply = (p: Pending): [Pending, Pending] => {
    const col = B[p.f];
    let i = p.from, j = p.to - 1;
    while (i <= j) {
      if (col[rows[i]] <= p.s) i++;
      else { const t = rows[i]; rows[i] = rows[j]; rows[j] = t; j--; }
    }
    feat[p.id] = p.f; split[p.id] = p.s; gain[p.id] = p.gain;
    let lh: Float64Array[] | undefined, rh: Float64Array[] | undefined;
    const lc = i - p.from, rc = p.to - i;
    if (p.hist && (splittable(lc, p.depth + 1) || splittable(rc, p.depth + 1))) {
      const small = lc <= rc ? histOf(p.from, i) : histOf(i, p.to);
      const large = p.hist.map((a, q) => { const out = new Float64Array(W); const sm = small[q]; for (let k = 0; k < W; k++) out[k] = a[k] - sm[k]; return out; });
      [lh, rh] = lc <= rc ? [small, large] : [large, small];
    }
    p.hist = undefined;
    const l = makeNode(p.from, i, p.depth + 1, lh);
    left[p.id] = l.id;
    const r = makeNode(i, p.to, p.depth + 1, rh);
    right[p.id] = r.id;
    return [l, r];
  };

  const root = makeNode(0, rows.length, 0);
  if (o.numLeaves) {
    const open: Pending[] = [root];
    let leaves = 1;
    while (leaves < o.numLeaves) {
      let bi = -1;
      for (let k = 0; k < open.length; k++) if (open[k].f >= 0 && (bi < 0 || open[k].gain > open[bi].gain)) bi = k;
      if (bi < 0) break;
      const [l, r] = apply(open[bi]);
      open.splice(bi, 1, l, r);
      leaves++;
    }
  } else {
    const rec = (p: Pending) => { if (p.f < 0) return; const [l, r] = apply(p); rec(l); rec(r); };
    rec(root);
  }
  return {
    feat: Int16Array.from(feat), split: Uint8Array.from(split), left: Int32Array.from(left),
    right: Int32Array.from(right), value: Float64Array.from(value), cover: Float64Array.from(cover),
    gain: Float64Array.from(gain), depth: maxDepthSeen,
  };
}

export function leafOf(t: Tree, B: Uint8Array[], r: number): number {
  let k = 0;
  while (t.feat[k] >= 0) k = B[t.feat[k]][r] <= t.split[k] ? t.left[k] : t.right[k];
  return k;
}

// ---------------------------------------------------------------------------------------------- ensembles

export interface ForestConfig { trees: number; maxDepth: number; minLeaf: number; mtry: number; seed: number }
export interface BoostConfig {
  maxRounds: number; eta: number; maxDepth: number; lambda: number; gamma: number; minHess: number;
  subsample: number; colsample: number; seed: number;
  /** fixed number of rounds (no early stopping) */
  rounds?: number;
  /** leaf-wise trees with this many leaves (LightGBM-style); depth-wise when absent */
  numLeaves?: number;
  /** minimum rows per leaf (default 1, as XGBoost; LightGBM's min_data_in_leaf ~ 20) */
  minLeaf?: number;
}

/** A fitted tree ensemble: probability = forest mean, or sigmoid(base + eta * sum) for boosting. */
export interface TreeModel {
  kind: "forest" | "boost";
  trees: Tree[];
  base: number;   // boosting: initial margin
  eta: number;
  binner: Binner;
}

export const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function fitForest(B: Uint8Array[], nb: number[], binner: Binner, rows: Int32Array, y: ArrayLike<number>,
  c: ForestConfig): TreeModel {
  const n = B[0].length, g = new Float64Array(n), h = new Float64Array(n).fill(1);
  for (const r of rows) g[r] = -y[r];
  const rand = rng(c.seed), trees: Tree[] = [];
  for (let t = 0; t < c.trees; t++) {
    const boot = new Int32Array(rows.length);
    for (let i = 0; i < rows.length; i++) boot[i] = rows[Math.floor(rand() * rows.length)];
    trees.push(growTree(B, nb, boot, g, h, { maxDepth: c.maxDepth, minLeaf: c.minLeaf, minHess: 0, lambda: 0,
      gamma: 0, mtry: c.mtry, rand }));
  }
  return { kind: "forest", trees, base: 0, eta: 1, binner };
}

/** Boosting; with `val` it stops early and keeps the best round count (`bestRounds`). */
export function fitBoost(B: Uint8Array[], nb: number[], binner: Binner, rows: Int32Array, y: ArrayLike<number>,
  c: BoostConfig, val?: Int32Array): { model: TreeModel; bestRounds: number } {
  const n = B[0].length, nf = B.length, rand = rng(c.seed);
  let pos = 0;
  for (const r of rows) pos += y[r];
  const p0 = Math.min(0.99, Math.max(0.01, pos / rows.length));
  const base = Math.log(p0 / (1 - p0));
  const margin = new Float64Array(n).fill(base);
  const g = new Float64Array(n), h = new Float64Array(n);
  const trees: Tree[] = [];
  const total = c.rounds ?? c.maxRounds;
  let best = Infinity, bestRounds = total, since = 0;
  for (let t = 0; t < total; t++) {
    for (const r of rows) { const p = sigmoid(margin[r]); g[r] = p - y[r]; h[r] = Math.max(p * (1 - p), 1e-6); }
    const sub: number[] = [];
    for (const r of rows) if (rand() < c.subsample) sub.push(r);
    const feats: number[] = [];
    for (let f = 0; f < nf; f++) if (rand() < c.colsample) feats.push(f);
    if (!feats.length) feats.push(Math.floor(rand() * nf));
    const tree = growTree(B, nb, Int32Array.from(sub), g, h, { maxDepth: c.maxDepth, minLeaf: c.minLeaf ?? 1,
      minHess: c.minHess, lambda: c.lambda, gamma: c.gamma, mtry: feats.length, features: feats, numLeaves: c.numLeaves,
      rand });
    trees.push(tree);
    const upd = (r: number) => { margin[r] += c.eta * tree.value[leafOf(tree, B, r)]; };
    rows.forEach(upd);
    if (val) {
      val.forEach(upd);
      let ll = 0;
      for (const r of val) { const p = Math.min(1 - 1e-12, Math.max(1e-12, sigmoid(margin[r]))); ll -= y[r] ? Math.log(p) : Math.log(1 - p); }
      ll /= val.length;
      if (ll < best - 1e-6) { best = ll; bestRounds = t + 1; since = 0; }
      else if (++since >= 40) break;
    }
  }
  const model: TreeModel = { kind: "boost", trees: val ? trees.slice(0, bestRounds) : trees, base, eta: c.eta, binner };
  return { model, bestRounds: val ? bestRounds : total };
}

export function predictTree(m: TreeModel, B: Uint8Array[], r: number): number {
  if (m.kind === "forest") {
    let s = 0;
    for (const t of m.trees) s += t.value[leafOf(t, B, r)];
    return Math.min(1, Math.max(0, s / m.trees.length));
  }
  let z = m.base;
  for (const t of m.trees) z += m.eta * t.value[leafOf(t, B, r)];
  return sigmoid(z);
}

// ---------------------------------------------------------------------------------------------- TreeSHAP

interface PathEl { d: number; z: number; o: number; w: number }

function extend(m: PathEl[], pz: number, po: number, pi: number): PathEl[] {
  const l = m.length;
  const out = m.map((e) => ({ ...e }));
  out.push({ d: pi, z: pz, o: po, w: l === 0 ? 1 : 0 });
  for (let i = l - 1; i >= 0; i--) {
    out[i + 1].w += (po * out[i].w * (i + 1)) / (l + 1);
    out[i].w = (pz * out[i].w * (l - i)) / (l + 1);
  }
  return out;
}

function unwind(m: PathEl[], i: number): PathEl[] {
  const l = m.length - 1;
  const out = m.map((e) => ({ ...e }));
  let nxt = out[l].w;
  const { o, z } = m[i];
  for (let j = l - 1; j >= 0; j--) {
    if (o !== 0) {
      const t = out[j].w;
      out[j].w = (nxt * (l + 1)) / ((j + 1) * o);
      nxt = t - (out[j].w * z * (l - j)) / (l + 1);
    } else {
      out[j].w = (out[j].w * (l + 1)) / (z * (l - j));
    }
  }
  for (let j = i; j < l; j++) { out[j].d = out[j + 1].d; out[j].z = out[j + 1].z; out[j].o = out[j + 1].o; }
  out.pop();
  return out;
}

/** Adds one tree's SHAP values (in the tree's output units) for row r to phi. */
function treeShap(t: Tree, B: Uint8Array[], r: number, phi: Float64Array, scale: number): void {
  const rec = (j: number, m: PathEl[], pz: number, po: number, pi: number) => {
    m = extend(m, pz, po, pi);
    if (t.feat[j] < 0) {
      for (let i = 1; i < m.length; i++) {
        const u = unwind(m, i);
        let w = 0;
        for (const e of u) w += e.w;
        phi[m[i].d] += scale * w * (m[i].o - m[i].z) * t.value[j];
      }
      return;
    }
    const f = t.feat[j];
    const goLeft = B[f][r] <= t.split[j];
    const hot = goLeft ? t.left[j] : t.right[j], cold = goLeft ? t.right[j] : t.left[j];
    let iz = 1, io = 1;
    const k = m.findIndex((e, q) => q > 0 && e.d === f);
    if (k > 0) { iz = m[k].z; io = m[k].o; m = unwind(m, k); }
    const cj = t.cover[j] || 1;
    rec(hot, m, (iz * t.cover[hot]) / cj, io, f);
    rec(cold, m, (iz * t.cover[cold]) / cj, 0, f);
  };
  rec(0, [], 1, 1, -1);
}

/** Expected output of a tree over its training cover. */
function treeMean(t: Tree): number {
  let s = 0;
  for (let k = 0; k < t.feat.length; k++) if (t.feat[k] < 0) s += t.value[k] * t.cover[k];
  return s / (t.cover[0] || 1);
}

/**
 * SHAP values of row r: forest -> probability units; boosting -> log-odds units. Returns [phi, expected value];
 * expected + sum(phi) = the model's raw output (probability or margin).
 */
export function shapRow(m: TreeModel, B: Uint8Array[], r: number, nf: number): [Float64Array, number] {
  const phi = new Float64Array(nf);
  let e = m.kind === "boost" ? m.base : 0;
  const scale = m.kind === "forest" ? 1 / m.trees.length : m.eta;
  for (const t of m.trees) {
    treeShap(t, B, r, phi, scale);
    e += scale * treeMean(t);
  }
  return [phi, e];
}

/** Gain of splits on feature b taken directly under a split on feature a (both orders summed), per pair. */
export function splitInteractions(m: TreeModel, nf: number): Float64Array {
  const out = new Float64Array(nf * nf);
  for (const t of m.trees) {
    for (let k = 0; k < t.feat.length; k++) {
      const a = t.feat[k];
      if (a < 0) continue;
      for (const c of [t.left[k], t.right[k]]) {
        const b = t.feat[c];
        if (b < 0 || b === a) continue;
        const [i, j] = a < b ? [a, b] : [b, a];
        out[i * nf + j] += t.gain[c];
      }
    }
  }
  return out;
}
