/**
 * Decision logs on the Backtests page: the analysis' own most recent decisions, exactly as it made them (the model's
 * threshold, rebound + trend, the 2x reward / risk bar; the 30 most recent per strategy) - the short-term BUY and the
 * long-term BUY L tables, each with what the analysis' simulation did with the decision; click a row for what
 * supported it. The backtest's settings do not apply here; the lot size follows "Each BUY".
 */
import type { AnalysisResult, SimSizing } from "../../types/api";
import { DecisionTable, LongDecisionTable } from "../analysis/DecisionTable";

export function DecisionLogs({ r, sizing }: { r: AnalysisResult; sizing: SimSizing }) {
  const book = r.simulation?.[sizing];
  const barWord = r.timeframe === "1Day" ? "day" : r.timeframe === "1Week" ? "week" : "bar";
  const common = { barUnit: r.bar_unit, barWord, rangeStart: r.range_window.start, sizing };
  return (
    <div className="bt-logs">
      <div className="ta-group">Decision logs</div>
      <p className="bt-logs-sub">
        The analysis' own decisions as they were made: the model's threshold, rebound + trend setups, the{" "}
        {r.long.spec.min_rr}× reward / risk bar, the 30 most recent per strategy. The settings above do not change them;
        the sim columns follow <b>Each BUY</b>.
      </p>
      <div className="ta-decisions-list">
        {r.targets.short && <DecisionTable t={r.targets.short} {...common} sim={book?.short ?? undefined} simStart={book?.short?.start_time} />}
        <LongDecisionTable l={r.long} {...common} sim={book?.long ?? undefined} simStart={book?.long?.start_time} />
      </div>
    </div>
  );
}
