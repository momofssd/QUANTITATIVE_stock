/**
 * The day-trade card (intraday intervals, in place of the short-term BUY): BUY D (long) and SHORT D (short), each a
 * setup + a model, flat by the session's close. One column per side: verdict, AUC, profit-take rate vs base rate,
 * trade results before and after costs next to "every setup bar, no model", by setup, the open trade, the drivers.
 */
import { DAY_TEXT } from "../../chart/markers";
import { price } from "../../lib/format";
import type { DaySetup, DaySide, DayTrade, DayTradeSide, DayTradeSummary } from "../../types/api";
import { dirCls, pct, signedPct } from "./util";

type Ok = Extract<DayTrade, { available: true }>;

const SIDES: DaySide[] = ["long", "short"];
const SETUP_NAME: Record<DaySetup, string> = {
  orb: "Opening-range breakout", pullback: "Trend pullback", vwap: "VWAP reclaim", reversal: "Reversal",
};
const CHIP: Record<DaySide, string> = { long: "mark-short", short: "mark-dshort" };

interface Props {
  d: DayTrade;
  showMarkers: boolean;
  onToggle: (on: boolean) => void;
}

/** One row of the side-by-side table. */
function R({ d, label, title, cell }: {
  d: Ok; label: React.ReactNode; title?: string; cell: (s: DayTradeSide) => React.ReactNode;
}) {
  return (
    <tr>
      <td className="l" title={title}>{label}</td>
      {SIDES.map((k) => <td key={k}>{cell(d.sides[k])}</td>)}
    </tr>
  );
}

const avg = (t: DayTradeSummary, net: boolean) => {
  const v = net ? t.avg_net_pct : t.avg_return_pct;
  return <span className={dirCls(v)}>{signedPct(v, 3)}</span>;
};

function Unavailable({ reason }: { reason: string }) {
  return (
    <div className="ta-card">
      <div className="ta-head"><h3>Day trade <span className="mark-chip mark-short">BUY D</span>{" "}
        <span className="mark-chip mark-dshort">SHORT D</span></h3></div>
      <div className="ta-verdict warn"><b>Not available</b> — {reason}</div>
    </div>
  );
}

