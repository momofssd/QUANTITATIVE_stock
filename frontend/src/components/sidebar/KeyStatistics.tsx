/** Open, previous close, day / 52-week ranges, volumes, VWAP: one row of the stats strip above the chart. */
import type { ReactNode } from "react";
import { isNum, price, volume } from "../../lib/format";
import type { Quote } from "../../types/api";
import { RangeBar } from "./RangeBar";

export function KeyStatistics({ quote: q }: { quote: Quote | null }) {
  const rows: [string, string, ReactNode?][] = [
    ["Open", price(q?.open)],
    ["Previous Close", price(q?.prev_close)],
    ["Day's Range", q && isNum(q.low) ? `${price(q.low)} – ${price(q.high)}` : "—",
      <RangeBar low={q?.low ?? null} high={q?.high ?? null} value={q?.price ?? null} />],
    ["52-Week Range", q && isNum(q.week52_low) ? `${price(q.week52_low)} – ${price(q.week52_high)}` : "—",
      <RangeBar low={q?.week52_low ?? null} high={q?.week52_high ?? null} value={q?.price ?? null} />],
    ["Volume", volume(q?.volume)],
    ["Avg Volume (10-day)", volume(q?.avg_volume_10d)],
    ["Avg Volume (3-month)", volume(q?.avg_volume_3m)],
    ["Day VWAP", price(q?.day_vwap)],
  ];
  return (
    <div className="ss-row">
      <h2>Key Statistics</h2>
      <dl className="ss-cells">
        {rows.map(([k, v, extra]) => (
          <div key={k} className="ss-cell"><dt>{k}</dt><dd title={v}>{v}</dd>{extra}</div>
        ))}
      </dl>
    </div>
  );
}
