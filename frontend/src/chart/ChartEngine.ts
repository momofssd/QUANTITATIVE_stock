/**
 * Imperative wrapper around TradingView Lightweight Charts v4: a price pane (candles/OHLC/line + overlays +
 * volume, and the VIX on its own hidden scale) and RSI / MACD panes whose scrolling and crosshair are kept in sync.
 *
 * React owns layout and state; this class owns the canvases. It never touches React state directly:
 * it reports back through callbacks (legend model, "need older bars").
 */
import { freeFibSegments, type FreeFib } from "./fibonacci";
import {
  type AutoscaleInfo,
  createChart,
  CrosshairMode,
  type DeepPartial,
  type ChartOptions,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type SeriesMarker,
  type LogicalRange,
  type MouseEventParams,
  type SeriesType,
  type Time,
  TickMarkType,
} from "lightweight-charts";
import type { IndicatorKey } from "../config/indicators";
import { barTime } from "../lib/format";
import type { BarColumns, BarsPayload, ServerIndicatorParams, Timeframe } from "../types/api";
import { bucketFor, inRegularSession } from "./buckets";
import { buildLegend, buildRangeChange, type LegendModel, type RangeChange } from "./legend";
import { BandFillSeries } from "./bandSeries";
import { previousClose, SessionMarks, sessionLayout } from "./sessions";
import { MIN_BARS, profileLevels, ProfileMarks, type SupportDrawing } from "./support";
import { COLORS, FONT_FAMILY, OVERLAYS, type OverlayDef } from "./theme";

export type ChartType = "candles" | "bars" | "line";

/** A marker on the price series (strategy backtest entries / exits); drawn only when its K line is loaded. */
/** The strategy's standardised MACD gap per K line (chart time): z-score and the entry threshold (NaN = none). */
export interface MacdZ { time: number[]; z: number[]; thr: number[] }

/** A straight line on the price pane between two K lines (the Fibonacci drawing's swings and levels); with a title
 *  it is labelled on the price axis at its right end. */
export interface ChartSegment {
  t1: number; p1: number; t2: number; p2: number;
  color: string; width?: 1 | 2 | 3 | 4; dashed?: boolean; title?: string;
}

export interface ChartMarker {
  time: number;
  position: "aboveBar" | "belowBar" | "inBar";
  shape: "circle" | "square" | "arrowUp" | "arrowDown";
  color: string;
  text?: string;
  size?: number;
  /** needed for a tooltip: the library reports the hovered marker by it */
  id?: string;
  /** shown in a tooltip while the mouse is over the marker: a title line, then detail lines (strong: in bold) */
  tip?: TipLine[];
}
/** A tooltip line: text, text to show in bold, or text marked as nearly there. */
export type TipLine = string | { text: string; strong: true } | { text: string; near: true };
type AnySeries = ISeriesApi<SeriesType>;
/** a drawing's point goes to the K line's high / low when the click is this close to it, px */
const SNAP_PX = 8;
type PointKind = "price" | "vol" | "macdHist" | string;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Point = any; // series data items differ per series type; built by point()

export interface ChartEngineCallbacks {
  onLegend: (model: LegendModel | null) => void;
  onNeedOlder: () => void;
  /** Gain / loss over the selected range (on new data and on every live tick). */
  onRange?: (r: RangeChange | null) => void;
  /** Drawing a Fibonacci (setDrawMode): the first point was placed */
  onDrawStart?: () => void;
  /** ... and the second: the drawing */
  onDraw?: (f: FreeFib) => void;
}

export interface SetDataOptions {
  /** New view (symbol/range/interval changed): jump to the range's start. */
  fit?: boolean;
  /** Values changed for existing bars (new indicator lengths): redraw everything, keep the view. */
  replace?: boolean;
  /** Identity of the request (symbol|range|interval|...): same key = same series, live refresh. */
  key: string;
}

