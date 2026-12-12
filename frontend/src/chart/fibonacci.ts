/**
 * Fibonacci drawing on the chart (a drawing only: it plays no part in the strategy's decisions).
 *
 * Swings (the area measured): a ZigZag on the chart's K lines - a swing high is confirmed once the low falls
 * swing x ATR (14) below the highest high since the last swing low, and a swing low once the high rises swing x ATR
 * above the lowest low since the last swing high. As of the latest K line:
 *   retracement  the latest up-leg: the last confirmed swing low L and the highest high H after it.
 *                Levels H - r x (H - L), r = 38.2 / 50 / 61.8 / 78.6 %
 *   extension    the latest completed down-leg: the last confirmed swing high A followed by a confirmed swing low B.
 *                Levels A - e x (A - B), e = 127.2 / 161.8 / 200 % (below B)
 */
import type { ChartMarker, ChartSegment } from "./ChartEngine";

export type FibMode = "off" | "retrace" | "extend" | "both";
export type FibSwing = 2 | 3 | 5;
export const FIB_MODES: FibMode[] = ["off", "retrace", "extend", "both"];
export const FIB_SWINGS: FibSwing[] = [2, 3, 5];
export const FIB_RETRACE = [0.382, 0.5, 0.618, 0.786];
export const FIB_EXTEND = [1.272, 1.618, 2];

export interface FibBars { high: number[]; low: number[]; close: number[] }

export interface FibLeg {
  kind: "retrace" | "extend";
  /** the swing's K lines: retracement low -> high, extension high -> low */
  from: number; to: number;
  fromPrice: number; toPrice: number;
  levels: { ratio: number; level: number }[];
}

/** Wilder's ATR (14); a K line without valid prices keeps the previous value. */
function atr14(b: FibBars): number[] {
  const n = b.close.length, out = new Array<number>(n).fill(NaN), len = 14;
  let prev = NaN, sum = 0, cnt = 0, a = NaN;
  for (let i = 0; i < n; i++) {
    const h = b.high[i], l = b.low[i], c = b.close[i];
    if (!(h >= l) || !Number.isFinite(c)) { out[i] = a; continue; }
    const tr = Number.isFinite(prev) ? Math.max(h - l, Math.abs(h - prev), Math.abs(l - prev)) : h - l;
    prev = c;
    if (cnt < len) { sum += tr; cnt++; if (cnt === len) a = sum / len; }
    else a = (a * (len - 1) + tr) / len;
    out[i] = a;
  }
  return out;
}

/** The latest retracement and extension swings of the chart for swing size `swing` ATR. */
export function fibSwings(b: FibBars, swing: number): { retrace: FibLeg | null; extend: FibLeg | null } {
  const n = b.close.length, atr = atr14(b);
  // dir 1: last confirmed swing is a low (tracking the high since); -1: a high (tracking the low); 0: none yet
  let dir = 0, hiI = -1, loI = -1, lastLo = -1, lastHi = -1, extHi = -1, extLo = -1;
  for (let i = 0; i < n; i++) {
    const a = atr[i];
    if (!(a > 0) || !(b.high[i] >= b.low[i])) continue;
    if (hiI < 0 || b.high[i] > b.high[hiI]) { if (dir !== -1) hiI = i; }
    if (loI < 0 || b.low[i] < b.low[loI]) { if (dir !== 1) loI = i; }
    if (dir >= 0 && hiI >= 0 && b.high[hiI] - b.low[i] >= swing * a) {
      lastHi = hiI; dir = -1; loI = i;                                   // swing high confirmed: a down-leg starts
    } else if (dir <= 0 && loI >= 0 && b.high[i] - b.low[loI] >= swing * a) {
      if (lastHi >= 0 && lastHi < loI) { extHi = lastHi; extLo = loI; }   // the down-leg before it is complete
      lastLo = loI; dir = 1; hiI = i;                                    // swing low confirmed: an up-leg starts
    }
  }
  // the up-leg: in progress (low -> highest high since), or the last completed one while a down-leg runs
  const rLo = dir === 1 ? lastLo : dir === -1 && lastLo >= 0 && lastLo < lastHi ? lastLo : -1;
  const rHi = dir === 1 ? hiI : rLo >= 0 ? lastHi : -1;
  let retrace: FibLeg | null = null, extend: FibLeg | null = null;
  if (rLo >= 0 && rHi > rLo) {
    const lo = b.low[rLo], hi = b.high[rHi];
    if (hi > lo) retrace = { kind: "retrace", from: rLo, to: rHi, fromPrice: lo, toPrice: hi, levels: FIB_RETRACE.map((r) => ({ ratio: r, level: hi - r * (hi - lo) })) };
  }
  if (extHi >= 0 && extLo > extHi) {
    const hi = b.high[extHi], lo = b.low[extLo];
    if (hi > lo) extend = { kind: "extend", from: extHi, to: extLo, fromPrice: hi, toPrice: lo, levels: FIB_EXTEND.map((e) => ({ ratio: e, level: hi - e * (hi - lo) })) };
  }
  return { retrace, extend };
}

