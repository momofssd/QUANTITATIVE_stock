/**
 * Analysis / Backtest overlays on the K-line chart, and the tooltip of a marked K line.
 *
 * Analysis (what happened vs what the model said):
 *   circles below the bar   actual outcome (blue reached / red not reached) - known for every labelled K line
 *   black arrows            the model's out-of-sample "high probability" picks (never on K lines it trained on)
 *   aqua squares above      a selected setup's matches;  orange "Div" / "hDiv" = confirmed regular / hidden divergence
 * Backtest (what an entry would have returned):
 *   green "B" arrows below  entries (filled at the next open or the signal close)
 *   arrows above            exits: blue = target, red = stop, gray = time exit, with the net return
 * Latest completed K line: "Entry ✓" (qualified) / "Near" (getting closer) / "Cooling".
 */
import type { ReactNode } from "react";
import type { ChartMarker, PriceLineDef } from "../../../chart/ChartEngine";
import { price } from "../../../lib/format";
import type { BtResult, EntryStatus, Trade } from "../../../ml/signal/backtest";
import { TIP_KEYS, type SignalResult } from "../../../ml/signal/engine";
import { FIDX, SIGNAL_FEATURES, TARGETS } from "../../../ml/signal/features";

export const SIG_COLORS = {
  hit: "#2a6ebb", miss: "#c8102e", model: "#1a1a1a", setup: "#00a888", div: "#f47230",
  entry: "#368727", stop: "#c8102e", time: "#6b6b6b", open: "#b7791f", near: "#d08a00",
};

export interface SigOverlay {
  target: number;                    // index into TARGETS
  success: boolean; failure: boolean; high: boolean; divergence: boolean; levels: boolean;
  setup: string | null;              // setup id
}
export const DEFAULT_OVERLAY: SigOverlay = {
  target: 0, success: false, failure: false, high: true, divergence: true, levels: true, setup: null,
};

