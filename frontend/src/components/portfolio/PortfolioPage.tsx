/**
 * Portfolio Strategy page: build a mix of stocks (weights in %) and buy it every week with a fixed amount (weekly
 * DCA, default $100 of the chart's stock), over the last N years (default 10, up to 30), against the same weekly money put
 * into 100% SPY and into 100% QQQ. The server simulates all three on the same sessions (/api/portfolio/dca).
 *   settings   holdings (symbol + weight, up to 10, equal-weight helper) · $ per week · years · buy day
 *   optimizer  picking a goal (best risk-adjusted / highest value / smallest drawdown) runs it at once: suggested
 *              weights for the stocks in the editor, a 70/30 holdout check, "Apply these weights" (OptimizerPanel).
 *              Once a goal is picked, changing the stocks / amount / years / day re-runs it (debounced).
 *   results    headline vs SPY / QQQ · comparison table · value over time (chart) · year by year · one-time purchase
 *              instead (the same total, or the amount given, all on the first day: table incl. vs weekly DCA + chart)
 * Settings are kept in localStorage; until the holdings are edited they follow the chart's symbol.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, isAbort, type ApiError } from "../../services/api";
import type {
  DcaAllocation, DcaRecovery, DcaResult, RebalanceMode, DcaSeries, DcaSeriesKey, DropMeasure, InvestMode, OptGoal, OptimizeResult, OptWeight,
} from "../../types/api";
import { DcaChart, SERIES_COLOR } from "./DcaChart";
import { GOAL_HINT, GOAL_LABEL, OptimizerPanel } from "./OptimizerPanel";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] as const;
const STORE = "portfolioDca";
const MAX_HOLDINGS = 10;
const MAX_YEARS = 30;
const SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;

interface Holding { symbol: string; weight: string }   // strings while typing
interface Settings {
  holdings: Holding[]; amount: string; years: string; weekday: string; touched: boolean;
  mode: InvestMode;   // weekly DCA, or one purchase on the first day
  lump: string;       // the one-time amount (mode "once")
  maxDd: string;      // optimizer "Beat SPY": the drop limit in %; "" = SPY's own
  measure: DropMeasure;   // optimizer: a drop = the worst calendar-year loss, or the peak-to-trough drawdown
  rebalance: RebalanceMode;   // none | yearly (first close of every year) | band (when a holding drifts too far)
  band: string;               // "band": the drift that triggers it, in percentage points
}
const DEFAULT_LUMP = "10000";
const DEFAULT_BAND = "5";
const BAND_MIN = 1, BAND_MAX = 50;
const REBALANCE_MODES: RebalanceMode[] = ["none", "yearly", "band"];
const GOALS: OptGoal[] = ["beat_spy", "sharpe", "value", "drawdown"];

const money = (v: number, cents = false) =>
  `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`;
const pctS = (v: number | null | undefined) =>
  v === null || v === undefined ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`;
const dir = (v: number | null | undefined) => (v === null || v === undefined || v === 0 ? "" : v > 0 ? "up" : "down");

function load(symbol: string): Settings {
  const fresh: Settings = { holdings: [{ symbol, weight: "100" }], amount: "100", years: "10", weekday: "Monday",
    touched: false, mode: "dca", lump: DEFAULT_LUMP, maxDd: "", measure: "year", rebalance: "none", band: DEFAULT_BAND };
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? "") as Partial<Settings>;
    if (s && Array.isArray(s.holdings) && s.holdings.length) {
      return { holdings: s.holdings, amount: s.amount ?? fresh.amount, years: s.years ?? fresh.years,
        weekday: s.weekday ?? fresh.weekday, touched: !!s.touched, mode: s.mode === "once" ? "once" : "dca",
        lump: s.lump || DEFAULT_LUMP, maxDd: s.maxDd ?? "", measure: s.measure === "peak" ? "peak" : "year",
        // older settings stored an on / off switch (true = yearly)
        rebalance: (s.rebalance as unknown) === true ? "yearly" : REBALANCE_MODES.includes(s.rebalance as RebalanceMode)
          ? s.rebalance as RebalanceMode : "none",
        band: s.band || DEFAULT_BAND };
    }
  } catch { /* first visit */ }
  return fresh;
}

