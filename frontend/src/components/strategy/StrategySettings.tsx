/**
 * The strategy's settings: the entry condition cards ("all" / "any", each condition's level) and the exits / sizing
 * bar. Shared by the strategy backtest (Live Charts) and the Backtest Benchmark page.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  BB_KS, COND_KEYS, COND_LABEL, DEFAULT_STRATEGY, MACD_DEADS, MACD_MODES, MACD_WHIPS, RSI_LEVELS, RSI_STAYS, RSI_TOPS, SMA_MIDS, type BbK, type CondKey, type MacdMode, type StrategyOptions,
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
  rsi: "RSI (14) at or below the level; optionally also when it turns back up after staying low (≤ 30 / 35 / 40) for several K lines in a row",
  macd: (o) => o.macdMode === "standard" ? "MACD (12, 26, 9) line crosses above its signal line"
    : o.macdMode === "fast" ? "MACD (5, 13, 4) line crosses above its signal line"
    : "Enhanced MACD turns bullish: MACD (5, 13, 4) with the filters below. Each is optional; a buy needs every enabled one. Bearish signals are drawn on the MACD pane but never buy",
  sma: "SMA 5 within a fraction of ATR of SMA 10; optionally SMA 5 above SMA 10 for the last 5–20 K lines (a pullback that hasn't crossed below) and the close near the Bollinger band's middle (SMA 20)",
  vix: "the VIX at the K line's close is at least the margin above the average VIX of the previous 1, 3 or 5 K lines (intraday: VIX of the same interval)",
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
  if (k === "rsi") return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>Level</small>
        <Seg label="RSI level" value={o.rsiLevel} onChange={(v) => set({ rsiLevel: v })}
          options={RSI_LEVELS.map((l) => [l, `≤ ${l}`] as [number, string])} />
      </span>
      <span className="cs-prow">
        <small>Or stays low</small>
        <Seg label="Or RSI turns up after staying low for at least this many K lines" value={o.rsiStay} onChange={(v) => set({ rsiStay: v })}
          options={[[null, "Off", "only RSI at or below the level"],
            ...RSI_STAYS.map((n) => [n, `${n} K`, `also an entry when RSI climbs back above ${o.rsiStayTop} after at least ${n} K lines in a row at or below it`] as [number, string, string])]} />
      </span>
      {o.rsiStay !== null && (
        <span className="cs-prow">
          <small>Low = RSI</small>
          <Seg label="RSI counts as low at or below" value={o.rsiStayTop} onChange={(v) => set({ rsiStayTop: v })}
            options={RSI_TOPS.map((t) => [t, `≤ ${t}`, `low = RSI at or below ${t}; the buy comes when it closes back above ${t}`] as [number, string, string])} />
        </span>
      )}
    </span>
  );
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
      <span className="cs-prow">
        <small>Near BB mid</small>
        <Seg label="Close near the Bollinger band's middle line (SMA 20), in ATR" value={o.smaMid} onChange={(v) => set({ smaMid: v })}
          options={[[null, "Off", "the distance to the Bollinger middle line is not checked"],
            ...SMA_MIDS.map((m) => [m, `≤ ${m}`, `the K line's close within ${m} ATR of the Bollinger middle line (SMA 20)`] as [number, string, string])]} />
      </span>
    </span>
  );
  if (k === "vix") return (
    <span className="cs-params">
      <Seg label="VIX increase at least" value={o.vixRise} onChange={(v) => set({ vixRise: v })}
        options={[[10, "+10%"], [15, "+15%"], [20, "+20%"], [30, "+30%"]]} />
      <Seg label="Above the average of the previous K lines" value={o.vixDays} onChange={(v) => set({ vixDays: v })}
        options={[[1, "1 K line", "vs the previous K line's VIX"], [3, "3", "vs the average VIX of the previous 3 K lines"], [5, "5", "vs the average VIX of the previous 5 K lines"]]} />
    </span>
  );
  const on = (tip: [string, string]) => [["on", "On", tip[0]], ["off", "Off", tip[1]]] as [string, string, string][];
  return (
    <span className="cs-params cs-params-rows">
      <span className="cs-prow">
        <small>MACD</small>
        <Seg label="Which MACD buys" value={o.macdMode} onChange={(v) => set({ macdMode: v })}
          options={MACD_MODES.map((m) => [m, m === "standard" ? "12/26/9" : m === "fast" ? "5/13/4" : "Enhanced",
            m === "standard" ? "standard MACD (12, 26, 9): buy when its line crosses above the signal line"
              : m === "fast" ? "fast MACD (5, 13, 4): buy when its line crosses above the signal line"
              : "Enhanced MACD: MACD (5, 13, 4) with the anti-whipsaw filters below"] as [MacdMode, string, string])} />
      </span>
      {o.macdMode === "enhanced" && <>
        <span className="cs-prow">
          <small>Dead zone</small>
          <Seg<number | null> label="Dead zone: |histogram / ATR 14| at or below it is no direction" value={o.macdDead} onChange={(v) => set({ macdDead: v })}
            options={[[null, "Off", "no dead zone: the histogram's sign is the direction"],
              ...MACD_DEADS.map((d) => [d, `±${d}`, `no direction while the 5/13/4 histogram is within ±${d} × ATR 14`] as [number, string, string])]} />
        </span>
        <span className="cs-prow">
          <small>Hysteresis</small>
          <Seg label="Hysteresis" value={o.macdHyst ? "on" : "off"} onChange={(v) => set({ macdHyst: v === "on" })}
            options={on(["inside the dead zone keep the previous bullish / bearish state", "inside the dead zone the state becomes neutral (leaving it again gives a new signal)"])} />
        </span>
        <span className="cs-prow">
          <small>Momentum</small>
          <Seg label="Momentum confirmation" value={o.macdMom ? "on" : "off"} onChange={(v) => set({ macdMom: v === "on" })}
            options={on(["bullish needs the MACD line up over 2 K lines and the histogram up over 3 (bearish: down)", "no momentum check"])} />
        </span>
        <span className="cs-prow">
          <small>Whipsaw</small>
          <Seg<number | null> label="Whipsaw: most raw crossovers in the last 10 K lines" value={o.macdWhip} onChange={(v) => set({ macdWhip: v })}
            options={[[null, "Off", "no whipsaw check"],
              ...MACD_WHIPS.map((w) => [w, `≤ ${w}`, `no new direction while more than ${w} raw crossovers happened in the last 10 K lines`] as [number, string, string])]} />
        </span>
        <span className="cs-prow">
          <small>12/26/9</small>
          <Seg label="Secondary confirmation by MACD (12, 26, 9)" value={o.macdSec ? "on" : "off"} onChange={(v) => set({ macdSec: v === "on" })}
            options={on(["bullish needs the MACD (12, 26, 9) histogram rising on that K line (bearish: falling)", "no secondary check"])} />
        </span>
      </>}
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
  vix?: VixNote | null;
  /** more links beside "Turn all on" / "Reset" */
  headExtra?: ReactNode;
}

