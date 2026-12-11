/** The tooltip over the chart's current K line: how close each checked entry condition is (strategy/nowcast.ts). */
import type { TipLine } from "../../chart/ChartEngine";
import { price } from "../../lib/format";
import { COND_SHORT, type StrategyOptions } from "../../strategy/custom";
import type { CondWatch, Watch } from "../../strategy/nowcast";

const NAME: Record<CondWatch["key"], string> = { bb: "Bollinger band", rsi: "RSI", macd: "MACD gap", vix: "VIX jumps" };
const pct = (v: number) => `${Math.abs(v * 100).toFixed(2)}%`;

function condLine(x: CondWatch, w: Watch, o: StrategyOptions): TipLine {
  const vix = x.key === "vix", lv = x.level === null ? "" : vix ? x.level.toFixed(2) : price(x.level);
  if (x.met) {
    const stays = !w.forming || x.level === null ? ""
      : vix ? ` · stays met while the VIX is ${lv} or more` : ` · stays met up to ${lv} (+${pct(x.move!)})`;
    return `✓ ${NAME[x.key]}: met · ${x.now}${stays}`;
  }
  const need = x.level === null || x.move === null ? ""
    : w.forming ? (vix ? `VIX must rise ${pct(x.move)} to ${lv} · ` : `${x.key === "bb" && o.bbPrice === "low" ? "the low" : "price"} must fall ${pct(x.move)} to ${lv} · `)
    : `missed by ${pct(x.move)} (${lv}) · `;
  const text = `${x.recent ? "◐" : "✗"} ${NAME[x.key]}: ${x.recent ? `met within the last ${o.window} K lines · ` : ""}${need}${x.now}`;
  return x.near || x.recent ? { text, near: true } : text;
}

export function nowTip(w: Watch, o: StrategyOptions): TipLine[] {
  const title = w.forming ? `Current K line · not closed yet · ${price(w.price)}` : `Latest K line · closed at ${price(w.price)}`;
  if (!w.conds.length) return [title, "No entry condition is checked."];
  let head: string;
  if (w.fired.length) {
    const why = o.combine === "all" ? "all conditions met" : w.fired.map((k) => COND_SHORT[k]).join(" + ");
    head = w.forming ? `Buy if it closes now: ${why}` : `Entry on this K line: ${why}`;
  } else if (o.combine === "all") {
    const n = w.conds.filter((x) => x.met || x.recent).length;
    head = `No entry${w.forming ? " yet" : ""} · ${n} of ${w.conds.length} conditions met`;
  } else {
    // the nearest one: by the price it needs (the VIX only when no other has a level - its % is not comparable)
    const open = w.conds.filter((x) => x.move !== null), onPrice = open.filter((x) => x.key !== "vix");
    const c = (onPrice.length ? onPrice : open).reduce<CondWatch | null>((a, x) => (!a || Math.abs(x.move!) < Math.abs(a.move!) ? x : a), null);
    head = `No entry${w.forming ? " yet" : ""}${c ? ` · closest: ${NAME[c.key]}, ${pct(c.move!)} away` : ""}`;
  }
  return [title, { text: head, strong: true }, ...w.conds.map((x) => condLine(x, w, o))];
}
