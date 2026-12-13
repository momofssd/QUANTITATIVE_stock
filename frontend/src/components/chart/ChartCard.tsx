/** The "Chart" card: title + the selected range's gain / loss + status note, toolbar, chart. */
import { forwardRef, useEffect, useMemo, useState, type ReactNode } from "react";
import { freeFibSegments, type FreeFib } from "../../chart/fibonacci";
import { useFibDrawings } from "../../hooks/useFibDrawings";
import type { ChartMarker, ChartSegment, MacdZ, TipLine } from "../../chart/ChartEngine";
import type { RangeChange } from "../../chart/legend";
import { feedName } from "../../config/feeds";
import { TF_LABEL } from "../../config/timeframes";
import type { YearReturn } from "../../hooks/useAnnualReturns";
import type { BarsState, ChartOverlay } from "../../hooks/useBars";
import type { ChartSettings } from "../../hooks/useChartSettings";
import type { BarColumns } from "../../types/api";
import { barTime, dirClass, pct, price, signed } from "../../lib/format";

/** The calendar year the chart's custom date range is exactly (Jan 1 to Dec 31, or Jan 1 to now), else null. */
function yearShown(s: ChartSettings): number | null {
  const m = s.range === "CUSTOM" ? /^(\d{4})-01-01$/.exec(s.from) : null;
  if (!m) return null;
  return s.to === `${m[1]}-12-31` || (!s.to && Number(m[1]) === new Date().getFullYear()) ? Number(m[1]) : null;
}

/** "1Y  +$51.20 (+17.35%)  from 295.03 · close 11/20/2025" */
function RangeBadge({ rc }: { rc: RangeChange }) {
  return (
    <span className={`range-chg ${dirClass(rc.change)}`}
      title={`${rc.label}: from ${price(rc.base)} (${rc.baseLabel}) to ${price(rc.last)}`}>
      <span className="rc-k">{rc.label}</span>
      <b>{signed(rc.change)} ({pct(rc.changePct)})</b>
      <small>from {price(rc.base)} · {rc.baseLabel}</small>
    </span>
  );
}
import { AnnualReturns } from "./AnnualReturns";
import { ChartToolbar } from "./ChartToolbar";
import { PriceChart, type PriceChartHandle } from "./PriceChart";

interface Props {
  settings: ChartSettings;
  bars: BarsState | null;
  overlay: ChartOverlay;
  busyNote: string | null;
  onNeedOlder: () => void;
  onDateError: (msg: string | null) => void;
  /** Last 10 calendar years' returns (null until loaded). */
  annual: { rows: YearReturn[] | null; loading: boolean };
  /** what the strategy backtest draws on the K lines */
  marks?: {
    markers: ChartMarker[];
    /** marks on the MACD pane, and what they are (added to the pane's label) */
    macdMarkers?: ChartMarker[];
    macdNote?: string;
    /** the strategy's standardised MACD gap: the MACD pane shows it instead of the MACD lines */
    macdZ?: MacdZ | null;
    /** lines on the price pane (the Fibonacci drawing's swings and levels) */
    segments?: ChartSegment[];
    /** a slim row between the toolbar and the chart (the latest K line's state) */
    status: ReactNode;
    /** the tooltip over the current K line */
    nowTip?: ((bars: BarColumns, symbol: string) => TipLine[] | null) | null;
  };
}

function chartNote(bars: BarsState | null): string {
  const d = bars?.payload;
  if (!d || !d.count || !d.columns.time) return "";
  const parts = [
    `${d.count.toLocaleString()} bars since ${barTime(d.columns.time[0], false)}`,
    TF_LABEL[d.timeframe], feedName(d.feed), "ET",
  ];
  if (d.has_more) parts.push("scroll left for more");
  if (d.truncated) parts.push("bar limit reached");
  return parts.join(" · ");
}

export const ChartCard = forwardRef<PriceChartHandle, Props>(function ChartCard(
  { settings, bars, overlay, busyNote, onNeedOlder, onDateError, annual, marks },
  ref,
) {
  const p = bars?.payload.params;
  const [range, setRange] = useState<RangeChange | null>(null);
  // Fibonacci drawn by two clicks: what is being drawn (null = nothing), whether its first point is placed, and the
  // saved drawings of this symbol
  const [drawMode, setDrawMode] = useState<FreeFib["kind"] | null>(null);
  const [drawHalf, setDrawHalf] = useState(false);
  const drawings = useFibDrawings(bars?.payload.symbol);
  const startDraw = (k: FreeFib["kind"] | null) => { setDrawHalf(false); setDrawMode((m) => (m === k ? null : k)); };
  useEffect(() => {
    if (!drawMode) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setDrawMode(null); setDrawHalf(false); } };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [drawMode]);
  const time = bars?.payload.columns.time;
  const segments = useMemo(() => {
    const own = time?.length ? drawings.list.flatMap((f) => freeFibSegments(f, time)) : [];
    return own.length ? [...(marks?.segments ?? []), ...own] : marks?.segments;
  }, [drawings.list, time, marks?.segments]);
  return (
    <section className="card chart-card">
      <div className="card-title">
        <h2>Chart{range && <RangeBadge rc={range} />}</h2>
        <div className="ct-right">
          <span className="note">{busyNote ?? chartNote(bars)}</span>
        </div>
      </div>
      <ChartToolbar s={settings} onDateError={onDateError}
        draw={{ mode: drawMode, start: startDraw, count: drawings.list.length, undo: drawings.undo, clear: drawings.clear }} />
      {marks?.status}
      <div className="fib-draw-wrap">
        {drawMode && (
          <div className="fib-draw-hint">
            {drawHalf ? `Click the second point (${drawMode === "retrace" ? "0%" : "100%"}).` : `Click the first point (${drawMode === "retrace" ? "100%" : "0%"}) on the chart.`}
            {" "}It goes to a candle's high or low when you click near one. Esc cancels.
          </div>
        )}
        <PriceChart
          ref={ref} bars={bars} chartType={settings.chartType} enabled={settings.enabledSet} overlay={overlay}
          rsiLabel={`RSI (${p?.rsi ?? settings.params.rsi})`}
          macdLabel={marks?.macdZ ? marks.macdNote ?? "MACD gap z-score"
            : `MACD (${(p?.macd ?? settings.params.macd).join(", ")})${marks?.macdNote ? ` · ${marks.macdNote}` : ""}`}
          onNeedOlder={onNeedOlder} onRange={setRange}
          markers={marks?.markers} macdMarkers={marks?.macdMarkers} macdZ={marks?.macdZ} segments={segments} volProfile={settings.volProfile} nowTip={marks?.nowTip}
          drawMode={drawMode} onDrawStart={() => setDrawHalf(true)} onDraw={(f) => { setDrawMode(null); setDrawHalf(false); drawings.add(f); }}
        />
      </div>
      <AnnualReturns rows={annual.rows} loading={annual.loading} active={yearShown(settings)}
        onPick={(y, ytd) => { onDateError(null); settings.actions.setCustomRange(`${y}-01-01`, ytd ? "" : `${y}-12-31`); }} />
    </section>
  );
});
