/**
 * The most recent decisions of one strategy, newest first; rows inside the chart range are highlighted.
 * Click a row to expand what supported that decision (DecisionWhy / LongWhy). The sim column shows what the
 * analysis simulation (quant/portfolio.py) did with each decision.
 *   DecisionTable      short-term BUYs (model): P, profit-take / stop-loss, the label, the trade's exit
 *   LongDecisionTable  long-term BUYs (rule): reward / risk in points, the lot held to the last close
 */
import { Fragment, useState } from "react";
import { EXIT_LABEL, MARK, OUTCOME_COLOR, outcomeLabel, SETUP_LABEL } from "../../chart/markers";
import { price } from "../../lib/format";
import type { EntrySignal, ExitReason, LongResult, SetupName, SimRun, SimSizing, TargetResult, TradeView } from "../../types/api";
import { DecisionWhy, LongWhy } from "./DecisionWhy";
import { EXIT_BY } from "./SimulationPanel";
import { dirCls, pct, signedPct, span, usd } from "./util";

const LIMIT = 30;
const money = (v: number) => `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const setupName = (s: SetupName) => (s ? SETUP_LABEL[s as Exclude<SetupName, "">] : "—");

function TradeCell({ tr, unit }: { tr?: TradeView; unit: string }) {
  if (!tr) return <td className="l">—</td>;
  if (tr.status === "open") {
    return (
      <td className="l">Open <span className={dirCls(tr.return_pct)}>{signedPct(tr.return_pct, 1)}</span> · held until
        TP / SL</td>
    );
  }
  return (
    <td className="l">
      <span className={dirCls(tr.return_pct)}><b>{signedPct(tr.return_pct, 1)}</b></span>{" "}
      {EXIT_LABEL[tr.reason as ExitReason]} ({span(tr.days, unit)})
    </td>
  );
}

/** A level with its distance in ATR. */
function LevelCell({ value, atr, cls, sign }: { value: number; atr: number; cls: string; sign: string }) {
  return <td className={cls}>{price(value)}<small className="lvl-basis">{sign}{atr?.toFixed(2)} ATR</small></td>;
}

function SimCell({ time, sim, simStart, sizing }: { time: number; sim?: SimRun; simStart?: number; sizing: SimSizing }) {
  if (!sim || simStart === undefined) return <td className="l">—</td>;
  if (time < simStart) return <td className="l sim-na">before period</td>;
  const t = sim.trades.find((x) => x.buy_time === time);
  if (!t) return <td className="l sim-na">—</td>;
  return (
    <td className="l">
      Bought {sizing === "usd" ? "$100" : `1 share (${money(t.cost)})`} →{" "}
      <span className={dirCls(t.pnl)}><b>{usd(t.pnl)}</b></span>{" "}
      <small>{t.status === "open" ? "still holding" : `sold at ${EXIT_BY[t.reason].toLowerCase()}`}</small>
    </td>
  );
}

function useOpen() {
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const toggle = (time: number) => setOpen((o) => {
    const n = new Set(o);
    if (n.has(time)) n.delete(time);
    else n.add(time);
    return n;
  });
  return [open, toggle] as const;
}

const rowProps = (time: number, expanded: boolean, toggle: (t: number) => void) => ({
  onClick: () => toggle(time), tabIndex: 0, "aria-expanded": expanded,
  onKeyDown: (k: React.KeyboardEvent) => { if (k.key === "Enter" || k.key === " ") { k.preventDefault(); toggle(time); } },
});

interface Common {
  barUnit: string;
  barWord: string;     // "day" / "week" / "bar"
  rangeStart: string;
  sim?: SimRun;
  simStart?: number;
  sizing: SimSizing;
}

export function DecisionTable({ t, barUnit, barWord, rangeStart, sim, simStart, sizing }: Common & { t: TargetResult }) {
  const { spec } = t;
  const rows = t.signals.slice(-LIMIT).reverse();
  const inRange = t.signals.filter((s) => s.in_range).length;
  const [open, toggle] = useOpen();
  return (
    <div className="ta-dec-table">
      <div className="ta-dec-h">
        <span className="mark-chip mark-short">{MARK.short.text}</span>
        <b>Short-term BUY decisions (profit-take / stop-loss)</b>
        <span className="ta-dec-sub">
          most recent {Math.min(LIMIT, t.signals.length)} of {t.signals.length} · {inRange} inside the chart range
          (from {rangeStart}) · older rows are dimmed · click a row for what supported the decision
        </span>
      </div>
      {rows.length === 0 ? <p className="ta-note">No short-term BUY decisions in the analysed window.</p> : (
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th className="l">Date</th><th className="l">Setup</th><th>P</th><th>Entry</th>
                <th>Profit-take</th><th>Stop-loss</th>
                <th className="l" title={`profit-take before stop-loss within ${spec.horizon} sessions (the model's label)`}>Justified?</th>
                <th className="l">Trade exit (no time limit)</th>
                <th className="l">{sizing === "usd" ? "$100" : "1-share"} sim</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e: EntrySignal) => {
                const expanded = open.has(e.time);
                return (
                  <Fragment key={e.time}>
                    <tr className={`dec-row ${e.in_range ? "in-range" : "out-range"} ${expanded ? "expanded" : ""}`}
                      {...rowProps(e.time, expanded, toggle)}>
                      <td className="l">
                        <span className="dec-chev">{expanded ? "▾" : "▸"}</span>{e.date}
                        {!e.in_range && <small className="ta-out-tag">before chart range</small>}
                      </td>
                      <td className="l">{setupName(e.setup)}</td>
                      <td>{pct(e.prob)}</td>
                      <td>{price(e.entry)}</td>
                      <LevelCell value={e.target} atr={e.tp_atr} cls="up" sign="+" />
                      <LevelCell value={e.stop} atr={e.sl_atr} cls="down" sign="−" />
                      <td className="l">
                        <i className="dot-o" style={{ background: OUTCOME_COLOR[e.outcome] }} />
                        {outcomeLabel(e.outcome)}{e.days !== null && e.outcome !== "pending" ? ` (${span(e.days, barUnit)})` : ""}
                      </td>
                      <TradeCell tr={e.trade} unit={barUnit} />
                      <SimCell time={e.time} sim={sim} simStart={simStart} sizing={sizing} />
                    </tr>
                    {expanded && (
                      <tr className="dec-why"><td colSpan={9}><DecisionWhy e={e} barWord={barWord} /></td></tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function LongDecisionTable({ l, barUnit, barWord, rangeStart, sim, simStart, sizing }: Common & { l: LongResult }) {
  const rows = l.signals.slice(-LIMIT).reverse();
  const inRange = l.signals.filter((s) => s.in_range).length;
  const [open, toggle] = useOpen();
  return (
    <div className="ta-dec-table">
      <div className="ta-dec-h">
        <span className="mark-chip mark-long">{MARK.long.text}</span>
        <b>Long-term BUY decisions (reward vs risk, held)</b>
        <span className="ta-dec-sub">
          most recent {Math.min(LIMIT, l.signals.length)} of {l.signals.length} · {inRange} inside the chart range
          (from {rangeStart}) · panic selling, or reward ≥ {l.spec.min_rr}× risk in a rebound · click a row for what
          supported it
        </span>
      </div>
      {rows.length === 0 ? <p className="ta-note">No long-term BUY decisions in the analysed window.</p> : (
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th className="l">Date</th><th>Entry</th>
                <th title={`points up to the ${l.spec.reward_bars}-bar high`}>Reward (pts)</th>
                <th title={`points down to the ${l.spec.risk_bars}-bar low`}>Risk (pts)</th>
                <th>Reward / risk</th><th className="l">Held to the last close</th>
                <th className="l">{sizing === "usd" ? "$100" : "1-share"} sim</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const expanded = open.has(e.time);
                return (
                  <Fragment key={e.time}>
                    <tr className={`dec-row ${e.in_range ? "in-range" : "out-range"} ${expanded ? "expanded" : ""}`}
                      {...rowProps(e.time, expanded, toggle)}>
                      <td className="l">
                        <span className="dec-chev">{expanded ? "▾" : "▸"}</span>{e.date}
                        {e.setup === "panic" && <small className="ta-out-tag ta-panic-tag"
                          title={`Panic selling: daily RSI ${e.rsi?.toFixed(1)}, VIX ${e.vix?.toFixed(1)}`}>panic</small>}
                        {!e.in_range && <small className="ta-out-tag">before chart range</small>}
                      </td>
                      <td>{price(e.entry)}</td>
                      <td className="up">+{e.reward.toFixed(2)}</td>
                      <td className="down">−{e.risk.toFixed(2)}</td>
                      <td><b>{e.rr.toFixed(2)}×</b></td>
                      <td className="l">
                        <span className={dirCls(e.held.return_pct)}><b>{signedPct(e.held.return_pct, 1)}</b></span>{" "}
                        <small>({span(e.held.days, barUnit)}, unrealized)</small>
                      </td>
                      <SimCell time={e.time} sim={sim} simStart={simStart} sizing={sizing} />
                    </tr>
                    {expanded && (
                      <tr className="dec-why"><td colSpan={7}><LongWhy e={e} minRr={l.spec.min_rr} barWord={barWord} /></td></tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
