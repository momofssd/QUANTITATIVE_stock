/**
 * Backtests page: scenarios on the CURRENT training (the last "Find entry points" run, see useAnalysis).
 *   settings   period (like the chart's ranges, or custom dates; default All = every out-of-sample bar) · strategy
 *              shown: long-term / short-term / both · short-term setups rebound / trend / both · short-term P threshold
 *              (model's own by default) · long-term reward / risk bar (2x by default) · optional long-term sizing by
 *              SMA (more below it, less above) · $100 or 1 share per BUY
 *   results    the three strategies side by side, all over the same period · then the chosen one: Overall (trades ·
 *              profit · average cost) · the same money other ways over the same period (never sold, weekly DCA, all at
 *              the period's start) · YTD · per transaction ·
 *              by setup / by strategy · rebound vs trend vs both (short-term) · trades
 *   logs       the analysis' own most recent decisions: BUY / BUY L tables (DecisionLogs)
 * The server picks the decisions from that training (out-of-sample probabilities, reward / risk) and simulates them
 * (quant/backtest.py + quant/portfolio.py); nothing is retrained here.
 */
import { useEffect, useState } from "react";
import { SETUP_LABEL } from "../../chart/markers";
import { RANGE_BUTTONS, TF_LABEL } from "../../config/timeframes";
import type { AnalysisApi } from "../../hooks/useAnalysis";
import {
  RR_RANGE, SMA_LEN_RANGE, SMA_SCALE_RANGE, useBacktest, validDate, validProb, validRr, validScale, validSmaLen,
} from "../../hooks/useBacktest";
import { price } from "../../lib/format";
import type { ApiError } from "../../services/api";
import type {
  BacktestPeriod, BacktestResult, BacktestScenario, BacktestSetups, BacktestStrategy, SetupName, SimRun, SimSizing,
} from "../../types/api";
import { Elapsed } from "../analysis/AnalysisPanel";
import { BySetup, BySma, ByStrategy, EXIT_BY, SIM_LABEL, SIM_RULE, SIZING_LABEL } from "../analysis/SimulationPanel";
import { TrainingDates } from "../analysis/TrainingDates";
import { dirCls, pct, span, usd } from "../analysis/util";
import { DecisionLogs } from "./DecisionLogs";

const SETUPS: Record<BacktestSetups, string> = { rebound: "Rebound", trend: "Trend", both: "Both" };
const STRATS: BacktestStrategy[] = ["long", "short", "combined"];
/** Shares on hand: whole shares with "1 share per BUY", fractional with "$100 per BUY". */
const shares = (v: number, sizing: SimSizing) =>
  sizing === "share" ? v.toLocaleString(undefined, { maximumFractionDigits: 0 })
    : v.toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const money = (v: number) => `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedPct = (v: number | null | undefined, d = 2) =>
  v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(d)}%`;
const rangeLabel = (rng: string) => (rng === "CUSTOM" ? "custom range" : `${rng} range`);
const pctRange = (r: [number, number] | null | undefined) =>
  !r ? "" : Math.round(r[0] * 100) === Math.round(r[1] * 100) ? `${Math.round(r[0] * 100)}%`
    : `${Math.round(r[0] * 100)}–${Math.round(r[1] * 100)}%`;

interface Props {
  a: AnalysisApi;
  chart: { symbol: string; range: string; timeframe: string };
  stale: boolean;           // the chart now shows another range / interval than the training
  onTrain: () => void;      // train on the chart as it is shown now
  onError: (e: ApiError) => void;
}

/* ------------------------------------------------------------------ settings */

