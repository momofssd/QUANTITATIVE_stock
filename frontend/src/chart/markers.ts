/**
 * Analysis result -> chart markers and price lines.
 *   BUY            short-term BUY: up-arrows below the bar, coloured by outcome (green = profit-take reached first
 *                  within the model's 5 sessions, red = not, blue = still open)
 *   BUY L          long-term BUY: up-arrows below the bar (purple; the lot is held, no outcome)
 *   trade exits    small dot above the bar on a short-term trade's exit day, labelled with its return
 *   current K      the latest decision on the newest candle: BUY / BUY L (black) or "–" (grey, no signal)
 *   price lines    projected entries; current BUY: entry / profit-take / stop-loss; the open trade's levels
 *   setup filter   BUYs of a switched-off setup (rebound / trend) are left out, with their exits and lines
 *   BUY D / SHORT D  day trades on 1-minute to 1-hour bars (they replace the short-term BUY there): BUY D ▲ below the
 *                  bar, SHORT D ▼ above it, coloured by result (green = gained, red = lost, blue = still open); their
 *                  exits are dots with the return (all closed by the session's end)
 */
import type { AnalysisResult, DaySide, DaySignal, ExitReason, Outcome, SetupName, StrategyKey } from "../types/api";

export interface EntryMarker {
  time: number;
  position: "belowBar" | "aboveBar";
  shape: "arrowUp" | "arrowDown" | "circle" | "square";
  color: string;
  text: string;
  size: number;
}

export interface PriceLineDef {
  price: number;
  color: string;
  title: string;
  style: 0 | 1 | 2 | 3; // solid, dotted, dashed, large dashed
}

/** The rule-based setups a BUY can be in (every BUY needs one of them). */
export type BuySetup = "rebound" | "trend";
export const BUY_SETUPS: BuySetup[] = ["rebound", "trend"];
/** Which BUY setups are drawn: switching one off filters its BUY markers (and their exits, price lines) out. */
export type BuySetupFilter = Record<BuySetup, boolean>;
export const ALL_BUY_SETUPS: BuySetupFilter = { rebound: true, trend: true };

/** What the user has switched on. */
export type MarkerVisibility = Record<StrategyKey, boolean> & { exits: boolean; setups: BuySetupFilter };

/** Is a BUY in this setup drawn? */
export function setupShown(setup: SetupName, f: BuySetupFilter): boolean {
  return !(setup === "rebound" || setup === "trend") || f[setup];
}

/** BUY decisions (both strategies) per setup in the analysed window (for the filter buttons). */
export function buySetupCounts(r: AnalysisResult): Record<BuySetup, number> {
  const out: Record<BuySetup, number> = { rebound: 0, trend: 0 };
  for (const s of [...(r.targets.short?.signals ?? []), ...r.long.signals]) {
    if (s.setup === "rebound" || s.setup === "trend") out[s.setup] += 1;
  }
  return out;
}

export const GREEN = "#368727";
export const RED = "#c8102e";
export const BLUE = "#2a6ebb";
export const PURPLE = "#8e44ad";   // long-term BUY
export const DECISION_COLOR = "#1a1a1a";
export const NO_DECISION_COLOR = "#9a9a9a";

/** Green = the signal turned out right, red = wrong, blue = undecided. */
export const OUTCOME_COLOR: Record<Outcome, string> = { target: GREEN, stop: RED, expired: RED, pending: BLUE };

/** The short-term label: was the profit-take reached before the stop-loss within the model's horizon? */
export function outcomeLabel(o: Outcome): string {
  return {
    target: "Justified · TP first", stop: "Not justified · SL first", expired: "Not justified · TP not reached",
    pending: "Open",
  }[o];
}

export const EXIT_LABEL: Record<ExitReason, string> = {
  target: "Profit-take", "trailing stop": "Trailing stop", "take-profit signal": "SELL signal",
  "time limit": "Time limit", stop: "Stop-loss",
};

