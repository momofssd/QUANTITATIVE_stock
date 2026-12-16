/**
 * Custom strategy backtest: the user picks technical conditions (any one, several, or all) and the exits; the rules
 * run on the selected symbol / interval's history and every entry is marked on its K line. Options re-run instantly
 * after the first Run (no model, nothing fitted). StrategyStrip = the latest K line's state, above the chart.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { price } from "../../lib/format";
import {
  belowSma, COND_KEYS, COND_SHORT, DEFAULT_STRATEGY, optsIn, PHASE_NAME, PHASE_TEXT, PHASES, positionAt, rulesOf, spanRows, sizeText, STRONGER_QUIET, strongerRuleText, type StrategyOptions, type StrategyResult,
} from "../../strategy/custom";
import { WIN_WITHIN, type BtStats } from "../../strategy/simulate";
import { applyCandidate, COMBO_MIN, COMBO_QUALIFY, leftText, PICKED_MIN, PICKED_YEARS, pickRange, pickYears, PICK_YEARS, sameSearched, WIN_MIN, type ComboOptimal, type DynOptimal, type OptimalResult, type RoiOptimal, type WinOptimal } from "../../strategy/optimize";
import type { OptimizeJob, OptimizeReply } from "../../strategy/optimizeWorker";
import type { AdminApi } from "../../hooks/useAdmin";
import type { StrategyApi } from "../../hooks/useCustomStrategy";
import { AdminLock } from "./AdminLock";
import { DynOptimalPanel } from "./DynOptimal";
import { entryText, OptimalPanel, searchSig } from "./Optimal";
import { ComboOptimalPanel } from "./ComboOptimal";
import { RoiOptimalPanel } from "./RoiOptimal";
import { WinOptimalPanel } from "./WinOptimal";
import { spanText, StrategySettings, StrongerCtl } from "./StrategySettings";
import { cls, Equity, pct, Seg, sp, StatsTable, Tile, usd } from "./ui";

const REASON = { target: "Take profit", stop: "Cut loss", time: "Max hold", open: "Still held" } as const;
/** trades listed in the trade log before "Show all" */
const LOG_ROWS = 50;

const STATE = {
  qualified: { cls: "st-qualified", icon: "✓", text: "Qualified for entry" },
  weaker: { cls: "st-closer", icon: "◐", text: `Signal, but no buy: not stronger than the last buy (no ${STRONGER_QUIET} quiet K lines in a row since)` },
  closer: { cls: "st-closer", icon: "▲", text: "Getting closer" },
  far: { cls: "st-steady", icon: "■", text: "Not qualified" },
} as const;

/** Shares of a lot: whole numbers as they are, fractional ones to 4 decimals. */
const qtyText = (q: number) => q.toLocaleString("en-US", { maximumFractionDigits: Number.isInteger(q) ? 0 : 4 });
const shareText = (q: number) => `${qtyText(q)} share${q === 1 ? "" : "s"}`;
/** "5 sh · avg 160.20" / "none" */
const posText = (x: { shares: number; cost: number }) => (x.shares > 1e-9 ? `${qtyText(x.shares)} sh · avg ${price(x.cost / x.shares)}` : "none");

interface Props {
  s: StrategyApi;
  chart: { symbol: string; timeframe: string; extended: boolean };
  onRun: () => void;
  /** the result is drawn on the chart */
  shown: boolean;
  onShown: (v: boolean) => void;
  matches: boolean;
  /** where the settings card goes (the column beside the chart); null = in place, above the results */
  side?: HTMLElement | null;
  /** a guest gets only the Back Test button (the default settings, tuned by Dynamic first) and the results; the
   *  settings and the optimization are the admin's */
  admin: AdminApi;
  /** a guest's Back Test is loading or tuning: its results wait until that ends */
  onBusy: (v: boolean) => void;
}

const ROLE = { worst: "worst", best: "best", average: "near avg" } as const;
const yr = (date: string) => Number(date.slice(0, 4));

/** The years the selected Optimization goal trains on (judges its levels / cards on), from the loaded history - before
 *  it runs. */
function TrainYears({ goal, p, span }: { goal: string; p: StrategyApi["prep"]; span: StrategyApi["span"] }) {
  if (!p?.chart.date.length) return <div className="ss-train"><span className="ss-train-h">Training years</span><small>load the history (Back Test or Optimization) to see them</small></div>;
  let body: ReactNode;
  if (goal === "roi" || goal === "regular" || goal === "win" || goal === "dyn") {
    const min = goal === "dyn" ? PICKED_YEARS : PICKED_MIN;
    const y = pickYears(p, span, min), end = yr(p.chart.date[spanRows(p, span)[1]]);
    body = !y ? <small>fewer than {min} full years before {end - 1} ({leftText(end)} are left out) - the goal cannot run</small> : (
      <>
        {y.years.map((q) => (
          <span key={q.year} className="ss-train-y" title={`${q.year}: annual yield ${sp(q.ret, 1)} (buy and hold) - ${q.role === "average" ? `one of the ${y.years.length - 2} nearest the average` : `the ${q.role} year`}`}>
            <b>{q.year}</b> <small className={q.ret < 0 ? "down" : "up"}>{sp(q.ret, 0)}</small> <small>{ROLE[q.role]}</small>
          </span>
        ))}
        <small>picked from {y.first}–{y.last} (avg {sp(y.avg, 1)} a year); {leftText(y.end)} left out</small>
      </>
    );
  } else if (goal === "combo") {
    const [, end] = spanRows(p, span), left = yr(p.chart.date[end]);
    body = <><b>{yr(p.chart.date[0])} – {left - 1}</b> <small>the whole history before {left} ({left} left out)</small></>;
  } else {
    const r = pickRange(p, span);
    body = !r ? <small>too short</small> : <><b>{yr(p.chart.date[r.lo])} – {yr(p.chart.date[r.hi])}</b> <small>{r.short ? `all the history before ${yr(p.chart.date[r.hi]) + 1} (less than ${PICK_YEARS} years)` : `the ${PICK_YEARS} full years before ${yr(p.chart.date[r.hi]) + 1}`}</small></>;
  }
  return <div className="ss-train"><span className="ss-train-h">Training years</span>{body}</div>;
}

