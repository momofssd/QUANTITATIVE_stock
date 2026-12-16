/**
 * The strategy's settings: the entry condition cards ("all" / "any", each condition's level) and the exits / sizing
 * bar. Shared by the strategy backtest (Live Charts) and the Backtest Benchmark page.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  BB_KS, COND_KEYS, COND_LABEL, CONV_FEAT_NAME, CONV_FEATS, CONV_MINS, CONV_SET_KEYS, CONV_SET_NAME, CONV_SETS, CONV_WEIGHTS, convSetLabel, DEFAULT_STRATEGY, MACD_PCTS, MACD_SET_KEYS, MACD_SETS, macdSetLabel, optsIn, PHASE_KEYS, PHASE_NAME, PHASE_TEXT, PHASES, RSI_LEVELS, rulesOf, ruleText, STRONGER_BELOW, STRONGER_BELOW60, STRONGER_QUIET, STRONGER_SCALES, strongerBy, strongerName, strongerScale, strongerText, WIN_DROP_LONG, WIN_DROP_SHORT, WIN_LONG, WIN_REACH, WIN_SHORT, type BbK, type BelowSma, type CondKey, type CondWins, type ConvFeat, type ConvSet, type ConvTrend, type MacdSet, type Phase, type StrategyOptions, type StrategyResult,
} from "../../strategy/custom";
import { Ctl, Seg } from "./ui";

/** How long n K lines of an interval are: "5 trading days", "25 minutes", "5 hours" (intraday: of trading time). */
export function spanText(tf: string, n: number): string {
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
  rsi: "RSI (14) on the close at or below the level",
  macd: (o) => `buy into bearish momentum when the MACD gap is relatively large: MACD (${MACD_SETS[o.macdSet].join(", ")}) signal line above the MACD line by a large standardised gap: the gap's z-score (vs the mean and standard deviation of the 252 K lines before this one) at or beyond the ${o.macdPct}th percentile of those K lines' bearish z-scores, with the histogram and MACD line still falling. One buy per bearish stretch (it ends when the MACD line crosses back above the signal line)`,
  vix: "the VIX at the K line's close is at least the margin above the average VIX of the previous 1, 3 or 5 K lines (intraday: VIX of the same interval)",
  conv: (o) => `early bullish MA transition: a score of up to 100 from EMA ${convSetLabel(o.convSet)} (fast / medium / slow) and friends - ${CONV_FEATS.filter((f) => o.convW[f] > 0).map((f) => `${CONV_FEAT_NAME[f].toLowerCase()} ${o.convW[f]}`).join(", ")} - at or above ${o.convMin}. MA compression = (max - min EMA) / ATR 14; slope = (EMA now - 3 K lines ago) / (3 ATR). Needs recent compression (lowest 20% on this K line or one of the 4 before) and the fast EMA rising${o.convTrend === "off" ? "" : `, the close above SMA ${o.convTrend === "both" ? "50 and 200" : o.convTrend}`}; not full alignment, all slopes up or a MACD cross. One buy per setup. While it is checked the chart draws the three EMAs`,
};

/** the weights' names, short enough for the card */
const FEAT_LABEL: Record<ConvFeat, string> = {
  comp: "Compression (lowest 20%)", fastTurn: "Fast slope turns up", medAccel: "Medium slope accelerating",
  gapNarrow: "Medium-slow gap narrowing", slowFlat: "Slow EMA flat or rising", macdUp: "MACD hist. up 2 K lines",
  rsiMid: "RSI 40-60 and rising", relVol: "Rel. volume > 1.1", closeCross: "Close crosses medium EMA",
};