export const SETUP_LABEL: Record<Exclude<SetupName, "">, string> = {
  rebound: "Rebound", trend: "Trend", top: "Interim top", panic: "Panic selling",
};

/** On-chart label per strategy. */
export const MARK: Record<StrategyKey, { text: string; size: number }> = {
  short: { text: "BUY", size: 1 },
  long: { text: "BUY L", size: 1 },   // long-term BUY (held)
};

const fmtPct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;

export interface Decision {
  key: StrategyKey;
  action: "BUY" | "NO BUY";
  active: boolean;
  setup: SetupName;
  date: string;
  time: number;
}

/** The decision for the latest analysed K line, per strategy (independent of the marker cooldown). */
export function latestDecisions(r: AnalysisResult): Decision[] {
  const out: Decision[] = [];
  const c = r.targets.short?.current;
  if (c) out.push({ key: "short", active: c.signal, setup: c.setup, action: c.signal ? "BUY" : "NO BUY", date: c.date, time: c.time });
  const l = r.long.current;
  if (l) out.push({ key: "long", active: l.signal, setup: l.setup, action: l.signal ? "BUY" : "NO BUY", date: l.date, time: l.time });
  return out;
}

interface MarkRow { time: number; setup: SetupName; color: string; exit?: { time: number; ret: number } }

/** Every decision of the analysed window is drawn (the chart only shows those on loaded bars): scroll back or
 *  widen the range to see older ones. */
export function buildMarkers(r: AnalysisResult, vis: MarkerVisibility): EntryMarker[] {
  const out: EntryMarker[] = [];
  const decided = new Map(latestDecisions(r).map((d) => [d.key, d]));
  const rows: Record<StrategyKey, MarkRow[]> = {
    short: (r.targets.short?.signals ?? []).map((s) => ({
      time: s.time, setup: s.setup, color: OUTCOME_COLOR[s.outcome],
      exit: s.trade?.status === "closed" && s.trade.exit_time !== undefined
        ? { time: s.trade.exit_time, ret: s.trade.return_pct } : undefined,
    })),
    long: r.long.signals.map((s) => ({ time: s.time, setup: s.setup, color: PURPLE })),
  };
  (["short", "long"] as StrategyKey[]).forEach((key) => {
    if (!vis[key]) return;
    const d = decided.get(key);
    if (d) {
      // Current K line: always show the decision; grey "–" when there is no BUY (or its setup is filtered out).
      out.push(d.active && setupShown(d.setup, vis.setups)
        ? { time: d.time, position: "belowBar", shape: "arrowUp", color: DECISION_COLOR, text: MARK[key].text, size: 1.4 }
        : { time: d.time, position: "belowBar", shape: "circle", color: NO_DECISION_COLOR, text: `${MARK[key].text} –`, size: 0.6 });
    }
    for (const s of rows[key]) {
      if (d && s.time === d.time) continue; // the current-K marker above replaces it
      if (!setupShown(s.setup, vis.setups)) continue; // filtered out, with its exit dot
      out.push({ time: s.time, position: "belowBar", shape: "arrowUp", color: s.color, ...MARK[key] });
      if (vis.exits && s.exit) {
        out.push({ time: s.exit.time, position: "aboveBar", shape: "circle", size: 0.6,
          color: s.exit.ret > 0 ? GREEN : RED, text: fmtPct(s.exit.ret) });
      }
    }
  });
  if (vis.short) out.push(...dayMarkers(r, vis.exits));
  return out.sort((a, b) => a.time - b.time);
}

export const DAY_TEXT: Record<DaySide, string> = { long: "BUY D", short: "SHORT D" };

/** A day trade's colour: green = gained (profit-take, or closed at the session end in profit), red = lost, blue = open. */
export function dayColor(s: DaySignal): string {
  if (s.status === "open") return BLUE;
  return (s.return_pct ?? 0) > 0 ? GREEN : RED;
}