/** Problems with the settings (empty = runnable), and the parsed request. */
function check(s: Settings) {
  const errors: string[] = [];
  const syms = s.holdings.map((h) => h.symbol.trim().toUpperCase());
  const weights = s.holdings.map((h) => Number(h.weight));
  syms.forEach((x) => { if (!SYMBOL_RE.test(x)) errors.push(x ? `"${x}" is not a ticker` : "a ticker is empty"); });
  if (new Set(syms).size !== syms.length) errors.push("a ticker is listed twice");
  if (weights.some((w) => !Number.isFinite(w) || w <= 0)) errors.push("every weight must be above 0%");
  const total = weights.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  if (Math.abs(total - 100) > 0.5) errors.push(`weights add up to ${+total.toFixed(2)}%, not 100%`);
  const once = s.mode === "once";
  const amount = Number(s.amount);
  const lump = Number(s.lump);
  if (!once && (!s.amount.trim() || !Number.isFinite(amount) || amount < 1 || amount > 1_000_000)) {
    errors.push("weekly amount must be $1 – $1,000,000");
  }
  if (once && (!s.lump.trim() || !Number.isFinite(lump) || lump < 1 || lump > 100_000_000)) {
    errors.push("one-time amount must be $1 – $100,000,000");
  }
  const maxDd = s.maxDd.trim() === "" ? undefined : Number(s.maxDd);
  const maxDdOk = maxDd === undefined || (Number.isFinite(maxDd) && maxDd >= 1 && maxDd <= 95);
  const band = Number(s.band);
  const useBand = s.rebalance === "band";
  if (useBand && (!s.band.trim() || !Number.isFinite(band) || band < BAND_MIN || band > BAND_MAX)) {
    errors.push(`drift band must be ${BAND_MIN} – ${BAND_MAX} points`);
  }
  const rebalance = s.rebalance === "none" ? undefined : s.rebalance;
  const bandQ = useBand ? band : undefined;
  const years = Number(s.years);
  if (!Number.isInteger(years) || years < 1 || years > MAX_YEARS) errors.push(`years must be 1 – ${MAX_YEARS}`);
  const symOk = syms.length >= 2 && new Set(syms).size === syms.length && syms.every((x) => SYMBOL_RE.test(x));
  return {
    errors, total,
    // the optimizer only needs the stocks (2+) and the amount / years / day - not valid weights
    canOptimize: symOk && maxDdOk
      && !errors.some((e) => e.startsWith("weekly") || e.startsWith("one-time") || e.startsWith("years") || e.startsWith("drift")),
    optQuery: { symbols: syms.join(","), amount: once ? lump : amount, years, weekday: s.weekday, mode: s.mode,
      max_dd: maxDd, measure: s.measure, rebalance, band: bandQ },
    // undefined fields are left out of the request
    query: {
      holdings: syms.map((x, i) => `${x}:${weights[i]}`).join(","), years, mode: s.mode,
      amount: once ? undefined : amount, weekday: once ? undefined : s.weekday, lump: once ? lump : undefined,
      rebalance, band: bandQ,
    } as { holdings: string; years: number; mode: InvestMode; amount?: number; weekday?: string; lump?: number;
      rebalance?: RebalanceMode; band?: number },
  };
}

function equalWeights(n: number): string[] {
  const base = Math.floor((100 / n) * 100) / 100;
  const first = +(100 - base * (n - 1)).toFixed(2);
  return Array.from({ length: n }, (_, i) => String(i === 0 ? first : base));
}

/* ------------------------------------------------------------------ settings form */

/** "e.g. SOXX 65%: rebalance above 75% or below 55%" for the first holding. */
function bandHint(s: Settings): string {
  const band = Number(s.band);
  const h = s.holdings[0];
  const w = Number(h?.weight);
  if (!Number.isFinite(band) || band <= 0 || !h || !Number.isFinite(w)) return "when a holding is that many points off its target";
  const hi = w + band, lo = w - band;
  return `e.g. ${h.symbol || "the first stock"} ${+w.toFixed(2)}%: rebalance once it is above ${+hi.toFixed(2)}%`
    + (lo > 0 ? ` or below ${+lo.toFixed(2)}%` : "");
}

