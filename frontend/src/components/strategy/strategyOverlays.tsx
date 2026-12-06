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
 * The held lots' details are in the backtest's "Holding now" table.
 */
import type { ChartMarker } from "../../chart/ChartEngine";
import { price } from "../../lib/format";
import type { Prepared, StrategyResult, StrategyTrade } from "../../strategy/custom";

const COLORS = { buy: "#368727", win: "#368727", loss: "#c8102e", open: "#b7791f" };
const ret = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)}%`;

export interface Overlays { markers: ChartMarker[] }

type Role = "buy" | "sell" | "open";

export function buildStrategyOverlays(p: Prepared, res: StrategyResult): Overlays {
  const c = p.chart, last = c.time.length - 1;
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
  return { markers };
}