export function StrategySettings({ o, setOpts, timeframe, counts, vix, headExtra }: Props) {
  const set = (q: Partial<StrategyOptions>) => setOpts({ ...o, ...q });
  const toggle = (k: CondKey) => set({ conds: { ...o.conds, [k]: !o.conds[k] } });
  const nOn = COND_KEYS.filter((k) => o.conds[k]).length;
  return (
    <>
      <div className="cs-head">
        <span>Entry conditions</span>
        <button className="link" onClick={() => set({ conds: { bb: true, rsi: true, macd: true, sma: true, vix: true } })}>Turn all on</button>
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
              {counts && <small className="cs-count" title="K lines of this history where the condition held">{counts[k].toLocaleString()} K line{counts[k] === 1 ? "" : "s"}</small>}
            </label>
            {k === "vix" && vix && (vix.from === null ? (
              <span className="cs-range-w">No VIX data for this history ({vix.source} unavailable): run it again later.</span>
            ) : vix.available < 0.99 && (
              <span className="cs-range-w">{vix.source} only from {vix.from} ({Math.round(vix.available * 100)}% of this history): earlier K lines can't meet this condition.</span>
            ))}
            <CondParam k={k} o={o} set={set} />
          </div>
        ))}
      </div>

      <div className="bt-bar">
        <Ctl label="Take profit, each lot">
          <Seg<number | null> label="Target" value={o.target} onChange={(v) => set({ target: v })}
            options={[[1, "+1 ATR"], [1.5, "+1.5"], [2, "+2"], [2.5, "+2.5"], [3, "+3"],
              [null, "Indefinite", "no take profit: a lot is sold only by its stop or max hold; otherwise it is still held"]]} />
        </Ctl>
        <Ctl label={`Max hold, each lot · ${o.hold === null ? "until take profit / stop" : spanText(timeframe, o.hold)}`}>
          <Seg<number | null> label="Time exit" value={o.hold} onChange={(v) => set({ hold: v })}
            options={[
              ...[5, 10, 20, 40].map((n) => [n, n === 5 ? "5 K" : String(n),
                `sell at the close of the ${n}th K line after the buy (${spanText(timeframe, n)}) if neither the take profit nor the stop was hit`] as [number, string, string]),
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
    </>
  );
}