export function DayTradeCard({ d, showMarkers, onToggle }: Props) {
  if (!d.available) return <Unavailable reason={d.reason} />;
  const s = d.spec;
  const rw = d.range_window;
  const opens = SIDES.map((k) => [k, d.sides[k].open] as const).filter(([, o]) => o);
  return (
    <div className="ta-card">
      <div className="ta-head">
        <h3>Day trade <span className={`mark-chip ${CHIP.long}`}>{DAY_TEXT.long}</span>{" "}
          <span className={`mark-chip ${CHIP.short}`}>{DAY_TEXT.short}</span></h3>
        <div className="ta-rule">
          Setup <b>and</b> model: P(profit-take +{s.tp_atr}× daily ATR before stop-loss −{s.sl_atr}× daily ATR, by the
          close) ≥ base rate + 10 pts. Entries {s.first_entry}–{s.last_entry} ET, one per {s.cooldown_min} min per side;
          everything is <b>closed by the {s.close_by} close</b> — never held overnight.
        </div>
      </div>
      <div className="ta-exit-rule">
        BUY D buys, SHORT D sells short (gains when the price falls). Setups:{" "}
        {(Object.keys(s.setups) as DaySetup[]).map((k) => (
          <span key={k} className="ta-bysetup" title={s.setups[k]}>{SETUP_NAME[k]}</span>
        ))}
        . Break-even profit-take rate {pct(s.sl_atr / (s.tp_atr + s.sl_atr))} before costs. The daily ATR is the
        previous day's (known at the open).
      </div>

      {opens.map(([k, o]) => o && (
        <div key={k} className="ta-open">
          <b>Open {DAY_TEXT[k]}</b> from {o.date} at {price(o.entry)}:{" "}
          <span className={dirCls(o.return_pct)}>{signedPct(o.return_pct, 2)}</span> · stop-loss {price(o.stop)} ·
          profit-take {price(o.target)} · closed at the session's close if neither is hit
        </div>
      ))}

      <div className="ta-section">
        Model check · {d.window.start} → {d.window.end} · {d.window.sessions} sessions, {d.window.bars.toLocaleString()} bars
      </div>
      {SIDES.map((k) => {
        const st = d.sides[k].stats;
        return (
          <div key={k} className={`ta-verdict ${st.reliable ? "ok" : "warn"}`}>
            <b>{DAY_TEXT[k]}: {st.reliable ? "Edge found" : "No reliable edge"}</b> —{" "}
            {st.verdict.replace(/^(Edge found|No reliable edge): /, "")}
          </div>
        );
      })}
      <div className="table-scroll">
        <table className="grid ta-trades ta-day">
          <thead>
            <tr><th className="l" />{SIDES.map((k) => <th key={k}>{DAY_TEXT[k]}</th>)}</tr>
          </thead>
          <tbody>
            <R d={d} label="Decisions" cell={(x) => x.stats.signals} />
            <R d={d} label="AUC" title="0.50 = coin flip" cell={(x) => x.stats.auc?.toFixed(2) ?? "—"} />
            <R d={d} label="Profit-take first" title="Decisions whose profit-take came before the stop-loss and the close"
              cell={(x) => <b className={x.stats.hit_rate !== null && x.stats.base_rate !== null
                && x.stats.hit_rate > x.stats.base_rate ? "up" : ""}>{pct(x.stats.hit_rate)}</b>} />
            <R d={d} label="… any bar" title="Every bar in the window (the base rate)" cell={(x) => pct(x.stats.base_rate)} />
            <R d={d} label="Win rate" title="Closed trades with a gain (profit-take, or closed in profit at the close)"
              cell={(x) => pct(x.trades.signals.win_rate)} />
            <R d={d} label="Avg / trade" title="Before costs" cell={(x) => avg(x.trades.signals, false)} />
            <R d={d} label={<b>Avg / trade after costs</b>} title={`${s.cost_bps} bps per side (spread + slippage)`}
              cell={(x) => <b>{avg(x.trades.signals, true)}</b>} />
            <R d={d} label="Sum after costs" cell={(x) => (
              <span className={dirCls(x.trades.signals.total_net_pct)}>{signedPct(x.trades.signals.total_net_pct, 1)}</span>)} />
            <R d={d} label="Profit factor" cell={(x) => x.trades.signals.profit_factor?.toFixed(2) ?? "—"} />
            <R d={d} label="Exits: TP / SL / close" cell={(x) => {
              const r = x.trades.signals.reasons;
              return r ? `${r.target} / ${r.stop} / ${r.close}` : "—";
            }} />
            <tr className="muted-row">
              <td className="l" title="Every setup bar (one per cooldown), without the model, same exits">Setup only, after costs</td>
              {SIDES.map((k) => (
                <td key={k}>{avg(d.sides[k].trades.setup_only, true)} <small>({d.sides[k].trades.setup_only.trades})</small></td>
              ))}
            </tr>
            <tr>
              <td className="l">This chart range ({rw.start} → {rw.end}), after costs</td>
              {SIDES.map((k) => (
                <td key={k}>{avg(d.sides[k].trades.range_signals, true)} <small>({d.sides[k].trades.range_signals.trades})</small></td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {SIDES.map((k) => {
        const tr = d.sides[k].trades;
        const beat = tr.signals.avg_net_pct !== undefined && tr.setup_only.avg_net_pct !== undefined
          ? tr.signals.avg_net_pct > tr.setup_only.avg_net_pct : null;
        const pos = tr.signals.avg_net_pct !== undefined ? tr.signals.avg_net_pct > 0 : null;
        if (beat === null || pos === null) return null;
        return (
          <div key={k} className={`ta-tradecheck ${beat && pos ? "ok" : "warn"}`}>
            {DAY_TEXT[k]}: {pos ? "profitable after costs" : "NOT profitable after costs"}
            {beat ? "; the model beat taking every setup." : "; the model did not beat taking every setup."}
          </div>
        );
      })}
      <div className="ta-note ta-day-setups">
        By setup (profit-take first / closed trades, avg per trade before costs):
        {SIDES.map((k) => (
          <div key={k}><b>{DAY_TEXT[k]}</b>{" "}
            {(Object.entries(d.sides[k].stats.by_setup) as [DaySetup, { resolved: number; hits: number; avg_return_pct: number | null }][])
              .filter(([, v]) => v.resolved > 0)
              .map(([st, v]) => (
                <span key={st} className="ta-bysetup">{SETUP_NAME[st]} {v.hits}/{v.resolved} ({signedPct(v.avg_return_pct, 3)})</span>
              ))}
          </div>
        ))}
      </div>
      <p className="ta-note">
        Out-of-sample: each decision was made by a model trained only on the {s.train_sessions} sessions before it whose
        outcomes were already known, retrained every {s.retrain_sessions} sessions. Intraday edges are thin: a few
        basis points of cost can turn a small gain into a loss, so judge the after-cost line.
      </p>

      <label className="check ta-toggle">
        <input type="checkbox" checked={showMarkers} onChange={(e) => onToggle(e.target.checked)} />
        Show {DAY_TEXT.long} / {DAY_TEXT.short} markers on the chart
      </label>

      {SIDES.some((k) => d.sides[k].importance.length > 0) && (
        <>
          <div className="ta-section">What drives the models (last 20 sessions)</div>
          <div className="ta-day-imp">
            {SIDES.map((k) => (
              <div key={k} className="ta-imp">
                <b>{DAY_TEXT[k]}</b>
                {d.sides[k].importance.map((g) => (
                  <div key={g.group} className="ta-imp-row">
                    <span>{g.group}</span>
                    <div className="ta-imp-bar"><i style={{ width: `${g.weight}%` }} /></div>
                    <b>{g.weight.toFixed(0)}%</b>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