const pct = (v: number) => `${Math.round(v * 100)}%`;
const ret = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)}%`;
const SEG = ["", "walk-forward validation", "test period", "newest K lines (live model)"];
const REASON: Record<Trade["reason"], string> = { target: "target reached", stop: "stopped out", time: "time exit (10 K)", open: "still open" };

export interface Overlays { markers: ChartMarker[]; lines: PriceLineDef[]; tip: (time: number) => ReactNode | null }

function statusMarkers(r: SignalResult, s: EntryStatus | null): ChartMarker[] {
  if (!s) return [];
  const t = r.current.time;
  if (s.state === "qualified") return [{ time: t, position: "belowBar", shape: "arrowUp", color: SIG_COLORS.entry, text: "Entry ✓", size: 2 }];
  if (s.state === "closer") return [{ time: t, position: "belowBar", shape: "circle", color: SIG_COLORS.near, text: "Near" }];
  if (s.state === "cooling") return [{ time: t, position: "belowBar", shape: "circle", color: SIG_COLORS.time, text: "Cooling" }];
  return [];
}

export function buildOverlays(r: SignalResult, o: SigOverlay, bt: BtResult | null, status: EntryStatus | null): Overlays {
  const c = r.chart, k = bt ? bt.options.target : o.target, T = r.targets[k];
  const idx = new Map(c.time.map((t, i) => [t, i]));
  const markers: ChartMarker[] = [...statusMarkers(r, status)];
  const lines: PriceLineDef[] = [];
  const marked = new Set<number>();
  const byTrade = new Map<number, { trade: Trade; role: "entry" | "exit" }[]>();
  const setup = !bt && o.setup ? T.setups.find((s) => s.id === o.setup) ?? null : null;
  const setupRows = new Set(setup?.match ?? []);

  if (bt) {
    for (const tr of bt.trades) {
      const add = (i: number, role: "entry" | "exit") => byTrade.set(c.time[i], [...(byTrade.get(c.time[i]) ?? []), { trade: tr, role }]);
      markers.push({ time: c.time[tr.entry], position: "belowBar", shape: "arrowUp", color: tr.reason === "open" ? SIG_COLORS.open : SIG_COLORS.entry, text: tr.reason === "open" ? "B open" : "B" });
      add(tr.entry, "entry");
      if (tr.reason !== "open") {
        const col = tr.reason === "target" ? SIG_COLORS.hit : tr.reason === "stop" ? SIG_COLORS.stop : SIG_COLORS.time;
        markers.push({ time: c.time[tr.exit], position: "aboveBar", shape: "arrowDown", color: col, text: ret(tr.net) });
        add(tr.exit, "exit");
      } else {
        lines.push({ price: tr.target, color: SIG_COLORS.hit, style: 0, title: `open trade target +${bt.mult} ATR`, width: 2 });
        if (tr.stop !== null) lines.push({ price: tr.stop, color: SIG_COLORS.stop, style: 2, title: "open trade stop" });
        lines.push({ price: tr.entry_price, color: SIG_COLORS.open, style: 1, title: "open trade entry" });
      }
    }
    if (bt.pending) {
      lines.push({ price: bt.pending.target, color: SIG_COLORS.hit, style: 0, title: `entry target +${bt.mult} ATR`, width: 2 });
      if (bt.pending.stop !== null) lines.push({ price: bt.pending.stop, color: SIG_COLORS.stop, style: 2, title: "entry stop" });
    }
  } else {
    for (let i = 0; i < c.time.length; i++) {
      const t = c.time[i];
      let any = false;
      if (o.success && c.y[k][i] === 1) { markers.push({ time: t, position: "belowBar", shape: "circle", color: SIG_COLORS.hit }); any = true; }
      if (o.failure && c.y[k][i] === 0) { markers.push({ time: t, position: "belowBar", shape: "circle", color: SIG_COLORS.miss }); any = true; }
      const p = c.oos[k][i];
      if (o.high && p !== null && p >= T.threshold && i !== c.time.length - 1) {
        markers.push({ time: t, position: "belowBar", shape: "arrowUp", color: SIG_COLORS.model }); any = true;
      }
      if (setupRows.has(i)) { markers.push({ time: t, position: "aboveBar", shape: "square", color: SIG_COLORS.setup }); any = true; }
      if (any) marked.add(i);
    }
    if (o.divergence) {
      for (const d of r.divergences) {
        markers.push({ time: d.time, position: "aboveBar", shape: "arrowUp", color: SIG_COLORS.div, text: d.kind === "regular" ? "Div" : "hDiv" });
      }
    }
    if (setup?.current) markers.push({ time: r.current.time, position: "aboveBar", shape: "square", color: SIG_COLORS.setup, text: "now" });
    if (o.levels) {
      r.targets.forEach((q, j) => lines.push({
        price: q.current.target, color: SIG_COLORS.hit, style: j === k ? 0 : 2, title: `+${q.mult} ATR · ${pct(q.current.prob)}`,
      }));
    }
  }
  if (status?.state === "qualified" && !bt?.pending && status.stop_price !== null) {
    lines.push({ price: status.stop_price, color: SIG_COLORS.stop, style: 2, title: "stop" });
  }
  const divs = new Map(r.divergences.map((d) => [d.time, d]));

  const tip = (time: number): ReactNode | null => {
    const i = idx.get(time);
    const trades = byTrade.get(time);
    const dv = !bt && o.divergence ? divs.get(time) : undefined;
    const isNow = time === r.current.time && status;
    if (i === undefined || (!trades && !marked.has(i) && !dv && !isNow)) return null;
    return (
      <div className="sg-tip">
        <b>{c.date[i]} · close {price(c.close[i])} · ATR {price(c.atr[i])}</b>
        {isNow && <span className={`sg-tip-h st-${status.state}`}>{status.summary}</span>}
        {trades?.map(({ trade: tr, role }, q) => (
          <span key={q} className="sg-tip-trade">
            <span className="sg-tip-h">{role === "entry" ? "Backtest entry" : "Backtest exit"} · {tr.period === "test" ? "test period" : tr.period === "val" ? "walk-forward validation" : tr.period === "live" ? "newest K lines" : "in-sample"}</span>
            <span>Signal {c.date[tr.signal]}{tr.prob !== null ? ` · P(+${bt!.mult} ATR) ${pct(tr.prob)}` : ""}</span>
            <span>Entry {c.date[tr.entry]} at {price(tr.entry_price)} · target {price(tr.target)}{tr.stop !== null ? ` · stop ${price(tr.stop)}` : ""}</span>
            <span>Exit {c.date[tr.exit]} at {price(tr.exit_price)} · {REASON[tr.reason]} after {tr.bars} K</span>
            <span><b className={tr.net >= 0 ? "sg-up" : "sg-down"}>{ret(tr.net)} net</b> ({ret(tr.gross)} before costs, {tr.r_atr >= 0 ? "+" : "−"}{Math.abs(tr.r_atr).toFixed(2)} ATR)</span>
          </span>
        ))}
        {!bt && marked.has(i) && (
          <>
            <span className="sg-tip-h">Actual outcome (next {r.horizon} K lines)</span>
            {TARGETS.map((m, j) => (
              <span key={m} className={j === k ? "sg-tip-sel" : ""}>
                +{m} ATR ({price(c.close[i] + m * c.atr[i])}): {c.y[j][i] === -1 ? "not known yet" : c.y[j][i] ? `reached in ${c.bars[j][i]} K` : "not reached"}
              </span>
            ))}
            {c.mfe[i] !== null && <span>best high +{c.mfe[i]!.toFixed(2)} ATR · worst low −{(c.mae[i] ?? 0).toFixed(2)} ATR</span>}
            {c.oos[k][i] !== null && (
              <>
                <span className="sg-tip-h">Model, out of sample ({SEG[c.seg[i]]})</span>
                <span>P(+{TARGETS[k]} ATR) {pct(c.oos[k][i]!)} · threshold {pct(T.threshold)}</span>
              </>
            )}
            {setupRows.has(i) && <span className="sg-tip-h">Matches the selected setup</span>}
            <span className="sg-tip-h">Inputs at this K line</span>
            <span className="sg-tip-grid">
              {TIP_KEYS.map((key, q) => {
                const f = FIDX[key], v = c.tip[i][q];
                return <span key={key}>{SIGNAL_FEATURES[f].label}: <b>{v === null ? "—" : SIGNAL_FEATURES[f].fmt(v)}</b></span>;
              })}
            </span>
          </>
        )}
        {dv && (
          <>
            <span className="sg-tip-h">{dv.kind === "regular" ? "Regular" : "Hidden"} bullish divergence confirmed {dv.date}</span>
            <span>{dv.kind === "regular" ? "lower" : "higher"} low by {dv.price_atr.toFixed(2)} ATR, RSI {dv.kind === "regular" ? "higher" : "lower"} by {dv.rsi_diff.toFixed(1)} over {dv.span} K lines</span>
          </>
        )}
      </div>
    );
  };
  return { markers, lines, tip };
}
