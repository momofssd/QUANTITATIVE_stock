/**
 * The strategy's settings: the entry condition cards ("all" / "any", each condition's level) and the exits / sizing
 * bar. Shared by the strategy backtest (Live Charts) and the Backtest Benchmark page.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  BB_KS, COND_KEYS, COND_LABEL, CONV_LINES_MAX, CONV_LINES_MIN, CONV_RSIS, MA_LENS, DEFAULT_STRATEGY, MACD_PCTS, MACD_SET_KEYS, MACD_SETS, macdSetLabel, RSI_LEVELS, STRONGER_QUIET, STRONGER_SCALES, strongerText, WIN_DROP_LONG, WIN_DROP_SHORT, WIN_LONG, WIN_REACH, WIN_SHORT, type BbK, type CondKey, type CondWins, type MacdSet, type StrategyOptions,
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
  conv: (o) => `the cross into bullish moving-average alignment: ${o.convMa.toUpperCase()} ${o.convMas.join(", ")} of the close line up bullishly - ${o.convMas.join(" above ")} - on this K line and did not on the one before${o.convRise ? ", every line rising" : ""}${o.convRsi >= 100 ? "" : `, with RSI (14) at or below ${o.convRsi} on that K line`}. While it is checked the chart draws these lines`,
};

/** MA merge breakout: the lines, picked from one row of lengths - each click toggles one, keeping two or three. */
function MaPick({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  const on = (n: number) => value.includes(n);
  const can = (n: number) => (on(n) ? value.length > CONV_LINES_MIN : value.length < CONV_LINES_MAX);
  const toggle = (n: number) => { if (can(n)) onChange(on(n) ? value.filter((v) => v !== n) : [...value, n].sort((a, b) => a - b)); };
  return (
    <div className="seg seg-sm" role="group" aria-label="The lines">
      {MA_LENS.map((n) => (
        <button key={n} className={on(n) ? "on" : ""} aria-pressed={on(n)} onClick={() => toggle(n)}
          title={can(n) ? `${on(n) ? "remove" : "add"} ${n}` : on(n) ? `at least ${CONV_LINES_MIN} lines: add another before removing ${n}`
            : `at most ${CONV_LINES_MAX} lines: remove one before adding ${n}`}>{n}</button>
      ))}
    </div>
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
        <small>Lines</small>
        <MaPick value={o.convMas} onChange={(v) => set({ convMas: v })} />
      </span>
      <span className="cs-prow">
        <small>Type</small>
        <Seg label="Moving average type" value={o.convMa} onChange={(v) => set({ convMa: v })}
          options={[["ema", "EMA", "exponential moving averages (default)"], ["sma", "SMA", "simple moving averages"]]} />
      </span>
      <span className="cs-prow">
        <small>Rising</small>
        <Seg label="Every line rising too" value={o.convRise} onChange={(v) => set({ convRise: v })}
          options={[[true, "Required", "every line also rising on the cross K line (default)"], [false, "Not needed", "the cross alone"]]} />
      </span>
      <span className="cs-prow">
        <small>RSI</small>
        <Seg label="RSI (14) of the cross K line at or below" value={o.convRsi} onChange={(v) => set({ convRsi: v })}
          options={CONV_RSIS.map((l) => (l >= 100 ? [l, "Off", "no RSI condition"] : [l, `≤ ${l}`, `RSI (14) at or below ${l} on the cross K line${l === DEFAULT_STRATEGY.convRsi ? " (default)" : ""}`]) as [number, string, string])} />
      </span>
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
  const p = (v: number) => `${v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(2)}%`;
  return (
    <span className={`cs-win${w.dip !== null && w.dip < 0 ? " down" : ""}`}
      title={`Average pullback of the same lots: each lot's deepest drop below its buy price, by the K lines' lows, from the buy until it is sold (or until now if still held). A lot sold at a loss counts at least that loss; a lot that never went below its buy price counts as 0%.`}>
      Avg pullback <b>{w.dip === null ? "-" : p(w.dip)}</b>
      <small>{w.dipMax === null ? "" : `worst ${p(w.dipMax)} · `}{w.atLoss} sold at a loss</small>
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
}

export function StrategySettings({ o, setOpts, timeframe, counts, rsiLow, wins, vix, headExtra, fixedMoney, sizing, strongerElsewhere }: Props) {
  const set = (q: Partial<StrategyOptions>) => setOpts({ ...o, ...q });
  const toggle = (k: CondKey) => set({ conds: { ...o.conds, [k]: !o.conds[k] } });
  const nOn = COND_KEYS.filter((k) => o.conds[k]).length;
  return (
    <>
      <div className="cs-head">
        <span>Entry conditions</span>
        <button className="link" onClick={() => set({ conds: Object.fromEntries(COND_KEYS.map((k) => [k, true])) as Record<CondKey, boolean> })}>Turn all on</button>
        <button className="link" onClick={() => setOpts(DEFAULT_STRATEGY)} title="the default entry conditions and exits">Reset</button>
        {headExtra}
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
            <label className="cs-cond-h" title={(() => { const d = DESC[k]; return typeof d === "function" ? d(o) : d; })()}>
              <input type="checkbox" checked={o.conds[k]} onChange={() => toggle(k)} />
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

      <div className="bt-bar">
        <Ctl label="Take profit, each lot" wide className="bt-tp">
          <Seg<number | null> label="Target" className="seg-grid seg-grid-end" value={o.target} onChange={(v) => set({ target: v })}
            options={[[1, "+1 ATR"], [1.5, "+1.5"], [2, "+2"], [2.5, "+2.5"], [3, "+3"], [3.5, "+3.5"], [4, "+4"], [4.5, "+4.5"], [5, "+5"],
              [6, "+6"], [7, "+7"], [8, "+8"], [9, "+9"], [10, "+10"],
              [null, "Indefinite", "no take profit: a lot is sold only by its stop or max hold; otherwise it is still held"]]} />
        </Ctl>
        <Ctl wide className="bt-hold" label={`Max hold, each lot · ${o.hold === null ? "until take profit / stop" : spanText(timeframe, o.hold)}`}>
          <Seg<number | null> label="Time exit" value={o.hold} onChange={(v) => set({ hold: v })}
            options={[
              ...[5, 10, 20, 40].map((n) => [n, n === 5 ? "5 K" : String(n),
                `sell at the close of the ${n}th K line after the buy (${spanText(timeframe, n)}) if neither the take profit nor the stop was hit`] as [number, string, string]),
              [null, "Indefinite", "no time limit: a lot is sold only by its take profit or stop; otherwise it is still held"],
            ]} />
        </Ctl>
        <Ctl label="Stop, each lot" wide className="bt-stop">
          <Seg label="Stop loss" className="seg-grid seg-grid-start" value={o.stop} onChange={(v) => set({ stop: v })}
            options={[[null, "None"], [0.5, "0.5 ATR"], [1, "1"], [1.5, "1.5"], [2, "2"], [2.5, "2.5"], [3, "3"], [3.5, "3.5"], [4, "4"], [4.5, "4.5"], [5, "5"], [5.5, "5.5"], [6, "6"]]} />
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

/** "After a buy, the next buy needs": the stronger-reading option (Live Charts shows it above the Back Test button). */
export function StrongerCtl({ o, set }: { o: StrategyOptions; set: (p: Partial<StrategyOptions>) => void }) {
  return (
    <Ctl label="After a buy, the next buy needs" wide className="bt-stronger">
      <Seg label="Stronger reading: after a buy, the next buy needs a stronger reading than the last buy" value={o.stronger} onChange={(v) => set({ stronger: v })} options={[
        [null, "Any signal", "every signal buys, even one just like the last buy (several buys in a row as the price keeps falling)"],
        ...STRONGER_SCALES.map((x): [number, string, string] => [x, x === 0.5 ? "A bit stronger" : x === 1 ? "Stronger" : "Much stronger",
          `after a buy, a signal buys only if a condition it fires on reads stronger than at the last buy by at least: ${COND_KEYS.map((k) => strongerText(k, x)).join(", ")} (a condition that was not met at the last buy: that much past its level). Once ${STRONGER_QUIET} K lines in a row pass with no checked condition met, it resets and the next signal buys as usual`])]} />
    </Ctl>
  );
}