function Controls({ s, set, total, errors, busy, onRun, onRebalance, canOptimize, goal, optBusy, onGoal }: {
  s: Settings; set: (p: Partial<Settings>) => void; total: number; errors: string[]; busy: boolean; onRun: () => void;
  onRebalance: (mode: RebalanceMode) => void;
  canOptimize: boolean; goal: OptGoal | null; optBusy: boolean; onGoal: (g: OptGoal) => void;
}) {
  const setHolding = (i: number, p: Partial<Holding>) =>
    set({ holdings: s.holdings.map((h, j) => (j === i ? { ...h, ...p } : h)), touched: true });
  return (
    <div className="pf-controls">
      <div className="pf-holdings">
        <div className="pf-h-head"><span>Stock</span><span>Weight</span><span /></div>
        {s.holdings.map((h, i) => (
          <div key={i} className="pf-h-row">
            <input className="pf-sym" value={h.symbol} aria-label={`Stock ${i + 1} ticker`} maxLength={10}
              onChange={(e) => setHolding(i, { symbol: e.target.value.toUpperCase() })} />
            <span className="pf-w">
              <input type="number" min={0} max={100} step={1} value={h.weight} aria-label={`Stock ${i + 1} weight %`}
                onChange={(e) => setHolding(i, { weight: e.target.value })} /> %
            </span>
            <button className="pf-x" title="Remove" aria-label={`Remove ${h.symbol || "stock"}`}
              disabled={s.holdings.length === 1}
              onClick={() => set({ holdings: s.holdings.filter((_, j) => j !== i), touched: true })}>×</button>
          </div>
        ))}
        <div className="pf-h-foot">
          <button className="btn btn-ghost" disabled={s.holdings.length >= MAX_HOLDINGS}
            onClick={() => set({ holdings: [...s.holdings, { symbol: "", weight: "0" }], touched: true })}>+ Add stock</button>
          <button className="btn btn-ghost" disabled={s.holdings.length < 2}
            onClick={() => {
              const w = equalWeights(s.holdings.length);
              set({ holdings: s.holdings.map((h, i) => ({ ...h, weight: w[i] })), touched: true });
            }}>Equal weights</button>
          <span className={`pf-total ${Math.abs(total - 100) > 0.5 ? "bad" : ""}`}>Total {+total.toFixed(2)}%</span>
        </div>
      </div>

      <div className="pf-opts">
        <div className="bt-field"><span>How you invest</span>
          <div className="seg seg-sm" role="group" aria-label="How you invest">
            <button className={s.mode === "dca" ? "on" : ""} onClick={() => set({ mode: "dca" })}>Weekly DCA</button>
            <button className={s.mode === "once" ? "on" : ""} onClick={() => set({ mode: "once" })}>One-time purchase</button>
          </div>
          <small>{s.mode === "dca" ? "buy every week" : "buy once on the first day, then hold"}</small>
        </div>
        {s.mode === "dca" ? (
          <label className="bt-field"><span>Each week</span>
            <span className="pf-money">$<input type="number" min={1} step={10} value={s.amount}
              onChange={(e) => set({ amount: e.target.value })} /></span>
            <small>split by the weights</small>
          </label>
        ) : (
          <label className="bt-field"><span>One-time amount</span>
            <span className="pf-money">$<input type="number" min={1} step={1000} value={s.lump}
              className="pf-lump" onChange={(e) => set({ lump: e.target.value })} /></span>
            <small>split by the weights, bought on the first trading day</small>
          </label>
        )}
        <label className="bt-field"><span>Years</span>
          <input type="number" min={1} max={MAX_YEARS} step={1} value={s.years} onChange={(e) => set({ years: e.target.value })} />
          <small>1 – {MAX_YEARS}, up to today</small>
        </label>
        {s.mode === "dca" && (
          <div className="bt-field"><span>Buy day</span>
            <div className="seg seg-sm" role="group" aria-label="Buy day">
              {WEEKDAYS.map((d) => (
                <button key={d} className={s.weekday === d ? "on" : ""} onClick={() => set({ weekday: d })}>{d.slice(0, 3)}</button>
              ))}
            </div>
            <small>at that day's close; a holiday buys the next session</small>
          </div>
        )}
        <div className="bt-field"><span>Rebalance</span>
          <div className="pf-rebal">
            <div className="seg seg-sm" role="group" aria-label="Rebalance">
              <button className={s.rebalance === "none" ? "on" : ""} onClick={() => onRebalance("none")}
                title="Never sell: the holdings that grow faster become a bigger part of the portfolio">Never</button>
              <button className={s.rebalance === "yearly" ? "on" : ""} onClick={() => onRebalance("yearly")}
                title="On the first trading day of every year, sell the surplus of the holdings above their target and buy the ones below it">Every year</button>
              <button className={s.rebalance === "band" ? "on" : ""} onClick={() => onRebalance("band")}
                title="Checked at every close: as soon as any holding is more than the band away from its target weight, all of them are traded back to their targets">On drift</button>
            </div>
            {s.rebalance === "band" && (
              <span className="pf-money pf-band">±<input type="number" min={BAND_MIN} max={BAND_MAX} step={1} value={s.band}
                aria-label="Drift band in percentage points" onChange={(e) => set({ band: e.target.value })} /> pts</span>
            )}
          </div>
          <small>{s.rebalance === "yearly" ? "back to the target weights each January"
            : s.rebalance === "band" ? bandHint(s)
            : "hold - weights drift with growth"}</small>
        </div>
        <button className="btn btn-primary pf-run" disabled={busy || errors.length > 0} onClick={onRun}>
          {busy ? <><span className="spinner spinner-sm" /> Running…</> : "Run"}
        </button>
      </div>

      <div className="pf-optctl">
        <div className="bt-field"><span>Optimize weights for</span>
          <div className="seg seg-sm" role="group" aria-label="Optimizer goal">
            {GOALS.map((g) => (
              <button key={g} className={goal === g ? "on" : ""} disabled={!canOptimize}
                title={canOptimize ? `${GOAL_HINT[g]} - click to find the best weights of these stocks` : "Add at least two different stocks"}
                onClick={() => onGoal(g)}>{GOAL_LABEL[g]}</button>
            ))}
          </div>
          <small>{!canOptimize ? "add at least two different stocks (and a valid drawdown limit) to optimize"
            : goal ? GOAL_HINT[goal] : "pick a goal: the best weights of these stocks are found right away"}</small>
        </div>
        {goal && (
          <div className="bt-field"><span>Measure a drop as</span>
            <div className="seg seg-sm" role="group" aria-label="Drop measure">
              <button className={s.measure === "year" ? "on" : ""} onClick={() => set({ measure: "year" })}
                title="The worst calendar-year loss (full years)">Worst year</button>
              <button className={s.measure === "peak" ? "on" : ""} onClick={() => set({ measure: "peak" })}
                title="The largest fall from a peak at any time (max drawdown)">Peak to trough</button>
            </div>
            <small>{s.measure === "year" ? "the worst calendar-year loss" : "the largest fall from any peak"}</small>
          </div>
        )}
        {goal === "beat_spy" && (
          <label className="bt-field"><span>{s.measure === "year" ? "Worst year loss at most" : "Worst drop at most"}</span>
            <span className="pf-money"><input type="number" min={1} max={95} step={1} value={s.maxDd} placeholder="SPY's"
              onChange={(e) => set({ maxDd: e.target.value })} /> %</span>
            <small>blank = SPY's own over the same years</small>
          </label>
        )}
        {optBusy && <span className="pf-optbusy"><span className="spinner spinner-sm" /> Optimizing…</span>}
      </div>
      {errors.length > 0 && <p className="pf-errors">Fix: {errors.join(" · ")}.</p>}
    </div>
  );
}