/** Early MA transition: each feature's weight (0 - 50), the defaults one click away. */
function ConvWeights({ value, onChange }: { value: Record<ConvFeat, number>; onChange: (v: Record<ConvFeat, number>) => void }) {
  const total = CONV_FEATS.reduce((t, f) => t + value[f], 0), same = CONV_FEATS.every((f) => value[f] === CONV_WEIGHTS[f]);
  return (
    <details className="cs-prow-wide cs-weights">
      <summary>Weights · total {total}{same ? " (default)" : ""}</summary>
      <span className="cs-weights-grid">
        {CONV_FEATS.map((f) => (
          <label key={f} title={`${CONV_FEAT_NAME[f]} (default ${CONV_WEIGHTS[f]})`}>
            <span>{FEAT_LABEL[f]}</span>
            <input type="number" min={0} max={50} step={5} value={value[f]} aria-label={`${CONV_FEAT_NAME[f]} weight`}
              onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n)) onChange({ ...value, [f]: Math.max(0, Math.min(50, n)) }); }} />
          </label>
        ))}
      </span>
      {!same && <button className="link cs-weights-reset" onClick={() => onChange({ ...CONV_WEIGHTS })}>Default weights</button>}
    </details>
  );
}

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
  if (k === "rsi") return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>Level</small>
        <Seg label="RSI level" value={o.rsiLevel} onChange={(v) => set({ rsiLevel: v })}
          options={RSI_LEVELS.map((l) => [l, `≤ ${l}`] as [number, string])} />
      </span>
    </span>
  );
  if (k === "vix") return (
    <span className="cs-params">
      <Seg label="VIX increase at least" value={o.vixRise} onChange={(v) => set({ vixRise: v })}
        options={[[10, "+10%"], [15, "+15%"], [20, "+20%"], [30, "+30%"]]} />
      <Seg label="Above the average of the previous K lines" value={o.vixDays} onChange={(v) => set({ vixDays: v })}
        options={[[1, "1 K line", "vs the previous K line's VIX"], [3, "3", "vs the average VIX of the previous 3 K lines"], [5, "5", "vs the average VIX of the previous 5 K lines"], [7, "7", "vs the average VIX of the previous 7 K lines"]]} />
    </span>
  );
  if (k === "conv") return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>EMAs</small>
        <Seg label="The EMA set: fast, medium, slow" value={o.convSet} onChange={(v) => set({ convSet: v })}
          options={CONV_SET_KEYS.map((k) => [k, convSetLabel(k), `EMA ${CONV_SETS[k].join(", ")} - ${CONV_SET_NAME[k]}${k === DEFAULT_STRATEGY.convSet ? " (default)" : ""}`] as [ConvSet, string, string])} />
      </span>
      <span className="cs-prow">
        <small>Score</small>
        <Seg label="Minimum score (of 100)" value={o.convMin} onChange={(v) => set({ convMin: v })}
          options={CONV_MINS.map((m) => [m, `≥ ${m}`, `a score of ${m} or more${m === DEFAULT_STRATEGY.convMin ? " (default)" : ""}`] as [number, string, string])} />
      </span>
      <span className="cs-prow">
        <small>Trend (SMA)</small>
        <Seg label="Trend filter" value={o.convTrend} onChange={(v) => set({ convTrend: v })}
          options={[["off", "Off", "no trend filter (default)"], ["50", "> 50", "the close above SMA 50"], ["200", "> 200", "the close above SMA 200"], ["both", "Both", "the close above SMA 50 and SMA 200"]] as [ConvTrend, string, string][]} />
      </span>
      <ConvWeights value={o.convW} onChange={(v) => set({ convW: v })} />
    </span>
  );
  return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>MACD</small>
        <Seg label="Which MACD" value={o.macdSet} onChange={(v) => set({ macdSet: v })}
          options={MACD_SET_KEYS.map((k) => [k, macdSetLabel(k), `MACD (${MACD_SETS[k].join(", ")}): fast EMA, slow EMA, signal line`] as [MacdSet, string, string])} />
      </span>
      <span className="cs-prow">
        <small>Percentile</small>
        <Seg label="Gap threshold: percentile of the history's bearish gaps" value={o.macdPct} onChange={(v) => set({ macdPct: v })}
          options={MACD_PCTS.map((q) => [q, `P${q}`, `the gap's z-score must reach the ${q}th percentile of the bearish z-scores of the last 252 K lines${q === 80 ? " (most entries)" : q === 95 ? " (only the largest gaps, fewest entries)" : ""}`] as [number, string, string])} />
      </span>
    </span>
  );
}

const WIN_TITLE = `Each K line where this condition held in the chart's date range, as if bought there (your Buy at price; ATR (14) of that K line): `
  + `won if the price reaches +${WIN_REACH} ATR within ${WIN_SHORT} K lines or the lot's own take profit sells it at a profit (your stop and max hold apply); `
  + `if not, won only if it never drops below -${WIN_DROP_SHORT} ATR within ${WIN_SHORT} K lines and never below -${WIN_DROP_LONG} ATR within ${WIN_LONG} K lines; otherwise lost - as of the latest K line (a lot still held may yet be sold at its take profit). `
  + `Open: too little history after it to tell yet (not counted).`;

