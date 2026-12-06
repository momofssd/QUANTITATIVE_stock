/**
 * The strategy's decisions on the K-line chart - marks on the candles only. The buys come from the entry
 * conditions alone: one on every K line where they fired (take profit / stop / max hold / buy at never move or
 * remove a buy; they only decide its sell):
 *   Buy                 green arrow under the K line where the entry rules fired (1 share); on the latest K line
 *                       with its take profit (TP) and cut loss (SL)
 *   Sell +1.2%          arrow over the K line where that share was sold, with its return (green = profit, red = loss);
 *   Sell ×3 avg +0.8%   several shares sold on the same K line
 *   Holding ×2 +0.5%    shares still held at the latest K line
 *   Buy next open       the rules fired on the latest completed K line ("buy at" = next open)
 * Hover a mark for the trades.
 */
import type { ReactNode } from "react";
import type { ChartMarker } from "../../chart/ChartEngine";
import { price } from "../../lib/format";
import { COND_SHORT, type Prepared, type StrategyResult, type StrategyTrade } from "../../strategy/custom";

const COLORS = { buy: "#368727", win: "#368727", loss: "#c8102e", open: "#b7791f" };
const ret = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)}%`;
const usd = (v: number) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
const move = (to: number, from: number) => `${to >= from ? "+" : "−"}${Math.abs((to / from - 1) * 100).toFixed(1)}%`;
const REASON: Record<StrategyTrade["reason"], string> = {
  target: "take profit reached", stop: "stop loss hit", time: "max hold reached", open: "still open",
};

export interface Overlays { markers: ChartMarker[]; tip: (time: number) => ReactNode | null }

type Role = "buy" | "sell" | "open";

export function buildStrategyOverlays(p: Prepared, res: StrategyResult): Overlays {
  const c = p.chart, last = c.time.length - 1;
  const idx = new Map(c.time.map((t, i) => [t, i]));
  const at = new Map<number, { trade: StrategyTrade; role: Role }[]>();
  const add = (i: number, trade: StrategyTrade, role: Role) => at.set(i, [...(at.get(i) ?? []), { trade, role }]);
  for (const t of res.trades) {
    add(t.signal, t, "buy");
    add(t.reason === "open" ? last : t.exit, t, t.reason === "open" ? "open" : "sell");
  }

  const markers: ChartMarker[] = [];
  for (const [i, list] of at) {
    const buys = list.filter((x) => x.role === "buy").map((x) => x.trade);
    if (buys.length) {
      // a buy on the latest K line: its levels are what to act on now
      const t = buys[buys.length - 1], now = i === last && t.reason === "open";
      markers.push({ time: c.time[i], position: "belowBar", shape: "arrowUp", color: COLORS.buy,
        text: now ? `Buy · TP ${price(t.target)}${t.stop !== null ? ` · SL ${price(t.stop)}` : ""}` : "Buy" });
    }
    const sells = list.filter((x) => x.role === "sell").map((x) => x.trade);
    if (sells.length) {
      const avg = sells.reduce((s, t) => s + t.net, 0) / sells.length;
      markers.push({ time: c.time[i], position: "aboveBar", shape: "arrowDown", color: avg > 0 ? COLORS.win : COLORS.loss,
        text: sells.length === 1 ? `Sell ${ret(avg)}` : `Sell ×${sells.length} avg ${ret(avg)}` });
    }
    const open = list.filter((x) => x.role === "open").map((x) => x.trade);
    if (open.length) {
      const avg = open.reduce((s, t) => s + t.net, 0) / open.length;
      markers.push({ time: c.time[i], position: "aboveBar", shape: "circle", color: COLORS.open,
        text: open.length === 1 ? `Holding ${ret(avg)}` : `Holding ×${open.length} avg ${ret(avg)}` });
    }
  }
  if (res.pending) markers.push({ time: c.time[last], position: "belowBar", shape: "arrowUp", color: COLORS.buy, size: 2,
    text: `Buy next open · TP ${price(res.pending.target)}${res.pending.stop !== null ? ` · SL ${price(res.pending.stop)}` : ""}` });
  const hold = res.options.hold;

  /** a held lot's sell levels: take profit, cut loss, and the max hold's last K line */
  const levels = (t: StrategyTrade) => (
    <>
      <span>Take profit <b className="sg-up">{price(t.target)}</b> <small className="sg-muted">({move(t.target, t.entry_price)})</small>
        {" "}· Cut loss {t.stop !== null
          ? <><b className="sg-down">{price(t.stop)}</b> <small className="sg-muted">({move(t.stop, t.entry_price)})</small></>
          : <small className="sg-muted">none (no stop set)</small>}</span>
      <span className="sg-muted">{hold === null
        ? "No max hold: held until the take profit or the cut loss"
        : `Max hold: sold at the close of the ${hold}th K line after the buy if neither is hit (${Math.max(0, hold - (last - t.signal))} K line${hold - (last - t.signal) === 1 ? "" : "s"} left)`}</span>
    </>
  );

  const tip = (time: number): ReactNode | null => {
    const i = idx.get(time);
    if (i === undefined) return null;
    const list = at.get(i);
    const pendingHere = i === last && !!res.pending;
    if (!list && !pendingHere) return null;               // only marked K lines
    // one entry per lot: a lot bought and still held on this K line is listed once
    const merged: { trade: StrategyTrade; roles: Role[] }[] = [];
    for (const { trade, role } of list ?? []) {
      const m = merged.find((x) => x.trade === trade);
      if (m) m.roles.push(role); else merged.push({ trade, roles: [role] });
    }
    // this K line's buys first, then the newest lots
    merged.sort((x, y) => Number(y.roles.includes("buy")) - Number(x.roles.includes("buy")) || y.trade.signal - x.trade.signal);
    const shown = merged.slice(0, 6);
    return (
      <div className="sg-tip">
        <b>{c.date[i]} · close {price(c.close[i])}</b>
        {pendingHere && (
          <>
            <span className="sg-tip-h st-qualified">Entry rules met: buy 1 share at the next open</span>
            <span>Take profit <b className="sg-up">{price(res.pending!.target)}</b>{" "}· Cut loss {res.pending!.stop !== null
              ? <b className="sg-down">{price(res.pending!.stop)}</b> : <small className="sg-muted">none (no stop set)</small>}</span>
          </>
        )}
        {shown.map(({ trade: t, roles }, q) => (
          <span key={q} className="sg-tip-trade">
            <span className="sg-tip-h">{roles.includes("buy") && roles.includes("open") ? "Buy · still holding"
              : roles.includes("buy") ? "Buy" : roles.includes("open") ? "Still holding" : "Sell"}</span>
            <span>Entry rules met {c.date[t.signal]} <small className="sg-muted">({t.fired.map((k) => COND_SHORT[k]).join(" + ")})</small></span>
            <span>Bought {c.date[t.entry]} at {price(t.entry_price)}</span>
            <span>{t.reason === "open" ? `Now ${price(t.exit_price)}` : `Sold ${c.date[t.exit]} at ${price(t.exit_price)}`} · {t.gap
              ? `opened ${t.gap} the ${t.gap === "above" ? "take profit" : "stop"}: sold at that open` : REASON[t.reason]} after {t.bars} K line{t.bars === 1 ? "" : "s"}</span>
            <span>Return <b className={t.net >= 0 ? "sg-up" : "sg-down"}>{ret(t.net)}</b> · {usd(t.pnl)} per share</span>
            {t.reason === "open" && levels(t)}
          </span>
        ))}
        {merged.length > shown.length && <span className="sg-muted">+{merged.length - shown.length} more trades on this K line</span>}
      </div>
    );
  };
  return { markers, tip };
}
