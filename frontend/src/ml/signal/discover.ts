/**
 * Analysis - pattern discovery on the discovery period (train + validation), then checked unchanged on the
 * out-of-sample test period:
 *   profiles   success rate per quantile bin of each input (dependence) with confidence intervals
 *   ranges     the contiguous range of bins with the best confidence-adjusted success rate (Wilson lower bound
 *              on the effective sample size) - one per input and target
 *   setups     combinations of <= 3 conditions taken from shallow bagged decision trees grown on the most important
 *              inputs only (fewer candidates = fewer multiple comparisons), pruned, de-duplicated
 *   checks     period consistency, redundant inputs, split interactions
 * Overlapping 10-K windows: Wilson intervals use n / design effect; reported intervals are moving-block bootstrap.
 */
import { NF, SIGNAL_FEATURES, TARGETS, type SignalTable } from "./features";
import { corr, ranks } from "./select";
import { blockBootstrap, rocAuc, spearman, wilson } from "./stats";
import { Binner, growTree, rng, type Tree } from "./trees";

export interface Cond { f: number; lo: number; hi: number }   // lo < v <= hi (open ends = +/-Infinity)

export function matchConds(conds: Cond[], row: ArrayLike<number>): boolean {
  for (const c of conds) { const v = row[c.f]; if (!(Number.isFinite(v) && v > c.lo && v <= c.hi)) return false; }
  return true;
}

export function condText(c: Cond): string {
  const s = SIGNAL_FEATURES[c.f];
  if (s.binary) return `${s.label}: ${c.lo >= 0.5 ? "yes" : "no"}`;
  if (c.lo === -Infinity) return `${s.label} ≤ ${s.fmt(c.hi)}`;
  if (c.hi === Infinity) return `${s.label} > ${s.fmt(c.lo)}`;
  return `${s.label} ${s.fmt(c.lo)} to ${s.fmt(c.hi)}`;
}

export const BLOCK = 20;          // bootstrap block length (K lines)
const REPS = 300;

export interface Stat { n: number; k: number; rate: number | null; ci: [number, number] | null }

export interface ProfileBin {
  lo: number; hi: number; dev: Stat; test: Stat;
  /** mean SHAP of the test K lines in this bin (model output units), null if none */
  shap: number | null;
}
export type Shape = "rising" | "falling" | "peaked" | "U-shaped" | "mixed" | "flat";

export interface RangeFinding {
  f: number; cond: Cond; dev: Stat; test: Stat; base_dev: number; base_test: number;
  lift: number; lift_test: number | null; reliable: boolean; flags: string[];
}

export interface Setup {
  id: string; conds: Cond[]; text: string[];
  dev: Stat; test: Stat; base_dev: number; base_test: number; lift: number; lift_test: number | null;
  status: "confirmed" | "not confirmed" | "too few out-of-sample";
  /** all history (discovery + test): P(target) per target, mean K lines to reach it (hits only) */
  all_n: number; p: number[]; bars: (number | null)[];
  mfe: number; mae: number;
  /** worst low before reaching this target (ATR below the close), average over all matched K lines */
  mae_before: number;
  /** discovery-period thirds where the rate beat that third's base rate / thirds with >= 10 cases */
  stable: [number, number];
  current: boolean;
  /** chart rows (SignalResult.chart indices) where every condition holds; filled in by the engine */
  match: number[];
}

export interface Interaction { a: number; b: number; share: number; cells: { a: boolean; b: boolean; n: number; rate: number | null }[]; cut_a: number; cut_b: number }

interface Ctx {
  t: SignalTable;
  dev: number[]; test: number[];
  deff: number;
  minN: number;
}

function stat(rows: number[], y: Int8Array, match: (r: number) => boolean, seed: number): Stat {
  const m = new Uint8Array(rows.length), yy = new Uint8Array(rows.length);
  let n = 0, k = 0;
  rows.forEach((r, i) => { yy[i] = y[r]; if (match(r)) { m[i] = 1; n++; k += y[r]; } });
  return { n, k, rate: n ? k / n : null, ci: n >= 10 ? blockBootstrap(m, yy, BLOCK, REPS, seed) : null };
}

/** Quantile cut points (deciles, de-duplicated) of feature f over rows; few distinct values -> one bin each. */
export function cutsFor(x: Float64Array[], rows: number[], f: number): number[] {
  const v = rows.map((r) => x[r][f]).filter(Number.isFinite).sort((a, b) => a - b);
  const uniq = [...new Set(v)];
  if (uniq.length <= 10) return uniq.slice(0, -1).map((z, i) => (z + uniq[i + 1]) / 2);
  const c: number[] = [];
  for (let q = 1; q < 10; q++) {
    const z = v[Math.floor((q / 10) * (v.length - 1))];
    if (!c.length || z > c[c.length - 1]) c.push(z);
  }
  if (c.length && c[c.length - 1] >= v[v.length - 1]) c.pop();
  return c;
}

