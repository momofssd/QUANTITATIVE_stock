/** The row under the top banner: the market open / closed indicator (pages are switched on the top banner). */
import { etWeekdayTime } from "../../lib/format";
import type { Clock } from "../../types/api";

export function SubNav({ clock }: { clock: Clock | null }) {
  const status = clock
    ? clock.is_open
      ? `Market Open · closes ${etWeekdayTime(clock.next_close)} ET`
      : `Market Closed · opens ${etWeekdayTime(clock.next_open)} ET`
    : "Market status…";
  return (
    <div className="sub-nav">
      <div className="wrap sub-row">
        <span className="spacer" />
        <span className={`mkt-status ${clock ? (clock.is_open ? "open" : "closed") : ""}`}>
          <i className="dot" /><span>{status}</span>
        </span>
      </div>
    </div>
  );
}