/** A condition's win rate: its K lines judged as entries. */
function WinRate({ w }: { w: CondWins }) {
  const n = w.won + w.lost;
  return (
    <span className={`cs-win${n ? (w.won / n >= 0.5 ? " up" : " down") : ""}`} title={`${WIN_TITLE}${n ? `

Won: ${w.reach} reached +${WIN_REACH} ATR within ${WIN_SHORT} K lines · ${w.tp} sold later by the take profit at a profit · ${w.safe} held up (no deep drop). Lost: ${w.lost}.` : ""}`}>
      Win rate <b>{n ? `${Math.round((w.won / n) * 100)}%` : "-"}</b>
      <small>{n ? `${w.won} of ${n} won` : "none judged"}{w.open ? ` · ${w.open} open` : ""}</small>
    </span>
  );
}

/** A condition's average return: its K lines as lots with your exits. */
function AvgReturn({ w }: { w: CondWins }) {
  const a = w.avg;
  return (
    <span className={`cs-win${a === null ? "" : a >= 0 ? " up" : " down"}`}
      title={`Average return of the same K lines, each as a lot with your take profit, stop and max hold: sold at its sell, or still held (${w.held} of ${w.n}) valued at the latest close. Each lot on its own (not FIFO / everything), without trading costs.`}>
      Avg return <b>{a === null ? "-" : `${a >= 0 ? "+" : ""}${(a * 100).toFixed(2)}%`}</b>
      <small>{w.n} bought{w.held ? ` · ${w.held} still held` : ""}</small>
    </span>
  );
}

/** A condition's average pullback: how far its lots fell below their buy price before they were sold (or so far). */
function AvgPullback({ w }: { w: CondWins }) {
  const p = (v: number | null, d = 1) => (v === null ? "-" : `${v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(d)}%`);
  return (
    <span className={`cs-win cs-dip${w.dip !== null && w.dip < 0 ? " down" : ""}`}
      title={`Pullback of the same lots: each lot's deepest drop below its buy price, by the K lines' lows, from the buy until it is sold (or until now if still held). A lot sold at a loss counts at least that loss; a lot that never went below its buy price counts as 0%.

P25: a quarter of the lots fell deeper than this. Avg: the average. P75: a quarter fell less than this (three quarters fell more). Worst: the deepest one.`}>
      <span className="cs-dip-l">Pullback</span>
      <small>P25</small><small>avg</small><small>P75</small>
      <b>{p(w.dipP25)}</b><b>{p(w.dip)}</b><b>{p(w.dipP75)}</b>
      <small className="cs-dip-2">{w.dipMax === null ? "" : `worst ${p(w.dipMax, 2)} · `}{w.atLoss} sold at a loss</small>
    </span>
  );
}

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

/** Where the VIX of the loaded history comes from and how much of it has a value (the VIX card's warning). */
export interface VixNote { source: string; from: string | null; available: number }

interface Props {
  o: StrategyOptions;
  setOpts: (o: StrategyOptions) => void;
  /** the interval the settings are tested on (max hold in time) */
  timeframe: string;
  /** K lines where each condition held in the tested history (shown on the cards) */
  counts?: Record<CondKey, number> | null;
  /** the lowest RSI (14) in the backtest's date range */
  rsiLow?: { value: number; date: string } | null;
  /** each condition's K lines judged as entries (the win rate shown on checked cards) */
  wins?: Record<CondKey, CondWins> | null;
  vix?: VixNote | null;
  /** more links beside "Turn all on" / "Reset" */
  headExtra?: ReactNode;
  /** hide "Each buy" and "Max lots held": the Benchmark sizes its buys itself (its own $ a buy and max budget) */
  fixedMoney?: boolean;
  /** shown in place of "Each buy" (the Benchmark's money box) */
  sizing?: ReactNode;
  /** the stronger-reading option is shown elsewhere (StrongerCtl) */
  strongerElsewhere?: boolean;
  /** settings by phase: the cards' numbers per phase, and the phase of the latest K line (shown first) */
  byPhase?: StrategyResult["byPhase"];
  phaseNow?: Phase | null;
}