export const fibPct = (r: number) => `${+(r * 100).toFixed(1)}%`;

const FIB_COLORS = { retrace: "#7b1fa2", extend: "#e65100" } as const;

/** What the chart draws for the Fibonacci setting: each swing as a solid line from its start to its end, its
 *  0% / 100% ends (dashed) and levels drawn from the swing's start to the latest K line with their names on the price
 *  axis, and the swing points labelled. A line or point both swings share is drawn once, with both names. */
export function fibDrawing(b: FibBars & { time: number[] }, mode: FibMode, swing: FibSwing): { segments: ChartSegment[]; markers: ChartMarker[] } {
  const segments: ChartSegment[] = [], markers: ChartMarker[] = [], t = b.time, last = t.length - 1;
  if (mode === "off" || last < 1) return { segments, markers };
  const s = fibSwings(b, swing);
  const legs = [mode !== "extend" ? s.retrace : null, mode !== "retrace" ? s.extend : null].filter((x): x is FibLeg => !!x);
  const anchor = (t1: number, pr: number, color: string, title: string) => {
    const same = segments.find((g) => g.dashed && Math.abs(g.p1 - pr) < 1e-9 * Math.max(1, Math.abs(pr)));
    if (same) same.title = `${same.title} · ${title}`;
    else segments.push({ t1, p1: pr, t2: t[last], p2: pr, color, dashed: true, title });
  };
  const swingMark = (time: number, position: ChartMarker["position"], color: string, w: string, end: string) => {
    const m = markers.find((x) => x.time === time && x.position === position);
    if (m) m.text = `${m.text!.split(" ")[0]} + ${w} swing ${end}`;
    else markers.push({ time, position, shape: "circle", color, text: `${w} swing ${end}` });
  };
  for (const g of legs) {
    const col = FIB_COLORS[g.kind], up = g.kind === "retrace", w = up ? "Fib" : "Ext";
    segments.push({ t1: t[g.from], p1: g.fromPrice, t2: t[g.to], p2: g.toPrice, color: col, width: 2 });   // the swing
    // its ends: retracement low = 100%, high = 0%; extension high = 0%, low = 100%
    anchor(t[g.from], g.fromPrice, col, up ? `${w} 100%` : `${w} 0%`);
    anchor(t[g.from], g.toPrice, col, up ? `${w} 0%` : `${w} 100%`);
    swingMark(t[g.from], up ? "belowBar" : "aboveBar", col, w, up ? "low" : "high");
    swingMark(t[g.to], up ? "aboveBar" : "belowBar", col, w, up ? "high" : "low");
    for (const l of g.levels) segments.push({ t1: t[g.from], p1: l.level, t2: t[last], p2: l.level, color: col, title: `${w} ${fibPct(l.ratio)}` });
  }
  return { segments, markers };
}

/** A Fibonacci drawing the user made by clicking two points (time = a K line's time, price). */
export interface FreeFib { kind: "retrace" | "extend"; t1: number; p1: number; t2: number; p2: number }

/** Levels of a two-point drawing, % of the move from the first point to the second:
 *   retracement  0% at the second point, 100% at the first: price = p2 - r x (p2 - p1)
 *   extension    0% at the first point, 100% at the second, beyond it 127.2 / 161.8 / 200%: price = p1 - e x (p1 - p2) */
export const FREE_RETRACE = [0, 23.6, 38.2, 50, 61.8, 78.6, 100];
export const FREE_EXTEND = [0, 100, 127.2, 161.8, 200];

/** The lines of a two-point drawing on K lines `time` (ascending): the move between the points (solid, thicker) and
 *  each level from the earlier point to the latest K line, named on the price axis ("Fib 61.8%", "Ext 161.8%"). A
 *  point between K lines (another interval) goes to the first K line at or after it. */
export function freeFibSegments(f: FreeFib, time: number[]): ChartSegment[] {
  const n = time.length;
  if (!n) return [];
  const snap = (t: number) => {
    let lo = 0, hi = n - 1;
    if (t >= time[hi]) return time[hi];
    while (lo < hi) { const m = (lo + hi) >> 1; if (time[m] >= t) hi = m; else lo = m + 1; }
    return time[lo];
  };
  const a = snap(f.t1), b = snap(f.t2), last = time[n - 1], col = FIB_COLORS[f.kind], up = f.kind === "retrace";
  const out: ChartSegment[] = [];
  if (a !== b) out.push(a < b ? { t1: a, p1: f.p1, t2: b, p2: f.p2, color: col, width: 2 } : { t1: b, p1: f.p2, t2: a, p2: f.p1, color: col, width: 2 });
  const from = Math.min(a, b);
  if (from >= last) return out;
  for (const lv of up ? FREE_RETRACE : FREE_EXTEND) {
    const at = up ? f.p2 - (lv / 100) * (f.p2 - f.p1) : f.p1 - (lv / 100) * (f.p1 - f.p2);
    out.push({ t1: from, p1: at, t2: last, p2: at, color: col, dashed: lv === 0 || lv === 100, title: `${up ? "Fib" : "Ext"} ${lv}%` });
  }
  return out;
}
