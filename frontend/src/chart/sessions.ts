/**
 * Intraday session marks, drawn behind the candles of a pane: a dashed divider where each trading day starts, and a
 * light shade over pre-market / after-hours K lines (only present with "Extended hours" on).
 *
 * Chart times are New York wall-clock times encoded as UTC seconds (see lib/format etEpoch), so the trading day and
 * the time of day come straight from the number.
 */
import type {
  IChartApi, ISeriesPrimitive, ISeriesPrimitivePaneRenderer, ISeriesPrimitivePaneView, SeriesAttachedParameter, Time,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";

const DAY = 86400;
const OPEN = 9.5 * 3600, CLOSE = 16 * 3600;
const COLORS = { divider: "rgba(0, 0, 0, 0.28)", extended: "rgba(120, 120, 140, 0.09)" };

/** The time of day (seconds after midnight, New York) of a chart time. */
export const timeOfDay = (t: number) => ((t % DAY) + DAY) % DAY;
/** A regular-session K line (9:30 to 16:00 New York). */
export const inSession = (t: number) => timeOfDay(t) >= OPEN && timeOfDay(t) < CLOSE;

export interface SessionLayout {
  /** indexes of the first K line of each trading day after the first */
  dayStarts: number[];
  /** runs [from, to] (inclusive indexes) of pre-market / after-hours K lines */
  extended: [number, number][];
}

export function sessionLayout(time: number[]): SessionLayout {
  const dayStarts: number[] = [], extended: [number, number][] = [];
  let run = -1;
  for (let i = 0; i < time.length; i++) {
    if (i > 0 && Math.floor(time[i] / DAY) !== Math.floor(time[i - 1] / DAY)) dayStarts.push(i);
    const ext = !inSession(time[i]);
    if (ext && run < 0) run = i;
    if (run >= 0 && (!ext || Math.floor(time[i] / DAY) !== Math.floor(time[run] / DAY))) {
      extended.push([run, i - 1]);
      run = ext ? i : -1;
    }
  }
  if (run >= 0) extended.push([run, time.length - 1]);
  return { dayStarts, extended };
}

/** The close of the trading day before the latest one: its last regular-session K line, or `official` (the daily
 *  bar's close, which can differ by a cent) when that is the same day. Null if that day is not loaded. */
export function previousClose(time: number[], close: number[], official?: { time: number; close: number; daily?: boolean } | null): number | null {
  const n = time.length;
  if (!n) return null;
  const lastDay = Math.floor(time[n - 1] / DAY);
  for (let i = n - 1; i >= 0; i--) {
    if (Math.floor(time[i] / DAY) < lastDay && inSession(time[i]) && Number.isFinite(close[i])) {
      return official?.daily && Math.floor(official.time / DAY) === Math.floor(time[i] / DAY) ? official.close : close[i];
    }
  }
  return null;
}

class SessionRenderer implements ISeriesPrimitivePaneRenderer {
  constructor(private readonly src: SessionMarks) {}
  draw(): void { /* everything is drawn behind the series */ }
  drawBackground(target: CanvasRenderingTarget2D): void {
    const { chart, time, layout } = this.src;
    if (!chart || !layout || !time.length) return;
    const ts = chart.timeScale();
    const vis = ts.getVisibleLogicalRange();
    if (!vis) return;
    const x = (i: number) => ts.logicalToCoordinate(i as never);
    const x0 = x(0), x1 = x(1);
    if (x0 === null || x1 === null) return;
    const half = Math.abs(x1 - x0) / 2;
    const lo = Math.floor(vis.from) - 1, hi = Math.ceil(vis.to) + 1;
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, bitmapSize }) => {
      // pre-market / after-hours shade
      ctx.fillStyle = COLORS.extended;
      for (const [a, b] of layout.extended) {
        if (b < lo || a > hi) continue;
        const xa = x(a), xb = x(b);
        if (xa === null || xb === null) continue;
        const l = Math.round((xa - half) * hr), r = Math.round((xb + half) * hr);
        ctx.fillRect(l, 0, Math.max(1, r - l), bitmapSize.height);
      }
      // a dashed divider between the trading days
      ctx.strokeStyle = COLORS.divider;
      ctx.lineWidth = Math.max(1, Math.floor(hr));
      ctx.setLineDash([4 * hr, 4 * hr]);
      ctx.beginPath();
      for (const i of layout.dayStarts) {
        if (i < lo || i > hi) continue;
        const xi = x(i);
        if (xi === null) continue;
        const px = Math.round((xi - half) * hr) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, bitmapSize.height);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    });
  }
}

class SessionView implements ISeriesPrimitivePaneView {
  private readonly r: SessionRenderer;
  constructor(src: SessionMarks) { this.r = new SessionRenderer(src); }
  zOrder() { return "bottom" as const; }
  renderer() { return this.r; }
}

/** Attach to a series of a pane; setData() with the chart's times (intraday) or [] (daily: nothing drawn). */
export class SessionMarks implements ISeriesPrimitive<Time> {
  chart: IChartApi | null = null;
  time: number[] = [];
  layout: SessionLayout | null = null;
  private request: (() => void) | null = null;
  private readonly views = [new SessionView(this)];

  attached(p: SeriesAttachedParameter<Time>): void { this.chart = p.chart as IChartApi; this.request = p.requestUpdate; }
  detached(): void { this.chart = null; this.request = null; }
  paneViews() { return this.views; }

  setData(time: number[], layout: SessionLayout | null): void {
    this.time = time;
    this.layout = layout;
    this.request?.();
  }
}
