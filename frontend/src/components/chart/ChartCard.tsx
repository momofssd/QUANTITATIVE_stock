/** The "Chart" card: title + the selected range's gain / loss + status note, toolbar, chart. */
import { forwardRef, useState, type ReactNode } from "react";
import type { ChartMarker, PriceLineDef } from "../../chart/ChartEngine";
import type { RangeChange } from "../../chart/legend";
import { feedName } from "../../config/feeds";
import { TF_LABEL } from "../../config/timeframes";
import type { YearReturn } from "../../hooks/useAnnualReturns";
import type { BarsState, ChartOverlay } from "../../hooks/useBars";
import type { ChartSettings } from "../../hooks/useChartSettings";
import { barTime, dirClass, pct, price, signed } from "../../lib/format";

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
  /** Analysis / Backtest buttons and what they draw on the chart */
  ml?: {
    analyzing: boolean; progress: string | null; onAnalyze: () => void;
    backtest: { on: boolean; enabled: boolean; title: string; onToggle: () => void };
    markers: ChartMarker[]; priceLines: PriceLineDef[]; tip: ((time: number) => ReactNode | null) | null; badge: ReactNode;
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
  { settings, bars, overlay, busyNote, onNeedOlder, onDateError, annual, ml },
  ref,
) {
  const p = bars?.payload.params;
  const [range, setRange] = useState<RangeChange | null>(null);
  return (
    <section className="card chart-card">
      <div className="card-title">
        <h2>Chart{range && <RangeBadge rc={range} />}</h2>
        <div className="ct-right">
          <span className="note">{busyNote ?? chartNote(bars)}</span>
          {ml && (
            <>
              <button className="btn btn-primary btn-analyze" onClick={ml.onAnalyze} disabled={ml.analyzing}
                title="Train on up to 5,000 completed K lines of this symbol and interval (on this device) and find what preceded +1.5 to +3 ATR moves">
                {ml.analyzing ? <><span className="spinner spinner-sm" /> {ml.progress ?? "Training…"}</> : "Analysis"}
              </button>
              <button className={`btn ${ml.backtest.on ? "btn-primary" : "btn-outline"}`} onClick={ml.backtest.onToggle}
                disabled={!ml.backtest.enabled} title={ml.backtest.title} aria-pressed={ml.backtest.on}>
                Backtest
              </button>
            </>
          )}
        </div>
      </div>
      <ChartToolbar s={settings} onDateError={onDateError} />
      <PriceChart
        ref={ref} bars={bars} chartType={settings.chartType} enabled={settings.enabledSet} overlay={overlay}
        rsiLabel={`RSI (${p?.rsi ?? settings.params.rsi})`}
        macdLabel={`MACD (${(p?.macd ?? settings.params.macd).join(", ")})`}
        onNeedOlder={onNeedOlder} onRange={setRange}
        markers={ml?.markers} priceLines={ml?.priceLines} tip={ml?.tip} badge={ml?.badge}
      />
      <AnnualReturns rows={annual.rows} loading={annual.loading} />
    </section>
  );
});
