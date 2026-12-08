/** Low–high track with a marker at the current price (the low and high are written beside it by the caller). */
import { isNum } from "../../lib/format";

export function RangeBar({ low, high, value }: { low: number | null; high: number | null; value: number | null }) {
  const ok = isNum(low) && isNum(high) && isNum(value) && high > low;
  const pos = ok ? Math.max(0, Math.min(1, (value - low) / (high - low))) : 0;
  return (
    <div className="range-bar" aria-hidden>
      {ok && <i style={{ left: `calc(${(pos * 100).toFixed(1)}% - 1px)` }} />}
    </div>
  );
}
