/**
 * A small random-forest classifier (CART trees, Gini impurity, bootstrap rows, a random subset of features per split).
 * Leaves keep their class shares, so a prediction is a full probability distribution. Seeded: the same data gives
 * the same forest.
 */

export interface ForestOptions {
  trees: number;
  maxDepth: number;
  minLeaf: number;
  featuresPerSplit: number;
  seed: number;
}

export const DEFAULT_FOREST: ForestOptions = { trees: 150, maxDepth: 8, minLeaf: 25, featuresPerSplit: 3, seed: 7 };

type Node = { leaf: Float64Array } | { f: number; t: number; l: Node; r: Node };

/** mulberry32: small, fast, seedable. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function leafOf(idx: Int32Array, y: Int8Array, k: number): Float64Array {
  const p = new Float64Array(k);
  for (const i of idx) p[y[i]] += 1;
  for (let c = 0; c < k; c++) p[c] /= idx.length;
  return p;
}

function grow(X: Float64Array[], y: Int8Array, k: number, idx: Int32Array, depth: number, o: ForestOptions,
  rand: () => number): Node {
  const m = idx.length;
  if (depth >= o.maxDepth || m < 2 * o.minLeaf) return { leaf: leafOf(idx, y, k) };
  const total = new Float64Array(k);
  for (const i of idx) total[y[i]] += 1;
  let totSq = 0;
  for (let c = 0; c < k; c++) totSq += total[c] * total[c];
  if (totSq === m * m) return { leaf: leafOf(idx, y, k) };           // pure node
  const parentGini = 1 - totSq / (m * m);

  const nf = X[0].length;
  const feats = Array.from({ length: nf }, (_, j) => j);
  for (let j = nf - 1; j > 0; j--) {                                  // shuffle, take the first few
    const s = Math.floor(rand() * (j + 1));
    [feats[j], feats[s]] = [feats[s], feats[j]];
  }
  let best = { gain: 1e-12, f: -1, t: 0 };
  const order = Array.from(idx);
  const left = new Float64Array(k);
  for (const f of feats.slice(0, o.featuresPerSplit)) {
    order.sort((a, b) => X[a][f] - X[b][f]);
    left.fill(0);
    let lSq = 0, rSq = totSq;
    for (let p = 0; p < m - 1; p++) {
      const c = y[order[p]];
      lSq += 2 * left[c] + 1;
      rSq -= 2 * (total[c] - left[c]) - 1;
      left[c] += 1;
      const nl = p + 1, nr = m - nl;
      if (nl < o.minLeaf || nr < o.minLeaf) continue;
      const v0 = X[order[p]][f], v1 = X[order[p + 1]][f];
      if (v0 === v1) continue;
      const gini = (nl / m) * (1 - lSq / (nl * nl)) + (nr / m) * (1 - rSq / (nr * nr));
      const gain = parentGini - gini;
      if (gain > best.gain) best = { gain, f, t: (v0 + v1) / 2 };
    }
  }
  if (best.f < 0) return { leaf: leafOf(idx, y, k) };
  const li: number[] = [], ri: number[] = [];
  for (const i of idx) (X[i][best.f] <= best.t ? li : ri).push(i);
  return {
    f: best.f, t: best.t,
    l: grow(X, y, k, Int32Array.from(li), depth + 1, o, rand),
    r: grow(X, y, k, Int32Array.from(ri), depth + 1, o, rand),
  };
}

export class Forest {
  private trees: Node[] = [];
  constructor(public readonly classes: number) {}

  static fit(X: Float64Array[], y: Int8Array, classes: number, o: ForestOptions = DEFAULT_FOREST): Forest {
    const forest = new Forest(classes);
    const rand = rng(o.seed);
    const n = X.length;
    for (let t = 0; t < o.trees; t++) {
      const boot = new Int32Array(n);
      for (let i = 0; i < n; i++) boot[i] = Math.floor(rand() * n);
      forest.trees.push(grow(X, y, classes, boot, 0, o, rand));
    }
    return forest;
  }

  predict(row: Float64Array): Float64Array {
    const p = new Float64Array(this.classes);
    for (const tree of this.trees) {
      let node = tree;
      while (!("leaf" in node)) node = row[node.f] <= node.t ? node.l : node.r;
      for (let c = 0; c < this.classes; c++) p[c] += node.leaf[c];
    }
    for (let c = 0; c < this.classes; c++) p[c] /= this.trees.length;
    return p;
  }
}
