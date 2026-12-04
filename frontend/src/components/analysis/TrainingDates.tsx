/**
 * "Training dates for this run": the actual date ranges the short-term model of this analysis learned from (shown after each
 * retrain), the data used, and a disclaimer.
 */
import { TF_LABEL } from "../../config/timeframes";
import type { AnalysisResult, DaySide, DaySpan, TrainSpan } from "../../types/api";

const n = (v: number) => v.toLocaleString();

/** "≈ 5.0 years" on long spans, "17 sessions (22 days)" on short ones. */
function length(s: TrainSpan): string {
  if (s.days >= 365) return `≈ ${(s.days / 365.25).toFixed(1)} years`;
  return `${s.sessions} session${s.sessions === 1 ? "" : "s"} (${s.days} days)`;
}

export function TrainingDates({ r }: { r: AnalysisResult }) {
  const t = r.training;
  if (!t) return null;
  const m = t.targets.short;
  const cur = m?.current ?? null;
  const short = cur !== null && cur.days < 365;
  const d = r.daytrade?.available ? r.daytrade : null;
  const day = (s: DaySpan) => <small>{n(s.rows)} bars · {s.sessions} sessions</small>;
  return (
    <div className="ta-train">
      <div className="ta-train-h">
        <b>Training dates for this run</b>
        <span>{r.symbol} · {TF_LABEL[r.timeframe]} bars{r.extended ? " (extended hours)" : ""} · trained {t.trained_at}</span>
      </div>
      <div className="table-scroll">
        <table className="grid ta-train-t">
          <thead>
            <tr>
              <th className="l">Model</th>
              <th className="l">Today's model learned from</th>
              <th className="l">First check model learned from</th>
              <th className="l">Retrained</th>
            </tr>
          </thead>
          <tbody>
            {m && (
                <tr>
                  <td className="l"><span className="mark-chip mark-short">BUY</span></td>
                  <td className="l">
                    {m.current ? <><b>{m.current.start} → {m.current.end}</b>
                      <small>{n(m.current.rows)} bars · {length(m.current)}</small></> : "not enough known outcomes"}
                  </td>
                  <td className="l">
                    {m.first ? <>{m.first.start} → {m.first.end}
                      <small>{n(m.first.rows)} bars · predicts from {m.first.predicts_from}</small></> : "—"}
                  </td>
                  <td className="l">{m.folds}× <small>every {m.retrain_every} bars</small></td>
                </tr>
            )}
            {d && (["long", "short"] as DaySide[]).map((k) => {
              const s = d.training[k];
              return (
                <tr key={k}>
                  <td className="l"><span className={`mark-chip ${k === "long" ? "mark-short" : "mark-dshort"}`}>
                    {d.spec.labels[k]}</span></td>
                  <td className="l">
                    {s.current ? <><b>{s.current.start} → {s.current.end}</b>{day(s.current)}</> : "not enough known outcomes"}
                  </td>
                  <td className="l">
                    {s.first ? <>{s.first.start} → {s.first.end}<small>{n(s.first.rows)} bars · predicts from{" "}
                      {s.first.predicts_from}</small></> : "—"}
                  </td>
                  <td className="l">{s.folds}× <small>every {d.spec.retrain_sessions} sessions</small></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="ta-note">
        Data used: {r.symbol} {TF_LABEL[r.timeframe]} bars {t.data.start} → {t.data.end} ({n(t.data.bars)}) ·{" "}
        {r.symbol} daily bars {t.daily.start} → {t.daily.end} (daily ATR, market features) · Yahoo Finance factors{" "}
        {t.factors.start} → {t.factors.end}. Model check {r.window.start} → {r.window.end} ({n(r.window.bars)} bars);
        chart range {r.range_window.start} → {r.range_window.end}.
      </p>
      {short && (
        <div className="ta-train-warn">
          Short history: today's model learned from only {length(cur!)} of {TF_LABEL[r.timeframe]} bars, so it has seen few
          market conditions. Treat its decisions with extra caution.
        </div>
      )}
      <p className="ta-train-disc">
        <b>Disclaimer:</b>{" "}
        {r.targets.short
          ? <>the short-term model learns only from the latest {n(t.train_bars)} bars whose outcome (within the{" "}
              {r.targets.short.spec.horizon}-session window) was already known before the bars it predicts.</>
          : d && <>each day-trade model learns only from the {d.spec.train_sessions} sessions before the bars it
              predicts, using bars whose outcome (by that session's close) was already known.</>} The long-term
        BUY L is a rule on past prices and is not trained. Every click of <b>Find entry points</b> retrains on the dates above;
        another day, range or interval uses different dates and can give different decisions. Past results do not
        guarantee future results. Research output, not investment advice.
      </p>
    </div>
  );
}