/** Intraday time-axis ticks: "Tue 12/9" where a trading day starts; everything else the library's own. */
function dayTick(t: Time, type: TickMarkType): string | null {
  if (type !== TickMarkType.DayOfMonth) return null;
  const d = new Date((t as number) * 1000);
  return `${d.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short" })} ${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

function baseOptions(): DeepPartial<ChartOptions> {
  return {
    autoSize: true,
    layout: {
      background: { color: "#ffffff" }, textColor: COLORS.text, fontSize: 11, fontFamily: FONT_FAMILY,
      attributionLogo: false, // attribution is given as text in the page footer instead
    },
    grid: { vertLines: { color: COLORS.grid }, horzLines: { color: COLORS.grid } },
    rightPriceScale: { borderColor: COLORS.rule, minimumWidth: 78 },
    timeScale: { borderColor: COLORS.rule, timeVisible: true, secondsVisible: false, rightOffset: 3, minBarSpacing: 0.5 },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: "#9a9a9a", labelBackgroundColor: "#333" },
      horzLine: { color: "#9a9a9a", labelBackgroundColor: "#333" },
    },
  };
}

export class ChartEngine {
  private readonly main: IChartApi;
  private readonly rsiChart: IChartApi;
  private readonly macdChart: IChartApi;
  private readonly charts: IChartApi[];

  private type: ChartType = "candles";
  private enabled = new Set<IndicatorKey>();
  private data: BarColumns | null = null;
  private params: ServerIndicatorParams | null = null;
  private meta: { key: string; symbol: string; intraday: boolean } | null = null;
  /** The selected range: its name, start and the bar before it (base of the range's gain / loss). */
  private rangeInfo: {
    range: string; viewStart?: number; base?: { time: number; close: number; daily?: boolean } | null;
    last?: { close: number } | null;
  } | null = null;
  /** A live tick moved the last bar since the data was set: it, not the server's official close, ends the range. */
  private ticked = false;
  private timeIndex = new Map<number, number>();
  private hoverTime: number | undefined;
  private markers: ChartMarker[] = [];
  private segments: ChartSegment[] = [];
  private segmentSeries: AnySeries[] = [];
  /** Volume profile (toolbar): its bars along the price pane's right edge (on the price series) and its V1 / V2 / V3
   *  lines (a reused set of series), as of the current K line */
  private readonly profileMarks = new ProfileMarks();
  private profileOn = false;
  /** a past K line clicked as the current one (its time); null = the latest */
  private supportAnchor: number | null = null;
  private supportPool: AnySeries[] = [];
  private supportRaf = 0;
  /** the page events this engine listens to */
  private readonly listeners = new AbortController();
  /** marks on the MACD pane (the strategy's MACD condition: its entries) */
  private macdMarkers: ChartMarker[] = [];
  /** the strategy's standardised MACD gap: while set, the MACD pane shows it (and its entry threshold) instead of the
   *  MACD lines */
  private macdZ: MacdZ | null = null;
  private readonly zHist: AnySeries;
  private readonly zThr: AnySeries;
  /** the MACD and signal lines drawn over the z-score, multiplied by zLineK so they share its axis (shape, crossings
   *  and zero line unchanged; the legend keeps the real values) */
  private readonly zMacdLine: AnySeries;
  private readonly zMacdSignal: AnySeries;
  private zLineK = 1;
  /** the tooltip of the marker under the mouse (strategy buys: their entry conditions) */
  private readonly tipEl: HTMLDivElement;
  /** where the mouse is on the price pane (null = not over it), for the tooltip */
  private tipAt: { id: string | null; time?: number; x: number; y: number } | null = null;
  /** drawing a Fibonacci by two clicks: what, its first point, the preview's series and where the mouse is */
  private drawKind: FreeFib["kind"] | null = null;
  private drawStart: { t: number; p: number } | null = null;
  private previewPool: AnySeries[] = [];
  private previewAt: { t: number; p: number } | null = null;
  private previewRaf = 0;
  /** what the tooltip shows now */
  private tipShown = "";
  /** the tooltip over the last (current) K line: its lines for the K lines on the chart (null = none) */
  private nowTip: ((bars: BarColumns, symbol: string) => TipLine[] | null) | null = null;
  /** Price-axis zoom of the price pane (1 = normal auto-scale; < 1 zoomed in, > 1 out), always centred. */
  private yZoom = 1;
  /** Start of the selected range (chart time) - what "fit" returns to. */
  private viewStart: number | undefined;
  /** intraday: a divider at each trading day's start and a shade over pre/after-market K lines, in every pane */
  private readonly sessions: SessionMarks[] = [];
  /** intraday: the previous trading day's close, a dashed line on the price pane */
  private prevCloseLine: IPriceLine | null = null;
  private prevClose: number | null = null;

  /**
   * Auto-scale of every series on the price pane's right scale. Unzoomed: the library's own range (candles and
   * overlays). Zoomed: the visible candles' low-high range scaled by yZoom around its middle - the same range for
   * every series, so the candles stay vertically centred.
   */
  private readonly autoscale = (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
    if (this.yZoom === 1) return original();
    const ext = this.visibleExtent();
    if (!ext) return original();
    const mid = (ext.min + ext.max) / 2;
    const half = Math.max((ext.max - ext.min) / 2, Math.abs(mid) * 1e-4) * this.yZoom;
    // never below zero for positive prices (a zoomed-out axis showing negative prices helps nobody)
    const minValue = ext.min > 0 ? Math.max(0, mid - half) : mid - half;
    return { priceRange: { minValue, maxValue: mid + half } };
  };

  private priceSeries!: AnySeries;
  private readonly volSeries: AnySeries;
  private readonly bbFill: AnySeries; // shaded area between the Bollinger bands
  private readonly overlaySeries: (OverlayDef & { series: AnySeries })[];
  /** CBOE VIX daily close (light pink) on the price chart, on its own hidden scale ("vix"). */
  private readonly vixSeries: AnySeries;
  private readonly rsiSeries: AnySeries;
  private readonly macdHist: AnySeries;
  private readonly macdLine: AnySeries;
  private readonly macdSignal: AnySeries;

  constructor(els: { main: HTMLElement; rsi: HTMLElement; macd: HTMLElement },
    private readonly cb: ChartEngineCallbacks) {
    this.main = createChart(els.main, baseOptions());
    this.rsiChart = createChart(els.rsi, baseOptions());
    this.macdChart = createChart(els.macd, baseOptions());
    this.charts = [this.main, this.rsiChart, this.macdChart];

    // Created before the price series so the shading is drawn underneath the candles.
    this.bbFill = this.main.addCustomSeries(new BandFillSeries(), {
      fillColor: COLORS.bbFill, priceLineVisible: false, lastValueVisible: false, visible: false,
      autoscaleInfoProvider: this.autoscale,
    }) as unknown as AnySeries;
    this.createPriceSeries();
    this.volSeries = this.main.addHistogramSeries({
      priceScaleId: "vol", priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false,
    });
    this.main.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });

    this.overlaySeries = OVERLAYS.map((o) => ({
      ...o,
      series: this.main.addLineSeries({
        color: o.color, lineWidth: o.width ?? 1, lineStyle: o.style ?? 0,
        priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, visible: false,
        autoscaleInfoProvider: this.autoscale,
      }),
    }));

    // the VIX over the candles: its own scale (no axis - its value is in the legend), so it never moves the price scale
    this.vixSeries = this.main.addLineSeries({
      priceScaleId: "vix", color: COLORS.vix, lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
      crosshairMarkerVisible: false, visible: false, priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });
    // 20 = elevated fear, 30 = high fear (reference lines, labelled on the line since the scale has no axis)
    for (const level of [20, 30]) {
      this.vixSeries.createPriceLine({ price: level, color: COLORS.vix, lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: `VIX ${level}` });
    }
    this.applyPriceMargins();

    this.rsiSeries = this.rsiChart.addLineSeries({ color: COLORS.rsi, lineWidth: 2, priceLineVisible: false });
    for (const level of [70, 30]) {
      this.rsiSeries.createPriceLine({ price: level, color: "#bbb", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "" });
    }
    this.rsiChart.priceScale("right").applyOptions({ scaleMargins: { top: 0.1, bottom: 0.1 } });

    this.macdHist = this.macdChart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false });
    this.macdLine = this.macdChart.addLineSeries({ color: COLORS.macd, lineWidth: 2, priceLineVisible: false });
    this.macdSignal = this.macdChart.addLineSeries({ color: COLORS.signal, lineWidth: 2, priceLineVisible: false });
    this.zHist = this.macdChart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: true, visible: false,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 } });
    this.zThr = this.macdChart.addLineSeries({ color: COLORS.signal, lineWidth: 1, lineStyle: 2, priceLineVisible: false,
      lastValueVisible: true, crosshairMarkerVisible: false, visible: false, priceFormat: { type: "price", precision: 2, minMove: 0.01 } });
    // the MACD lines over the z-score bars, scaled onto the same axis (see applyMacdZ)
    const zLine = { lineWidth: 2 as const, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, visible: false };
    this.zMacdLine = this.macdChart.addLineSeries({ ...zLine, color: COLORS.macd });
    this.zMacdSignal = this.macdChart.addLineSeries({ ...zLine, color: COLORS.signal });

    // the session marks hang on an empty series of each pane (always there, whatever the chart type or indicators)
    for (const c of this.charts) {
      const anchor = c.addLineSeries({ priceScaleId: "sessions", priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      const m = new SessionMarks();
      anchor.attachPrimitive(m);
      this.sessions.push(m);
    }

    this.syncCharts();

    // marker tooltip: the library reports the marker under the mouse by its id
    this.tipEl = document.createElement("div");
    this.tipEl.className = "chart-tip";
    this.tipEl.style.display = "none";
    if (getComputedStyle(els.main).position === "static") els.main.style.position = "relative";
    els.main.appendChild(this.tipEl);
    this.main.subscribeCrosshairMove((param: MouseEventParams) => this.showTip(param));
    // drawing points come from the page's click events: the library drops a quick second click a few px away (neither
    // a click nor a double-click). A drag (panning the chart) is not a click.
    let down: [number, number] | null = null;
    const signal = this.listeners.signal;   // removed by dispose (the element can outlive this engine)
    els.main.addEventListener("mousedown", (e) => { down = [e.clientX, e.clientY]; }, { capture: true, signal });   // capture: before the library
    // a click on a K line (not drawing): it becomes the current K line of the support levels
    els.main.addEventListener("click", (e) => {
      if ((!this.drawKind && !this.supportActive) || !down || Math.abs(e.clientX - down[0]) + Math.abs(e.clientY - down[1]) > 5) return;
      const r = els.main.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      if (x < 0 || x > r.width - this.main.priceScale("right").width()) return;   // the price axis
      const logical = this.main.timeScale().coordinateToLogical(x);
      if (logical === null) return;
      if (this.drawKind) this.drawClick({ point: { x, y }, logical } as unknown as MouseEventParams);
      else if ((e.target as HTMLElement).tagName === "CANVAS") this.pickSupportAnchor(Math.round(logical));   // not the legend's buttons
    }, { capture: true, signal });
    window.addEventListener("keydown", this.onKey, { signal });
  }

  /** Draw a Fibonacci by two clicks on the price pane (null = stop). The lines follow the mouse after the first. */
  setDrawMode(kind: FreeFib["kind"] | null): void {
    this.drawKind = kind;
    this.drawStart = null;
    this.paintPreview([]);
  }

  /** Where a click / the mouse is: the K line under it (left of the first / right of the last: that one) and the price,
   *  pulled to the K line's high or low within SNAP_PX. */
  private pointAt(param: MouseEventParams): { t: number; p: number } | null {
    const d = this.data, pt = param.point;
    if (!d?.time.length || !pt || !this.priceSeries) return null;
    const lg = param.logical as number | undefined;
    const i = param.time !== undefined ? this.timeIndex.get(param.time as number) : lg === undefined ? undefined : Math.min(d.time.length - 1, Math.max(0, Math.round(lg)));
    const p = this.priceSeries.coordinateToPrice(pt.y);
    if (i === undefined || p === null) return null;
    let best = p as number, gap = SNAP_PX;
    for (const v of [d.high[i], d.low[i]]) {
      const y = v === null || v === undefined ? null : this.priceSeries.priceToCoordinate(v);
      if (y !== null && Math.abs(y - pt.y) <= gap) { gap = Math.abs(y - pt.y); best = v as number; }
    }
    return { t: d.time[i], p: best };
  }

  private drawClick(param: MouseEventParams): void {
    const at = this.pointAt(param);
    if (!at || !this.drawKind) return;
    if (!this.drawStart) { this.drawStart = at; this.cb.onDrawStart?.(); return; }
    const f: FreeFib = { kind: this.drawKind, t1: this.drawStart.t, p1: this.drawStart.p, t2: at.t, p2: at.p };
    this.setDrawMode(null);
    this.cb.onDraw?.(f);
  }

  /** The drawing under way, to where the mouse is (once a frame). */
  private previewTo(param: MouseEventParams): void {
    if (!this.drawKind || !this.drawStart) return;
    this.previewAt = this.pointAt(param);
    if (this.previewRaf) return;
    this.previewRaf = requestAnimationFrame(() => {
      this.previewRaf = 0;
      const s = this.drawStart, at = this.previewAt, d = this.data;
      if (!this.drawKind || !s || !at || !d) return;
      this.paintPreview(freeFibSegments({ kind: this.drawKind, t1: s.t, p1: s.p, t2: at.t, p2: at.p }, d.time));
    });
  }

  /** Lines drawn on a reused set of series (no new series on every mouse move). */
  private paintPreview(segs: ChartSegment[]): void {
    try {
      const ok = segs.filter((g) => this.timeIndex.has(g.t1) && this.timeIndex.has(g.t2) && g.t1 < g.t2);
      while (this.previewPool.length < ok.length) {
        this.previewPool.push(this.main.addLineSeries({ priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null }));
      }
      this.previewPool.forEach((s, k) => {
        const g = ok[k];
        if (!g) { s.setData([]); s.applyOptions({ lastValueVisible: false, title: "" }); return; }
        s.applyOptions({ color: g.color, lineWidth: g.width ?? 1, lineStyle: g.dashed ? 2 : 0, lastValueVisible: !!g.title, title: g.title ?? "" });
        s.setData([{ time: g.t1 as Time, value: g.p1 }, { time: g.t2 as Time, value: g.p2 }]);
      });
    } catch (e) { console.error("chart drawing:", e); }
  }

  private showTip(param: MouseEventParams): void {
    this.previewTo(param);
    this.tipAt = param.point ? {
      id: typeof param.hoveredObjectId === "string" ? param.hoveredObjectId : null,
      time: param.time as number | undefined, x: param.point.x, y: param.point.y,
    } : null;
    this.drawTip();
  }

  /** The tooltip over the chart's last K line (how close the entry conditions are); null = none. */
  setNowTip(tip: ((bars: BarColumns, symbol: string) => TipLine[] | null) | null): void {
    this.nowTip = tip;
    this.drawTip();
  }

  /** The tooltip for where the mouse is: a marker's own, else the current K line's. Drawn again as that K line moves. */
  private drawTip(): void {
    const at = this.tipAt, el = this.tipEl, host = el.parentElement, d = this.data;
    const m = !at || at.id === null ? undefined : this.markers.find((x) => x.id === at.id);
    let tip: TipLine[] | null = m?.tip ?? null;
    if (at && !tip?.length && this.nowTip && this.meta && d?.time.length && at.time === d.time[d.time.length - 1]) {
      try { tip = this.nowTip(d, this.meta.symbol); } catch (e) { console.error("current K line tooltip:", e); }
    }
    if (!at || !host || !tip?.length) { el.style.display = "none"; return; }
    const shown = JSON.stringify(tip);
    if (this.tipShown !== shown) {
      this.tipShown = shown;
      el.replaceChildren(...tip.map((line, k) => {
        const d = document.createElement("div");
        const text = typeof line === "string" ? line : line.text;
        d.className = k === 0 ? "chart-tip-title" : typeof line !== "string" ? `chart-tip-line ${"strong" in line ? "strong" : "near"}`
          : text.startsWith("✓") ? "chart-tip-line ok" : "chart-tip-line";   // ✓ = a condition that held
        d.textContent = text;
        return d;
      }));
    }
    el.style.display = "block";
    // beside the mouse, flipped to stay inside the chart; too tall for either side: moved up or down until it fits
    const pad = 14, w = el.offsetWidth, h = el.offsetHeight, W = host.clientWidth, H = host.clientHeight;
    const x = at.x + pad + w > W ? at.x - pad - w : at.x + pad;
    const y = at.y + pad + h <= H ? at.y + pad : at.y - pad - h;
    el.style.left = `${Math.max(0, Math.min(x, W - w))}px`;
    el.style.top = `${Math.max(0, Math.min(y, H - h))}px`;
  }

  /** Esc: the support levels back to the latest K line */
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && this.supportAnchor !== null && !this.drawKind) { this.supportAnchor = null; this.scheduleSupport(); }
  };

  dispose(): void {
    this.listeners.abort();
    cancelAnimationFrame(this.supportRaf);
    this.tipEl.remove();
    this.charts.forEach((c) => c.remove());
  }

  // ---------------------------------------------------------------- setup
  private createPriceSeries(): void {
    if (this.priceSeries) {
      this.priceSeries.detachPrimitive(this.profileMarks);
      this.main.removeSeries(this.priceSeries);
    }
    const common = {
      priceLineVisible: true, priceLineWidth: 1 as const, priceLineStyle: 2 as const, autoscaleInfoProvider: this.autoscale,
    };
    if (this.type === "line") {
      this.priceSeries = this.main.addLineSeries({ ...common, color: COLORS.line, lineWidth: 2 });
    } else if (this.type === "bars") {
      this.priceSeries = this.main.addBarSeries({ ...common, upColor: COLORS.up, downColor: COLORS.down, thinBars: false });
    } else {
      this.priceSeries = this.main.addCandlestickSeries({
        ...common, upColor: COLORS.up, downColor: COLORS.down, borderUpColor: COLORS.up, borderDownColor: COLORS.down,
        wickUpColor: COLORS.up, wickDownColor: COLORS.down,
      });
    }
    this.priceSeries.attachPrimitive(this.profileMarks);
    this.applyPriceMargins();
    this.applyMarkers();
    this.prevCloseLine = null;      // its line went with the old series
    this.applyPrevClose();
  }

  /** Intraday: the previous trading day's close as a dashed line labelled on the price axis. */
  private applyPrevClose(): void {
    if (this.prevCloseLine) { try { this.priceSeries.removePriceLine(this.prevCloseLine); } catch { /* series replaced */ } }
    this.prevCloseLine = null;
    if (this.prevClose === null) return;
    this.prevCloseLine = this.priceSeries.createPriceLine({
      price: this.prevClose, color: COLORS.prevClose, lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: "Prev close",
    });
  }

  /** Intraday session marks and previous close for the loaded K lines (none on daily and longer intervals). */
  private applySessions(): void {
    const d = this.data, intraday = !!this.meta?.intraday && !!d?.time.length;
    const layout = intraday ? sessionLayout(d!.time) : null;
    this.sessions.forEach((m) => m.setData(intraday ? d!.time : [], layout));
    const pc = intraday ? previousClose(d!.time, d!.close, this.rangeInfo?.base) : null;
    if (pc !== this.prevClose) { this.prevClose = pc; this.applyPrevClose(); }
  }

  // ---------------------------------------------------------------- strategy marks
  /** Markers (strategy backtest entries / exits). Only markers on K lines that exist in the loaded data are drawn. */
  setMarkers(markers: ChartMarker[]): void {
    this.markers = markers;
    this.applyMarkers();
  }

  /** Lines on the price pane (replacing the previous ones). */
  setSegments(segments: ChartSegment[]): void {
    this.segments = segments;
    this.applySegments();
  }

  /** The volume profile and its levels (the toolbar's Volume profile). */
  setVolumeProfile(on: boolean): void {
    this.profileOn = on;
    if (!on) this.supportAnchor = null;
    this.scheduleSupport();
  }

  private get supportActive(): boolean { return this.profileOn; }

  /** Make K line `i` the current one for the volume profile (the latest, or the one already picked: back to the latest). */
  private pickSupportAnchor(i: number): void {
    const t = this.data?.time;
    if (!t?.length) return;
    const time = t[Math.max(0, Math.min(t.length - 1, i))];
    this.supportAnchor = time === t[t.length - 1] || time === this.supportAnchor ? null : time;
    this.scheduleSupport();
  }

  /** Recomputed once a frame at most (scrolling and zooming move the visible range many times a second). */
  private scheduleSupport(): void {
    if (this.supportRaf) return;
    this.supportRaf = requestAnimationFrame(() => { this.supportRaf = 0; this.applySupport(); });
  }

  /** The volume profile of the K lines from the left edge of the view to the current K line (at least MIN_BARS) and
   *  its levels below that K line's close, drawn from the profile's first K line on to the latest. */
  private applySupport(): void {
    const d = this.data, n = d?.time.length ?? 0;
    type Line = { t1: number; price: number; color: string; title: string };
    const lines: Line[] = [];
    let drawing: SupportDrawing | null = null;
    if (this.supportActive && d && n) {
      let to = this.supportAnchor === null ? n - 1 : this.timeIndex.get(this.supportAnchor);
      if (to === undefined) { this.supportAnchor = null; to = n - 1; }
      const vis = this.main.timeScale().getVisibleLogicalRange();
      const left = vis ? Math.max(0, Math.ceil(vis.from)) : 0;
      const from = Math.max(0, Math.min(left, to - MIN_BARS + 1));
      const vp = this.profileOn ? profileLevels(d, from, to) : null;
      for (const lv of vp?.levels ?? []) {
        lines.push({ t1: d.time[vp!.profile.from], price: lv.price, color: lv.color, title: `${lv.name}${lv.poc ? " · POC" : ""} · ${(lv.share * 100).toFixed(1)}%` });
      }
      drawing = {
        profile: vp?.profile ?? null, levels: vp?.levels ?? [],
        anchor: this.supportAnchor === null ? null
          : { at: to, label: `Volume profile as of ${barTime(d.time[to], !!this.meta?.intraday)} · click it again or Esc: latest` },
      };
    }
    this.profileMarks.setData(drawing);
    try {
      while (this.supportPool.length < lines.length) {
        this.supportPool.push(this.main.addLineSeries({
          lineWidth: 2, lineStyle: 2, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null,
        }));
      }
      const precision = d && n && d.close[n - 1] < 1 ? 4 : 2;
      this.supportPool.forEach((s, k) => {
        const g = lines[k];
        if (!g || !d) { s.setData([]); s.applyOptions({ lastValueVisible: false, title: "" }); return; }
        s.applyOptions({ color: g.color, lastValueVisible: true, title: g.title, priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision } });
        const t2 = d.time[n - 1];
        s.setData(g.t1 < t2 ? [{ time: g.t1 as Time, value: g.price }, { time: t2 as Time, value: g.price }] : []);
      });
    } catch (e) { console.error("chart support:", e); }   // an overlay must never break the chart
  }

  private applySegments(): void {
    for (const s of this.segmentSeries) { try { this.main.removeSeries(s); } catch { /* already gone */ } }
    this.segmentSeries = [];
    const d = this.data;
    if (!d?.time.length) return;
    const precision = d.close[d.close.length - 1] < 1 ? 4 : 2;
    try {
      for (const g of this.segments) {
        // only K lines of the chart (no extra time points), left to right
        if (!this.timeIndex.has(g.t1) || !this.timeIndex.has(g.t2) || g.t1 >= g.t2) continue;
        const s = this.main.addLineSeries({
          color: g.color, lineWidth: g.width ?? 1, lineStyle: g.dashed ? 2 : 0, priceLineVisible: false,
          lastValueVisible: !!g.title, title: g.title ?? "", crosshairMarkerVisible: false,
          autoscaleInfoProvider: () => null,          // never stretches the price scale
          priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision },
        });
        s.setData([{ time: g.t1 as Time, value: g.p1 }, { time: g.t2 as Time, value: g.p2 }]);
        this.segmentSeries.push(s);
      }
    } catch (e) { console.error("chart segments:", e); }   // an overlay must never break the chart
  }

  /** Markers on the MACD pane (the strategy's MACD entries). */
  setMacdMarkers(markers: ChartMarker[]): void {
    this.macdMarkers = markers;
    this.applyMarkers();
  }

  /** The strategy's standardised MACD gap on the MACD pane in place of the MACD lines (null = the MACD lines). */
  setMacdZ(z: MacdZ | null): void {
    this.macdZ = z;
    this.applyMacdZ();
  }

  private applyMacdZ(): void {
    const z = this.macdZ, on = !!z && !!this.data?.time.length;
    [this.macdHist, this.macdLine, this.macdSignal].forEach((s) => s.applyOptions({ visible: !on }));
    [this.zHist, this.zThr, this.zMacdLine, this.zMacdSignal].forEach((s) => s.applyOptions({ visible: on }));
    if (!on) { [this.zHist, this.zThr, this.zMacdLine, this.zMacdSignal].forEach((s) => s.setData([])); this.applyMarkers(); return; }
    // only the chart's own K lines: the panes stay aligned K line for K line
    const hist: Point[] = [], thr: Point[] = [];
    z!.time.forEach((t, i) => {
      if (!this.timeIndex.has(t)) return;
      const v = z!.z[i], th = z!.thr[i];
      if (Number.isFinite(v)) {
        const color = v < 0 ? (Number.isFinite(th) && v <= th ? COLORS.histDownStrong : COLORS.histDownWeak) : COLORS.histUpWeak;
        hist.push({ time: t as Time, value: v, color });
      }
      if (Number.isFinite(th)) thr.push({ time: t as Time, value: th });
    });
    this.zHist.setData(hist);
    this.zThr.setData(thr);
    // the MACD lines: one factor for the whole history, so the typical (98th percentile) size of the lines matches that
    // of the z-score bars - a straight multiple keeps their shape, their crossings and their zero at z = 0
    const d = this.data!, abs = (a: number[]) => a.filter(Number.isFinite).map(Math.abs).sort((x, y) => x - y);
    const p98 = (a: number[]) => (a.length ? a[Math.floor(0.98 * (a.length - 1))] : NaN);
    const zs = p98(abs(hist.map((x) => x.value as number)));
    const ls = p98(abs([...d.macd, ...(d.macd_signal ?? [])].map((v) => (v === null || v === undefined ? NaN : v))));
    this.zLineK = zs > 0 && ls > 0 ? zs / ls : 1;
    const scaled = (col: (number | null)[] | undefined) => d.time.map((t, i) => {
      const v = col?.[i];
      return v === null || v === undefined || !Number.isFinite(v) ? { time: t as Time } : { time: t as Time, value: v * this.zLineK };
    });
    this.zMacdLine.setData(scaled(d.macd));
    this.zMacdSignal.setData(scaled(d.macd_signal));
    this.macdChart.priceScale("right").applyOptions({ autoScale: true });
    this.applyMarkers();
  }

  private applyMarkers(): void {
    const put = (s: AnySeries | undefined, list: ChartMarker[]) => {
      if (!s) return;
      const shown = list.filter((m) => this.timeIndex.has(m.time)).sort((a, b) => a.time - b.time);
      try {
        s.setMarkers(shown.map(({ tip: _tip, ...m }) => ({ ...m, time: m.time as Time })) as SeriesMarker<Time>[]);
      } catch (e) { console.error("chart markers:", e); }   // an overlay must never break the chart
    };
    put(this.priceSeries, this.markers);
    put(this.macdZ ? this.zHist : this.macdLine, this.macdMarkers);
    if (this.macdZ) put(this.macdLine, []);
    else put(this.zHist, []);
  }

  /** Candles centred in their own area, with extra top room so the legend overlay doesn't sit on the highs
   *  (and the volume band below when shown). */
  private applyPriceMargins(): void {
    const vol = this.enabled.has("volume");
    const margins = { top: 0.16, bottom: vol ? 0.28 : 0.12 };
    this.priceSeries.priceScale().applyOptions({ scaleMargins: margins });
    // the VIX spans the same band as the candles (clear of the volume bars)
    this.vixSeries?.priceScale().applyOptions({ scaleMargins: margins });   // not created yet on the first call
  }

  /** Lowest low / highest high of the bars in view. */
  private visibleExtent(): { min: number; max: number } | null {
    const d = this.data;
    const r = this.main.timeScale().getVisibleLogicalRange();
    if (!d || !r || !d.time.length) return null;
    const from = Math.max(0, Math.floor(r.from));
    const to = Math.min(d.time.length - 1, Math.ceil(r.to));
    let min = Infinity;
    let max = -Infinity;
    for (let i = from; i <= to; i++) {
      if (d.low[i] < min) min = d.low[i];
      if (d.high[i] > max) max = d.high[i];
    }
    return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
  }

  // ---------------------------------------------------------------- view controls
  /** Fit both axes: the selected range (its start -> the latest bar) with auto-scaled, centred prices on every
   *  pane - undoes zooming, scrolling and price-axis drags. */
  fitView(): void {
    this.showFrom(this.viewStart);
  }

  /** Zoom both axes around the centre of the view: factor < 1 zooms in, > 1 zooms out. */
  zoom(factor: number): void {
    const ts = this.main.timeScale();
    const r = ts.getVisibleLogicalRange();
    if (r) {
      const c = (r.from + r.to) / 2;
      const half = Math.max(5, ((r.to - r.from) / 2) * factor);
      ts.setVisibleLogicalRange({ from: c - half, to: c + half });
    }
    // Zooming out widens the time range, which already rescales prices to the wider view; the price axis itself
    // zooms out at most 1.5x (zoom in: down to 0.2x).
    const z = Math.min(1.5, Math.max(0.2, this.yZoom * factor));
    this.yZoom = Math.abs(z - 1) < 1e-6 ? 1 : z;
    this.main.priceScale("right").applyOptions({ autoScale: true });
  }

  private syncCharts(): void {
    // Scrolled past the oldest bar (blank space on the left) -> ask for older data.
    this.main.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (range && range.from < -2 && this.data) this.cb.onNeedOlder();
      if (this.supportActive) this.scheduleSupport();   // they cover the K lines on screen
    });

    let syncing = false;
    this.charts.forEach((src) => {
      src.timeScale().subscribeVisibleLogicalRangeChange((range: LogicalRange | null) => {
        if (syncing || !range) return;
        syncing = true;
        this.charts.forEach((dst) => dst !== src && dst.timeScale().setVisibleLogicalRange(range));
        syncing = false;
      });
    });

    const pairs: [IChartApi, () => AnySeries, string][] = [
      [this.main, () => this.priceSeries, "close"],
      [this.rsiChart, () => this.rsiSeries, "rsi"],
      // with the z-score view the MACD value belongs to the lines' own scale, not the z-score axis
      [this.macdChart, () => (this.macdZ ? this.zMacdLine : this.macdLine), "macd"],
    ];
    let xSyncing = false;
    pairs.forEach(([src]) => {
      src.subscribeCrosshairMove((param: MouseEventParams) => {
        if (xSyncing) return;
        xSyncing = true;
        try {
          const t = param.time as number | undefined;
          this.hoverTime = t;
          pairs.forEach(([dst, seriesFn, col]) => {
            if (dst === src) return;
            const i = t === undefined ? undefined : this.timeIndex.get(t);
            let v = i === undefined || !this.data ? null : this.data[col][i];
            if (v !== null && v !== undefined && dst === this.macdChart && this.macdZ) v *= this.zLineK;   // the scaled lines
            if (t === undefined || v === null || v === undefined) dst.clearCrosshairPosition();
            else dst.setCrosshairPosition(v, t as Time, seriesFn());
          });
          this.emitLegend(t === undefined ? undefined : this.timeIndex.get(t));
        } finally {
          xSyncing = false;
        }
      });
    });
  }

  // ---------------------------------------------------------------- data
  private point(i: number, kind: PointKind): Point {
    const d = this.data!;
    const time = d.time[i] as Time;
    switch (kind) {
      case "price":
        return this.type === "line"
          ? { time, value: d.close[i] }
          : { time, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i] };
      case "bbFill": {
        const u = d.bb_upper[i], l = d.bb_lower[i];
        return u === null || l === null || u === undefined || l === undefined ? { time } : { time, upper: u, lower: l };
      }
      case "vol":
        return { time, value: d.volume[i], color: d.close[i] >= d.open[i] ? COLORS.upVol : COLORS.downVol };
      case "macdHist": {
        const v = d.macd_hist[i];
        if (v === null || v === undefined) return { time };
        const prev = i > 0 ? d.macd_hist[i - 1] : null;
        const growing = prev === null || Math.abs(v) >= Math.abs(prev);
        const color = v >= 0
          ? (growing ? COLORS.histUpStrong : COLORS.histUpWeak)
          : (growing ? COLORS.histDownStrong : COLORS.histDownWeak);
        return { time, value: v, color };
      }
      default: {
        const v = d[kind]?.[i];
        return v === null || v === undefined ? { time } : { time, value: v };
      }
    }
  }

  private seriesPlan(): [AnySeries, PointKind][] {
    return [
      [this.priceSeries, "price"],
      [this.volSeries, "vol"],
      [this.bbFill, "bbFill"],
      ...this.overlaySeries.map((o): [AnySeries, PointKind] => [o.series, o.col]),
      [this.vixSeries, "vix"],
      [this.rsiSeries, "rsi"],
      [this.macdHist, "macdHist"],
      [this.macdLine, "macd"],
      [this.macdSignal, "macd_signal"],
    ];
  }

  /** Replace all data, or (if only the live tail moved) update the last few bars in place. */
  setData(payload: BarsPayload, { fit = false, replace = false, key }: SetDataOptions): void {
    const cols = (payload.columns.time ? payload.columns : null) as BarColumns | null;
    const n = cols ? cols.time.length : 0;
    const old = this.data;
    const sameKey = this.meta?.key === key;
    const canIncrement = !replace && sameKey && !!old && n > 0 && old.time.length > 0
      && cols!.time[0] === old.time[0]
      && n >= old.time.length && n - old.time.length <= 5
      && cols!.time[old.time.length - 1] === old.time[old.time.length - 1];

    this.data = cols;
    this.params = payload.params;
    this.meta = { key, symbol: payload.symbol, intraday: payload.intraday };
    this.rangeInfo = { range: payload.range, viewStart: payload.view_start, base: payload.range_base,
      last: payload.range_last };
    this.ticked = false;
    this.timeIndex = new Map((cols?.time ?? []).map((t, i) => [t, i]));
    if (!sameKey) this.supportAnchor = null;      // another symbol / interval: back to its latest K line
    this.scheduleSupport();

    if (!cols || !n) {
      this.seriesPlan().forEach(([s]) => s.setData([]));
      this.applyMarkers();
      this.applySegments();
      this.applySessions();
      this.emitLegend();
      this.emitRange();
      return;
    }

    this.applyFormat();

    if (canIncrement) {
      const from = old!.time.length - 1;
      this.seriesPlan().forEach(([s, kind]) => {
        for (let i = from; i < n; i++) s.update(this.point(i, kind));
      });
    } else {
      const prevRange = this.main.timeScale().getVisibleLogicalRange();
      // Older bars were prepended (scroll-back load): keep the same bars on screen.
      const shift = sameKey && old && !fit ? this.timeIndex.get(old.time[0]) : undefined;
      this.seriesPlan().forEach(([s, kind]) => {
        const arr = new Array(n);
        for (let i = 0; i < n; i++) arr[i] = this.point(i, kind);
        s.setData(arr);
      });
      if (shift && shift > 0 && prevRange) {
        this.main.timeScale().setVisibleLogicalRange({ from: prevRange.from + shift, to: prevRange.to + shift });
      } else if (fit || !sameKey || !old || cols.time[0] !== old.time[0]) {
        this.showFrom(payload.view_start);
      }
      this.applyMarkers();
      this.applySegments();
    }
    if (this.macdZ && !canIncrement) this.applyMacdZ();
    this.applySessions();
    this.emitLegend();
    this.emitRange();
    this.drawTip();
  }

  /**
   * Fold a live trade into the current candle (or open the next one). Indicators for a new bar are filled
   * in by the next REST refresh (triggered when Alpaca closes each minute bar). Returns true if drawn.
   */
  applyTick(tick: { time: number; price: number; hi: number; lo: number }, tf: Timeframe, extended: boolean): boolean {
    const d = this.data;
    if (!d || !this.meta || !Number.isFinite(tick.price)) return false;
    if (this.meta.intraday && !extended && !inRegularSession(tick.time)) return false;
    const n = d.time.length;
    const last = d.time[n - 1];
    const bucket = bucketFor(tick.time, last, tf);
    if (bucket === null || bucket < last) return false;

    if (bucket === last) {
      const i = n - 1;
      d.high[i] = Math.max(d.high[i], tick.hi);
      d.low[i] = Math.min(d.low[i], tick.lo);
      d.close[i] = tick.price;
      this.priceSeries.update(this.point(i, "price"));
    } else {
      Object.keys(d).forEach((k) => (d[k] as (number | null)[]).push(null));
      const i = n;
      d.time[i] = bucket;
      d.open[i] = tick.price;
      d.high[i] = tick.hi;
      d.low[i] = tick.lo;
      d.close[i] = tick.price;
      d.volume[i] = 0;
      this.timeIndex.set(bucket, i);
      this.seriesPlan().forEach(([s, kind]) => s.update(this.point(i, kind)));
    }
    if (this.hoverTime === undefined) this.emitLegend();
    if (this.supportActive && this.supportAnchor === null) this.scheduleSupport();   // the current K line moved
    this.ticked = true;
    this.emitRange();
    this.drawTip();
    return true;
  }

  /** Initial view: from the range's start date to the latest bar (older history stays scrollable), prices
   *  auto-scaled and centred on every pane (a dragged price axis or zoom is reset). */
  private showFrom(viewStart?: number): void {
    this.viewStart = viewStart;
    this.yZoom = 1;
    this.charts.forEach((c) => c.priceScale("right").applyOptions({ autoScale: true }));
    const t = this.data?.time;
    if (!t?.length) return;
    const i = viewStart == null ? 0 : t.findIndex((x) => x >= viewStart);
    if (i <= 0) {
      this.main.timeScale().fitContent();
      return;
    }
    this.main.timeScale().setVisibleLogicalRange({ from: i - 0.5, to: t.length - 1 + 3 });
  }

  private applyFormat(): void {
    const d = this.data!;
    const last = d.close[d.close.length - 1];
    const precision = last < 1 ? 4 : 2;
    const priceFormat = { type: "price" as const, precision, minMove: 1 / 10 ** precision };
    this.priceSeries.applyOptions({ priceFormat });
    this.overlaySeries.forEach((o) => o.series.applyOptions({ priceFormat }));
    const intraday = this.meta!.intraday;
    this.charts.forEach((c) => c.applyOptions({
      localization: { timeFormatter: (t: Time) => barTime(t as number, intraday) },
      // intraday: a new trading day's tick reads "Tue 12/9" (not just "9"); times and longer spans as the library
      timeScale: { timeVisible: intraday, tickMarkFormatter: intraday ? dayTick : () => null },
    }));
    this.applyVixVisible();
  }

  // ---------------------------------------------------------------- options
  setType(type: ChartType): void {
    if (type === this.type) return;
    this.type = type;
    const range = this.main.timeScale().getVisibleLogicalRange();
    this.createPriceSeries();
    if (this.data) {
      const n = this.data.time.length;
      const arr = new Array(n);
      for (let i = 0; i < n; i++) arr[i] = this.point(i, "price");
      this.priceSeries.setData(arr);
      this.applyFormat();
      if (range) this.main.timeScale().setVisibleLogicalRange(range);
    }
  }

  /** Show/hide overlays, the VIX and volume; the RSI / MACD panes are shown/hidden by React. */
  setIndicators(enabled: Set<IndicatorKey>): void {
    this.enabled = new Set(enabled);
    this.overlaySeries.forEach((o) => o.series.applyOptions({ visible: this.enabled.has(o.key) }));
    this.volSeries.applyOptions({ visible: this.enabled.has("volume") });
    this.applyVixVisible();
    this.bbFill.applyOptions({ visible: this.enabled.has("bb") });
    this.applyPriceMargins();
    // Only the bottom-most visible pane shows the time axis (panes: price, RSI, MACD).
    const bottom = this.enabled.has("macd") ? this.macdChart : this.enabled.has("rsi") ? this.rsiChart : this.main;
    this.charts.forEach((c) => c.applyOptions({ timeScale: { visible: c === bottom } }));
    this.emitLegend();
  }

  /** The VIX is a daily close: on intraday intervals it would be a flat line with a step at each day, so it is not
   *  drawn there (its value stays in the legend). */
  private applyVixVisible(): void {
    this.vixSeries.applyOptions({ visible: this.enabled.has("vix") && !this.meta?.intraday });
  }

  // ---------------------------------------------------------------- legend
  private emitRange(): void {
    const d = this.data;
    const r = this.rangeInfo;
    const last = !this.ticked && r?.last ? r.last.close : undefined;
    this.cb.onRange?.(d && r && this.meta && d.time.length
      ? buildRangeChange(d, r.range, r.viewStart, r.base, this.meta.intraday, last) : null);
  }

  private emitLegend(idx?: number): void {
    const d = this.data;
    if (!d || !this.meta || !this.params || !d.time.length) {
      this.cb.onLegend(null);
      return;
    }
    const i = idx ?? d.time.length - 1;
    this.cb.onLegend(buildLegend(d, i, this.meta.symbol, this.meta.intraday, this.params, this.enabled));
  }
}
