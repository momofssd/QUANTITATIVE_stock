/** Secondary tabs (per page) plus the market open/closed indicator. */
import type { Page } from "../../hooks/useRoute";
import { etWeekdayTime } from "../../lib/format";
import type { Clock } from "../../types/api";

export function SubNav({ page, clock }: { page: Page; clock: Clock | null }) {
  const status = clock
    ? clock.is_open
      ? `Market Open · closes ${etWeekdayTime(clock.next_close)} ET`
      : `Market Closed · opens ${etWeekdayTime(clock.next_open)} ET`
    : "Market status…";
  return (
    <div className="sub-nav">
      <div className="wrap sub-row">
        {page === "chart" ? (
          <a href="#/" className="active">Quote &amp; Chart</a>
        ) : page === "benchmark" ? (
          <>
            <a href="#/">Quote &amp; Chart</a>
            <a href="#/benchmark" className="active">Your strategy across tickers</a>
          </>
        ) : (
          <>
            <a href="#/">Quote &amp; Chart</a>
            <a href="#/portfolio" className="active">Weekly DCA vs SPY &amp; QQQ</a>
          </>
        )}
        <span className="spacer" />
        <span className={`mkt-status ${clock ? (clock.is_open ? "open" : "closed") : ""}`}>
          <i className="dot" /><span>{status}</span>
        </span>
      </div>
    </div>
  );
}
