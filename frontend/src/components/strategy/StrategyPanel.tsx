/**
 * Custom strategy backtest: the user picks technical conditions (any one, several, or all) and the exits; the rules
 * run on the selected symbol / interval's history and every entry is marked on its K line. Options re-run instantly
 * after the first Run (no model, nothing fitted). StrategyStrip = the latest K line's state, above the chart.
 */
import { useEffect, useRef, useState } from "react";
import { price } from "../../lib/format";
import {
  BB_KS, COND_KEYS, COND_LABEL, COND_SHORT, DEFAULT_STRATEGY, DIV_SWINGS, positionAt, sizeText, type BbK, type CondKey, type StrategyOptions, type StrategyResult,
} from "../../strategy/custom";
import { WIN_WITHIN, type BtStats } from "../../strategy/simulate";
import { applyExit, OPT_HOLDS, OPT_STOPS, OPT_TARGETS, type OptimalResult } from "../../strategy/optimize";
import type { OptimizeJob, OptimizeReply } from "../../strategy/optimizeWorker";
import type { StrategyApi } from "../../hooks/useCustomStrategy";
import { OptimalPanel, searchSig } from "./Optimal";
import { cls, Ctl, Equity, pct, Seg, sp, StatsTable, Tile, usd } from "./ui";
const REASON = { target: "Take profit", stop: "Cut loss", time: "Max hold", open: "Still held" } as const;
/** trades listed in the trade log before "Show all" */
const LOG_ROWS = 50;

const STATE = {
  qualified: { cls: "st-qualified", icon: "✓", text: "Qualified for entry" },
  closer: { cls: "st-closer", icon: "▲", text: "Getting closer" },
  far: { cls: "st-steady", icon: "■", text: "Not qualified" },
} as const;

/** How long n K lines of an interval are: "5 trading days", "25 minutes", "5 hours" (intraday: of trading time). */
function spanText(tf: string, n: number): string {
  if (tf === "1Day") return `${n} trading day${n === 1 ? "" : "s"}`;
  if (tf === "1Week") return `${n} week${n === 1 ? "" : "s"}`;
  if (tf === "1Month") return `${n} month${n === 1 ? "" : "s"}`;
  const m = { "1Min": 1, "5Min": 5, "15Min": 15, "30Min": 30, "1Hour": 60, "4Hour": 240 }[tf];
  if (!m) return `${n} K lines`;
  const mins = n * m;
  return mins < 60 ? `${mins} minutes` : `${+(mins / 60).toFixed(1)} hours of trading`;
}

const DESC: Record<CondKey, string | ((o: StrategyOptions) => string)> = {
  bb: (o) => `the K line breaks below the lower Bollinger band (20, ${o.bbK}): SMA 20 − ${o.bbK} standard deviations`,
  rsi: "RSI (14) at or below the level",
  div: (o) => `two successive swing lows 5–60 K lines apart: price lower low, RSI higher low. A swing low is below the ${o.divSwing} K lines before it and not above the ${o.divSwing} after it (confirmed ${o.divSwing} K lines after the low)`,
  sma: "SMA 5 within a fraction of ATR of SMA 10; optionally SMA 5 above SMA 10 for the last 5–20 K lines (a pullback that hasn't crossed below)",
  vix: "the VIX at the K line's close is at least the margin above its value 1, 3 or 5 K lines earlier (intraday: VIX of the same interval)",
};

