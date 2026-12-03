/**
 * Portfolio value over time for the three weekly-DCA series (your mix, 100% SPY, 100% QQQ) and the money put in.
 * One $ axis, linear or logarithmic (log shows growth rates as slopes - the default for windows over 10 years, where
 * one line can be many times the others). The legend above shows each line's value on the hovered day (the last day
 * otherwise); the price-scale labels name each line at its last value. Every session fits the width (30 years too).
 */
import {
  createChart, CrosshairMode, LineStyle, PriceScaleMode, type IChartApi, type ISeriesApi, type Time,
} from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import { FONT_FAMILY } from "../../chart/theme";
import type { DcaResult, DcaSeriesKey } from "../../types/api";

/** Categorical slots 1-3 (validated: CVD-separated on white); the invested line is a neutral dashed gray. */
export const SERIES_COLOR: Record<DcaSeriesKey, string> = { portfolio: "#257de0", spy: "#f47230", qqq: "#00b894" };
export const INVESTED_COLOR = "#8a8a8a";

const money = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
type Key = DcaSeriesKey | "invested";
const ORDER: Key[] = ["portfolio", "spy", "qqq", "invested"];

export function DcaChart({ r }: { r: DcaResult }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const [hover, setHover] = useState<number | null>(null);   // index into r.curve.date
  const [log, setLog] = useState(false);
  useEffect(() => setLog(r.window.years > 10), [r]);
  const labels: Record<Key, string> = {
    portfolio: r.series.find((s) => s.key === "portfolio")?.label ?? "Your mix",
    spy: "100% SPY", qqq: "100% QQQ", invested: "Money put in",
  };

  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true,
      layout: { background: { color: "#ffffff" }, textColor: "#555", fontSize: 11, fontFamily: FONT_FAMILY,
        attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: "#f1f1f1" } },
      rightPriceScale: { borderColor: "#d8d8d8", scaleMargins: { top: 0.06, bottom: 0.02 } },
      timeScale: { borderColor: "#d8d8d8", minBarSpacing: 0.01 },
      crosshair: { mode: CrosshairMode.Magnet, vertLine: { color: "#9a9a9a", labelBackgroundColor: "#333" },
        horzLine: { color: "#9a9a9a", labelBackgroundColor: "#333" } },
      localization: { priceFormatter: money },
      handleScroll: false, handleScale: false,
    });
    chart.current = c;
    const index = new Map(r.curve.date.map((d, i) => [d, i]));
    const add = (key: Key): ISeriesApi<"Line"> => {
      const invested = key === "invested";
      const s = c.addLineSeries({
        color: invested ? INVESTED_COLOR : SERIES_COLOR[key as DcaSeriesKey], lineWidth: 2,
        lineStyle: invested ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false,
        title: invested ? "Put in" : key === "portfolio" ? "Mix" : key.toUpperCase(),
        crosshairMarkerRadius: 4,
      });
      s.setData(r.curve.date.map((d, i) => ({ time: d as Time, value: r.curve[key][i] })));
      return s;
    };
    // drawn back to front: invested underneath, your mix on top
    [...ORDER].reverse().forEach(add);
    c.timeScale().fitContent();
    c.subscribeCrosshairMove((p) => {
      const t = p.time as string | undefined;
      setHover(t !== undefined && index.has(t) ? index.get(t)! : null);
    });
    return () => {
      c.remove();
      chart.current = null;
    };
  }, [r]);

  useEffect(() => {
    chart.current?.priceScale("right").applyOptions({
      mode: log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
  }, [log, r]);

  const i = hover ?? r.curve.date.length - 1;
  return (
    <div className="dca-chart">
      <div className="dca-legend" aria-live="polite">
        <label className="check dca-log" title="Logarithmic axis: equal slopes = equal growth rates">
          <input type="checkbox" checked={log} onChange={(e) => setLog(e.target.checked)} /> Log scale
        </label>
        <span className="dca-legend-date">{r.curve.date[i]}</span>
        {ORDER.map((k) => (
          <span key={k} className="dca-legend-item">
            <i className={`dca-swatch ${k === "invested" ? "dashed" : ""}`}
              style={{ background: k === "invested" ? undefined : SERIES_COLOR[k as DcaSeriesKey],
                borderColor: k === "invested" ? INVESTED_COLOR : undefined }} />
            {labels[k]} <b>{money(r.curve[k][i])}</b>
          </span>
        ))}
      </div>
      <div ref={box} className="dca-chart-box" role="img"
        aria-label={`Value of weekly purchases over time: ${ORDER.map((k) => `${labels[k]} ${money(r.curve[k][r.curve.date.length - 1])}`).join(", ")}`} />
    </div>
  );
}
