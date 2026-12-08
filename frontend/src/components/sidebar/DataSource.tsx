/** Provider, feed, live-stream state, next market open/close: one row of the stats strip above the chart. */
import { feedDescription } from "../../config/feeds";
import { etDateTime } from "../../lib/format";
import { streamView } from "../../lib/stream";
import type { Clock, Health, Quote, StreamStatus } from "../../types/api";

interface Props {
  quote: Quote | null;
  health: Health | null;
  clock: Clock | null;
  stream: StreamStatus;
}

export function DataSource({ quote, health, clock, stream }: Props) {
  const rows: [string, string][] = [
    ["Provider", "Alpaca Market Data"],
    ["Feed", feedDescription(quote?.feed ?? health?.feed)],
    ["Live stream", streamView(stream, !!clock?.is_open).detail || "—"],
    ["Next open", clock ? etDateTime(clock.next_open, false) : "—"],
    ["Next close", clock ? etDateTime(clock.next_close, false) : "—"],
  ];
  return (
    <div className="ss-row">
      <h2>Data Source</h2>
      <dl className="ss-cells">
        {rows.map(([k, v]) => <div key={k} className="ss-cell"><dt>{k}</dt><dd title={v}>{v}</dd></div>)}
      </dl>
    </div>
  );
}