function CondParam({ k, o, set }: { k: CondKey; o: StrategyOptions; set: (p: Partial<StrategyOptions>) => void }) {
  if (k === "bb") return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>Width</small>
        <Seg label="Band width, in standard deviations" value={o.bbK} onChange={(v) => set({ bbK: v })}
          options={BB_KS.map((k) => [k, `${k} SD`, `lower band = SMA 20 − ${k} × standard deviation of the last 20 closes${k > 2 ? " (wider: fewer, deeper breaks)" : ""}`] as [BbK, string, string])} />
      </span>
      <span className="cs-prow">
        <small>Price</small>
        <Seg label="Price that breaks the band" value={o.bbPrice} onChange={(v) => set({ bbPrice: v })}
          options={[["low", "Low", "the K line's low goes below the band"], ["close", "Close", "the K line closes below the band"]]} />
      </span>
    </span>
  );
  if (k === "rsi") return <Seg label="RSI level" value={o.rsiLevel} onChange={(v) => set({ rsiLevel: v })}
    options={[[15, "≤ 15"], [20, "≤ 20"], [25, "≤ 25"], [30, "≤ 30"]]} />;
  if (k === "sma") return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>Gap (ATR)</small>
        <Seg label="Gap between SMA 5 and 10, in ATR" value={o.smaGap} onChange={(v) => set({ smaGap: v })}
          options={[[0.25, "≤ 0.25"], [0.5, "≤ 0.5"], [1, "≤ 1"]]} />
      </span>
      <span className="cs-prow">
        <small>5 &gt; 10 for</small>
        <Seg label="SMA 5 above SMA 10 for the last K lines" value={o.smaTrend} onChange={(v) => set({ smaTrend: v })}
          options={[[null, "Off", "SMA 5 above SMA 10 is not checked"],
            ...[5, 10, 20].map((k) => [k, `${k} K`, `SMA 5 above SMA 10 on each of the last ${k} K lines (this one included)`] as [5 | 10 | 20, string, string])]} />
      </span>
    </span>
  );
  if (k === "vix") return (
    <span className="cs-params">
      <Seg label="VIX increase at least" value={o.vixRise} onChange={(v) => set({ vixRise: v })}
        options={[[10, "+10%"], [15, "+15%"], [20, "+20%"], [30, "+30%"]]} />
      <Seg label="Over K lines" value={o.vixDays} onChange={(v) => set({ vixDays: v })}
        options={[[1, "1 K line", "vs the previous K line's VIX"], [3, "3"], [5, "5"]]} />
    </span>
  );
  return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>Swing</small>
        <Seg label="K lines on each side of a swing low" value={o.divSwing} onChange={(v) => set({ divSwing: v })}
          options={DIV_SWINGS.map((n) => [n, `${n} K`,
            `a swing low is below the ${n} K lines before it and not above the ${n} after it; the divergence is confirmed ${n} K lines after the low${n === 2 ? " (fastest, most signals)" : n === 5 ? " (slowest, fewest signals)" : ""}`] as [typeof n, string, string])} />
      </span>
      <span className="cs-fixed">regular, RSI 14</span>
    </span>
  );
}

/** Shares of a lot: whole numbers as they are, fractional ones to 4 decimals. */
const qtyText = (q: number) => q.toLocaleString("en-US", { maximumFractionDigits: Number.isInteger(q) ? 0 : 4 });
const shareText = (q: number) => `${qtyText(q)} share${q === 1 ? "" : "s"}`;
/** "5 sh · avg 160.20" / "none" */
const posText = (x: { shares: number; cost: number }) => (x.shares > 1e-9 ? `${qtyText(x.shares)} sh · avg ${price(x.cost / x.shares)}` : "none");

/** Most lots held at once: a number, or empty = no limit. */
function MaxLots({ value, onChange }: { value: number | null; onChange: (v: number | null) => void }) {
  const [text, setText] = useState(value === null ? "" : String(value));
  useEffect(() => { setText(value === null ? "" : String(value)); }, [value]);
  const commit = (t: string) => {
    const n = Math.floor(Number(t));
    onChange(t.trim() === "" || !Number.isFinite(n) || n < 1 ? null : Math.min(n, 9999));
  };
  return (
    <span className="cs-maxlots">
      <input type="number" min={1} step={1} inputMode="numeric" placeholder="No limit" aria-label="Max lots held at once"
        value={text} onChange={(e) => { setText(e.target.value); commit(e.target.value); }} />
      {value !== null && <button className="link" onClick={() => onChange(null)} title="Remove the limit">No limit</button>}
    </span>
  );
}

/** What each buy is: a number of shares, or a dollar amount (fractional shares). */
function BuySize({ o, set }: { o: StrategyOptions; set: (p: Partial<StrategyOptions>) => void }) {
  const dollars = o.sizeBy === "dollars", value = dollars ? o.dollars : o.shares;
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = (t: string) => {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return;                     // keep the last valid size while typing
    if (dollars) set({ dollars: Math.min(Math.round(n * 100) / 100, 1e9) });
    else if (n >= 1) set({ shares: Math.min(Math.floor(n), 1e7) });
  };
  return (
    <span className="cs-maxlots">
      <Seg label="Size each buy by" value={o.sizeBy} onChange={(v) => set({ sizeBy: v })} options={[
        ["shares", "Shares", "the same number of shares at every buy"],
        ["dollars", "Dollars", "the same dollar amount at every buy (fractional shares: amount / buy price)"]]} />
      {dollars && <span>$</span>}
      <input type="number" min={dollars ? 0.01 : 1} step={dollars ? 100 : 1} inputMode={dollars ? "decimal" : "numeric"}
        aria-label={dollars ? "Dollars per buy" : "Shares per buy"} value={text}
        onChange={(e) => { setText(e.target.value); commit(e.target.value); }}
        onBlur={() => setText(String(value))} />
    </span>
  );
}