const edges = (cuts: number[]) => [-Infinity, ...cuts, Infinity];

export function profile(ctx: Ctx, f: number, k: number, cuts: number[], shapRows: number[], shap: Float64Array[] | null): ProfileBin[] {
  const { t } = ctx, y = t.out.y[k], e = edges(cuts);
  const bins: ProfileBin[] = [];
  for (let b = 0; b + 1 < e.length; b++) {
    const cond: Cond = { f, lo: e[b], hi: e[b + 1] };
    const inBin = (r: number) => matchConds([cond], t.x[r]);
    const cnt = (rows: number[]): Stat => {
      let n = 0, kk = 0;
      for (const r of rows) if (inBin(r)) { n++; kk += y[r]; }
      return { n, k: kk, rate: n ? kk / n : null, ci: n ? wilson(kk / ctx.deff, n / ctx.deff) : null };
    };
    let s = 0, c = 0;
    if (shap) shapRows.forEach((r, i) => { if (inBin(r)) { s += shap[i][f]; c++; } });
    bins.push({ lo: e[b], hi: e[b + 1], dev: cnt(ctx.dev), test: cnt(ctx.test), shap: c ? s / c : null });
  }
  return bins;
}

export function shapeOf(bins: ProfileBin[], base: number): Shape {
  const ok = bins.filter((b) => b.dev.n >= 20 && b.dev.rate !== null);
  if (ok.length < 2) return "flat";
  if (ok.every((b) => b.dev.ci && b.dev.ci[0] <= base && b.dev.ci[1] >= base)) return "flat";
  const rates = ok.map((b) => b.dev.rate!);
  const rho = spearman(rates.map((_, i) => i), rates);
  if (rho >= 0.7) return "rising";
  if (rho <= -0.7) return "falling";
  const mx = rates.indexOf(Math.max(...rates)), mn = rates.indexOf(Math.min(...rates));
  const last = rates.length - 1;
  if (mx > 0 && mx < last && rates[0] < rates[mx] && rates[last] < rates[mx]) return "peaked";
  if (mn > 0 && mn < last && rates[0] > rates[mn] && rates[last] > rates[mn]) return "U-shaped";
  return "mixed";
}

const baseOf = (rows: number[], y: Int8Array) => rows.reduce((s, r) => s + y[r], 0) / Math.max(1, rows.length);

/** Best contiguous bin range by the Wilson lower bound on n / deff (discovery period only). */
export function bestRange(ctx: Ctx, f: number, k: number, cuts: number[], seed: number): RangeFinding | null {
  const { t } = ctx, y = t.out.y[k], e = edges(cuts), nb = e.length - 1;
  if (nb < 2) return null;
  const cn = new Array<number>(nb).fill(0), ck = new Array<number>(nb).fill(0);
  for (const r of ctx.dev) {
    const v = t.x[r][f];
    if (!Number.isFinite(v)) continue;
    let b = 0;
    while (b < nb - 1 && v > e[b + 1]) b++;
    cn[b]++; ck[b] += y[r];
  }
  let best = -1, bi = -1, bj = -1;
  for (let i = 0; i < nb; i++) {
    let n = 0, kk = 0;
    for (let j = i; j < nb; j++) {
      n += cn[j]; kk += ck[j];
      if (i === 0 && j === nb - 1) continue;
      if (n < ctx.minN) continue;
      const lb = wilson(kk / ctx.deff, n / ctx.deff)[0];
      if (lb > best) { best = lb; bi = i; bj = j; }
    }
  }
  if (bi < 0) return null;
  const cond: Cond = { f, lo: e[bi], hi: e[bj + 1] };
  const m = (r: number) => matchConds([cond], t.x[r]);
  const dev = stat(ctx.dev, y, m, seed), test = stat(ctx.test, y, m, seed + 1);
  const bd = baseOf(ctx.dev, y), bt = baseOf(ctx.test, y);
  const flags: string[] = [];
  if (dev.n < 2 * ctx.minN) flags.push("few observations");
  if (!dev.ci || dev.ci[0] <= bd) flags.push("interval includes the base rate");
  if (test.n < 20) flags.push("fewer than 20 out-of-sample cases");
  else if ((test.rate ?? 0) <= bt) flags.push("not confirmed out of sample");
  return {
    f, cond, dev, test, base_dev: bd, base_test: bt, lift: (dev.rate ?? 0) - bd,
    lift_test: test.rate === null ? null : test.rate - bt,
    reliable: !!dev.ci && dev.ci[0] > bd && test.n >= 20 && (test.rate ?? 0) > bt, flags,
  };
}