/* ------------------------------------------------------------------ results */

const Swatch = ({ k }: { k: DcaSeriesKey }) => <i className="dca-swatch" style={{ background: SERIES_COLOR[k] }} />;

function Headline({ r }: { r: DcaResult }) {
  const [mix, spy, qqq] = r.series;
  const reb = r.params.rebalance !== "none" && r.params.holdings.length > 1 ? <> ({rebalanceShort(r.params)})</> : null;
  const vs = (b: DcaSeries) => {
    const d = mix.summary.value - b.summary.value;
    if (Math.abs(d) < 0.5) return <>the same as {b.label}</>;
    return <><b className={dir(d)}>{money(Math.abs(d))} {d >= 0 ? "more" : "less"}</b> than {b.label}</>;
  };
  if (r.mode === "once") {
    return (
      <p className="pf-headline">
        Buying <b>{money(mix.summary.invested)}</b> of <b>{mix.label}</b>{reb} once on {r.window.start} and holding it is worth{" "}
        <b>{money(mix.summary.value)}</b> now — {vs(spy)} and {vs(qqq)} bought the same day.
      </p>
    );
  }
  return (
    <p className="pf-headline">
      Putting <b>{money(r.params.amount ?? 0)}</b> a week into <b>{mix.label}</b>{reb} since {r.window.start} ({mix.summary.buys}{" "}
      buys, {money(mix.summary.invested)} in total) is worth <b>{money(mix.summary.value)}</b> now —{" "}
      {vs(spy)} and {vs(qqq)}.
    </p>
  );
}

/** Calendar days as a readable span: days, then months, then years. */
function span(days: number): string {
  if (days < 45) return `${days} day${days === 1 ? "" : "s"}`;
  if (days < 730) return `${(days / 30.44).toFixed(1)} mo`;
  return `${(days / 365.25).toFixed(1)} yrs`;
}

/** The second line of a pullback cell: when it got back to its peak, and how long that took. */
function Recovery({ r }: { r: DcaRecovery | null }) {
  if (!r) return null;
  return (
    <div className="pf-rec">
      {r.recovered
        ? <>recovered {r.recovered} · {span(r.recover_days ?? 0)} after the low ({span(r.under_days)} below peak)</>
        : <span className="pf-rec-open">not recovered yet · {span(r.under_days)} below peak so far</span>}
    </div>
  );
}

const ROWS: { label: string; title?: string; cell: (s: DcaSeries["summary"]) => JSX.Element | string }[] = [
  { label: "Money put in", cell: (s) => money(s.invested) },
  { label: "Value now", cell: (s) => <b>{money(s.value)}</b> },
  { label: "Profit", cell: (s) => <span className={dir(s.profit)}>{money(s.profit)}</span> },
  { label: "Return on money put in", cell: (s) => <span className={dir(s.return_pct)}>{pctS(s.return_pct)}</span> },
  { label: "Average annual return",
    title: "The average of the calendar years' returns in the Year by year table (full years only - the partial first year and the year to date are left out)",
    cell: (s) => <span><b className={dir(s.avg_annual_pct)}>{pctS(s.avg_annual_pct)}</b>{" "}
      <small>{s.annual_years} {s.annual_partial ? "partial " : ""}year{s.annual_years === 1 ? "" : "s"}</small></span> },
  { label: "Best year", title: "The highest calendar-year return (full years)",
    cell: (s) => (s.best_year
      ? <span><span className={dir(s.best_year.return_pct)}>{pctS(s.best_year.return_pct)}</span> <small>{s.best_year.year}</small></span>
      : "—") },
  { label: "Worst year", title: "The lowest calendar-year return (full years)",
    cell: (s) => (s.worst_year
      ? <span><span className={dir(s.worst_year.return_pct)}>{pctS(s.worst_year.return_pct)}</span> <small>{s.worst_year.year}</small></span>
      : "—") },
  { label: "Max drawdown",
    title: "Largest fall of the mix from a peak (time-weighted, so new money does not hide it): peak → bottom, then when it got back to that peak",
    cell: (s) => <span><span className="down">{pctS(s.max_drawdown_pct)}</span> <small>{s.max_drawdown_from} → {s.max_drawdown_to}</small>
      <Recovery r={s.max_drawdown_recovery} /></span> },
  { label: "Longest time below a peak",
    title: "The longest stretch from a peak until the mix was back at it - even a shallow fall counts, it is about time, not depth (peak → back at peak, with its deepest point)",
    cell: (s) => {
      const u = s.longest_underwater;
      if (!u) return <span className="note">never fell</span>;
      return (
        <span><b>{span(u.days)}</b> <small>{u.from} → {u.recovered ?? "still below"}</small>
          <div className="pf-rec">deepest <span className="down">{pctS(u.depth_pct)}</span> on {u.bottom}
            {!u.recovered && <span className="pf-rec-open"> · not recovered yet</span>}</div></span>
      );
    } },
  { label: "Largest paper loss", title: "The most the holdings were ever worth less than the money put in",
    cell: (s) => (s.worst_paper_loss < 0
      ? <span><span className="down">{money(s.worst_paper_loss)}</span> <small>{s.worst_paper_loss_date}</small></span>
      : <span className="note">never below</span>) },
];