interface Props {
  s: StrategyApi;
  chart: { symbol: string; timeframe: string; extended: boolean };
  onRun: () => void;
  /** the result is drawn on the chart */
  shown: boolean;
  onShown: (v: boolean) => void;
  matches: boolean;
}

export function StrategyPanel({ s, chart, onRun, shown, onShown, matches }: Props) {
  const [showAll, setShowAll] = useState(false);
  const o = s.opts, res = s.result, p = s.prep;
  // exit optimizer over the chart's selected date range (the backtest's range): the result with what it was computed
  // from (history, the entry settings and the range)
  const [opt, setOpt] = useState<{ r: OptimalResult | null; prep: typeof p; sig: string } | null>(null);
  const [searching, setSearching] = useState<number | null>(null);    // share done while the search runs
  const [optError, setOptError] = useState<string | null>(null);
  const optRef = useRef<HTMLDivElement>(null);
  const worker = useRef<Worker | null>(null);
  const [wantOpt, setWantOpt] = useState(false);      // pressed before the chart's history was loaded
  const sig = searchSig(o, s.span);
  const stopOptimal = () => { worker.current?.terminate(); worker.current = null; setSearching(null); };
  const onOptimal = () => {
    if (worker.current) { stopOptimal(); return; }
    if (wantOpt) { setWantOpt(false); return; }
    if (p && matches) { startOptimal(); return; }
    setWantOpt(true); onRun();                       // load the chart's symbol / interval first, then search
  };
  // every exit of the grid: in a Web Worker so the page stays responsive; pressing the button again cancels
  const startOptimal = () => {
    if (!p) return;
    const w = new Worker(new URL("../../strategy/optimizeWorker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    setSearching(0); setOptError(null);
    const prep = p, at = sig;
    w.onmessage = (e: MessageEvent<OptimizeReply>) => {
      const m = e.data;
      if (m.type === "progress") { setSearching(m.done); return; }
      w.terminate(); worker.current = null; setSearching(null);
      if (m.type === "done") setOpt({ r: m.result, prep, sig: at });
      else setOptError(`Exit optimizer failed: ${m.error}`);
    };
    w.onerror = (e) => { w.terminate(); worker.current = null; setSearching(null); setOptError(`Exit optimizer failed: ${e.message}`); };
    w.postMessage({ p, o, span: s.span } satisfies OptimizeJob);
  };
  useEffect(() => () => worker.current?.terminate(), []);
  useEffect(() => { if (opt) optRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }, [opt]);
  useEffect(() => { if (opt && opt.prep !== p) setOpt(null); }, [p, opt]);   // a new Run / symbol: drop the old search
  useEffect(() => { worker.current?.terminate(); worker.current = null; setSearching(null); }, [p]);
  // pressed before the history was loaded: search as soon as it is (declared after the effect above, which would
  // otherwise cancel the new search when the new history arrives)
  useEffect(() => {
    if (!wantOpt || s.loading) return;
    setWantOpt(false);
    if (p && matches && !s.error) startOptimal();
  }, [wantOpt, s.loading, p, matches, s.error]);
  const set = (q: Partial<StrategyOptions>) => s.setOpts({ ...o, ...q });
  const toggle = (k: CondKey) => set({ conds: { ...o.conds, [k]: !o.conds[k] } });
  const nOn = COND_KEYS.filter((k) => o.conds[k]).length;
  const a = res?.all ?? null;
  const edge = a?.base ? a.avg - a.base.avg : null;
  const trades = res ? [...res.trades].reverse() : [];
  const shownTrades = showAll ? trades : trades.slice(0, LOG_ROWS);
  const cols: [string, BtStats][] = [];
  if (res?.all) cols.push(["All history", res.all]);
  res?.halves.forEach((h, j) => { if (h) cols.push([j ? "Second half" : "First half", h]); });

  return (
    <section className="card ml-card" id="strategy">
      <div className="card-title">
        <h2>Strategy backtest <small>your entry rules on {chart.symbol} · {chart.timeframe}{chart.extended ? " · extended hours" : ""} · counted in the chart's date range</small></h2>
        <div className="ct-right">
          {res && matches && (
            <label className="cs-show"><input type="checkbox" checked={shown} onChange={(e) => onShown(e.target.checked)} /> Show buys / sells on chart</label>
          )}
          <button className="btn btn-ghost" onClick={onOptimal} disabled={s.loading && !wantOpt}
            title={searching !== null || wantOpt ? "Cancel the search"
              : `Keep your entry rules and try every take profit (${OPT_TARGETS.length}) × stop (${OPT_STOPS.length}) × max hold (${OPT_HOLDS.length}) over the chart's date range: the highest ROI on capital used among the exits with nearly the best total profit`}>
            {searching !== null ? <><span className="spinner spinner-sm" /> Searching… {Math.round(searching * 100)}% · Cancel</>
              : wantOpt ? <><span className="spinner spinner-sm" /> Loading {chart.timeframe} history… · Cancel</> : "Optimize exits"}
          </button>
          <button className="btn btn-primary" onClick={onRun} disabled={s.loading || nOn === 0}>
            {s.loading ? <><span className="spinner spinner-sm" /> Loading…</> : p && matches ? "Run again" : "Run backtest"}
          </button>
        </div>
      </div>
      <div className="ml-body">
        <div className="cs-head">
          <span>Entry conditions</span>
          <button className="link" onClick={() => set({ conds: { bb: true, rsi: true, div: true, sma: true, vix: true } })}>Turn all on</button>
          <button className="link" onClick={() => s.setOpts(DEFAULT_STRATEGY)}>Reset</button>
        </div>
        <div className="cs-mode">
          <label className="cs-switch">
            <input type="checkbox" role="switch" checked={o.combine === "all"}
              onChange={(e) => set({ combine: e.target.checked ? "all" : "any" })} />
            <b>All checked conditions must be met</b>
          </label>
          {o.combine === "all" ? (
            nOn > 1 && (
              <>
                <span className="cs-mode-t">on</span>
                <Seg label="Window" value={o.window} onChange={(v) => set({ window: v })} options={[
                  [1, "the same K line", "every checked condition on the signal K line itself"],
                  [3, "last 3 K lines", "each checked condition on one of the last 3 K lines (at least one on the signal K line)"],
                  [5, "last 5"], [10, "last 10"]]} />
              </>
            )
          ) : (
            <span className="cs-mode-t">Off: any one checked condition is enough for an entry</span>
          )}
        </div>
        <div className="cs-conds">
          {COND_KEYS.map((k) => (
            <div key={k} className={`cs-cond${o.conds[k] ? " on" : ""}`}>
              <label className="cs-cond-h">
                <input type="checkbox" checked={o.conds[k]} onChange={() => toggle(k)} />
                <b>{COND_LABEL[k]}</b>
                {res && <small className="cs-count" title="K lines of this history where the condition held">{res.counts[k].toLocaleString()} K line{res.counts[k] === 1 ? "" : "s"}</small>}
              </label>
              <span className="cs-desc">{(() => { const d = DESC[k]; return typeof d === "function" ? d(o) : d; })()}</span>
              {k === "vix" && p && (p.vixFrom === null ? (
                <span className="cs-range-w">No VIX data for this history ({p.vixSource} unavailable): press Run backtest again later.</span>
              ) : p.vixAvailable < 0.99 && (
                <span className="cs-range-w">{p.vixSource} only from {p.vixFrom} ({Math.round(p.vixAvailable * 100)}% of this history): earlier K lines can't meet this condition.</span>
              ))}
              <CondParam k={k} o={o} set={set} />
            </div>
          ))}
        </div>

        <div className="bt-bar">
          <Ctl label="Take profit, each lot">
            <Seg label="Target" value={o.target} onChange={(v) => set({ target: v })}
              options={[[1, "+1 ATR"], [1.5, "+1.5"], [2, "+2"], [2.5, "+2.5"], [3, "+3"]]} />
          </Ctl>
          <Ctl label={`Max hold, each lot · ${o.hold === null ? "until take profit / stop" : spanText(chart.timeframe, o.hold)}`}>
            <Seg<number | null> label="Time exit" value={o.hold} onChange={(v) => set({ hold: v })}
              options={[
                ...[5, 10, 20, 40].map((n) => [n, n === 5 ? "5 K" : String(n),
                  `sell at the close of the ${n}th K line after the buy (${spanText(chart.timeframe, n)}) if neither the take profit nor the stop was hit`] as [number, string, string]),
                [null, "Indefinite", "no time limit: a lot is sold only by its take profit or stop; otherwise it is still held"],
              ]} />
          </Ctl>
          <Ctl label="Stop, each lot">
            <Seg label="Stop loss" value={o.stop} onChange={(v) => set({ stop: v })}
              options={[[null, "None"], [0.5, "0.5 ATR"], [1, "1"], [1.5, "1.5"], [2, "2"], [2.5, "2.5"], [3, "3"]]} />
          </Ctl>
          <Ctl label="Each buy">
            <BuySize o={o} set={set} />
          </Ctl>
          <Ctl label="When a sell level is hit, sell">
            <Seg label="Which lot a sell sells" value={o.sellOrder} onChange={(v) => set({ sellOrder: v })} options={[
              ["own", "That lot", "each lot is sold by its own take profit, stop and max hold"],
              ["fifo", "Oldest first (FIFO)", "first in, first out: when any lot's take profit, stop or max hold is hit, the oldest lot held is sold at that price; the lot whose level fired stays held"],
              ["all", "Everything held", "when any lot's take profit, stop or max hold is hit, every lot held is sold at that price; the next buy starts a new position"]]} />
          </Ctl>
          <Ctl label="Max lots held">
            <MaxLots value={o.maxLots} onChange={(v) => set({ maxLots: v })} />
          </Ctl>
          <Ctl label="Buy at">
            <Seg label="Entry price" value={o.entry} onChange={(v) => set({ entry: v })} options={[
              ["next_open", "Next open", "the open of the K line after the signal"], ["close", "Signal close"]]} />
          </Ctl>
        </div>

        {optError && <div className="ml-check warn">{optError}</div>}
        {opt && p && opt.prep === p && (
          <div ref={optRef}>
            {opt.r ? (
              <OptimalPanel r={opt.r} o={o} stale={opt.sig !== sig} onApply={(x) => s.setOpts(applyExit(o, x))} onClose={() => setOpt(null)} />
            ) : (
              <div className="ml-check warn">The chart's date range is too short for the exit optimizer (at least 50 K lines are needed). <button className="link" onClick={() => setOpt(null)}>Close</button></div>
            )}
          </div>
        )}
        {s.error && <div className="ml-check warn">{s.error}</div>}
        {nOn === 0 && <div className="ml-check warn">Select at least one condition.</div>}
        {!p && !s.loading && nOn > 0 && (
          <p className="bt-summary">Press <b>Run backtest</b> to test {o.combine === "all" && nOn > 1 ? "all selected conditions together" : nOn > 1 ? "any of the selected conditions" : "this condition"} on {chart.symbol}'s {chart.timeframe} history. After that, every option above updates the result instantly.</p>
        )}
        {p && !matches && (
          <div className="ml-check warn">This result is for {p.symbol} · {p.timeframe}; the chart shows {chart.symbol} · {chart.timeframe}. Press Run backtest to test the chart's symbol and interval.</div>
        )}

        {res && p && nOn > 0 && (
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
            {s.result10 && <Compare sel={res} ten={s.result10} />}
            <HeldLots r={res} dates={p.chart.date} />

            <div className={`bt-now ${STATE[res.latest.state].cls}`}>
              <b>Latest completed K line ({res.latest.date}): {STATE[res.latest.state].text}.</b>{" "}
              {res.latest.conds.map((q) => (
                <span key={q.key} className={`cs-now${q.met ? " ok" : q.near ? " near" : ""}`}>
                  {q.met ? "✓" : q.recent && o.combine === "all" ? "◐" : "✗"} {COND_SHORT[q.key]} <small>({q.now})</small>
                </span>
              ))}
              {res.pending && <> · buy at the next open; target {price(res.pending.target)}{res.pending.stop !== null ? `, stop ${price(res.pending.stop)}` : ""}.</>}
            </div>

            {a && a.trades > 0 && (
              <>
                <div className="ml-section">{res.range.start} → {res.range.end} · {res.range.k.toLocaleString()} K lines · {res.buys.toLocaleString()} buy{res.buys === 1 ? "" : "s"}{res.skipped ? ` · ${res.skipped.toLocaleString()} signals skipped (already holding ${o.maxLots})` : ""}</div>
                <div className="bt-tiles">
                  <Tile label="Trades" value={a.trades} sub={`${a.clusters} separate episode${a.clusters === 1 ? "" : "s"}`} />
                  <Tile label={a.sales ? "Win rate, per sale" : `Win rate (sold at a profit within ${WIN_WITHIN} K lines)`}
                    value={a.sales || a.judged.won + a.judged.lost ? pct(a.win_rate, 0) : "—"}
                    sub={a.sales ? `${a.sales.wins} of ${a.sales.n} sales made money · ${pct(a.lot_win_rate, 0)} of buys won`
                      : `${a.judged.won} won · ${a.judged.lost} lost${a.judged.pending ? ` · ${a.judged.pending} held ≤ ${WIN_WITHIN} K lines, not counted yet` : ""}`} />
                  <Tile label="Average return per trade" value={sp(a.avg)} tone={cls(a.avg)} sub={a.ci ? `95%: ${sp(a.ci[0])} to ${sp(a.ci[1])}` : "interval: too few episodes"} />
                  <Tile label="Edge vs random entry" value={sp(edge)} tone={cls(edge)} sub={a.base ? `random entry ${sp(a.base.avg)}` : undefined} />
                  <Tile label="Average win / loss" value={`${sp(a.avg_win, 1)} / ${sp(a.avg_loss, 1)}`} sub={a.profit_factor === null ? undefined : `profit factor ${a.profit_factor.toFixed(2)}`} />
                  <Tile label="Average holding" value={`${a.avg_bars.toFixed(1)} K lines`} sub={`exits: ${a.targets} target · ${a.stops} stop · ${a.times} time`} />
                  <Tile label={`Profit, ${sizeText(o)} at every buy`} value={usd(a.pnl)} tone={cls(a.pnl)}
                    sub={`${usd(a.pnl_avg)} per trade · buy & hold ${usd(a.pnl_hold)}`} />
                  <Tile label={`Holding now (${res.range.end})`} value={`${res.money.held} lot${res.money.held === 1 ? "" : "s"}`}
                    tone={res.money.held ? cls(res.money.unrealized) : undefined}
                    sub={res.money.held ? `${shareText(res.money.shares)} · average cost ${price(res.money.cost / res.money.shares)} · open profit ${usd(res.money.unrealized)}` : "nothing held"} />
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
                          <td className="l">{t.fired.map((k) => COND_SHORT[k]).join(" + ")}</td>
                          <td className="l">{p.chart.date[t.entry]}</td><td>{price(t.entry_price)}</td><td>{qtyText(t.qty)}</td>
                          <td className="l">{t.reason === "open" ? "—" : p.chart.date[t.exit]}
                            {t.reason !== "open" && t.exit > res.money.end && <small className="op-sub">after the range: held at its end</small>}</td>
                          <td>{price(t.exit_price)}</td>
                          <td className="l">{REASON[t.reason]}{t.sell_signal !== undefined && t.sell_signal !== t.signal && (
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
                <p className="bt-summary">{res.signals.toLocaleString()} signals{res.skipped ? ` (${res.skipped} skipped: max lots held)` : ""} · {res.trades.filter((t) => t.reason !== "open").length} closed trades
                  {res.trades.some((t) => t.reason === "open") ? ` · ${res.trades.filter((t) => t.reason === "open").length} open` : ""}
                  {res.trades.some((t) => t.gap) ? ` · ${res.trades.filter((t) => t.gap).length} opened beyond the take profit / stop and were sold at that open` : ""}</p>
              </details>
            )}
          </>
        )}

        <p className="ml-note">
          Each condition is known at the close of its K line (no look-ahead); a divergence counts on the K line that
          confirms it. With "All checked conditions must be met" on, an entry needs every checked condition on the same K
          line (or within the chosen last K lines, at least one on the signal K line); off, any one checked condition is
          enough. Each buy is its own lot of {o.sizeBy === "dollars" ? `${sizeText(o)} (fractional shares: ${sizeText(o)} / buy price)` : sizeText(o)}, with its own take profit, stop and max hold, sold as soon as its
          own condition is met - several lots can be held at once.{o.sellOrder === "fifo" && <> First in, first out is on: the sells
          happen at the same K lines and prices, but each sells the oldest lot held, so the lot whose level fired stays held and
          takes over a sell level still waiting.</>}{o.sellOrder === "all" && <> Sell everything is on: the first take profit, stop
          or max hold hit by any lot held sells every lot held, at that K line and price (a lot bought at that K line's open is
          included, one bought at its close is not); their other levels are dropped and the next buy starts a new position.
          Within one K line the order is assumed: a gap at the open, then a stop, then a take profit, then the close.</>} A lot: buy at the
          {o.entry === "next_open" ? " next K line's open" : " signal K line's close"}; sell when the high reaches
          close + {o.target} × ATR{o.stop !== null ? `, or the low reaches close − ${o.stop} × ATR (stop; both in one K line count as the stop)` : ""};
          a gap through a level fills at the open; otherwise {o.hold === null ? "it is held (no time limit)" : `at the close of the ${o.hold}th K line`}. Every K line where the
          entry rules fire is a buy of {sizeText(o)} - the take profit, stop, max hold and buy-at settings never add, remove
          or move a buy, they only decide when each lot is sold and what it returned; several lots may be held at once.
          {o.maxLots !== null && <> Max lots held: {o.maxLots} - a signal while {o.maxLots} lot{o.maxLots === 1 ? " is" : "s are"} held is skipped
          (a lot sold on the buy's K line frees its place for a buy at that close, not at that open); with a limit, the exits
          therefore also decide which later signals are bought.</>}
          Returns are price changes from buy to sell, without trading costs. Random entry = the same exits from every K line. Overlapping trades are one episode for the 95%
          interval. Past results on one symbol, not a forecast; not investment advice.
        </p>
      </div>
    </section>
  );
}

/** The selected date range beside the last 10 years: the same rules, the key numbers and the money made (each buy
 *  sized by the options). */
function Compare({ sel, ten }: { sel: StrategyResult; ten: StrategyResult }) {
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
          {row("Buys", (r) => <>{r.buys.toLocaleString()}{r.skipped ? <small className="op-sub">{r.skipped} signals skipped (max held)</small> : null}</>)}
          {row("Sold (closed trades)", (_, s) => (s ? `${s.trades} (${s.clusters} episode${s.clusters === 1 ? "" : "s"})` : "0"))}
          {row(sel.options.sellOrder === "all" ? "Win rate, per sale (buys won)" : `Win rate (profit within ${WIN_WITHIN} K lines)`, (_, s) => (s ? <>{pct(s.win_rate, 0)}{s.sales ? <small className="op-sub">{s.sales.wins} of {s.sales.n} sales · {pct(s.lot_win_rate, 0)} of buys</small> : <small className="op-sub">{s.judged.won} won · {s.judged.lost} lost</small>}</> : "—"))}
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
          {row("Most shares held at once", (r) => (r.money.shares_peak > 0 ? <>{shareText(r.money.shares_peak)}<small className="op-sub">
            on {r.money.shares_peak_date} · cost {usd(r.money.shares_peak_cost, false)}, avg {price(r.money.shares_peak_cost / r.money.shares_peak)}</small></> : "—"))}
          {row("Capital used: peak / average", (r) => `${usd(r.money.capital_peak, false)} / ${usd(r.money.capital_avg, false)}`)}
          {row("ROI on capital used (peak)", (r) => <b className={cls(r.money.roi)}>{r.money.roi === null ? "—" : sp(r.money.roi, 1)}</b>)}
          {row(`Buy & hold ${sizeText(sel.options)} instead`, (r) => <span className={cls(r.decisions.pnl_hold)}>{usd(r.decisions.pnl_hold)} ({sp(r.decisions.hold, 1)})</span>)}
          {row("Verdict", (r) => <span className={`sg-badge-v ${r.verdict.ok ? "ok" : ""}`}>{r.verdict.label}</span>)}
        </tbody>
      </table>
    </div>
  );
}

/** Every lot still held at the selected range's last K line, newest first: bought when and at what, its unrealized
 *  profit and gain at that close, and what sells it (take profit, cut loss, max hold). */
function HeldLots({ r, dates }: { r: StrategyResult; dates: string[] }) {
  const m = r.money, hold = r.options.hold;
  const away = (to: number) => sp(to / m.close - 1, 1);
  if (!m.held) return <p className="bt-summary">Holding now: no lots held at {r.range.end}.</p>;
  return (
    <div className="cs-held">
      <div className="ml-section">
        Holding now · {m.held} lot{m.held === 1 ? "" : "s"}, {shareText(m.shares)} at {r.range.end} (close {price(m.close)}) · cost {usd(m.cost, false)} ·
        average cost <b>{price(m.cost / m.shares)}</b> a share ·
        unrealized <b className={cls(m.unrealized)}>{usd(m.unrealized)}</b> (<span className={cls(m.unrealized)}>{sp(m.unrealized / m.cost, 2)}</span>)
      </div>
      {r.options.sellOrder === "fifo" && <p className="bt-summary">First in, first out: the take profit, cut loss and max hold shown are the sell
        levels still waiting, paired oldest with oldest - whichever is hit first sells the oldest lot (#1).</p>}
      {r.options.sellOrder === "all" && <p className="bt-summary">Sell everything: whichever of these take profits, cut losses
        or max holds is hit first sells every lot held, at that price.</p>}
      <div className="bt-trades">
        <table className="grid sg-small">
          <thead>
            <tr><th>#</th><th className="l">Signal K line</th><th className="l">Conditions</th><th className="l">Bought</th><th>Buy price</th><th>Shares</th>
              <th>K lines held</th><th>Now</th><th>Unrealized profit</th><th>Unrealized gain</th><th>Take profit</th><th>Cut loss</th><th>Max hold left</th></tr>
          </thead>
          <tbody>
            {[...m.lots].reverse().map((t, i) => {
              const pnl = (m.close - t.entry_price) * t.qty, left = hold === null ? null : Math.max(0, hold - (m.end - (t.sell_signal ?? t.signal)));
              return (
                <tr key={t.signal}>
                  <td>{m.held - i}</td><td className="l">{dates[t.signal]}</td>
                  <td className="l">{t.fired.map((k) => COND_SHORT[k]).join(" + ")}</td>
                  <td className="l">{dates[t.entry]}</td><td>{price(t.entry_price)}</td><td>{qtyText(t.qty)}</td><td>{m.end - t.entry + 1}</td><td>{price(m.close)}</td>
                  <td className={cls(pnl)}>{usd(pnl)}</td><td><b className={cls(pnl)}>{sp(m.close / t.entry_price - 1)}</b></td>
                  <td title="sold when the high reaches it">{price(t.target)}<small className="op-sub">{away(t.target)} from now</small></td>
                  <td title="sold when the low reaches it">{t.stop === null ? "None" : <>{price(t.stop)}<small className="op-sub">{away(t.stop)} from now</small></>}</td>
                  <td>{left === null ? "Indefinite" : `${left} K line${left === 1 ? "" : "s"}`}</td>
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
        {pend && <span className="es-meta">take profit {price(pend.target)}{pend.stop !== null ? ` · cut loss ${price(pend.stop)}` : " · no cut loss"}</span>}
        {fresh.length > 0 && (
          <span className="es-meta">bought at the close {price(fresh[0].entry_price)} · take profit <b className="up">{price(fresh[0].target)}</b>
            {" "}· cut loss {fresh[0].stop !== null ? <b className="down">{price(fresh[0].stop)}</b> : "none"}</span>
        )}
        {open.length > 0 && (
          <span className="es-meta">{pend ? `also holding ${open.length} · ` : ""}open <b className={cls(d.pnl_open)}>{usd(d.pnl_open)}</b> ({sp(openAvg, 1)} avg)</span>
        )}
        <span className="es-meta">
          {res.buys} buy{res.buys === 1 ? "" : "s"}{res.skipped ? ` (${res.skipped} skipped, max held)` : ""} · {d.sales ? <>{d.closed} sold in {d.sales.n} sale{d.sales.n === 1 ? "" : "s"}, {d.sales.n ? pct(d.sales.wins / d.sales.n, 0) : "—"} made money</> : <>{d.closed} sold, won {d.closed ? pct(d.wins / d.closed, 0) : "—"}</>} · profit, {sizeText(res.options)} each <b className={cls(d.pnl)}>{usd(d.pnl)}</b>
          {" "}· ROI on capital used <b className={cls(res.money.roi)}>{res.money.roi === null ? "—" : sp(res.money.roi, 1)}</b>
          {" "}vs buy &amp; hold {sp(d.hold, 1)} since {res.range.start}
        </span>
        <span className="es-actions"><button className="link" onClick={onOpen}>Details ↓</button></span>
      </div>
    </div>
  );
}