/** Univariate AUC of the input per period (discovery thirds + test), oriented by the discovery period. */
export function consistency(ctx: Ctx, f: number, k: number): { auc: (number | null)[]; verdict: "consistent" | "inconsistent" | "no effect" } {
  const { t } = ctx, y = t.out.y[k];
  const third = Math.floor(ctx.dev.length / 3);
  const periods = [ctx.dev.slice(0, third), ctx.dev.slice(third, 2 * third), ctx.dev.slice(2 * third), ctx.test];
  const aucOf = (rows: number[]) => {
    const ok = rows.filter((r) => Number.isFinite(t.x[r][f]));
    return ok.length >= 30 ? rocAuc(ok.map((r) => t.x[r][f]), ok.map((r) => y[r])) : null;
  };
  const all = aucOf(ctx.dev);
  const auc = periods.map(aucOf);
  if (all === null || Math.abs(all - 0.5) < 0.02) return { auc, verdict: "no effect" };
  const dirUp = all > 0.5;
  const same = auc.every((a) => a === null || (dirUp ? a > 0.5 : a < 0.5));
  return { auc, verdict: same ? "consistent" : "inconsistent" };
}

export function redundancy(x: Float64Array[], rows: number[]): { a: number; b: number; rho: number }[] {
  const rk = Array.from({ length: NF }, (_, f) => ranks(Float64Array.from(rows, (r) => x[r][f])));
  const out: { a: number; b: number; rho: number }[] = [];
  for (let a = 0; a < NF; a++) {
    for (let b = a + 1; b < NF; b++) {
      const rho = corr(rk[a], rk[b]);
      if (Math.abs(rho) >= 0.8) out.push({ a, b, rho });
    }
  }
  return out.sort((p, q) => Math.abs(q.rho) - Math.abs(p.rho));
}

export function interactionCells(ctx: Ctx, k: number, a: number, b: number): Pick<Interaction, "cells" | "cut_a" | "cut_b"> {
  const { t } = ctx, y = t.out.y[k];
  const med = (f: number) => {
    if (SIGNAL_FEATURES[f].binary) return 0.5;
    const v = ctx.dev.map((r) => t.x[r][f]).filter(Number.isFinite).sort((p, q) => p - q);
    return v[Math.floor(v.length / 2)] ?? 0;
  };
  const ca = med(a), cb = med(b);
  const cells = [false, true].flatMap((ha) => [false, true].map((hb) => {
    let n = 0, kk = 0;
    for (const r of ctx.dev) {
      const va = t.x[r][a], vb = t.x[r][b];
      if (!Number.isFinite(va) || !Number.isFinite(vb)) continue;
      if ((va > ca) === ha && (vb > cb) === hb) { n++; kk += y[r]; }
    }
    return { a: ha, b: hb, n, rate: n ? kk / n : null };
  }));
  return { cells, cut_a: ca, cut_b: cb };
}

// ---------------------------------------------------------------------------------------------- setups

function pathsOf(tree: Tree, binner: Binner): Cond[][] {
  const out: Cond[][] = [];
  const walk = (k: number, conds: Cond[]) => {
    if (conds.length) out.push(conds);
    const f = tree.feat[k];
    if (f < 0) return;
    const thr = binner.threshold(f, tree.split[k]);
    walk(tree.left[k], [...conds, { f, lo: -Infinity, hi: thr }]);
    walk(tree.right[k], [...conds, { f, lo: thr, hi: Infinity }]);
  };
  walk(0, []);
  return out;
}

/** One interval per feature, sorted by feature. */
function normalize(conds: Cond[]): Cond[] {
  const m = new Map<number, Cond>();
  for (const c of conds) {
    const o = m.get(c.f);
    m.set(c.f, o ? { f: c.f, lo: Math.max(o.lo, c.lo), hi: Math.min(o.hi, c.hi) } : { ...c });
  }
  return [...m.values()].sort((p, q) => p.f - q.f);
}

const keyOf = (conds: Cond[]) => conds.map((c) => `${c.f}:${c.lo}:${c.hi}`).join("|");