/** BUY D ▲ below / SHORT D ▼ above the bar, their exits, and the current K line's day-trade decision. */
function dayMarkers(r: AnalysisResult, exits: boolean): EntryMarker[] {
  const d = r.daytrade;
  if (!d || !d.available) return [];
  const out: EntryMarker[] = [];
  const now = (["long", "short"] as DaySide[]).map((k) => d.sides[k].current).filter((c) => c);
  const nowTime = now[0]?.time;
  for (const side of ["long", "short"] as DaySide[]) {
    const up = side === "long";
    const c = d.sides[side].current;
    if (c?.signal) {
      out.push({ time: c.time, position: up ? "belowBar" : "aboveBar", shape: up ? "arrowUp" : "arrowDown",
        color: DECISION_COLOR, text: DAY_TEXT[side], size: 1.4 });
    }
    for (const s of d.sides[side].signals) {
      if (c?.signal && s.time === c.time) continue;
      out.push({ time: s.time, position: up ? "belowBar" : "aboveBar", shape: up ? "arrowUp" : "arrowDown",
        color: dayColor(s), text: DAY_TEXT[side], size: 1 });
      if (exits && s.exit && s.return_pct !== null) {
        out.push({ time: s.exit.time, position: up ? "aboveBar" : "belowBar", shape: "circle", size: 0.6,
          color: s.return_pct > 0 ? GREEN : RED, text: fmtPct(s.return_pct) });
      }
    }
  }
  if (nowTime !== undefined && !now.some((c) => c!.signal)) {
    out.push({ time: nowTime, position: "belowBar", shape: "circle", color: NO_DECISION_COLOR, text: "D –", size: 0.6 });
  }
  return out;
}

export function buildPriceLines(r: AnalysisResult, vis: MarkerVisibility): PriceLineDef[] {
  const out: PriceLineDef[] = [];
  // Projected entries for the current K line (where it would become a short-term / long-term BUY).
  const pj = r.projection?.sides;
  if (pj?.short && !pj.short.now && vis.short) out.push({ price: pj.short.price, color: GREEN, title: "Proj. BUY", style: 3 });
  if (pj?.long && !pj.long.now && vis.long) out.push({ price: pj.long.price, color: PURPLE, title: "Proj. BUY L", style: 3 });
  if (!vis.short) return out;
  const d = r.daytrade;
  if (d?.available) {
    for (const side of ["long", "short"] as DaySide[]) {
      const sd = d.sides[side];
      const o = sd.open;
      if (o) {
        out.push({ price: o.target, color: GREEN, title: `Open ${DAY_TEXT[side]} TP`, style: 1 });
        out.push({ price: o.stop, color: RED, title: `Open ${DAY_TEXT[side]} SL`, style: 1 });
      }
      const c = sd.current;
      if (c?.signal) {
        out.push({ price: c.entry, color: BLUE, title: `${DAY_TEXT[side]} entry`, style: 2 });
        out.push({ price: c.target, color: GREEN, title: "Profit-take", style: 2 });
        out.push({ price: c.stop, color: RED, title: "Stop-loss", style: 2 });
      }
    }
  }
  const t = r.targets.short;
  if (!t) return out;
  const ot = t.open_trade?.trade;
  if (ot?.status === "open" && ot.stop !== undefined && ot.target !== undefined
    && setupShown(t.open_trade!.setup, vis.setups)) {
    out.push({ price: ot.target, color: GREEN, title: "Open trade TP", style: 1 });
    out.push({ price: ot.stop, color: RED, title: "Open trade SL", style: 1 });
  }
  const c = t.current;
  if (c?.signal && setupShown(c.setup, vis.setups)) {
    out.push({ price: c.entry, color: BLUE, title: "BUY entry", style: 2 });
    out.push({ price: c.target, color: GREEN, title: "Profit-take", style: 2 });
    out.push({ price: c.stop, color: RED, title: "Stop-loss", style: 2 });
  }
  return out;
}
