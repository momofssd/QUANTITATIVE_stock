/** The tooltip over the chart's current K line: how close each checked entry condition is (strategy/nowcast.ts). */
import type { TipLine } from "../../chart/ChartEngine";
import { price, smaPosition } from "../../lib/format";
import { COND_SHORT, optsIn, PHASE_NAME, rulesOf, ruleWindow, STRONGER_QUIET, strongerName, type StrategyOptions } from "../../strategy/custom";
import type { CondWatch, Watch } from "../../strategy/nowcast";

const NAME: Record<CondWatch["key"], string> = {
  bb: "Bollinger band", rsi: "RSI", macd: "MACD gap", vix: "VIX jumps", conv: "Early MA transition",
};
const pct = (v: number) => `${Math.abs(v * 100).toFixed(2)}%`;

function condLine(x: CondWatch, w: Watch, o: StrategyOptions): TipLine {
  const vix = x.key === "vix", lv = x.level === null ? "" : vix ? x.level.toFixed(2) : price(x.level);
  // stronger reading (after a buy): a buy needs it a step stronger than at the last buy - the levels are about that
  const gated = x.strong !== null, buys = gated ? x.strong : x.met;
  if (buys) {
    const stays = !w.forming || x.level === null ? ""
      : vix ? ` · stays ${gated ? "strong enough" : "met"} while the VIX is ${lv} or more` : ` · stays ${gated ? "strong enough" : "met"} up to ${lv} (+${pct(x.move!)})`;
    return `✓ ${NAME[x.key]}: ${gated ? `stronger than at the last buy (${x.needs})` : "met"} · ${x.now}${stays}`;
  }
  const need = x.level === null || x.move === null ? ""
    : w.forming ? (vix ? `VIX must rise ${pct(x.move)} to ${lv} · ` : `${x.key === "bb" && o.bbPrice === "low" ? "the low" : "price"} must fall ${pct(x.move)} to ${lv} · `)
    : `missed by ${pct(x.move)} (${lv}) · `;
  const why = !gated ? "" : x.met ? `met, but not stronger than at the last buy (needs ${x.needs}) · ` : `a buy needs ${x.needs} (stronger than at the last buy) · `;
  const mark = gated && x.met ? "◑" : x.recent ? "◐" : "✗";
  const text = `${mark} ${NAME[x.key]}: ${why}${x.recent ? `met within the last ${(() => { const r = rulesOf(o); return r ? ruleWindow(r, x.key) : o.window; })()} K lines · ` : ""}${need}${x.now}`;
  return x.near || x.recent || (gated && x.met) ? { text, near: true } : text;
}

export function nowTip(w: Watch, set: StrategyOptions): TipLine[] {
  const o = w.phase ? optsIn(set, w.phase) : set;       // settings by phase: the levels at this price
  const title = w.forming ? `Current K line · not closed yet · ${price(w.price)}` : `Latest K line · closed at ${price(w.price)}`;
  const position = smaPosition(w.price, w.sma60, w.sma200, w.forming);
  if (!w.conds.length) return [title, position, "No entry condition is checked."];
  let head: string;
  if (w.fired.length) {
    const why = o.combine === "all" && !rulesOf(o) ? "all conditions met" : w.fired.map((k) => COND_SHORT[k]).join(" + ");
    head = w.forming ? `Buy if it closes now: ${why}${w.gate ? " (stronger than the last buy)" : ""}` : `Entry on this K line: ${why}`;
  } else if (rulesOf(o)) {
    head = `No entry${w.forming ? " yet" : ""} · none of the ${o.rules!.length} combination rules met`;
  } else if (o.combine === "all") {
    const n = w.conds.filter((x) => x.met || x.recent).length;
    head = `No entry${w.forming ? " yet" : ""} · ${n} of ${w.conds.length} conditions met`;
  } else {
    // the nearest one: by the price it needs (the VIX only when no other has a level - its % is not comparable)
    const open = w.conds.filter((x) => x.move !== null), onPrice = open.filter((x) => x.key !== "vix");
    const c = (onPrice.length ? onPrice : open).reduce<CondWatch | null>((a, x) => (!a || Math.abs(x.move!) < Math.abs(a.move!) ? x : a), null);
    head = `No entry${w.forming ? " yet" : ""}${c ? ` · closest: ${NAME[c.key]}, ${pct(c.move!)} away` : ""}`;
  }
  const g = w.gate, gate: TipLine[] = g ? [`Last buy ${g.last} · the next buy needs: ${strongerName(g.scale).toLowerCase()}${g.by ? ` (below SMA ${g.by})` : ""}, until ${STRONGER_QUIET} K lines in a row pass with no condition met (${g.quiet} so far)`] : [];
  const phase: TipLine[] = w.phase ? [`Phase${w.forming ? " at this price" : ""}: ${PHASE_NAME[w.phase]}`] : [];
  return [title, position, { text: head, strong: true }, ...phase, ...gate, ...w.conds.map((x) => condLine(x, w, o))];
}