export function discoverSetups(ctx: Ctx, k: number, current: number, seed: number, pool: number[], maxOut = 8): Setup[] {
  const { t } = ctx, y = t.out.y[k];
  const minN = Math.max(30, Math.round(ctx.dev.length * 0.03));
  const binner = Binner.fit(t.x, ctx.dev, 16);
  const B = binner.transform(t.x), nb = binner.cuts.map((_, f) => binner.bins(f));
  const g = new Float64Array(t.n), h = new Float64Array(t.n).fill(1);
  for (const r of ctx.dev) g[r] = -y[r];
  const rand = rng(seed);
  const cands = new Map<string, Cond[]>();
  for (let i = 0; i < 30; i++) {
    const sub = ctx.dev.filter(() => rand() < 0.7);
    const tree = growTree(B, nb, Int32Array.from(sub), g, h, { maxDepth: 3, minLeaf: minN, minHess: 0, lambda: 0,
      gamma: 0, mtry: Math.min(8, pool.length), features: pool, noMissingSplit: true, rand });
    for (const p of pathsOf(tree, binner)) { const c = normalize(p); cands.set(keyOf(c), c); }
  }
  const bd = baseOf(ctx.dev, y), bt = baseOf(ctx.test, y);
  const score = (conds: Cond[]) => {
    let n = 0, kk = 0;
    for (const r of ctx.dev) if (matchConds(conds, t.x[r])) { n++; kk += y[r]; }
    return n >= minN ? wilson(kk / ctx.deff, n / ctx.deff)[0] - bd : -Infinity;
  };
  // prune: drop a condition whenever that does not lower the score
  const pruned = new Map<string, { conds: Cond[]; s: number }>();
  for (const c0 of cands.values()) {
    let conds = c0, s = score(conds);
    if (!(s > 0)) continue;
    for (let changed = true; changed && conds.length > 1;) {
      changed = false;
      for (let i = 0; i < conds.length; i++) {
        const c2 = conds.filter((_, j) => j !== i), s2 = score(c2);
        if (s2 >= s) { conds = c2; s = s2; changed = true; break; }
      }
    }
    pruned.set(keyOf(conds), { conds, s });
  }
  const ranked = [...pruned.values()].sort((p, q) => q.s - p.s);
  const kept: { conds: Cond[]; s: number; m: Uint8Array }[] = [];
  for (const c of ranked) {
    const m = Uint8Array.from(ctx.dev, (r) => (matchConds(c.conds, t.x[r]) ? 1 : 0));
    const dup = kept.some((o) => {
      let inter = 0, uni = 0;
      for (let i = 0; i < m.length; i++) { inter += m[i] & o.m[i]; uni += m[i] | o.m[i]; }
      return uni && inter / uni > 0.6;
    });
    if (!dup) kept.push({ ...c, m });
    if (kept.length >= maxOut) break;
  }

  const third = Math.floor(ctx.dev.length / 3);
  const thirds = [ctx.dev.slice(0, third), ctx.dev.slice(third, 2 * third), ctx.dev.slice(2 * third)];
  const all = [...ctx.dev, ...ctx.test];
  const setups: Setup[] = kept.map((c, i) => {
    const m = (r: number) => matchConds(c.conds, t.x[r]);
    const dev = stat(ctx.dev, y, m, seed + 10 + i), test = stat(ctx.test, y, m, seed + 50 + i);
    const allM = all.filter(m);
    const p = TARGETS.map((_, q) => (allM.length ? allM.reduce((s, r) => s + t.out.y[q][r], 0) / allM.length : 0));
    const bars = TARGETS.map((_, q) => {
      const hits = allM.filter((r) => t.out.y[q][r] === 1);
      return hits.length ? hits.reduce((s, r) => s + t.out.bars[q][r], 0) / hits.length : null;
    });
    let up = 0, of = 0;
    for (const rows of thirds) {
      const mm = rows.filter(m);
      if (mm.length < 10) continue;
      of++;
      if (mm.reduce((s, r) => s + y[r], 0) / mm.length > baseOf(rows, y)) up++;
    }
    const status: Setup["status"] = test.n < 15 ? "too few out-of-sample" : (test.rate ?? 0) > bt ? "confirmed" : "not confirmed";
    return {
      id: `${TARGETS[k]}-${i}`, conds: c.conds, text: c.conds.map(condText),
      dev, test, base_dev: bd, base_test: bt, lift: (dev.rate ?? 0) - bd, lift_test: test.rate === null ? null : test.rate - bt,
      status, all_n: allM.length, p, bars,
      mfe: allM.length ? allM.reduce((s, r) => s + t.out.mfe[r], 0) / allM.length : 0,
      mae: allM.length ? allM.reduce((s, r) => s + t.out.mae[r], 0) / allM.length : 0,
      mae_before: allM.length ? allM.reduce((s, r) => s + t.out.maeBefore[k][r], 0) / allM.length : 0,
      stable: [up, of], current: current >= 0 && matchConds(c.conds, t.x[current]), match: [],
    };
  });
  const order = { confirmed: 0, "too few out-of-sample": 1, "not confirmed": 2 };
  const sc = new Map(kept.map((c, i) => [setups[i].id, c.s]));
  return setups.sort((p, q) => order[p.status] - order[q.status] || (sc.get(q.id)! - sc.get(p.id)!));
}

export type { Ctx as DiscoveryContext };