export function StrategyPanel({ s, chart, onRun, shown, onShown, matches, side, admin: adminApi, onBusy }: Props) {
  const [showAll, setShowAll] = useState(false);
  const o = s.opts, res = s.result, p = s.prep;
  // optimization (entry conditions and exits) over the chart's selected date range (the backtest's range): the result with what it was computed
  // from (history, the entry settings and the range)
  // (before: the settings when the search started - the best combination is loaded into the backtest when it ends,
  // and Undo brings these back)
  const [opt, setOpt] = useState<{ r: OptimalResult | WinOptimal | RoiOptimal | ComboOptimal | DynOptimal | null; prep: typeof p; sig: string; before: StrategyOptions } | null>(null);
  const optsNow = useRef(o);
  optsNow.current = o;
  const [searching, setSearching] = useState<number | null>(null);    // share done while the search runs
  const [optError, setOptError] = useState<string | null>(null);
  const worker = useRef<Worker | null>(null);
  const [wantOpt, setWantOpt] = useState(false);      // pressed before the chart's history was loaded
  const sig = searchSig(o, s.span);
  const sigNow = useRef(sig);
  sigNow.current = sig;
  const stopOptimal = () => { worker.current?.terminate(); worker.current = null; setSearching(null); };
  const onOptimal = () => {
    if (worker.current) { stopOptimal(); return; }
    if (wantOpt) { setWantOpt(false); return; }
    if (p && matches) { startOptimal(); return; }
    setWantOpt(true); onRun();                       // load the chart's symbol / interval first, then search
  };
  // every exit of the grid: in a Web Worker so the page stays responsive; pressing the button again cancels
  // start: the settings searched from (default: the current ones); undo: what Undo puts back (a goal switch: the
  // settings before it reset them)
  const startOptimal = (start: StrategyOptions = o, undo: StrategyOptions = start) => {
    if (!p) return;
    const w = new Worker(new URL("../../strategy/optimizeWorker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    setSearching(0); setOptError(null);
    const prep = p, at = searchSig(start, s.span), before = start;
    w.onmessage = (e: MessageEvent<OptimizeReply>) => {
      const m = e.data;
      if (m.type === "progress") { setSearching(m.done); return; }
      w.terminate(); worker.current = null; setSearching(null);
      if (m.type === "done") {
        setOpt({ r: m.result, prep, sig: at, before: undo });
        // load the best entry and exit into the backtest (its results and the chart's marks follow) - unless the
        // settings were changed while it searched
        const r = m.result;
        // win rate / avg return: the levels found (no card turned on or off); otherwise the best ranked
        // combination
        // best combo: every qualified combination, as combination rules; dynamic: each phase's settings
        const best = !r ? null : "kind" in r ? (r.kind === "win" && !r.cards.some((q) => q.best) ? null : r.o)
          : r.ranked[0] && r.ranked[0].score >= 0 ? r.ranked[0].o : null;
        if (best && sameSearched(optsNow.current, before) && sigNow.current === at) {
          s.setOpts(applyCandidate(optsNow.current, best));
        }
      } else setOptError(`Optimization failed: ${m.error}`);
    };
    w.onerror = (e) => { w.terminate(); worker.current = null; setSearching(null); setOptError(`Optimization failed: ${e.message}`); };
    w.postMessage({ p, o: start, span: s.span } satisfies OptimizeJob);
  };
  useEffect(() => () => worker.current?.terminate(), []);
  // (the page stays where it is when the search ends: the results appear below, under Strategy backtest results)
  useEffect(() => { if (opt && opt.prep !== p) setOpt(null); }, [p, opt]);   // a new Run / symbol: drop the old search
  useEffect(() => { worker.current?.terminate(); worker.current = null; setSearching(null); }, [p]);
  // pressed before the history was loaded: search as soon as it is (declared after the effect above, which would
  // otherwise cancel the new search when the new history arrives)
  useEffect(() => {
    if (!wantOpt || s.loading) return;
    setWantOpt(false);
    if (p && matches && !s.error) startOptimal();
  }, [wantOpt, s.loading, p, matches, s.error]);
  // Dynamic starts from the current cards and fixed exits. Other goals start from defaults.
  const goal = o.optDyn ? "dyn" : o.optCombo ? "combo" : o.optRoi ? "roi" : o.optWin ? "win" : o.optLong ? "long" : "regular";
  const switchGoal = (v: string) => {
    if (v === goal) return;
    stopOptimal(); setWantOpt(false); setOpt(null);
    const selected = { ...o, optDyn: v === "dyn", optCombo: v === "combo", optRoi: v === "roi", optWin: v === "win", optLong: v === "long" };
    const next = selected.optDyn ? selected : applyCandidate(selected, DEFAULT_STRATEGY);
    s.setOpts(next);
    if (p && matches) startOptimal(next, o);
  };
  // A guest's Back Test loads the history and runs Dynamic from the default settings.
  const { admin } = adminApi;
  const guestRun = () => { setOpt(null); setOptError(null); s.setOpts(DEFAULT_STRATEGY); setWantOpt(true); onRun(); };
  const guestBusy = !admin && (wantOpt || searching !== null);
  useEffect(() => onBusy(guestBusy), [guestBusy, onBusy]);
  // the admin view opened or locked: the other view's search and its result are dropped
  const wasAdmin = useRef(admin);
  useEffect(() => {
    if (wasAdmin.current === admin) return;
    wasAdmin.current = admin;
    stopOptimal(); setWantOpt(false); setOpt(null); setOptError(null);
    if (!admin) { s.clear(); s.setOpts(DEFAULT_STRATEGY); }          // a guest starts from a Back Test of their own
  }, [admin]);   // eslint-disable-line react-hooks/exhaustive-deps
  // a guest picked another symbol or interval: the result tuned for the old one goes with it
  useEffect(() => {
    if (admin || !p || matches || wantOpt || s.loading) return;
    s.clear(); s.setOpts(DEFAULT_STRATEGY);
  }, [admin, p, matches, wantOpt, s.loading]);   // eslint-disable-line react-hooks/exhaustive-deps
  const guestPick = opt?.r && "kind" in opt.r && opt.r.kind === "dyn" ? opt.r.pick : null;
  const guestNote = !opt || opt.prep !== p ? null
    : !guestPick ? "Dynamic needs five full years before last year. This chart has less history, so the results use the standard settings."
    : p && guestPick.end !== yr(p.chart.date[spanRows(p, s.span)[1]]) ? "The chart's end date changed. Press Back Test to tune the strategy again." : null;
  const nOn = COND_KEYS.filter((k) => o.conds[k]).length;
  const a = res?.all ?? null;
  const edge = a?.base ? a.avg - a.base.avg : null;
  const trades = res ? [...res.trades].reverse() : [];
  const shownTrades = showAll ? trades : trades.slice(0, LOG_ROWS);
  const cols: [string, BtStats][] = [];
  if (res?.all) cols.push(["All history", res.all]);
  res?.halves.forEach((h, j) => { if (h) cols.push([j ? "Second half" : "First half", h]); });

  const settings = !admin ? (
    <section className="card strat-side" id="strategy-settings">
      <div className="card-title">
        <h2>Strategy backtest <small>{chart.symbol} · {chart.timeframe}{chart.extended ? " · extended hours" : ""} · counted in the chart's date range</small></h2>
      </div>
      <div className="ss-actions">
        <button className="btn btn-primary" onClick={guestRun} disabled={guestBusy || s.loading}>
          {searching !== null ? <><span className="spinner spinner-sm" /> Optimizing… {Math.round(searching * 100)}%</>
            : guestBusy || s.loading ? <><span className="spinner spinner-sm" /> Loading…</> : "Back Test"}
        </button>
      </div>
      <div className="ml-body">
        {!guestBusy && res && p && nOn > 0 && matches && <SideSummary r={res} />}
        {!guestBusy && guestNote && <div className="ml-check warn">{guestNote}</div>}
        {optError && <div className="ml-check warn">{optError}</div>}
        {s.error && <div className="ml-check warn">{s.error}</div>}
        {!p && !guestBusy && !s.loading && <p className="bt-summary">Press <b>Back Test</b> to tune the strategy for {chart.symbol} and see how it did. It takes a few seconds.</p>}
        <AdminLock a={adminApi} />
      </div>
    </section>
  ) : (
    <section className="card strat-side" id="strategy-settings">
      <div className="card-title">
        <h2>Strategy backtest <small>your entry rules on {chart.symbol} · {chart.timeframe}{chart.extended ? " · extended hours" : ""} · counted in the chart's date range</small></h2>
      </div>
      <div className="ss-stronger"><StrongerCtl o={o} set={(q) => s.setOpts({ ...o, ...q })}
        now={p && matches ? { symbol: p.symbol, below: belowSma(p, p.chart.time.length - 1) } : null} /></div>
      <div className="ss-actions">
        {res && matches && (
          <label className="cs-show"><input type="checkbox" checked={shown} onChange={(e) => onShown(e.target.checked)} /> Show on chart</label>
        )}
        <Seg label="Optimization goal" value={goal}
          onChange={(v) => switchGoal(v)} options={[
          ["regular", "Max profit", "Optimization tunes the checked cards' levels and the max hold for the highest ROI over 5 picked years: the worst, the best and the 3 nearest the average annual yield (this year and last year left out). Your take profit and stop are kept; no card is turned on or off"],
          ["dyn", "Dynamic", "Tune entry levels above, between and below the 60 and 200 SMAs for the highest combined realized and unrealized profit. Train on the worst year, the best and the three nearest the average, excluding this year and last year. Exits stay fixed."],
          ["long", "Long-term", "Optimization tunes the checked cards' levels, max hold indefinite (a lot is sold only by your take profit or stop, or held), for the highest ROI over the 7 full years before this year. Your take profit and stop are kept; no card is turned on or off"],
          ["win", "Win rate", `Optimization finds each entry card's best level by its win rate in 5 picked years: the worst, the best and the 3 nearest the average annual yield (this year and last year left out; a best level below ${Math.round(WIN_MIN * 100)}% is marked). No card is turned on or off; the exits are kept`],
          ["roi", "Avg return", "Optimization finds each entry card's best level by the card's own Avg return in 5 picked years: the worst, the best and the 3 nearest the average annual yield (this year and last year left out; at least 5 K lines). A checked card that does not beat a random entry is turned off; the exits are kept"],
          ["combo", "Best combo", `Optimization finds every combination of entry cards whose win rate (as on the cards) is ${Math.round(COMBO_QUALIFY * 100)}% or more over the whole history before this year (at least ${COMBO_MIN} K lines judged): one card alone, or 2 to 4 met together (same K line or within 3 / 5 / 10 K). They are applied together - a buy when any one fires. Levels and exits kept - this goal does turn cards on and off`]]} />
        <button className="btn btn-ghost" onClick={onOptimal} disabled={s.loading && !wantOpt}
          title={searching !== null || wantOpt ? "Cancel the search"
            : o.optDyn ? "Tune entry levels by SMA phase for total dollar profit over five training years. Keep all exit and sizing settings."
            : o.optCombo ? `Best combo: every combination of entry cards (one alone, or 2 to 4 met together) whose card win rate is ${Math.round(COMBO_QUALIFY * 100)}%+ over the whole history before this year, applied together (any one buys); levels and exits kept`
            : o.optRoi ? "Avg return: each card's best level by the card's own Avg return in 5 picked years (worst, best, 3 nearest the average annual yield; this year and last year left out); checked cards that do not beat a random entry turned off, exits kept"
            : o.optWin ? `Win rate: each card's best level by its win rate in 5 picked years (worst, best, 3 nearest the average annual yield; this year and last year left out); cards on / off and exits kept`
            : o.optLong ? "Long term: tune the checked cards' levels, max hold indefinite, for the highest ROI on capital used over the 7 full years before this year; take profit, stop and cards kept"
              : "Max profit: tune the checked cards' levels and the max hold for the highest ROI on capital used over 5 picked years (worst, best, 3 nearest the average annual yield; this year and last year left out); take profit, stop and cards kept"}>
          {searching !== null ? <><span className="spinner spinner-sm" /> Searching… {Math.round(searching * 100)}% · Cancel</>
            : wantOpt ? <><span className="spinner spinner-sm" /> Loading {chart.timeframe} history… · Cancel</> : "Optimization"}
        </button>
        <button className="btn btn-primary" onClick={onRun} disabled={s.loading || nOn === 0}>
          {s.loading ? <><span className="spinner spinner-sm" /> Loading…</> : "Back Test"}
        </button>
      </div>
      <TrainYears goal={goal} p={p && matches ? p : null} span={s.span} />
      <div className="ml-body">
        {res && p && nOn > 0 && matches && <SideSummary r={res} />}
        {optError && <div className="ml-check warn">{optError}</div>}
        {s.error && <div className="ml-check warn">{s.error}</div>}
        {nOn === 0 && <div className="ml-check warn">{o.optCombo && opt?.r && "kind" in opt.r && opt.r.kind === "combo" && !opt.r.rules.length
          ? `Best combo: no card or combination reached ${Math.round(COMBO_QUALIFY * 100)}% on ${chart.symbol}, so no card is checked (no buys). Check cards yourself, or Undo in the results below.`
          : "Select at least one condition."}</div>}
        {!p && !s.loading && nOn > 0 && (
          <p className="bt-summary">Press <b>Back Test</b> to test {rulesOf(o) ? `${o.rules!.length} combination rule${o.rules!.length === 1 ? "" : "s"}` : o.combine === "all" && nOn > 1 ? "all selected conditions together" : nOn > 1 ? "any of the selected conditions" : "this condition"} on {chart.symbol}'s {chart.timeframe} history. After that, every option below updates the result instantly.</p>
        )}
        {p && !matches && (
          <div className="ml-check warn">This result is for {p.symbol} · {p.timeframe}; the chart shows {chart.symbol} · {chart.timeframe}. Press Back Test to test the chart's symbol and interval.</div>
        )}
        <StrategySettings o={o} setOpts={s.setOpts} timeframe={chart.timeframe} byPhase={res?.byPhase ?? null} phaseNow={p && matches ? PHASES[p.chart.phase[p.chart.time.length - 1]] : null} counts={res?.counts ?? null} rsiLow={res?.rsiLow ?? null} wins={res?.wins ?? null}
          vix={p ? { source: p.vixSource, from: p.vixFrom, available: p.vixAvailable } : null} strongerElsewhere />
        <AdminLock a={adminApi} />
      </div>
    </section>
  );
  const optShown = admin && !!(opt && p && opt.prep === p);
  const resShown = !!(res && p && nOn > 0) && !guestBusy;

  return (
    <>
      {side ? createPortal(settings, side) : settings}
      {(optShown || resShown) && (
    <section className="card ml-card" id="strategy">
      <div className="card-title">
        <h2>Strategy backtest results <small>{p ? `${p.symbol} · ${p.timeframe}` : ""}</small></h2>
      </div>
      <div className="ml-body">
        {optShown && opt && (
          <div>
            {opt.r && "kind" in opt.r && opt.r.kind === "dyn" ? (
              <DynOptimalPanel r={opt.r} o={o} stale={opt.sig !== sig} onApply={(x) => s.setOpts(applyCandidate(o, x))}
                before={opt.before} onClose={() => setOpt(null)} />
            ) : opt.r && "kind" in opt.r && opt.r.kind === "combo" ? (
              <ComboOptimalPanel r={opt.r} o={o} stale={opt.sig !== sig} onApply={(x) => s.setOpts(applyCandidate(o, x))}
                before={opt.before} onClose={() => setOpt(null)} />
            ) : opt.r && "kind" in opt.r && opt.r.kind === "roi" ? (
              <RoiOptimalPanel r={opt.r} o={o} stale={opt.sig !== sig} onApply={(x) => s.setOpts(applyCandidate(o, x))}
                before={opt.before} onClose={() => setOpt(null)} />
            ) : opt.r && "kind" in opt.r ? (
              <WinOptimalPanel r={opt.r} o={o} stale={opt.sig !== sig} onApply={(x) => s.setOpts(applyCandidate(o, x))}
                before={opt.before} onClose={() => setOpt(null)} />
            ) : opt.r ? (
              <OptimalPanel r={opt.r} o={o} stale={opt.sig !== sig} onApply={(x) => s.setOpts(applyCandidate(o, x))}
                before={opt.before} onClose={() => setOpt(null)} />
            ) : (
              <div className="ml-check warn">{goal === "dyn" ? "Dynamic requires five full years with annual returns before last year. This year and last year are excluded." : goal === "roi" || goal === "regular" || goal === "win" ? `The loaded history is too short for this goal: it picks ${PICKED_YEARS} years (at least ${PICKED_MIN}) with this year and last year left out.` : "The loaded history is too short for the optimization (at least 50 K lines are needed)."} <button className="link" onClick={() => setOpt(null)}>Close</button></div>
            )}
          </div>
        )}
        {resShown && res && p && (
          <>
            <div className="cs-range">
              Counted: signals from <b>{res.range.start}</b> to <b>{res.range.end}</b> ({res.range.k.toLocaleString()} K lines,{" "}
              {res.range.whole ? "the whole loaded history" : "the chart's selected date range"}) · change the range above the chart to test another period
              {res.range.clipped && <span className="cs-range-w"> · the range starts before the loaded history (5,000 K lines), so it is counted from {res.range.start}</span>}
            </div>
            <div className={`bt-verdict ${res.verdict.ok ? "ok" : "warn"}`} role="status">
              <i aria-hidden>{res.verdict.ok ? "✓" : "!"}</i>
              <span><b>{res.verdict.label}</b> · {res.verdict.text}</span>
            </div>
            {s.result10 && <Compare sel={res} ten={s.result10} dates={p.chart.date} timeframe={p.timeframe} />}
            {res.byPhase && <PhaseTable r={res} phase={p.chart.phase} now={PHASES[p.chart.phase[p.chart.time.length - 1]]} />}
            <HeldLots r={res} dates={p.chart.date} />

            <div className={`bt-now ${STATE[res.latest.state].cls}`}>
              <b>Latest completed K line ({res.latest.date}): {STATE[res.latest.state].text}.</b>{" "}
              {res.latest.conds.map((q) => (
                <span key={q.key} className={`cs-now${q.met ? " ok" : q.near ? " near" : ""}`}>
                  {q.met ? "✓" : q.recent && (o.combine === "all" || rulesOf(o)) ? "◐" : "✗"} {COND_SHORT[q.key]} <small>({q.now})</small>
                </span>
              ))}
              {res.pending && <> · buy at the next open; target {res.pending.target === null ? "none" : price(res.pending.target)}{res.pending.stop !== null ? `, stop ${price(res.pending.stop)}` : ""}.</>}
            </div>

            {a && a.trades > 0 && (
              <>
                <div className="ml-section">{res.range.start} → {res.range.end} · {res.range.k.toLocaleString()} K lines · {res.buys.toLocaleString()} buy{res.buys === 1 ? "" : "s"}{res.skipped ? ` · ${res.skipped.toLocaleString()} signals skipped (already holding ${o.maxLots})` : ""}{res.weaker ? ` · ${res.weaker.toLocaleString()} not stronger than the last buy` : ""}</div>
                <div className="bt-tiles">
                  <Tile label="Trades" value={a.trades} sub={`${a.clusters} separate episode${a.clusters === 1 ? "" : "s"}`} />
                  <Tile label={a.sales ? "Win rate, per sale" : "Win rate"}
                    value={a.sales || a.judged.won + a.judged.lost ? pct(a.win_rate, 0) : "—"}
                    sub={a.sales ? `${a.sales.wins} of ${a.sales.n} sales made money · ${pct(a.lot_win_rate, 0)} of buys won`
                      : `${a.judged.won} won · ${a.judged.lost} lost${a.judged.pending ? ` · ${a.judged.pending} held < ${WIN_WITHIN} K lines, not counted yet` : ""}`} />
                  <Tile label="Average return per trade" value={sp(a.avg)} tone={cls(a.avg)} sub={a.ci ? `95%: ${sp(a.ci[0])} to ${sp(a.ci[1])}` : "interval: too few episodes"} />
                  <Tile label="Edge vs random entry" value={sp(edge)} tone={cls(edge)} sub={a.base ? `random entry ${sp(a.base.avg)}` : undefined} />
                  <Tile label="Average win / loss" value={`${sp(a.avg_win, 1)} / ${sp(a.avg_loss, 1)}`} sub={a.profit_factor === null ? undefined : `profit factor ${a.profit_factor.toFixed(2)}`} />
                  <Tile label="Average holding" value={`${a.avg_bars.toFixed(1)} K lines`} sub={`exits: ${a.targets} target · ${a.stops} stop · ${a.times} time`} />
                  <Tile label={`Profit, ${sizeText(o)} at every buy`} value={usd(a.pnl)} tone={cls(a.pnl)}
                    sub={`${usd(a.pnl_avg)} per trade · buy & hold ${usd(a.pnl_hold)}`} />
                  <Tile label={`Holding now (${res.range.end})`} value={`${res.money.held} lot${res.money.held === 1 ? "" : "s"}`}
                    tone={res.money.held ? cls(res.money.unrealized) : undefined}
                    sub={res.money.held ? `${shareText(res.money.shares)} · average cost ${price(res.money.cost / res.money.shares)} · value ${usd(res.money.cost + res.money.unrealized, false)} · open profit ${usd(res.money.unrealized)}` : "nothing held"} />
                  <Tile label="ROI on capital used" value={res.money.roi === null ? "—" : sp(res.money.roi, 1)} tone={cls(res.money.roi)}
                    sub={`${usd(res.money.total)} (sold + held) on ${usd(res.money.capital_peak, false)} peak capital · avg in use ${usd(res.money.capital_avg, false)}`} />
                </div>
                <p className="bt-summary">
                  {res.halves.map((h, j) => (
                    <span key={j}>{j ? " · " : ""}{j ? "Second" : "First"} half: {h && h.trades ? <>{h.trades} trades, average <b className={cls(h.avg)}>{sp(h.avg)}</b>{h.base ? ` vs ${sp(h.base.avg)} random` : ""}</> : "no trades"}</span>
                  ))}
                </p>
                <div className="ml-section">Money made · {sizeText(o)} at every buy</div>
                <Equity e={res.equity} money label={`Strategy: profit of the sold lots, ${sizeText(o)} at every buy`}
                  holdLabel={`Holding ${sizeText(o)} bought at the range's start`} />
              </>
            )}

            {trades.length > 0 && (
              <div className="cs-log">
                <div className="ml-section">
                  Trade log · {showAll || trades.length <= LOG_ROWS ? `all ${trades.length.toLocaleString()}` : `newest ${LOG_ROWS} of ${trades.length.toLocaleString()}`} trade{trades.length === 1 ? "" : "s"} bought
                  {" "}{res.range.start} → {res.range.end}, newest first
                </div>
                <div className="bt-trades">
                  <table className="grid sg-small">
                    <thead>
                      <tr><th>#</th><th className="l">Signal K line</th><th className="l">Conditions</th><th className="l">Entry</th><th>Price</th><th>Shares</th>
                        <th className="l">Exit</th><th>Price</th><th className="l">Why</th><th>K lines held</th><th>Return</th><th>Profit</th><th>ATR</th>
                        <th className="l" title="all lots held right after this buy: shares and average cost a share (below: right after this lot's sell)">Position after</th></tr>
                    </thead>
                    <tbody>
                      {shownTrades.map((t, i) => (
                        <tr key={t.signal} className={t.reason === "open" ? "bt-open-row" : ""}>
                          <td>{trades.length - i}</td><td className="l">{p.chart.date[t.signal]}</td>
                          <td className="l">{t.fired.map((k) => COND_SHORT[k]).join(" + ")}{o.phases && <small className="op-sub">{PHASE_NAME[PHASES[p.chart.phase[t.signal]]]}</small>}</td>
                          <td className="l">{p.chart.date[t.entry]}</td><td>{price(t.entry_price)}</td><td>{qtyText(t.qty)}
                            {t.kept !== undefined && <small className="op-sub">sold {qtyText(t.qty - t.kept)} · kept {qtyText(t.kept)}</small>}</td>
                          <td className="l">{t.reason === "open" ? "—" : p.chart.date[t.exit]}
                            {t.reason !== "open" && t.exit > res.money.end && <small className="op-sub">after the range: held at its end</small>}</td>
                          <td>{price(t.exit_price)}</td>
                          <td className="l">{REASON[t.reason]}{t.kept !== undefined && <small className="op-sub">{t.kept_capital ? "sold the profit, kept the cost" : "sold the cost, kept the profit"}</small>}{t.sell_signal !== undefined && t.sell_signal !== t.signal && (
                            <small className="op-sub">{t.reason === "open" ? "waits on" : "level of"} the lot of {p.chart.date[t.sell_signal]} ({o.sellOrder === "all" ? "sell all" : "FIFO"})</small>)}</td><td>{t.bars}</td>
                          <td><b className={cls(t.net)}>{sp(t.net)}</b></td><td className={cls(t.pnl)}>{usd(t.pnl)}</td><td>{t.r_atr >= 0 ? "+" : "−"}{Math.abs(t.r_atr).toFixed(2)}</td>
                          <td className="l cs-pos">{posText(positionAt(res.trades, o.entry, t.entry, "buy"))}
                            {t.reason !== "open" && <small className="op-sub">after the sell: {posText(positionAt(res.trades, o.entry, t.exit, "sell"))}</small>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {trades.length > LOG_ROWS && <button className="btn btn-ghost sg-mt" onClick={() => setShowAll(!showAll)}>{showAll ? `Show the newest ${LOG_ROWS}` : `Show all ${trades.length.toLocaleString()}`}</button>}
              </div>
            )}

            {res.years.length > 0 && (
              <details className="bt-more">
                <summary>By {p.chart.date[0].length > 10 ? "month" : "year"} ({res.years.length})</summary>
                <div className="table-scroll">
                  <table className="grid sg-small">
                    <thead><tr><th className="l">Period</th><th>Trades</th><th>{o.sellOrder === "all" ? "Win rate, per sale" : "Win rate"}</th><th>Average return</th><th>Random entry</th><th>Edge</th><th>Buy &amp; hold</th><th>Profit</th></tr></thead>
                    <tbody>
                      {[...res.years].reverse().map(({ year, s: y }) => (
                        <tr key={year}>
                          <td className="l">{year}</td><td>{y.trades}</td><td>{y.sales ? (y.sales.n ? pct(y.win_rate, 0) : "—") : y.judged.won + y.judged.lost ? pct(y.win_rate, 0) : "—"}</td>
                          <td><b className={cls(y.trades ? y.avg : null)}>{y.trades ? sp(y.avg) : "—"}</b></td>
                          <td>{y.base ? sp(y.base.avg) : "—"}</td>
                          <td className={cls(y.trades && y.base ? y.avg - y.base.avg : null)}>{y.trades && y.base ? sp(y.avg - y.base.avg) : "—"}</td>
                          <td className={cls(y.hold)}>{sp(y.hold, 1)}</td>
                          <td className={cls(y.trades ? y.pnl : null)}>{y.trades ? usd(y.pnl) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
            {cols.length > 0 && (
              <details className="bt-more">
                <summary>All statistics</summary>
                <StatsTable cols={cols} size={sizeText(o)} />
                <p className="bt-summary">{res.signals.toLocaleString()} signals{res.skipped ? ` (${res.skipped} skipped: max lots held)` : ""}{res.weaker ? ` (${res.weaker} not bought: not stronger than the last buy)` : ""} · {res.trades.filter((t) => t.reason !== "open").length} closed trades
                  {res.trades.some((t) => t.reason === "open") ? ` · ${res.trades.filter((t) => t.reason === "open").length} open` : ""}
                  {res.trades.some((t) => t.gap) ? ` · ${res.trades.filter((t) => t.gap).length} opened beyond the take profit / stop and were sold at that open` : ""}</p>
              </details>
            )}
          </>
        )}

        {!admin ? (
          <p className="ml-note">{!guestNote && "The strategy's settings were tuned on past years of this symbol (this year and last year left out). "}Returns are
            price changes from buy to sell, without trading costs. Past results on one symbol, not a forecast; not investment advice.</p>
        ) : <p className="ml-note">
          Each condition is known at the close of its K line (no look-ahead); a MACD signal counts on the K line whose
          close completes it. With "All checked conditions must be met" on, an entry needs every checked condition on the same K
          line (or within the chosen last K lines, at least one on the signal K line); off, any one checked condition is
          enough. Each buy is its own lot of {o.sizeBy === "dollars" ? `${sizeText(o)} (fractional shares: ${sizeText(o)} / buy price)` : sizeText(o)}, with its own take profit, stop and max hold, sold as soon as its
          own condition is met - several lots can be held at once.{(o.sellOrder === "fifo" || o.sellOrder === "fifo_cost") && <> First in, first out is on: the sells
          happen at the same K lines and prices, but each sells the oldest lot held, so the lot whose level fired stays held and
          takes over a sell level still waiting.</>}{o.sellOrder === "all" && <> Sell everything is on: the first take profit, stop
          or max hold hit by any lot held sells every lot held, at that K line and price (a lot bought at that K line's open is
          included, one bought at its close is not); their other levels are dropped and the next buy starts a new position.
          Within one K line the order is assumed: a gap at the open, then a stop, then a take profit, then the close.</>}{o.sellOrder === "cost" && <> Sell
          the cost is on: a take profit sells only the shares worth what the lot cost (cost / take profit price, fractional
          shares) and keeps the rest, held to the range's end with no sell level; the kept shares tie up no money, since
          their cost came back. Their profit is counted at the average cost (the lot's buy price): the shares sold count as
          sold, the kept ones as held. A stop or max hold still sells the whole lot.</>}{o.sellOrder === "fifo_cost" && <> Keep
          the profit is on: when the oldest lot is sold at a gain (whichever lot's take profit, stop or max hold fired), only
          the shares worth what it cost are sold (cost / sell price, fractional shares) and the rest are kept, held to the
          range's end with no sell level and tying up no money; at a loss or no gain the whole lot is sold.</>}{o.sellOrder === "profit" && <> Sell
          the profit is on: a take profit sells only the shares worth the lot's gain (gain / take profit price, fractional
          shares) - the whole gain is realized - and keeps shares worth what the lot cost, held to the range's end with no
          sell level. The kept shares carry the lot's cost (counted at the take profit price) and keep that money tied up.
          A stop or max hold still sells the whole lot.</>} A lot: buy at the
          {o.entry === "next_open" ? " next K line's open" : " signal K line's close"}; {o.target !== null
            ? ` sell when the high reaches close + ${o.target} × ATR${o.stop !== null ? `, or the low reaches close − ${o.stop} × ATR (stop; both in one K line count as the stop)` : ""};`
            : o.stop !== null ? ` no take profit: sell when the low reaches close − ${o.stop} × ATR (stop);` : " no take profit and no stop;"}
          a gap through a level fills at the open; otherwise {o.hold === null ? "it is held (no time limit)" : `at the close of the ${o.hold}th K line`}. Every K line where the
          entry rules fire is a buy of {sizeText(o)} - the take profit, stop, max hold and buy-at settings never add, remove
          or move a buy, they only decide when each lot is sold and what it returned; several lots may be held at once.
          {o.maxLots !== null && <> Max lots held: {o.maxLots} - a signal while {o.maxLots} lot{o.maxLots === 1 ? " is" : "s are"} held is skipped
          (a lot sold on the buy's K line frees its place for a buy at that close, not at that open); with a limit, the exits
          therefore also decide which later signals are bought.</>}
          {strongerRuleText(o, COND_KEYS) && <> Stronger reading: after a buy, a signal buys only if a condition it fires on reads
          stronger than at the last buy by at least a step - {strongerRuleText(o, COND_KEYS)} (a condition not
          met at the last buy: that much past its level); once {STRONGER_QUIET} K lines in a row pass with no checked condition met, the next signal buys as usual.</>}
          Returns are price changes from buy to sell, without trading costs. Random entry = the same exits from every K line. Overlapping trades are one episode for the 95%
          interval. Past results on one symbol, not a forecast; not investment advice.
        </p>}
      </div>
    </section>
      )}
    </>
  );
}

/** Beside the chart, under the Run button (above the settings, seen without scrolling): the key results over the
 *  chart's selected date range. */
function SideSummary({ r }: { r: StrategyResult }) {
  const a = r.all && r.all.trades ? r.all : null, m = r.money;
  // the win rate counts held lots too (judged at their 40th close), so it can exist with nothing sold
  const w = r.all;
  const judged = w ? (w.sales ? w.sales.n : w.judged.won + w.judged.lost) : 0;
  return (
    <div className="side-sum" role="status" aria-label="Strategy backtest results, the chart's date range">
      <div className="side-sum-h">
        <span>Results</span><small>{r.range.start} → {r.range.end}</small>
        <button className="link" onClick={() => document.getElementById("strategy")?.scrollIntoView({ behavior: "smooth", block: "start" })}>Details ↓</button>
      </div>
      <div className="side-sum-grid">
        <Tile label="Trades" value={r.buys.toLocaleString()}
          sub={`${(a?.trades ?? 0).toLocaleString()} sold · ${m.held} held${r.skipped + r.weaker ? ` · ${r.skipped + r.weaker} skipped` : ""}`} />
        <Tile label={w?.sales ? "Win rate, per sale" : "Win rate"} value={w && judged ? pct(w.win_rate, 0) : "—"}
          sub={!w ? "no buys" : w.sales ? `${w.sales.wins} of ${w.sales.n} sales`
            : `${w.judged.won} won · ${w.judged.lost} lost${w.judged.pending ? ` · ${w.judged.pending} too new` : ""}`} />
        <Tile label="Avg return / trade" value={a ? sp(a.avg) : "—"} tone={a ? cls(a.avg) : undefined}
          sub={a?.base ? `random entry ${sp(a.base.avg)}` : undefined} />
        <Tile label="Realized P/L" value={usd(m.realized)} tone={cls(m.realized)} sub={`${sizeText(r.options)} at every buy`} />
        <Tile label="Holding now" value={`${m.held} lot${m.held === 1 ? "" : "s"}`} tone={m.held ? cls(m.unrealized) : undefined}
          sub={m.held ? <>{shareText(m.shares)} · avg {price(m.cost / m.shares)}<br />
            value <b>{usd(m.cost + m.unrealized, false)}</b> · cost {usd(m.cost, false)}<br />
            <b className={cls(m.unrealized)}>{usd(m.unrealized)} ({sp(m.unrealized / m.cost, 2)})</b></> : "nothing held"} />
        <Tile label="Most shares held" value={m.shares_peak > 0 ? shareText(m.shares_peak) : "—"}
          sub={m.shares_peak > 0 ? `${m.shares_peak_date} · ${usd(m.shares_peak_cost, false)}` : undefined} />
        <Tile label="Total profit" value={usd(m.total)} tone={cls(m.total)} sub={<>sold + held<br /><span style={{ whiteSpace: "nowrap" }}>B&amp;H {usd(r.decisions.pnl_hold)}</span></>} />
        <Tile label="ROI, peak capital" value={m.roi === null ? "—" : sp(m.roi, 1)} tone={cls(m.roi)}
          sub={`on ${usd(m.capital_peak, false)}`} />
      </div>
    </div>
  );
}

/** The selected date range beside the last 10 years: the same rules, the key numbers and the money made (each buy
 *  sized by the options). */
/** The lot held longest among a result's buys: K lines from its buy K line through its sell (one still held, or sold
 *  after the range: through the range's last K line), and whether it was sold by then. */
function longest(r: StrategyResult): { bars: number; t: StrategyResult["trades"][number]; sold: boolean } | null {
  let best: ReturnType<typeof longest> = null;
  for (const t of r.trades) {
    if (t.entry > r.money.end) continue;
    const sold = t.reason !== "open" && t.exit <= r.money.end && !t.kept;     // kept shares: still held
    const bars = (sold ? t.exit : r.money.end) - t.entry + 1;
    if (!best || bars > best.bars) best = { bars, t, sold };
  }
  return best;
}

/** "Buy & hold N x each buy": N = the max lots held, or HOLD_N without a limit */
const HOLD_N = 10;
const holdN = (o: StrategyOptions) => o.maxLots ?? HOLD_N;
const scaled = (o: StrategyOptions) => ({ ...o, dollars: o.dollars * holdN(o), shares: o.shares * holdN(o) });

/** profit in dollars and as a share of the average capital used, with what it is underneath */
const onAvg = (profit: number, avg: number, sub: string) => (avg > 0
  ? <><b className={cls(profit)}>{usd(profit)} ({sp(profit / avg, 1)})</b><small className="op-sub">{sub}</small></> : "—");

function Compare({ sel, ten, dates, timeframe }: { sel: StrategyResult; ten: StrategyResult; dates: string[]; timeframe: string }) {
  const cols: [string, StrategyResult][] = [
    ["Selected date range", sel],
    [ten.range.clipped ? "All loaded history (10 years not available)" : "Last 10 years", ten],
  ];
  const row = (label: string, f: (r: StrategyResult, s: BtStats | null) => React.ReactNode) => (
    <tr><td className="l">{label}</td>{cols.map(([n, r]) => <td key={n}>{f(r, r.all && r.all.trades ? r.all : null)}</td>)}</tr>
  );
  return (
    <div className="table-scroll cs-compare">
      <table className="grid sg-small">
        <thead>
          <tr><th className="l" />{cols.map(([n, r]) => <th key={n}>{n}<small>{r.range.start} → {r.range.end}</small></th>)}</tr>
        </thead>
        <tbody>
          {row("Buys", (r) => <>{r.buys.toLocaleString()}{r.skipped ? <small className="op-sub">{r.skipped} signals skipped (max held)</small> : null}{r.weaker ? <small className="op-sub">{r.weaker} not stronger than the last buy</small> : null}</>)}
          {row("Sold (closed trades)", (_, s) => (s ? `${s.trades} (${s.clusters} episode${s.clusters === 1 ? "" : "s"})` : "0"))}
          {row(sel.options.sellOrder === "all" ? "Win rate, per sale (buys won)" : "Win rate", (rr) => { const s = rr.all; return s && (s.sales ? s.sales.n : s.judged.won + s.judged.lost) ? <>{pct(s.win_rate, 0)}{s.sales ? <small className="op-sub">{s.sales.wins} of {s.sales.n} sales · {pct(s.lot_win_rate, 0)} of buys</small> : <small className="op-sub">{s.judged.won} won · {s.judged.lost} lost</small>}</> : "—"; })}
          {row("Average return per trade", (_, s) => (s ? <b className={cls(s.avg)}>{sp(s.avg)}</b> : "—"))}
          {row(`Profit, ${sizeText(sel.options)} at every buy`, (_, s) => (s ? <b className={cls(s.pnl)}>{usd(s.pnl)}</b> : "—"))}
          {row("Average profit per trade", (_, s) => (s ? usd(s.pnl_avg) : "—"))}
          {row("Best / worst trade", (_, s) => (s ? `${usd(s.pnl_best)} / ${usd(s.pnl_worst)}` : "—"))}
          <tr className="cs-grp"><td className="l" colSpan={cols.length + 1}>Holding now · lots still held at the range's last K line, valued at its close</td></tr>
          {row("Lots held", (r) => <>{r.money.held.toLocaleString()}<small className="op-sub">{r.money.held ? `${shareText(r.money.shares)} · ` : ""}at {r.range.end}, close {price(r.money.close)}</small></>)}
          {row("Cost of the held lots", (r) => (r.money.held ? <>{usd(r.money.cost, false)}<small className="op-sub">average cost {price(r.money.cost / r.money.shares)} a share</small></> : "—"))}
          {row("Value now", (r) => (r.money.held ? usd(r.money.shares * r.money.close, false) : "—"))}
          {row("Unrealized profit", (r) => (r.money.held ? <b className={cls(r.money.unrealized)}>{usd(r.money.unrealized)}</b> : "—"))}
          {row("Unrealized gain", (r) => (r.money.held ? <b className={cls(r.money.unrealized)}>{sp(r.money.unrealized / r.money.cost, 2)}</b> : "—"))}
          {row("Held lots in profit / at a loss", (r) => {
            if (!r.money.held) return "—";
            const up = r.money.lots.filter((t) => r.money.close > t.entry_price).length;
            return `${up} / ${r.money.lots.filter((t) => r.money.close < t.entry_price).length}`;
          })}
          <tr className="cs-grp"><td className="l" colSpan={cols.length + 1}>Sold + held</td></tr>
          {row("Total profit (sold + held)", (r) => <b className={cls(r.money.total)}>{usd(r.money.total)}</b>)}
          {row("Longest holding", (r) => {
            const l = longest(r);
            if (!l) return "—";
            return <>{l.bars.toLocaleString()} K line{l.bars === 1 ? "" : "s"} ({spanText(timeframe, l.bars)})<small className="op-sub">
              bought {dates[l.t.entry]} · {l.sold ? `sold ${dates[l.t.exit]} at ${sp(l.t.net)}` : `${l.t.kept ? `${l.t.kept_capital ? "profit" : "cost"} sold ${dates[l.t.exit]}, kept shares ` : ""}still held at ${r.range.end}, ${sp(r.money.close / l.t.entry_price - 1)} so far`}</small></>;
          })}
          {row("Most shares held at once", (r) => (r.money.shares_peak > 0 ? <>{shareText(r.money.shares_peak)}<small className="op-sub">
            on {r.money.shares_peak_date} · cost {usd(r.money.shares_peak_cost, false)}, avg {price(r.money.shares_peak_cost / r.money.shares_peak)}</small></> : "—"))}
          {row("Capital used: peak / average", (r) => `${usd(r.money.capital_peak, false)} / ${usd(r.money.capital_avg, false)}`)}
          {row("ROI on capital used (peak)", (r) => <b className={cls(r.money.roi)}>{r.money.roi === null ? "—" : sp(r.money.roi, 1)}</b>)}
          {/* returns on the average capital used (the money tied up in lots, averaged over every K line of the range) */}
          {row("Realized return (on average capital)", (r) => onAvg(r.money.realized, r.money.capital_avg, `sold · ÷ ${usd(r.money.capital_avg, false)} average capital`))}
          {row("Unrealized return (on average capital)", (r) => onAvg(r.money.unrealized, r.money.capital_avg, `still held · ÷ ${usd(r.money.capital_avg, false)} average capital`))}
          {row("Total return (on average capital)", (r) => onAvg(r.money.total, r.money.capital_avg, `sold + held · ÷ ${usd(r.money.capital_avg, false)} average capital`))}
          {row(`Buy & hold ${sizeText(sel.options)} instead`, (r) => <span className={cls(r.decisions.pnl_hold)}>{usd(r.decisions.pnl_hold)} ({sp(r.decisions.hold, 1)})</span>)}
          {/* buy & hold as much as the strategy may hold: max lots held x each buy (10 x without a limit) */}
          {row(`Buy & hold ${holdN(sel.options)} × ${sizeText(sel.options)} instead (${sizeText(scaled(sel.options))})`, (r) => <><span className={cls(r.decisions.pnl_hold)}>{usd(r.decisions.pnl_hold * holdN(r.options))} ({sp(r.decisions.hold, 1)})</span>
            <small className="op-sub">{r.options.maxLots !== null ? `${holdN(r.options)} = your max lots held` : `${HOLD_N} × each buy (no max lots held)`}</small></>)}
          {row("Verdict", (r) => <span className={`sg-badge-v ${r.verdict.ok ? "ok" : ""}`}>{r.verdict.label}</span>)}
        </tbody>
      </table>
    </div>
  );
}

/** Entries by phase: each phase's card levels, and what its buys in the date range returned. */
function PhaseTable({ r, phase, now }: { r: StrategyResult; phase: ArrayLike<number>; now: (typeof PHASES)[number] }) {
  const o = r.options, last = r.money.end, close = r.money.close;
  return (
    <div className="table-scroll cs-compare">
      <table className="grid sg-small">
        <thead><tr><th className="l">Dynamic phase</th><th className="l">Entry levels</th><th>K lines</th><th>Buys</th><th title="sold: at its sell; held at the range's end: at that close">Avg return per buy</th></tr></thead>
        <tbody>
          {PHASES.map((ph, j) => {
            const x = optsIn(o, ph), q = r.byPhase![ph], ts = r.trades.filter((t) => phase[t.signal] === j && t.entry <= last);
            const avg = ts.length ? ts.reduce((s, t) => s + (t.reason !== "open" && t.exit <= last ? t.net : close / t.entry_price - 1), 0) / ts.length : null;
            return (
              <tr key={ph}>
                <td className="l" title={PHASE_TEXT[ph]}><b>{PHASE_NAME[ph]}</b>{ph === now && <small className="op-sub">the latest K line</small>}</td>
                <td className="l cs-ph-t">{entryText(x)}</td>
                <td>{q.k.toLocaleString()}</td><td>{q.buys}</td><td><b className={cls(avg)}>{avg === null ? "—" : sp(avg)}</b></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Every lot still held at the selected range's last K line, newest first: bought when and at what, its unrealized
 *  profit and gain at that close, and what sells it (take profit, cut loss, max hold). */
function HeldLots({ r, dates }: { r: StrategyResult; dates: string[] }) {
  const m = r.money;
  const away = (to: number) => sp(to / m.close - 1, 1);
  if (!m.held) return <p className="bt-summary">Holding now: no lots held at {r.range.end}.</p>;
  return (
    <div className="cs-held">
      <div className="ml-section">
        Holding now · {m.held} lot{m.held === 1 ? "" : "s"}, {shareText(m.shares)} at {r.range.end} (close {price(m.close)}) · value <b>{usd(m.cost + m.unrealized, false)}</b> · cost {usd(m.cost, false)} ·
        average cost <b>{price(m.cost / m.shares)}</b> a share ·
        unrealized <b className={cls(m.unrealized)}>{usd(m.unrealized)}</b> (<span className={cls(m.unrealized)}>{sp(m.unrealized / m.cost, 2)}</span>)
      </div>
      {(r.options.sellOrder === "fifo" || r.options.sellOrder === "fifo_cost") && <p className="bt-summary">First in, first out: the take profit, cut loss and max hold shown are the sell
        levels still waiting, paired oldest with oldest - whichever is hit first sells the oldest lot (#1).</p>}
      {r.options.sellOrder === "all" && <p className="bt-summary">Sell everything: whichever of these take profits, cut losses
        or max holds is hit first sells every lot held, at that price.</p>}
      {m.lots.some((t) => t.kept_at !== undefined) && <p className="bt-summary">{r.options.sellOrder === "profit"
        ? <>Kept cost: the lots marked "profit sold" had their gain sold at their take profit; their kept shares are worth what the
          lot cost there, are counted at that price (buy price shown), have no sell level and keep the lot's cost tied up.</>
        : <>Kept profit: the lots marked "cost sold" had their cost sold at their take profit; their kept shares have no sell
          level and tie up no money.</>}</p>}
      <div className="bt-trades">
        <table className="grid sg-small">
          <thead>
            <tr><th>#</th><th className="l">Signal K line</th><th className="l">Conditions</th><th className="l">Bought</th><th>Buy price</th><th>Shares</th>
              <th>K lines held</th><th>Now</th><th>Unrealized profit</th><th>Unrealized gain</th><th>Take profit</th><th>Cut loss</th><th>Max hold left</th></tr>
          </thead>
          <tbody>
            {[...m.lots].reverse().map((t, i) => {
              const pnl = (m.close - t.entry_price) * t.qty, left = t.hold === null ? null : Math.max(0, t.hold - (m.end - (t.sell_signal ?? t.signal)));
              return (
                <tr key={t.signal}>
                  <td>{m.held - i}</td><td className="l">{dates[t.signal]}</td>
                  <td className="l">{t.fired.map((k) => COND_SHORT[k]).join(" + ")}</td>
                  <td className="l">{dates[t.entry]}</td><td>{price(t.entry_price)}</td><td>{qtyText(t.qty)}</td><td>{m.end - t.entry + 1}</td><td>{price(m.close)}</td>
                  <td className={cls(pnl)}>{usd(pnl)}</td><td><b className={cls(pnl)}>{sp(m.close / t.entry_price - 1)}</b></td>
                  {t.kept_at !== undefined ? <td colSpan={3} className="l">{t.kept_capital ? "profit" : "cost"} sold {dates[t.kept_at]} at {price(t.exit_price)} · kept, no sell level</td> : <>
                  <td title="sold when the high reaches it">{t.target === null ? "None" : <>{price(t.target)}<small className="op-sub">{away(t.target)} from now</small></>}</td>
                  <td title="sold when the low reaches it">{t.stop === null ? "None" : <>{price(t.stop)}<small className="op-sub">{away(t.stop)} from now</small></>}</td>
                  <td>{left === null ? "Indefinite" : `${left} K line${left === 1 ? "" : "s"}`}</td></>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Above the chart while the decisions are marked on it: what the strategy does now and what it returned. */
export function StrategyStrip({ res, dates, onOpen }: { res: StrategyResult; dates: string[]; onOpen: () => void }) {
  const d = res.decisions, open = d.open, pend = res.pending;
  const state = pend ? "st-qualified" : open.length ? "st-closer" : "";
  const openAvg = open.length ? open.reduce((s, t) => s + t.net, 0) / open.length : 0;
  // bought at the latest K line's close: its sell levels are what to act on now
  const last = dates.length - 1;
  const fresh = open.filter((t) => t.signal === last);
  return (
    <div className={`entry-strip ${state}`} role="status" aria-live="polite">
      <div className="es-row">
        {pend ? (
          <span className="es-state"><i>✓</i> Buy at the next open</span>
        ) : open.length ? (
          <span className="es-state"><i>●</i> Holding {open.length} lot{open.length === 1 ? "" : "s"} (first bought {dates[open[0].entry]})</span>
        ) : (
          <span className="es-state"><i>■</i> Nothing held · waiting for the entry rules</span>
        )}
        {pend && <span className="es-meta">take profit {pend.target === null ? "none" : price(pend.target)}{pend.stop !== null ? ` · cut loss ${price(pend.stop)}` : " · no cut loss"}</span>}
        {fresh.length > 0 && (
          <span className="es-meta">bought at the close {price(fresh[0].entry_price)} · take profit {fresh[0].target === null ? "none" : <b className="up">{price(fresh[0].target)}</b>}
            {" "}· cut loss {fresh[0].stop !== null ? <b className="down">{price(fresh[0].stop)}</b> : "none"}</span>
        )}
        {open.length > 0 && (
          <span className="es-meta">{pend ? `also holding ${open.length} · ` : ""}open <b className={cls(d.pnl_open)}>{usd(d.pnl_open)}</b> ({sp(openAvg, 1)} avg)</span>
        )}
        <span className="es-meta">
          {res.buys} buy{res.buys === 1 ? "" : "s"}{res.skipped ? ` (${res.skipped} skipped, max held)` : ""}{res.weaker ? ` (${res.weaker} not stronger than the last buy)` : ""} · {d.sales ? <>{d.closed} sold in {d.sales.n} sale{d.sales.n === 1 ? "" : "s"}, {d.sales.n ? pct(d.sales.wins / d.sales.n, 0) : "—"} made money</> : <>{d.closed} sold, won {d.closed ? pct(d.wins / d.closed, 0) : "—"}</>} · profit, {sizeText(res.options)} each <b className={cls(d.pnl)}>{usd(d.pnl)}</b>
          {" "}· ROI on capital used <b className={cls(res.money.roi)}>{res.money.roi === null ? "—" : sp(res.money.roi, 1)}</b>
          {" "}vs buy &amp; hold {sp(d.hold, 1)} since {res.range.start}
        </span>
        <span className="es-actions"><button className="link" onClick={onOpen}>Details ↓</button></span>
      </div>
    </div>
  );
}
