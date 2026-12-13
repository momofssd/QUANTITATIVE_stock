/** Range buttons, interval select, chart type, indicators menu, Fibonacci drawing, extended hours, custom date range. */
import { useEffect, useState } from "react";
import { isIntraday, RANGE_BUTTONS, RANGE_TFS, TF_LABEL } from "../../config/timeframes";
import type { ChartType } from "../../chart/ChartEngine";
import { FIB_SWINGS, type FibMode, type FibSwing, type FreeFib } from "../../chart/fibonacci";
import type { ChartSettings } from "../../hooks/useChartSettings";
import type { Timeframe } from "../../types/api";
import { IndicatorMenu } from "./IndicatorMenu";

const TYPES: { key: ChartType; label: string; title: string }[] = [
  { key: "candles", label: "Candle", title: "Candlestick (K-line)" },
  { key: "bars", label: "OHLC", title: "OHLC bars" },
  { key: "line", label: "Line", title: "Line" },
];

const FIB_LABEL: Record<FibMode, [string, string]> = {
  off: ["Off", "No Fibonacci drawing"],
  retrace: ["Retracement", "The latest up-leg (swing low → highest high since) and its 38.2 / 50 / 61.8 / 78.6% retracements"],
  extend: ["Extension", "The latest completed down-leg (swing high → swing low) and its 127.2 / 161.8 / 200% extensions below that low"],
  both: ["Both", "The retracement and the extension swings together"],
};

/** Fibonacci drawn by two clicks: the tool picked (null = none), pick / unpick one, the saved drawings of the symbol */
export interface DrawControls {
  mode: FreeFib["kind"] | null;
  start: (k: FreeFib["kind"]) => void;
  count: number;
  undo: () => void;
  clear: () => void;
}

export function ChartToolbar({ s, onDateError, draw }: { s: ChartSettings; onDateError: (msg: string | null) => void; draw?: DrawControls }) {
  const [from, setFrom] = useState(s.from);
  const [to, setTo] = useState(s.to);
  useEffect(() => {
    setFrom(s.from);
    setTo(s.to);
  }, [s.from, s.to]);

  const intraday = isIntraday(s.timeframe);
  const applyDates = () => {
    if (!from) return;
    if (to && to <= from) {
      onDateError("End date must be after the start date.");
      return;
    }
    onDateError(null);
    s.actions.setCustomRange(from, to);
  };

  return (
    <div className="toolbar">
      <div className="seg" role="group" aria-label="Range">
        {RANGE_BUTTONS.map((r) => (
          <button key={r.key} className={s.range === r.key ? "on" : ""} onClick={() => s.range !== r.key && s.actions.setRange(r.key)}>
            {r.label}
          </button>
        ))}
      </div>

      <label className="field">
        <span>Interval</span>
        <select value={s.timeframe} onChange={(e) => s.actions.setTimeframe(e.target.value as Timeframe)}>
          {RANGE_TFS[s.range].map((tf) => <option key={tf} value={tf}>{TF_LABEL[tf]}</option>)}
        </select>
      </label>

      <div className="seg seg-sm" role="group" aria-label="Chart type">
        {TYPES.map((t) => (
          <button key={t.key} title={t.title} className={s.chartType === t.key ? "on" : ""} onClick={() => s.actions.setChartType(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      <IndicatorMenu
        timeframe={s.timeframe} params={s.params} enabled={s.enabledSet}
        onToggle={s.actions.toggleIndicator} onAllOff={s.actions.allIndicatorsOff}
        onParams={s.actions.setParams} onReset={s.actions.resetParams}
      />

      <label className="field" title="Draw Fibonacci levels of the latest swing on the chart (a drawing only: the strategy does not use it)">
        <span>Fibonacci</span>
        <select value={s.fib} onChange={(e) => s.actions.setFib(e.target.value as FibMode)}>
          {(Object.keys(FIB_LABEL) as FibMode[]).map((k) => <option key={k} value={k} title={FIB_LABEL[k][1]}>{FIB_LABEL[k][0]}</option>)}
        </select>
        {s.fib !== "off" && (
          <select value={s.fibSwing} aria-label="Fibonacci swing size" title="ZigZag swing size: a swing high / low is confirmed once price reverses this many ATR (14) from it (larger: fewer, bigger swings)"
            onChange={(e) => s.actions.setFibSwing(Number(e.target.value) as FibSwing)}>
            {FIB_SWINGS.map((n) => <option key={n} value={n}>{n} ATR swing</option>)}
          </select>
        )}
      </label>

      <label className="check" title="Volume profile of the K lines on screen up to the current one (the bars on the right: shares traded at each price). V1 / V2 / V3 = the three biggest high-volume prices below the current close, nearest first; % = share of the volume traded there; POC = the most traded price. Click a past K line to see it as of then (click again or Esc: back to the latest). A drawing only: the strategy does not use it">
        <input type="checkbox" checked={s.volProfile} onChange={(e) => s.actions.setVolProfile(e.target.checked)} />
        Volume profile
      </label>

      {draw && (
        <div className="fib-draw" role="group" aria-label="Draw Fibonacci">
          <span>Draw Fib</span>
          <div className="seg seg-sm">
            <button className={draw.mode === "retrace" ? "on" : ""} onClick={() => draw.start("retrace")}
              title="Draw a Fibonacci retracement: click two points on the chart - the first is 100%, the second 0% (23.6 / 38.2 / 50 / 61.8 / 78.6% between)">Retracement</button>
            <button className={draw.mode === "extend" ? "on" : ""} onClick={() => draw.start("extend")}
              title="Draw a Fibonacci extension: click two points on the chart - the first is 0%, the second 100%, and 127.2 / 161.8 / 200% beyond it">Extension</button>
          </div>
          {draw.count > 0 && <>
            <button className="link" onClick={draw.undo} title="Remove the last drawing">Undo</button>
            <button className="link" onClick={draw.clear} title={`Remove all ${draw.count} drawing${draw.count === 1 ? "" : "s"} of this symbol`}>Clear ({draw.count})</button>
          </>}
        </div>
      )}

      <label className="check" title="Include pre-market and after-hours bars on intraday charts" style={{ opacity: intraday ? 1 : 0.5 }}>
        <input type="checkbox" checked={s.extended} disabled={!intraday} onChange={(e) => s.actions.setExtended(e.target.checked)} />
        Extended hours
      </label>

      <div className="custom-range">
        <input type="date" aria-label="From date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span>to</span>
        <input type="date" aria-label="To date" value={to} onChange={(e) => setTo(e.target.value)} />
        <button className="btn btn-ghost" onClick={applyDates} disabled={!from}>Apply</button>
      </div>
    </div>
  );
}
