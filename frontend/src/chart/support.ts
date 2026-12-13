/**
 * Volume profile support levels on the chart (a drawing only: it plays no part in the strategy's decisions), as of
 * the "current K line": the latest one, or a past one the user clicked (no K line after it is used). The profile
 * covers the K lines on screen from the left edge up to the current one (at least MIN_BARS), so scrolling and
 * zooming move it.
 *
 * The price span of those K lines is cut into PROFILE_ROWS equal rows, and each K line's volume is spread evenly over
 * its low-high range (a row gets the share of the range it covers). A high-volume node is a row whose (lightly
 * smoothed) volume is the largest within NODE_GAP rows each way: a price where many shares changed hands. V1 / V2 /
 * V3 are the three biggest nodes of the rows below the current close, nearest first, at the volume-weighted price of
 * the node's row and the rows beside it; "%" is the share of the profile's volume traded there, POC the profile's
 * most traded row.
 */
import type {
  IChartApi, ISeriesApi, ISeriesPrimitive, ISeriesPrimitivePaneRenderer, ISeriesPrimitivePaneView, SeriesAttachedParameter, SeriesType, Time,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";

export const PROFILE_ROWS = 60;
/** nodes are at least this many rows apart (and a node is the biggest within it each way) */
export const NODE_GAP = 3;
export const MIN_BARS = 20;
/** V1 / V2 / V3 */
export const VOLUME_COLORS = ["#7b1fa2", "#ab47bc", "#ce93d8"];

export interface ProfileBars { time: number[]; high: number[]; low: number[]; close: number[]; volume: number[] }

export interface VolumeProfile {
  /** price of row 0's bottom, and the row height */
  lo: number; step: number;
  vol: number[];
  /** its K lines: from..to */
  from: number; to: number;
}

export interface SupportLevel { name: string; price: number; row: number; share: number; poc: boolean; color: string }

/** The volume profile of K lines from..to (inclusive). */
export function volumeProfile(b: ProfileBars, from: number, to: number, rows = PROFILE_ROWS): VolumeProfile | null {
  from = Math.max(0, from);
  const n = Math.min(b.close.length, to + 1);
  let lo = Infinity, hi = -Infinity;
  for (let i = from; i < n; i++) {
    if (!(b.high[i] >= b.low[i]) || !(b.volume[i] > 0)) continue;
    lo = Math.min(lo, b.low[i]); hi = Math.max(hi, b.high[i]);
  }
  if (n - from < MIN_BARS || !(hi > lo)) return null;
  const step = (hi - lo) / rows, vol = new Array<number>(rows).fill(0);
  for (let i = from; i < n; i++) {
    const h = b.high[i], l = b.low[i], v = b.volume[i];
    if (!(h >= l) || !(v > 0)) continue;
    const r0 = Math.min(rows - 1, Math.floor((l - lo) / step)), r1 = Math.min(rows - 1, Math.floor((h - lo) / step));
    if (r0 === r1 || h === l) { vol[r0] += v; continue; }
    for (let r = r0; r <= r1; r++) {
      const a = Math.max(l, lo + r * step), z = Math.min(h, lo + (r + 1) * step);
      if (z > a) vol[r] += (v * (z - a)) / (h - l);
    }
  }
  return { lo, step, vol, from, to: n - 1 };
}

/** The high-volume nodes (row indices, biggest first). */
function nodes(vol: number[]): { row: number; s: number }[] {
  const n = vol.length;
  const s = vol.map((_, i) => (vol[Math.max(0, i - 1)] + 2 * vol[i] + vol[Math.min(n - 1, i + 1)]) / 4);
  const out: { row: number; s: number }[] = [];
  for (let i = 0; i < n; i++) {
    if (!(s[i] > 0)) continue;
    let top = true;
    // the biggest within NODE_GAP rows; a tie goes to the lower row
    for (let j = Math.max(0, i - NODE_GAP); j <= Math.min(n - 1, i + NODE_GAP) && top; j++) {
      if (j !== i && (s[j] > s[i] || (s[j] === s[i] && j < i))) top = false;
    }
    if (top) out.push({ row: i, s: s[i] });
  }
  return out.sort((a, b) => b.s - a.s);
}

/** The support levels below the latest close (nearest first): the biggest nodes of the rows wholly below it. */
export function supportLevels(p: VolumeProfile, close: number): SupportLevel[] {
  const { lo, step, vol } = p, total = vol.reduce((a, x) => a + x, 0);
  if (!(total > 0) || !Number.isFinite(close)) return [];
  const below = Math.max(0, Math.min(vol.length, Math.floor((close - lo) / step)));
  const poc = vol.indexOf(Math.max(...vol));
  const picked = nodes(vol.slice(0, below)).slice(0, 3).map((nd) => {
    let w = 0, pv = 0;
    for (let r = Math.max(0, nd.row - 1); r <= Math.min(below - 1, nd.row + 1); r++) { w += vol[r]; pv += vol[r] * (lo + (r + 0.5) * step); }
    return { row: nd.row, price: w > 0 ? pv / w : lo + (nd.row + 0.5) * step, share: w / total };
  }).sort((a, b) => b.price - a.price);
  return picked.map((x, k) => ({ name: `V${k + 1}`, ...x, poc: Math.abs(x.row - poc) <= 1, color: VOLUME_COLORS[k] }));
}

/** The volume profile of K lines from..to and its levels below K line to's close. */
export function profileLevels(b: ProfileBars, from: number, to: number): { profile: VolumeProfile; levels: SupportLevel[] } | null {
  const profile = volumeProfile(b, from, to);
  return profile ? { profile, levels: supportLevels(profile, b.close[profile.to]) } : null;
}

/** What the profile primitive draws: the volume profile and the picked K line (null = the latest). */
export interface SupportDrawing {
  profile: VolumeProfile | null; levels: SupportLevel[];
  anchor: { at: number; label: string } | null;
}

// ------------------------------------------------------------------ the profile on the chart

/** share of the price pane's width the biggest row takes */
const PROFILE_WIDTH = 0.22;
const ANCHOR_COLOR = "#455a64";

class ProfileRenderer implements ISeriesPrimitivePaneRenderer {
  constructor(private readonly src: ProfileMarks) {}
  draw(): void { /* drawn behind the candles */ }
  drawBackground(target: CanvasRenderingTarget2D): void {
    const { series, chart, data } = this.src;
    if (!series || !chart || !data) return;
    const { profile, levels, anchor } = data;
    const vol = profile?.vol ?? [], lo = profile?.lo ?? 0, step = profile?.step ?? 0;
    const max = vol.length ? Math.max(...vol) : 0;
    // rows of a node take its level's colour (the node's row and the rows beside it)
    const tint = new Map<number, string>();
    for (const s of levels) for (let r = s.row - 1; r <= s.row + 1; r++) tint.set(r, s.color);
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr, bitmapSize }) => {
      const right = bitmapSize.width, full = bitmapSize.width * PROFILE_WIDTH;
      for (let r = 0; r < vol.length; r++) {
        if (!(vol[r] > 0)) continue;
        const yTop = series.priceToCoordinate(lo + (r + 1) * step), yBot = series.priceToCoordinate(lo + r * step);
        if (yTop === null || yBot === null) continue;
        const top = Math.round(yTop * vr), bot = Math.round(yBot * vr);
        // a 1px gap between rows tall enough for one (a profile spanning a small part of the price axis: thin rows)
        const h = Math.max(1, bot - top - (bot - top >= 4 * vr ? Math.max(1, Math.round(vr)) : 0));
        if (bot < 0 || top > bitmapSize.height) continue;
        const w = Math.max(Math.round(hr), Math.round((vol[r] / max) * full));
        const c = tint.get(r);
        ctx.globalAlpha = c ? 0.35 : 1;
        ctx.fillStyle = c ?? "rgba(120, 120, 140, 0.16)";
        ctx.fillRect(right - w, top, w, h);
      }
      ctx.globalAlpha = 1;
      // a past K line picked as the current one: a dashed line through it, named at the bottom
      const ax = anchor ? chart.timeScale().logicalToCoordinate(anchor.at as never) : null;
      if (anchor && ax !== null) {
        const x = Math.round(ax * hr) + 0.5;
        ctx.strokeStyle = ANCHOR_COLOR;
        ctx.lineWidth = Math.max(1, Math.floor(hr));
        ctx.setLineDash([5 * hr, 4 * hr]);
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, bitmapSize.height); ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = `${Math.round(11 * vr)}px sans-serif`;
        const tw = ctx.measureText(anchor.label).width, pad = 4 * hr, bh = 16 * vr;
        const lx = Math.min(Math.max(0, x - tw / 2 - pad), bitmapSize.width - tw - 2 * pad);
        ctx.fillStyle = ANCHOR_COLOR;
        const ly = bitmapSize.height - bh - 2 * vr;   // at the bottom: the legend is at the top
        ctx.fillRect(lx, ly, tw + 2 * pad, bh);
        ctx.fillStyle = "#fff";
        ctx.textBaseline = "middle";
        ctx.fillText(anchor.label, lx + pad, ly + bh / 2);
      }
    });
  }
}

class ProfileView implements ISeriesPrimitivePaneView {
  private readonly r: ProfileRenderer;
  constructor(src: ProfileMarks) { this.r = new ProfileRenderer(src); }
  zOrder() { return "bottom" as const; }
  renderer() { return this.r; }
}

/** Attach to the price series; setData() with the support drawing (null = nothing drawn). */
export class ProfileMarks implements ISeriesPrimitive<Time> {
  series: ISeriesApi<SeriesType> | null = null;
  chart: IChartApi | null = null;
  data: SupportDrawing | null = null;
  private request: (() => void) | null = null;
  private readonly views = [new ProfileView(this)];

  attached(p: SeriesAttachedParameter<Time>): void {
    this.series = p.series as ISeriesApi<SeriesType>; this.chart = p.chart as IChartApi; this.request = p.requestUpdate;
  }
  detached(): void { this.series = null; this.chart = null; this.request = null; }
  paneViews() { return this.views; }

  setData(data: SupportDrawing | null): void {
    this.data = data;
    this.request?.();
  }
}