type Row = { label: string; title?: string; cell: (s: DcaSeries["summary"], key: DcaSeriesKey) => JSX.Element | string };

function Compare({ series, title, rows = ROWS }: { series: DcaSeries[]; title: string; rows?: Row[] }) {
  return (
    <div className="table-scroll">
      <table className="grid pf-compare">
        <thead>
          <tr><th className="l">{title}</th>
            {series.map((s) => <th key={s.key}><Swatch k={s.key} />{s.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <td className="l" title={row.title}>{row.label}{row.title && <span className="pf-q"> ⓘ</span>}</td>
              {series.map((s) => <td key={s.key}>{row.cell(s.summary, s.key)}</td>)}
            </tr>
          ))}
          {series[0].annual.slice(-RECENT_PULLBACKS).reverse().map((y, i) => (
            <tr key={`pb${y.year}`} className={i === 0 ? "pf-pb-first" : ""}>
              <td className="l" title="The largest fall from a peak inside that calendar year, with its peak → bottom dates (the previous year-end close counts as the first peak), and when it got back to that peak (possibly in a later year)">
                Worst pullback {y.year}{i === 0 && y.partial && <small> to date</small>}<span className="pf-q"> ⓘ</span></td>
              {series.map((s) => {
                const a = s.annual.find((x) => x.year === y.year);
                if (!a) return <td key={s.key}>—</td>;
                return (
                  <td key={s.key}>
                    <span className={a.max_drawdown_pct < 0 ? "down" : ""}>{pctS(a.max_drawdown_pct)}</span>{" "}
                    {a.max_drawdown_from
                      ? <small>{a.max_drawdown_from} → {a.max_drawdown_to}</small>
                      : <small>never fell</small>}
                    <Recovery r={a.max_drawdown_recovery} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const RECENT_PULLBACKS = 5;   // the comparison table lists the worst pullback of the last 5 calendar years

/** One-time purchase instead: the same total (or the amount given) all on the first day, held. */
/** The comparison rows of a one-time purchase: + its steady yearly growth rate. */
const ONCE_ROWS: Row[] = [
  ...ROWS.slice(0, 4),
  { label: "Annual growth (CAGR)", title: "The steady yearly rate that turns the one-time amount into today's value",
    cell: (s) => <b className={dir(s.irr_pct)}>{pctS(s.irr_pct)}</b> },
  ...ROWS.slice(4),
];

function rebalanceShort(p: DcaResult["params"]): string {
  return p.rebalance === "band" ? `rebalanced on a ±${p.band} pt drift` : "rebalanced every year";
}

/** Each holding today: bought at its target weight every time, and never rebalanced (winners grow past their target),
 *  or rebalanced yearly / on drift. */
function Allocation({ a, once, p }: { a: DcaAllocation; once: boolean; p: DcaResult["params"] }) {
  const invested = a.rows.reduce((t, x) => t + x.invested, 0);
  const profit = a.value - invested;
  const reb = a.rebalances > 0;
  const signed = (v: number) => (Math.abs(v) < 0.5 ? "—" : `${v > 0 ? "bought " : "sold "}${money(Math.abs(v))}`);
  return (
    <>
      <h3 className="pf-sub">Allocation on {a.date}</h3>
      <div className="table-scroll">
        <table className="grid pf-alloc">
          <thead>
            <tr>
              <th className="l">Ticker</th>
              <th title={once ? "The split of the one-time purchase" : "The split of every weekly buy"}>Target</th>
              <th className="l pf-alloc-barh" title="Share of the portfolio's value now; the tick marks the target">Now</th>
              <th title="Now minus target, in percentage points">Drift</th>
              <th>Money put in</th>
              {reb && <th title="Net dollars the rebalances moved into (bought) or out of (sold) this holding">Rebalancing</th>}
              <th title="Dividends reinvested">Shares</th><th>Last close</th>
              <th>Value now</th><th>Profit</th><th>Return</th>
            </tr>
          </thead>
          <tbody>
            {a.rows.map((x) => (
              <tr key={x.symbol}>
                <td className="l"><b>{x.symbol}</b></td>
                <td>{x.target_pct.toFixed(1)}%</td>
                <td className="l">
                  <span className="pf-alloc-bar" title={`${x.now_pct.toFixed(1)}% now · target ${x.target_pct.toFixed(1)}%`}>
                    <span className="pf-alloc-fill" style={{ width: `${Math.min(x.now_pct, 100)}%` }} />
                    <span className="pf-alloc-tick" style={{ left: `${Math.min(x.target_pct, 100)}%` }} />
                  </span>
                  <b>{x.now_pct.toFixed(1)}%</b>
                </td>
                <td>
                  {Math.abs(x.drift_pct) < 0.05 ? "0.0" : `${x.drift_pct > 0 ? "+" : "−"}${Math.abs(x.drift_pct).toFixed(1)}`} pts
                </td>
                <td>{money(x.invested)}</td>
                {reb && <td>{signed(x.rebalanced)}</td>}
                <td>{x.shares.toLocaleString("en-US", { maximumFractionDigits: 3 })}</td>
                <td>{money(x.price, true)}</td>
                <td><b>{money(x.value)}</b></td>
                <td className={dir(x.profit)}>{money(x.profit)}</td>
                <td className={dir(x.return_pct)}>{pctS(x.return_pct)}</td>
              </tr>
            ))}
            {a.rows.length > 1 && (
              <tr className="pf-alloc-total">
                <td className="l">Total</td><td>100%</td><td className="l"><b>100%</b></td><td />
                <td>{money(invested)}</td>{reb && <td />}<td /><td /><td><b>{money(a.value)}</b></td>
                <td className={dir(profit)}>{money(profit)}</td>
                <td className={dir(profit)}>{pctS(invested > 0 ? (a.value / invested - 1) * 100 : null)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {a.rows.length > 1 && (reb ? (
        <p className="ta-note">
          {once ? "Bought once at the target split" : "Every weekly buy used the target split"}, and {p.rebalance === "band"
            ? <>whenever a holding drifted more than {p.band} points from its target (checked at every close)</>
            : <>on the first trading day of every year</>} the holdings were traded back to the targets:{" "}
          <b>{a.rebalances} rebalance{a.rebalances === 1 ? "" : "s"}</b>, selling (and
          buying) {money(a.rebalance_traded)} in all, with no trading cost or tax counted. The weights above drifted only
          since the last one. Profit = value − money put in − rebalancing bought (+ sold). Prices include dividends
          (reinvested as extra shares).
        </p>
      ) : (
        <p className="ta-note">
          {once ? "Bought once at the target split" : "Every weekly buy used the target split"} and nothing was ever sold or
          rebalanced, so the holdings that grew faster now make up more of the portfolio than their target. Prices
          include dividends (reinvested as extra shares).
        </p>
      ))}
    </>
  );
}

function LumpSum({ r }: { r: DcaResult }) {
  const L = r.lump;
  if (!L) return null;
  const dcaValue = Object.fromEntries(r.series.map((s) => [s.key, s.summary.value])) as Record<DcaSeriesKey, number>;
  const [mix] = L.series;
  const rows: Row[] = [
    ...ONCE_ROWS,
    ...(L.same_as_dca ? [{
      label: "vs the same money weekly", title: "Value now minus the weekly-DCA value of the same total (the table above)",
      cell: (s: DcaSeries["summary"], k: DcaSeriesKey) => {
        const d = s.value - dcaValue[k];
        return <b className={dir(d)}>{d >= 0 ? "+" : "−"}{money(Math.abs(d))} {d >= 0 ? "one-time wins" : "weekly wins"}</b>;
      },
    }] : []),
  ];
  return (
    <>
      <h3 className="pf-sub">One-time purchase instead</h3>
      <p className="pf-headline">
        Buying <b>{money(L.amount)}</b> of <b>{mix.label}</b> once on {L.date}
        {L.same_as_dca ? <> (the same total as the weekly plan)</> : null} and holding it is worth{" "}
        <b>{money(mix.summary.value)}</b> now
        {L.same_as_dca && <> — <b className={dir(mix.summary.value - dcaValue.portfolio)}>
          {money(Math.abs(mix.summary.value - dcaValue.portfolio))} {mix.summary.value >= dcaValue.portfolio ? "more" : "less"}</b>{" "}
          than putting it in weekly</>}.
      </p>
      <Compare series={L.series} title={`One-time · ${L.date}`} rows={rows} />
      <Allocation a={L.allocation} once p={r.params} />
      <DcaChart r={{ ...r, series: L.series, curve: L.curve }} />
      <p className="ta-note">
        Money that the weekly plan has not put in yet is not counted anywhere (no cash interest), so on a rising market a
        one-time purchase of the same total usually ends ahead - it was invested for longer - while weekly buying lowers
        the risk of a bad start date.
      </p>
    </>
  );
}

function Annual({ r }: { r: DcaResult }) {
  const years = r.series[0].annual.map((a) => a.year).slice().reverse();
  const at = (s: DcaSeries, y: number) => s.annual.find((a) => a.year === y)!;
  return (
    <div className="table-scroll">
      <table className="grid pf-annual">
        <thead>
          <tr>
            <th className="l" rowSpan={2}>Year</th><th rowSpan={2}>Put in that year</th><th rowSpan={2}>Put in so far</th>
            {r.series.map((s) => <th key={s.key} colSpan={2} className="pf-grp"><Swatch k={s.key} />{s.label}</th>)}
          </tr>
          <tr>{r.series.map((s) => [<th key={`${s.key}r`}>Return</th>, <th key={`${s.key}v`}>Value at year end</th>])}</tr>
        </thead>
        <tbody>
          {years.map((y) => {
            const a0 = at(r.series[0], y);
            const best = Math.max(...r.series.map((s) => at(s, y).return_pct ?? -Infinity));
            return (
              <tr key={y}>
                <td className="l">{y}{a0.partial && <small className="pf-partial"> {y === years[0] ? "to date" : "from " + r.window.start.slice(5)}</small>}</td>
                <td>{money(a0.added)}</td><td>{money(a0.invested)}</td>
                {r.series.map((s) => {
                  const a = at(s, y);
                  return [
                    <td key={`${s.key}r`} className={dir(a.return_pct)}>
                      {a.return_pct === best && <span className="pf-best" title="Best of the three this year">▲ </span>}{pctS(a.return_pct)}
                    </td>,
                    <td key={`${s.key}v`}>{money(a.value)}</td>,
                  ];
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ page */

/** Banner sources: each run's error stays until that same kind of run succeeds. */
const SRC_DCA = "portfolio-dca";
const SRC_OPT = "portfolio-opt";

export function PortfolioPage({ symbol, active, onError, onOk }: {
  symbol: string; active: boolean;
  onError: (e: ApiError, source: string) => void;
  onOk: (source: string) => void;      // clear the banner if this source raised it
}) {
  const [s, setS] = useState<Settings>(() => load(symbol));
  const [res, setRes] = useState<DcaResult | null>(null);
  const [busy, setBusy] = useState(false);
  const ctrl = useRef<AbortController | null>(null);
  const ran = useRef(false);
  const set = useCallback((p: Partial<Settings>) => setS((o) => ({ ...o, ...p })), []);
  const { errors, total, query, canOptimize, optQuery } = check(s);
  const [opt, setOpt] = useState<OptimizeResult | null>(null);
  const [optBusy, setOptBusy] = useState(false);
  const [goal, setGoal] = useState<OptGoal | null>(null);   // none until the user picks one
  const optCtrl = useRef<AbortController | null>(null);

  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(s)); }, [s]);
  // until the holdings are edited, they are the chart's stock at 100%
  useEffect(() => {
    if (!s.touched) set({ holdings: [{ symbol, weight: "100" }] });
  }, [symbol, s.touched, set]);

  const run = useCallback(async (q?: typeof query) => {
    if (!q && errors.length) return;
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setBusy(true);
    try {
      setRes(await api.portfolioDca(q ?? query, c.signal));
      onOk(SRC_DCA);
    } catch (e) {
      if (!isAbort(e)) onError(e as ApiError, SRC_DCA);
    } finally {
      if (ctrl.current === c) setBusy(false);
    }
  }, [errors.length, query.holdings, query.amount, query.years, query.weekday, query.lump, query.mode, query.rebalance, query.band, onError, onOk]);  // eslint-disable-line react-hooks/exhaustive-deps

  const optimize = useCallback(async (g: OptGoal) => {
    if (!canOptimize) return;
    optCtrl.current?.abort();
    const c = new AbortController();
    optCtrl.current = c;
    setOptBusy(true);
    try {
      setOpt(await api.portfolioOptimize(
        { ...optQuery, goal: g, max_dd: g === "beat_spy" ? optQuery.max_dd : undefined }, c.signal));  // measure: always
      onOk(SRC_OPT);
    } catch (e) {
      if (!isAbort(e)) onError(e as ApiError, SRC_OPT);
    } finally {
      if (optCtrl.current === c) setOptBusy(false);
    }
  }, [canOptimize, optQuery.symbols, optQuery.amount, optQuery.years, optQuery.weekday, optQuery.mode, optQuery.max_dd, optQuery.measure, optQuery.rebalance, optQuery.band, onError, onOk]);  // eslint-disable-line react-hooks/exhaustive-deps

  const pickGoal = useCallback((g: OptGoal) => {
    setGoal(g);
    void optimize(g);
  }, [optimize]);

  // with a goal picked, other stocks / amount / years / day re-run it (after typing settles)
  const optKey = `${optQuery.symbols}|${optQuery.amount}|${optQuery.years}|${optQuery.weekday}|${optQuery.mode}|`
    + (goal === "beat_spy" ? String(optQuery.max_dd ?? "") : "") + `|${optQuery.measure}|${optQuery.rebalance ?? ""}|${optQuery.band ?? ""}`;
  const lastKey = useRef("");
  useEffect(() => {
    if (!goal || !canOptimize) return;
    if (!lastKey.current) { lastKey.current = optKey; return; }   // the pick itself already ran
    if (lastKey.current === optKey) return;
    const t = window.setTimeout(() => { lastKey.current = optKey; void optimize(goal); }, 800);
    return () => window.clearTimeout(t);
  }, [optKey, goal, canOptimize, optimize]);

  /** Put the suggested weights in the editor and run the weekly DCA with them. */
  const apply = useCallback((ws: OptWeight[]) => {
    set({ holdings: ws.map((w) => ({ symbol: w.symbol, weight: String(w.weight) })), touched: true });
    void run({ ...query, holdings: ws.map((w) => `${w.symbol}:${w.weight}`).join(",") });
  }, [set, run, query]);

  /** Picking a rebalance option re-runs the simulation right away (the optimizer follows through optKey). */
  const lastBand = useRef(s.band);
  const toggleRebalance = useCallback((mode: RebalanceMode) => {
    set({ rebalance: mode });
    lastBand.current = s.band;
    const band = Number(s.band);
    const bandOk = Number.isFinite(band) && band >= BAND_MIN && band <= BAND_MAX;
    if (errors.some((e) => !e.startsWith("drift")) || (mode === "band" && !bandOk)) return;
    void run({ ...query, rebalance: mode === "none" ? undefined : mode, band: mode === "band" ? band : undefined });
  }, [set, run, query, errors, s.band]);
  // editing the drift band re-runs too, once typing settles
  useEffect(() => {
    if (s.rebalance !== "band" || lastBand.current === s.band || errors.length) return;
    const t = window.setTimeout(() => { lastBand.current = s.band; void run(); }, 700);
    return () => window.clearTimeout(t);
  }, [s.band, s.rebalance, errors.length, run]);

  const optStale = !!opt && (opt.params.symbols.join(",") !== optQuery.symbols || opt.params.amount !== optQuery.amount
    || opt.params.years !== optQuery.years || opt.params.mode !== optQuery.mode
    || (optQuery.mode === "dca" && opt.params.weekday !== optQuery.weekday)
    || (opt.params.goal === "beat_spy" && (opt.params.max_dd ?? undefined) !== optQuery.max_dd)
    || opt.params.measure !== optQuery.measure || opt.params.rebalance !== (optQuery.rebalance ?? "none")
    || (optQuery.rebalance === "band" && opt.params.band !== optQuery.band));
  const current = Object.fromEntries(s.holdings.map((h) => [h.symbol.trim().toUpperCase(), h.weight]));

  // first time the page is shown: run the defaults
  useEffect(() => {
    if (active && !ran.current && !errors.length) {
      ran.current = true;
      void run();
    }
  }, [active, run, errors.length]);

  const p = res?.params;
  const changed = !!p && (p.holdings.map((h) => `${h.symbol}:${h.weight}`).join(",") !== query.holdings
    || res.mode !== query.mode || p.years !== query.years || p.rebalance !== (query.rebalance ?? "none")
    || (query.rebalance === "band" && p.band !== query.band)
    || (query.mode === "dca" ? p.amount !== query.amount || p.weekday !== query.weekday : p.lump !== query.lump));
  return (
    <section className="card bt-page pf-page">
      <div className="card-title">
        <h2>Portfolio Strategy <small>your mix vs 100% SPY and 100% QQQ - weekly DCA or a one-time purchase</small></h2>
      </div>
      <div className="bt-body">
        <Controls s={s} set={set} total={total} errors={errors} busy={busy} onRun={() => void run()}
          onRebalance={toggleRebalance} canOptimize={canOptimize} goal={goal} optBusy={optBusy} onGoal={pickGoal} />
        {optBusy && !opt && <div className="bt-empty"><span className="spinner" /> Trying weight mixes…</div>}
        {opt && <div className={optBusy ? "busy" : ""}>
          <OptimizerPanel o={opt} current={current} stale={optStale && !optBusy} busy={busy} onApply={apply} />
        </div>}
        {!res && busy && <div className="bt-empty"><span className="spinner" /> Loading prices…</div>}
        {res && (
          <div className={`bt-results ${busy ? "busy" : ""}`}>
            {changed && !busy && <p className="bt-pool warn">Settings changed — press <b>Run</b> to update the results.</p>}
            <Headline r={res} />
            {res.mode === "once"
              ? <Compare series={res.series} title={`One-time · ${res.window.start}`} rows={ONCE_ROWS} />
              : <Compare series={res.series} title="Weekly DCA" />}
            <Allocation a={res.allocation} once={res.mode === "once"} p={res.params} />
            <h3 className="pf-sub">Value over time</h3>
            <DcaChart r={res} />
            <h3 className="pf-sub">Year by year</h3>
            <Annual r={res} />
            <LumpSum r={res} />
            <p className="ta-note">
              {res.window.start} → {res.window.end} ({res.window.years} years, {res.mode === "once"
                ? `bought once on ${res.window.start} and held` : `every ${res.params.weekday}`}).
              {res.window.limited_by && <> Starts on <b>{res.window.limited_by}</b>'s first trading day, so every series
                covers the same weeks (you asked for {res.params.years} years, from {res.window.requested_start}).</>}
              {res.window.extended.map((x) => (
                <span key={x.symbol}> {x.symbol} started trading on {x.until}; before that the {x.symbol} line follows
                  the {x.name} ({x.proxy}, price only - no dividends), scaled to join {x.symbol}'s first close.</span>
              ))}{" "}
              {res.prices} A year's return is the mix's own (time-weighted), so new money does not count as gain.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