/** "Default" (the analysis' own setting) or a custom number. */
function NumberField({ label, value, defaultText, customStart, unit, valid, step, min, max, title, onChange }: {
  label: string; value: number | null; defaultText: string; customStart: number; unit: string;
  valid: (v: number) => boolean; step: number; min: number; max: number; title: string;
  onChange: (v: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  useEffect(() => setText(value === null ? "" : String(value)), [value]);
  const ok = text.trim() !== "" && valid(Number(text));
  return (
    <div className="bt-field">
      <span>{label}</span>
      <div className="bt-thr">
        <div className="seg seg-sm" role="group" aria-label={label}>
          <button className={value === null ? "on" : ""} onClick={() => onChange(null)} title={title}>Default</button>
          <button className={value !== null ? "on" : ""} onClick={() => value === null && onChange(customStart)}>Custom</button>
        </div>
        {value !== null && (
          <><input type="number" min={min} max={max} step={step} value={text} className={ok ? "" : "bad"}
            onChange={(e) => { setText(e.target.value); const v = Number(e.target.value);
              if (e.target.value.trim() !== "" && valid(v)) onChange(v); }} /> {unit}</>
        )}
      </div>
      <small>{value === null ? defaultText : "your setting"}</small>
    </div>
  );
}

/** Periods when the analysis result has none (an older server): the chart's ranges without the session ones. */
const FALLBACK_PERIODS: BacktestPeriod[] = RANGE_BUTTONS.filter((b) => b.key !== "1D" && b.key !== "5D")
  .map((b) => ({ key: b.key, start: "", available: true }));
const PERIOD_LABEL: Record<string, string> = Object.fromEntries(RANGE_BUTTONS.map((b) => [b.key, b.key === "MAX" ? "All" : b.label]));

/** Period: the chart's ranges this training covers, or custom dates. Every strategy and baseline uses it. */
function PeriodField({ bt, periods, earliest, last }: {
  bt: ReturnType<typeof useBacktest>; periods: BacktestPeriod[] | undefined; earliest: string; last: string;
}) {
  const s = bt.settings;
  const active = bt.period;
  const res = bt.result;
  const lo = earliest.slice(0, 10);
  const hi = last.slice(0, 10);
  const endOk = s.customEnd === null || (validDate(s.customEnd) && validDate(s.customStart) && s.customEnd >= s.customStart);
  return (
    <div className="bt-field bt-period">
      <span>Period</span>
      <div className="seg seg-sm" role="group" aria-label="Period">
        {(periods ?? FALLBACK_PERIODS).map((p) => (
          <button key={p.key} className={active === p.key ? "on" : ""} disabled={!p.available}
            title={p.available ? `${p.start || "…"} → ${last}`
              : `Not covered: this training's out-of-sample decisions start on ${earliest}. Retrain on a longer chart range.`}
            onClick={() => bt.setSettings({ period: p.key })}>{PERIOD_LABEL[p.key] ?? p.key}</button>
        ))}
        <button className={active === "CUSTOM" ? "on" : ""}
          onClick={() => active !== "CUSTOM" && bt.setSettings({
            period: "CUSTOM", customStart: s.customStart ?? res?.period.start.slice(0, 10) ?? lo })}>Custom</button>
      </div>
      {active === "CUSTOM" && (
        <div className="bt-thr">
          <input type="date" min={lo} max={hi} value={s.customStart ?? ""} className={validDate(s.customStart) ? "" : "bad"}
            aria-label="First date" onChange={(e) => bt.setSettings({ customStart: e.target.value || null })} />
          →
          <input type="date" min={lo} max={hi} value={s.customEnd ?? ""} className={endOk ? "" : "bad"}
            aria-label="Last date (empty = the last bar)" onChange={(e) => bt.setSettings({ customEnd: e.target.value || null })} />
          {s.customEnd !== null && <button type="button" className="link" onClick={() => bt.setSettings({ customEnd: null })}>to the last bar</button>}
        </div>
      )}
      <small>
        {res ? <>{res.period.start} → {res.period.end} · {res.period.bars.toLocaleString()} bars
          {res.period.clamped && " (moved to the first out-of-sample bar)"}</> : "—"}
        {" "}· out-of-sample decisions from {earliest}
      </small>
    </div>
  );
}

/** A number input that keeps what is typed and reports only valid values. */
function SmallNumber({ value, valid, min, max, step, label, onChange }: {
  value: number; valid: (v: number) => boolean; min: number; max: number; step: number; label: string;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <input type="number" min={min} max={max} step={step} value={text} aria-label={label}
      className={text.trim() !== "" && valid(Number(text)) ? "" : "bad"}
      onChange={(e) => { setText(e.target.value); const v = Number(e.target.value);
        if (e.target.value.trim() !== "" && valid(v)) onChange(v); }} />
  );
}

/** Optional long-term sizing: bigger BUY L lots below the SMA, smaller ones at / above it. */
function SmaSizingField({ bt }: { bt: ReturnType<typeof useBacktest> }) {
  const s = bt.settings;
  return (
    <div className="bt-field">
      <span>Long-term lot size by SMA</span>
      <div className="bt-thr">
        <div className="seg seg-sm" role="group" aria-label="Long-term lot size by SMA">
          <button className={!s.smaOn ? "on" : ""} onClick={() => bt.setSettings({ smaOn: false })}>Off</button>
          <button className={s.smaOn ? "on" : ""} onClick={() => bt.setSettings({ smaOn: true })}>On</button>
        </div>
        {s.smaOn && (
          <>
            SMA <SmallNumber value={s.smaLen} valid={validSmaLen} min={SMA_LEN_RANGE[0]} max={SMA_LEN_RANGE[1]} step={1}
              label="SMA length (bars)" onChange={(v) => bt.setSettings({ smaLen: v })} />
            below ×<SmallNumber value={s.smaBelow} valid={validScale} min={SMA_SCALE_RANGE[0]} max={SMA_SCALE_RANGE[1]}
              step={0.25} label="Lot multiplier below the SMA" onChange={(v) => bt.setSettings({ smaBelow: v })} />
            above ×<SmallNumber value={s.smaAbove} valid={validScale} min={SMA_SCALE_RANGE[0]} max={SMA_SCALE_RANGE[1]}
              step={0.25} label="Lot multiplier at or above the SMA" onChange={(v) => bt.setSettings({ smaAbove: v })} />
          </>
        )}
      </div>
      <small>
        {s.smaOn ? `BUY L below the SMA ${s.smaLen} buys ${s.smaBelow}× the lot, at or above it ${s.smaAbove}× (SMA of the chart's bars)`
          : "every BUY L buys the same lot"}
      </small>
    </div>
  );
}

function Controls({ bt, todayThr, thrRange, periods, earliest, last }: {
  bt: ReturnType<typeof useBacktest>;
  todayThr: number | null;
  thrRange: [number, number] | null | undefined;
  periods: BacktestPeriod[] | undefined;
  earliest: string;
  last: string;
}) {
  const s = bt.settings;
  return (
    <div className="bt-controls">
      <PeriodField bt={bt} periods={periods} earliest={earliest} last={last} />
      <div className="bt-field">
        <span>Strategy</span>
        <div className="seg seg-sm" role="group" aria-label="Strategy">
          {STRATS.map((k) => (
            <button key={k} className={s.strategy === k ? "on" : ""} onClick={() => bt.setSettings({ strategy: k })}>{SIM_LABEL[k]}</button>
          ))}
        </div>
      </div>
      {s.strategy !== "long" && (
        <>
          <div className="bt-field">
            <span>Short-term setups</span>
            <div className="seg seg-sm" role="group" aria-label="Short-term setups">
              {(Object.keys(SETUPS) as BacktestSetups[]).map((k) => (
                <button key={k} className={s.setups === k ? "on" : ""} onClick={() => bt.setSettings({ setups: k })}>{SETUPS[k]}</button>
              ))}
            </div>
          </div>
          <NumberField label="Short-term BUY when P ≥" value={s.minProb} unit="%" step={1} min={0} max={100}
            valid={(v) => validProb(v)} customStart={todayThr !== null ? Math.round(todayThr * 100) : 50}
            defaultText={`model: ${pctRange(thrRange) || "—"} (base rate + 10 pts)`}
            title="The model's own threshold: its training base rate + 10 points, recomputed at every retrain"
            onChange={(v) => bt.setSettings({ minProb: v })} />
        </>
      )}
      {s.strategy !== "short" && (
        <NumberField label="Long-term BUY when reward ≥" value={s.minRr} unit="× risk" step={0.25} min={RR_RANGE[0]}
          max={RR_RANGE[1]} valid={(v) => validRr(v)} customStart={2} defaultText="2× risk (the analysis' rule)"
          title="Reward (points up to the recent high) at least 2x the risk (points down to the recent low)"
          onChange={(v) => bt.setSettings({ minRr: v })} />
      )}
      {s.strategy !== "short" && <SmaSizingField bt={bt} />}
      <div className="bt-field">
        <span>Each BUY</span>
        <div className="seg seg-sm" role="group" aria-label="Size of each purchase">
          {(Object.keys(SIZING_LABEL) as SimSizing[]).map((z) => (
            <button key={z} className={s.sizing === z ? "on" : ""} onClick={() => bt.setSettings({ sizing: z })}>{SIZING_LABEL[z]}</button>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ results */

function Stat({ label, value, cls, sub }: { label: string; value: string; cls?: string; sub?: string }) {
  return <div className="bt-stat"><label>{label}</label><b className={cls}>{value}</b>{sub && <small>{sub}</small>}</div>;
}

const perShare = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${money(v)} / sh`);
const fracShares = (v: number) => v.toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 });

/** The three strategies side by side (same settings). */
function StrategyTable({ res, active, onPick }: { res: BacktestResult; active: BacktestStrategy; onPick: (k: BacktestStrategy) => void }) {
  return (
    <div className="table-scroll">
      <table className="grid bt-compare">
        <thead>
          <tr>
            <th className="l">Strategy</th><th>BUYs</th><th>Sold / held</th><th>Win rate (sold)</th><th>Realized</th>
            <th>Unrealized (held)</th><th>Total P&amp;L</th><th>Return / $ invested</th><th>Weekly DCA, same money (best day)</th>
          </tr>
        </thead>
        <tbody>
          {STRATS.map((k) => {
            const sc = res.strategies[k];
            const s = sc?.summary;
            return (
              <tr key={k} className={`${k === active ? "active" : ""} clickable`} onClick={() => onPick(k)} title="Show this strategy">
                <td className="l">{k === active ? <b>{SIM_LABEL[k]}</b> : SIM_LABEL[k]}</td>
                <td>{sc?.decisions ?? 0}</td>
                <td>{s ? `${s.closed} / ${s.open}` : "—"}</td>
                <td>{s ? pct(s.win_rate) : "—"}</td>
                <td className={dirCls(s?.realized_pnl)}>{s && s.closed ? usd(s.realized_pnl) : "—"}</td>
                <td className={dirCls(s?.open_pnl)}>{s && s.open ? usd(s.open_pnl) : "—"}</td>
                <td className={dirCls(s?.total_pnl)}>{s ? <b>{usd(s.total_pnl)}</b> : "—"}</td>
                <td className={dirCls(s?.return_on_invested_pct)}>{s ? signedPct(s.return_on_invested_pct) : "—"}</td>
                <td className={dirCls(sc?.dca?.pnl)}>{sc?.dca ? <>{usd(sc.dca.pnl)} <small>{signedPct(sc.dca.pnl_pct, 1)} · {sc.dca.day.slice(0, 3)}</small></> : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Overall result in three groups: the trades, the profit, the average cost. */
function Overall({ sc, sizing }: { sc: BacktestScenario; sizing: SimSizing }) {
  const s = sc.summary;
  const vsHeld = s.open_avg_cost ? (sc.last_price / s.open_avg_cost - 1) * 100 : null;
  return (
    <div className="bt-block bt-overall">
      <h3>Overall <small>{sc.start_date} → {sc.end_date}</small></h3>
      <div className="bt-big">
        <b className={dirCls(s.total_pnl)}>{usd(s.total_pnl)}</b>
        <span className={dirCls(s.return_on_invested_pct)}>{signedPct(s.return_on_invested_pct)} on {money(s.invested)} invested</span>
      </div>
      <div className="bt-groups">
        <div className="bt-group">
          <h4>Trades</h4>
          <Stat label="Win rate (sold lots)" value={pct(s.win_rate)} cls={s.win_rate !== null && s.win_rate >= 0.5 ? "up" : ""}
            sub={s.closed ? `${s.wins} won / ${s.losses} lost` : "no lot sold"} />
          <Stat label="Lots bought" value={String(s.lots)} sub={`${s.closed} sold · ${s.open} still held (${s.open_up} up)`} />
        </div>
        <div className="bt-group">
          <h4>Profit</h4>
          <Stat label="Realized" value={s.closed ? usd(s.realized_pnl) : "none"} cls={dirCls(s.realized_pnl)} sub={`${s.closed} lots sold`} />
          <Stat label="Unrealized (held)" value={s.open ? usd(s.open_pnl) : "none"} cls={dirCls(s.open_pnl)}
            sub={s.open ? `${s.open} lots at the last close · ${signedPct(s.open_return_pct, 1)} on their cost` : undefined} />
          <Stat label="Max at work" value={money(s.max_capital)} sub={`${s.max_lots} lots at once · ${signedPct(s.return_pct, 1)} on it`} />
        </div>
        <div className="bt-group">
          <h4>Average cost</h4>
          <Stat label="Every share bought" value={perShare(s.avg_cost)}
            sub={`${shares(s.shares, sizing)} shares for ${money(s.invested)}`} />
          <Stat label="Shares still held" value={s.open ? perShare(s.open_avg_cost) : "none"}
            sub={s.open ? `${shares(s.open_shares, sizing)} shares for ${money(s.open_cost)}` : undefined} />
          <Stat label="Last close" value={money(sc.last_price)} cls={dirCls(vsHeld)}
            sub={vsHeld !== null ? `${signedPct(vsHeld, 1)} vs the held shares' cost` : sc.end_date} />
        </div>
      </div>
    </div>
  );
}

/** The strategy vs the same money invested other ways, all valued at the last close. */
function SameMoney({ sc, sizing, strategy }: { sc: BacktestScenario; sizing: SimSizing; strategy: BacktestStrategy }) {
  const s = sc.summary;
  const how = strategy === "long" ? "BUY L lots, held" : strategy === "short" ? "BUY lots, sold at TP / SL"
    : "BUY L held + BUY sold at TP / SL";
  const rows: { key: string; name: string; how: string; buys: string; avg: number | null; held: string;
    end: number; pnl: number; ret: number | null; active?: boolean }[] = [
    { key: "strategy", name: "This strategy", how, active: true,
      buys: `${s.lots} lots`, avg: s.avg_cost, held: shares(s.open_shares, sizing),
      end: s.invested + s.total_pnl, pnl: s.total_pnl, ret: s.return_on_invested_pct },
  ];
  if (strategy !== "long") {
    rows.push({ key: "hold", name: "Same BUYs, never sold", how: "every lot kept",
      buys: `${s.lots} lots`, avg: sc.hold_all.avg_cost, held: shares(sc.hold_all.shares, sizing),
      end: sc.hold_all.value, pnl: sc.hold_all.pnl, ret: sc.hold_all.pnl_pct });
  }
  const d = sc.dca;
  if (d) {
    rows.push({ key: "dca", name: `Weekly DCA, best day: ${d.day}`,
      how: `${money(d.per_buy)} every ${d.day} at the session close, ${d.first_buy_date} → ${d.last_buy_date}`,
      buys: `${d.buys} weeks`, avg: d.avg_cost, held: fracShares(d.shares), end: d.value, pnl: d.pnl, ret: d.pnl_pct });
  }
  const l = sc.lump_sum;
  if (l) {
    rows.push({ key: "lump", name: "All at the start", how: `bought ${sc.start_date} (the period's first bar), held`,
      buys: "1", avg: l.avg_cost, held: fracShares(l.shares), end: l.value, pnl: l.pnl, ret: l.pnl_pct });
  }
  const diff = d ? s.total_pnl - d.pnl : null;
  return (
    <>
      <div className="table-scroll">
        <table className="grid bt-compare bt-same">
          <thead>
            <tr>
              <th className="l">Same {money(s.invested)}</th><th>Buys</th><th>Avg cost / share</th><th>Shares held now</th>
              <th>Ends with</th><th>P&amp;L</th><th>Return</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={r.active ? "active" : ""}>
                <td className="l">{r.active ? <b>{r.name}</b> : r.name}<small>{r.how}</small></td>
                <td>{r.buys}</td>
                <td>{perShare(r.avg)}</td>
                <td>{r.held}</td>
                <td>{money(r.end)}</td>
                <td className={dirCls(r.pnl)}><b>{usd(r.pnl)}</b></td>
                <td className={dirCls(r.ret)}>{signedPct(r.ret)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sc.dca_days.length > 1 && (
        <p className="ta-note">
          Weekly DCA by weekday (same money, every week at that day's session close):{" "}
          {sc.dca_days.map((x, i) => (
            <span key={x.day}>{i > 0 && " · "}{x.day === d?.day ? <b>{x.day.slice(0, 3)}</b> : x.day.slice(0, 3)}{" "}
              <span className={dirCls(x.pnl)}>{usd(x.pnl)} ({signedPct(x.pnl_pct, 1)})</span></span>
          ))}. The best day is picked with hindsight, so it is a demanding benchmark.
        </p>
      )}
      {d && diff !== null && (
        <p className="bt-verdict">
          Against a weekly DCA of the same money on its best weekday ({d.day}), this strategy made{" "}
          <b className={dirCls(diff)}>{money(Math.abs(diff))} {diff >= 0 ? "more" : "less"}</b>{" "}
          ({signedPct(s.return_on_invested_pct, 1)} vs {signedPct(d.pnl_pct, 1)}), at an average cost of{" "}
          {perShare(s.avg_cost)} vs {perShare(d.avg_cost)}.
          {strategy !== "long" && <> It never had more than {money(s.max_capital)} at work at once
            ({signedPct(s.return_pct, 1)} on that), while the DCA ends with all {money(d.cost)} in the stock.</>}
        </p>
      )}
    </>
  );
}

function Blocks({ sc, sizing, barUnit, strategy }: { sc: BacktestScenario; sizing: SimSizing; barUnit: string; strategy: BacktestStrategy }) {
  const s = sc.summary;
  const y = s.ytd;
  return (
    <>
      <Overall sc={sc} sizing={sizing} />
      <div className="ta-section">Same money, other ways ({sc.start_date} → {sc.end_date}, valued at the last close)</div>
      <SameMoney sc={sc} sizing={sizing} strategy={strategy} />
      <div className="bt-blocks bt-blocks-2">
        <div className="bt-block">
          <h3>YTD <small>since {y?.since ?? "—"}</small></h3>
          {y ? (
            <>
              <div className="bt-big">
                <b className={dirCls(y.pnl)}>{usd(y.pnl)}</b>
                <span className={dirCls(y.return_pct)}>{signedPct(y.return_pct)} on the money at work this year</span>
              </div>
              <div className="bt-stats">
                <Stat label="Win rate" value={pct(y.win_rate)} cls={y.win_rate !== null && y.win_rate >= 0.5 ? "up" : ""} sub={`${y.wins} of ${y.lots_sold} sold this year`} />
                <Stat label="Lots held this year" value={String(y.lots_held)} sub={`${y.lots_sold} sold this year`} />
                <Stat label="Avg / sold lot" value={signedPct(y.avg_return_pct)} cls={dirCls(y.avg_return_pct)} />
              </div>
              <p className="ta-note">Lots held over the year end count from the last close of the previous year.</p>
            </>
          ) : <p className="ta-note">No YTD figures.</p>}
        </div>
        <div className="bt-block">
          <h3>Per transaction <small>sold lots</small></h3>
          {s.closed === 0 ? <p className="ta-note">No lot was sold: {strategy === "long" ? "long-term lots are held (no sell rule yet)." : "none reached its profit-take or stop-loss yet."}</p> : (
            <>
              <div className="bt-big">
                <b className={dirCls(s.avg_return_pct)}>{signedPct(s.avg_return_pct)}</b>
                <span>average return per trade{s.avg_pnl !== null && <> ({usd(s.avg_pnl)})</>}</span>
              </div>
              <div className="bt-stats">
                <Stat label="Avg gain (winners)" value={signedPct(s.avg_win_pct)} cls="up" sub={s.avg_win_pnl !== null ? usd(s.avg_win_pnl) : undefined} />
                <Stat label="Avg loss (losers)" value={signedPct(s.avg_loss_pct)} cls="down" sub={s.avg_loss_pnl !== null ? usd(s.avg_loss_pnl) : undefined} />
                <Stat label="Best / worst" value={`${usd(s.best_pnl)} / ${usd(s.worst_pnl)}`} />
                <Stat label="Avg held" value={s.avg_bars !== null ? span(Math.round(s.avg_bars), barUnit) : "—"} />
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function SetupCompare({ r, onPick }: { r: BacktestResult; onPick: (k: BacktestSetups) => void }) {
  return (
    <div className="table-scroll">
      <table className="grid bt-compare">
        <thead>
          <tr>
            <th className="l">Short-term setups</th><th>Decisions</th><th>Win rate</th><th>Total P&amp;L</th><th>Return / $ invested</th>
            <th>Avg / trade</th><th>YTD P&amp;L</th>
          </tr>
        </thead>
        <tbody>
          {r.short_compare.map((c) => {
            const s = c.summary;
            const active = c.setups === r.params.setups;
            return (
              <tr key={c.setups} className={`${active ? "active" : ""} clickable`} onClick={() => onPick(c.setups)}
                title="Use these setups">
                <td className="l">{active ? <b>{SETUPS[c.setups]}</b> : SETUPS[c.setups]}
                  <small> · {r.short_pool[c.setups].qualified} qualify</small></td>
                <td>{c.decisions}</td>
                <td>{s ? pct(s.win_rate) : "—"}</td>
                <td className={dirCls(s?.total_pnl)}>{s ? <b>{usd(s.total_pnl)}</b> : "—"}</td>
                <td className={dirCls(s?.return_on_invested_pct)}>{s ? signedPct(s.return_on_invested_pct) : "—"}</td>
                <td className={dirCls(s?.avg_return_pct)}>{s ? signedPct(s.avg_return_pct) : "—"}</td>
                <td className={dirCls(s?.ytd?.pnl)}>{s?.ytd ? usd(s.ytd.pnl) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Trades({ run, barUnit, sizing }: { run: SimRun; barUnit: string; sizing: SimSizing }) {
  return (
    <div className="table-scroll">
      <table className="grid">
        <thead>
          <tr>
            <th className="l">Bought</th><th className="l">Strategy</th><th className="l">Setup</th><th>P / R:R</th><th>Lot</th>
            <th>at</th><th className="l">Sold</th><th>at</th><th className="l">Exit by</th><th>Held</th><th>P&amp;L</th><th>Return</th>
          </tr>
        </thead>
        <tbody>
          {run.trades.map((t) => (
            <tr key={`${t.strategy}-${t.buy_time}`} className={t.status === "open" ? "sim-open" : ""}>
              <td className="l">{t.buy_date}</td>
              <td className="l">{t.strategy === "long" ? "BUY L" : "BUY"}</td>
              <td className="l">{t.setup ? SETUP_LABEL[t.setup as Exclude<SetupName, "">] : "—"}</td>
              <td>{t.strategy === "long" ? (t.rr != null ? `${t.rr.toFixed(2)}×` : "—") : pct(t.prob)}</td>
              <td title={`${t.qty} shares for ${money(t.cost)}${t.sma != null ? ` · SMA ${price(t.sma)}` : ""}`}>
                {sizing === "usd" ? `${t.qty.toFixed(3)} sh` : `${t.qty.toLocaleString(undefined, { maximumFractionDigits: 3 })} sh`} · {money(t.cost)}
                {t.sma_side && <small> · {t.scale}× {t.sma_side} SMA</small>}
              </td>
              <td>{price(t.buy_price)}</td>
              <td className="l">{t.status === "open" ? <i>last close {t.sell_date}</i> : t.sell_date}</td>
              <td>{price(t.sell_price)}</td>
              <td className="l">{EXIT_BY[t.reason]}</td>
              <td>{span(t.bars, barUnit)}</td>
              <td className={dirCls(t.pnl)}><b>{usd(t.pnl)}</b></td>
              <td className={dirCls(t.pnl_pct)}>{signedPct(t.pnl_pct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ page */

export function BacktestPage({ a, chart, stale, onTrain, onError }: Props) {
  const r = a.result;
  const bt = useBacktest(r?.run_id ?? null, r?.backtest_periods, onError);
  const res = bt.result;
  const strategy = bt.settings.strategy;
  const sc = res?.strategies[strategy] ?? null;
  const tfLabel = (TF_LABEL as Record<string, string>)[chart.timeframe] ?? chart.timeframe;
  const chartText = `${chart.symbol} · ${rangeLabel(chart.range)} · ${tfLabel} bars`;
  return (
    <section className="card bt-page">
      <div className="card-title">
        <h2>Backtests <small>long-term, short-term and both, on the current training · research output, not advice</small></h2>
        <div className="ct-right">
          {r && <button className="btn btn-ghost" onClick={onTrain} disabled={a.loading}>Retrain on the current chart</button>}
        </div>
      </div>

      {a.loading && (
        <div className="ta-loading">
          <div className="spinner" />
          Training on {chartText}… {a.startedAt && <Elapsed since={a.startedAt} />}
          <small>Usually 5–30 seconds depending on the interval.</small>
        </div>
      )}

      {!r && !a.loading && (
        <div className="bt-empty">
          <p>No training yet. Backtests run on the BUY decisions made by <b>Find entry points</b>.</p>
          <button className="btn btn-primary" onClick={onTrain}>Train now on {chartText}</button>
          <p className="ta-note">Or open <a href="#/">Quote &amp; Chart</a>, set the range and interval, and press Find entry points.</p>
        </div>
      )}

      {r && !a.loading && (
        <div className="bt-body">
          <div className="bt-training">
            Based on the current training: <b>{r.symbol} · {rangeLabel(r.range)} · {TF_LABEL[r.timeframe]} bars</b>
            {r.extended ? " (extended hours)" : ""} · trained {r.training?.trained_at} · out-of-sample decisions{" "}
            <b>{r.backtest_earliest ?? r.window.start} → {r.asof}</b> (the analysis' model check: {r.window.start} → {r.window.end})
            {stale && <span className="bt-stale"> · the chart now shows {chartText}</span>}
          </div>
          <details className="bt-dates">
            <summary>Training dates for this run</summary>
            <TrainingDates r={r} />
          </details>

          <Controls bt={bt} thrRange={res?.model_thresholds} periods={r.backtest_periods}
            earliest={r.backtest_earliest ?? r.window.start} last={r.asof}
            todayThr={r.targets.short?.current?.threshold ?? null} />
          <p className="bt-strategy"><b>{SIM_LABEL[strategy]}:</b> {SIM_RULE[strategy]}.</p>

          {bt.error && (
            <div className="ta-stale">{bt.error} <button className="link" onClick={onTrain}>Retrain</button></div>
          )}

          {res && (
            <p className="bt-pool">
              Long-term: <b>{res.long_pool.qualified}</b> BUY L decisions qualify ({res.long_pool.panic_bars ?? 0} panic-selling
              bars, or rebound bars with reward ≥ {res.long_pool.min_rr}× risk, highest {res.long_pool.max_rr}×) · Short-term:{" "}
              <b>{res.short_pool[res.params.setups].qualified}</b> BUY decisions qualify
              ({SETUPS[res.params.setups].toLowerCase()} {res.params.setups === "both" ? "setups" : "setup"}, P ≥{" "}
              {res.params.min_prob === null ? `the model's threshold (${pctRange(res.model_thresholds)})`
                : `${Math.round(res.params.min_prob * 100)}%`}, highest P {pct(res.short_pool[res.params.setups].max_prob)}) ·
              one per {res.cooldown} bars in {res.period.start} → {res.period.end}, all simulated · the stock itself:{" "}
              <b className={dirCls(res.buy_hold_pct)}>{signedPct(res.buy_hold_pct, 1)}</b> over the period.
            </p>
          )}

          {bt.loading && !res && <div className="ta-loading"><div className="spinner" />Running the backtest…</div>}

          {res && (
            <>
              <div className="ta-section">The three strategies ({res.period.start} → {res.period.end}, same settings; click one to see it in full)</div>
              <StrategyTable res={res} active={strategy} onPick={(k) => bt.setSettings({ strategy: k })} />
            </>
          )}

          {res && !sc && <p className="bt-none">No BUY decisions match these settings for this strategy.</p>}

          {res && sc && (
            <div className={bt.loading ? "bt-results busy" : "bt-results"}>
              <Blocks sc={sc} sizing={res.params.sizing} barUnit={res.bar_unit} strategy={strategy} />
              {strategy === "combined" && (
                <>
                  <div className="ta-section">Win rate and P&amp;L by strategy</div>
                  <ByStrategy run={sc} />
                </>
              )}
              {sc.by_sma && res.params.long_sma && (
                <>
                  <div className="ta-section">Long-term lots by SMA {res.params.long_sma.length}: bought below vs above it</div>
                  <BySma run={sc} length={res.params.long_sma.length} />
                </>
              )}
              <div className="ta-section">Win rate and P&amp;L by BUY setup</div>
              <BySetup run={sc} />
              {strategy !== "long" && (
                <>
                  <div className="ta-section">Short-term: rebound vs trend vs both (same period, threshold and lot size)</div>
                  <SetupCompare r={res} onPick={(k) => bt.setSettings({ setups: k })} />
                </>
              )}
              <div className="ta-section">Trades ({sc.trades.length} lots, newest first)</div>
              <Trades run={sc} barUnit={res.bar_unit} sizing={res.params.sizing} />
              <p className="ta-note">
                How it works: a short-term BUY is any bar in the chosen setup with the model's out-of-sample P (it never saw
                that bar's outcome) at or above the threshold - the model's own (training base rate + 10 points, per retrain,
                the same decisions as the analysis) unless you set a number. Its lot is sold at the profit-take or the
                stop-loss, whichever is hit first; there is no time limit, so a lot that has hit neither is still held. A
                long-term BUY L is any panic-selling bar (daily RSI(14) &lt; 30 and VIX ≥ 25), or any rebound bar whose reward
                (points up to the recent high) is at least the chosen multiple of its risk (points down to the recent low); its lot is held - no sell rule yet - so its result is
                the unrealized gain / loss at the period's last close. At most one decision per {res.cooldown} bars per
                strategy, every one inside the period, and "both" runs the two lists together. Every BUY buys{" "}
                {res.params.sizing === "usd" ? "$100" : "1 share"} at that close (also while holding)
                {res.params.long_sma ? <>; with sizing by SMA on, a BUY L whose close is below the SMA{" "}
                  {res.params.long_sma.length} of the chart's bars buys {res.params.long_sma.below}× that, at or above it{" "}
                  {res.params.long_sma.above}× (1× while the SMA does not exist yet)</> : ""}. Lots still held at
                the period's end - also a short-term lot whose profit-take or stop-loss came later - are valued at its last
                close. "Same money, other ways" spends what the BUYs spent over the same period: in equal weekly amounts
                (weekly DCA: every week at one weekday's daily session close - Monday to Friday tried, the best shown; a
                holiday buys on the next session), all at the period's first close, or (short-term) on the same BUYs without ever selling. The decisions come from the walk-forward
                model, which never saw the outcome of a bar it scored. Before commissions and slippage. Past results do not
                guarantee future results.
              </p>
            </div>
          )}

          <DecisionLogs r={r} sizing={bt.settings.sizing} />
        </div>
      )}
    </section>
  );
}