/** the max holds offered (K lines), then indefinite */
const HOLDS = [5, 10, 20, 40, 60, 90, 120, 180];

export function StrategySettings({ o: all, setOpts, timeframe, counts: allCounts, rsiLow: allLow, wins: allWins, vix, headExtra, fixedMoney, sizing, strongerElsewhere, byPhase, phaseNow }: Props) {
  // settings by phase (Dynamic): only the entry levels change with the selected phase
  const [view, setView] = useState<Phase>(phaseNow ?? "above");
  useEffect(() => { if (phaseNow) setView(phaseNow); }, [phaseNow]);
  const o = optsIn(all, view), own = all.phases ? byPhase?.[view] : null;
  const counts = own ? own.counts : allCounts, rsiLow = own ? own.rsiLow : allLow, wins = own ? own.wins : allWins;
  const set = (q: Partial<StrategyOptions>) => {
    if (!all.phases) { setOpts({ ...all, ...q }); return; }
    const mine = (k: string) => (PHASE_KEYS as readonly string[]).includes(k), part = (f: (k: string) => boolean) => Object.fromEntries(Object.entries(q).filter(([k]) => f(k)));
    setOpts({ ...all, ...part((k) => !mine(k)), phases: { ...all.phases, [view]: { ...all.phases[view], ...part(mine) } } });
  };
  const phaseSeg = (label: string) => (
    <Seg<Phase> label={label} value={view} onChange={setView}
      options={PHASES.map((x) => [x, `${PHASE_NAME[x]}${x === phaseNow ? " ●" : ""}`, `K lines that ${PHASE_TEXT[x]}${x === phaseNow ? " - the latest K line is one" : ""}`])} />
  );
  // a card checked or unchecked, or the combine changed: the combination rules (Best combo) are dropped
  const toggle = (k: CondKey) => set({ conds: { ...o.conds, [k]: !o.conds[k] }, rules: null });
  const rules = rulesOf(o);
  return (
    <>
      <div className="cs-head">
        <span>Entry conditions</span>
        <button className="link" onClick={() => set({ conds: Object.fromEntries(COND_KEYS.map((k) => [k, true])) as Record<CondKey, boolean>, rules: null })}>Turn all on</button>
        <button className="link" onClick={() => setOpts(DEFAULT_STRATEGY)} title="the default entry conditions and exits">Reset</button>
        {headExtra}
      </div>
      {all.phases && (
        <div className="cs-mode cs-phase">
          <b>Dynamic entry levels</b>
          <button className="link" onClick={() => setOpts({ ...all, phases: null })}
            title="Use the original entry levels for every phase">One setting everywhere</button>
          {phaseSeg("The phase whose settings are shown")}
          <span className="cs-mode-t">Each close selects its phase's entry levels. Exits and sizing apply to all phases.{phaseNow ? " ● = the latest K line." : ""}</span>
        </div>
      )}
      {rules && (
        <div className="cs-mode cs-rules">
          <b>Combination rules (Best combo): a buy when any one fires</b>
          <span className="cs-mode-t">{rules.map(ruleText).join(" · ")}</span>
          <button className="link" onClick={() => set({ rules: null })}
            title="any one checked card buys again (the cards stay checked)">Back to checked cards</button>
        </div>
      )}
      <div className="cs-conds">
        {COND_KEYS.map((k) => (
          <div key={k} className={`cs-cond${o.conds[k] ? " on" : ""}`}>
            <label className="cs-cond-h" title={(() => { const d = DESC[k]; return typeof d === "function" ? d(o) : d; })()}>
              <input type="checkbox" checked={o.conds[k]} onChange={() => toggle(k)} />
              <span className="cs-num" title="the card's number (Best combo lists combinations as 1+2, 3, ...)">{COND_KEYS.indexOf(k) + 1}</span>
              <b>{COND_LABEL[k]}</b>
              {counts && <small className="cs-count" title="K lines in the chart's date range where the condition held (with its current level)">{counts[k].toLocaleString()} K line{counts[k] === 1 ? "" : "s"}</small>}
            </label>
            {k === "vix" && vix && (vix.from === null ? (
              <span className="cs-range-w">No VIX data for this history ({vix.source} unavailable): run it again later.</span>
            ) : vix.available < 0.99 && (
              <span className="cs-range-w">{vix.source} only from {vix.from} ({Math.round(vix.available * 100)}% of this history): earlier K lines can't meet this condition.</span>
            ))}
            {wins && o.conds[k] && <><WinRate w={wins[k]} /><AvgReturn w={wins[k]} /><AvgPullback w={wins[k]} /></>}
            <CondParam k={k} o={o} set={set} />
            {k === "rsi" && rsiLow && (
              <small className="cs-note">RSI (14) on the close; lowest in the date range: <b>{rsiLow.value.toFixed(1)}</b> on {rsiLow.date}
                {rsiLow.value > o.rsiLevel ? ` - never at or below ${o.rsiLevel}` : ""}</small>
            )}
          </div>
        ))}
      </div>

      {all.phases && <div className="cs-head">Exits and order settings for all phases</div>}
      <div className="bt-bar">
        <Ctl label="Take profit, each lot" wide className="bt-tp">
          <Seg<number | null> label="Target" className="seg-grid seg-grid-end" value={o.target} onChange={(v) => set({ target: v })}
            options={[[1, "+1 ATR"], [1.5, "+1.5"], [2, "+2"], [2.5, "+2.5"], [3, "+3"], [3.5, "+3.5"], [4, "+4"], [4.5, "+4.5"], [5, "+5"],
              [6, "+6"], [7, "+7"], [8, "+8"], [9, "+9"], [10, "+10"],
              [null, "Indefinite", "no take profit: a lot is sold only by its stop or max hold; otherwise it is still held"]]} />
        </Ctl>
        <Ctl wide className="bt-hold" label={`Max hold, each lot · ${o.hold === null ? "until take profit / stop" : spanText(timeframe, o.hold)}`}>
          <Seg<number | null> label="Time exit" className="seg-grid seg-grid-hold" value={o.hold} onChange={(v) => set({ hold: v })}
            options={[
              ...HOLDS.map((n) => [n, n === 5 ? "5 K" : String(n),
                `sell at the close of the ${n}th K line after the buy (${spanText(timeframe, n)}) if neither the take profit nor the stop was hit`] as [number, string, string]),
              [null, "Indefinite", "no time limit: a lot is sold only by its take profit or stop; otherwise it is still held"],
            ]} />
        </Ctl>
        <Ctl label="Stop, each lot" wide className="bt-stop">
          <Seg label="Stop loss" className="seg-grid seg-grid-start" value={o.stop} onChange={(v) => set({ stop: v })}
            options={[[null, "None"], [0.5, "0.5 ATR"], [1, "1"], [1.5, "1.5"], [2, "2"], [2.5, "2.5"], [3, "3"], [3.5, "3.5"], [4, "4"], [4.5, "4.5"], [5, "5"], [5.5, "5.5"], [6, "6"], [7, "7"], [8, "8"], [9, "9"], [10, "10"]]} />
        </Ctl>
        {sizing ? <Ctl label="Each buy · max budget" className="bt-size">{sizing}</Ctl> : !fixedMoney && (
          <Ctl label="Each buy" className="bt-size">
            <BuySize o={o} set={set} />
          </Ctl>
        )}
        <Ctl label="Size by win rate" className="bt-win">
          <Seg label="Size each buy by its card's win rate" value={o.sizeByWin} onChange={(v) => set({ sizeByWin: v })} options={[
            [false, "Off", "every buy is the full amount"],
            [true, "By card", `the checked cards are ranked by their win rate over the whole loaded history (only K lines already settled at each buy count): the best card's buys get 1.5 times the amount, then 1 time, 0.5, and the worst card's 0.25. A buy fired by several cards takes the best of their shares. With "all checked conditions must be met" every buy is fired by all the cards, so it is always the best card's 1.5 times`]]} />
        </Ctl>
        <Ctl label="When a sell level is hit, sell" wide className="bt-sell">
          <Seg label="Which lot a sell sells" className="seg-grid seg-grid-3" value={o.sellOrder} onChange={(v) => set({ sellOrder: v })} options={[
            // row 1: each lot sold by its own levels; row 2: the oldest lot (FIFO), or everything held
            ["own", "That lot", "each lot is sold by its own take profit, stop and max hold"],
            ["cost", "Lot: cost, keep profit", "that lot only (its own take profit): sells just the shares worth what the lot cost (the money comes back) and keeps the rest - the profit - held to the end with no sell level; its stop or max hold still sells the whole lot"],
            ["profit", "Lot: profit, keep cost", "that lot only (its own take profit): sells just the shares worth the lot's gain (the profit is taken in cash) and keeps shares worth what the lot cost, held to the end with no sell level; its stop or max hold still sells the whole lot"],
            ["fifo", "Oldest (FIFO)", "first in, first out: when any lot's take profit, stop or max hold is hit, the oldest lot held is sold at that price; the lot whose level fired stays held"],
            ["fifo_cost", "FIFO: cost, keep profit", "first in, first out, and when the oldest lot is sold at a gain (by any lot's take profit, stop or max hold) only the shares worth what it cost are sold; the rest - the profit - is kept, held to the end with no sell level. At a loss the whole lot is sold"],
            ["all", "Everything", "when any lot's take profit, stop or max hold is hit, every lot held is sold at that price; the next buy starts a new position"]]} />
        </Ctl>
        {!fixedMoney && (
          <Ctl label="Max lots held" className="bt-lots">
            <MaxLots value={o.maxLots} onChange={(v) => set({ maxLots: v })} />
          </Ctl>
        )}
        <Ctl label="Buy at" className="bt-entry">
          <Seg label="Entry price" value={o.entry} onChange={(v) => set({ entry: v })} options={[
            ["next_open", "Next open", "the open of the K line after the signal"], ["close", "Signal close"]]} />
        </Ctl>
        {!strongerElsewhere && <StrongerCtl o={o} set={set} />}
      </div>
    </>
  );
}

/** "After a buy, the next buy needs": the stronger-reading option (Live Charts shows it above the Back Test button) and
 *  its SMA 60 / SMA 200 switches. now: the loaded ticker's latest completed K line closed below them or not. */
export function StrongerCtl({ o, set, now }: { o: StrategyOptions; set: (p: Partial<StrategyOptions>) => void; now?: { symbol: string; below: BelowSma } | null }) {
  const by = now ? strongerBy(o, now.below) : null;
  return (
    <>
    <Ctl label="After a buy, the next buy needs" wide className="bt-stronger">
      <Seg label="Stronger reading: after a buy, the next buy needs a stronger reading than the last buy" value={o.stronger} onChange={(v) => set({ stronger: v })} options={[
        [null, "Any signal", "every signal buys, even one just like the last buy (several buys in a row as the price keeps falling)"],
        ...STRONGER_SCALES.map((x): [number, string, string] => [x, strongerName(x),
          `after a buy, a signal buys only if a condition it fires on reads stronger than at the last buy by at least: ${COND_KEYS.map((k) => strongerText(k, x)).join(", ")} (a condition that was not met at the last buy: that much past its level). Once ${STRONGER_QUIET} K lines in a row pass with no checked condition met, it resets and the next signal buys as usual`])]} />
    </Ctl>
    <label className="cs-show ss-below" title={`On: a signal on a K line that closed below its SMA 60 (60 K lines of the chart's interval) needs at least "${strongerName(STRONGER_BELOW60)}"; "Much stronger" picked above stays. Below the SMA 200 the next rule comes first`}>
      <input type="checkbox" checked={o.strongerBelow60} onChange={(e) => set({ strongerBelow60: e.target.checked })} />
      <span>Below the 60 SMA: switch to <b>{strongerName(STRONGER_BELOW60)}</b></span>
    </label>
    <label className="cs-show ss-below" title={`On: a signal on a K line that closed below its SMA 200 (200 K lines of the chart's interval) needs "${strongerName(STRONGER_BELOW)}", whatever is picked above. Judged K line by K line in the Back Test, the buy marks, the live hover and the Optimization's backtests`}>
      <input type="checkbox" checked={o.strongerBelow} onChange={(e) => set({ strongerBelow: e.target.checked })} />
      <span>Below the 200 SMA: switch to <b>{strongerName(STRONGER_BELOW)}</b></span>
    </label>
    {now && (o.strongerBelow || o.strongerBelow60) && (
      <small className="ss-below-now">{now.symbol} closed {by ? `below its ${by} SMA` : `above ${o.strongerBelow && o.strongerBelow60 ? "both" : `its ${o.strongerBelow ? 200 : 60} SMA`}`}, so now: <b>{strongerName(strongerScale(o, now.below))}</b></small>
    )}
    </>
  );
}
