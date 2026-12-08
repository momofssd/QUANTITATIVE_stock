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
import type { ChartMarker, MacdZ } from "../../chart/ChartEngine";
import { price } from "../../lib/format";
import { COND_LABEL, condsAt, condValue, macdRows, macdSetLabel, type Prepared, type StrategyResult, type StrategyTrade } from "../../strategy/custom";

const COLORS = { buy: "#368727", win: "#368727", loss: "#c8102e", open: "#b7791f" };
/** " · TP 123.45" (nothing when there is no take profit) */
const tpPart = (t: number | null) => (t === null ? "" : ` · TP ${price(t)}`);
const ret = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)}%`;

export interface Overlays {
  markers: ChartMarker[];
  /** the MACD condition's entries (large bearish gaps) on the MACD pane */
  macdMarkers: ChartMarker[];
  macdNote?: string;
  /** the standardised gap and its entry threshold, drawn on the MACD pane in place of the MACD lines */
  macdZ?: MacdZ;
}

const MACD_COLORS = { up: "#368727" };

/** The MACD condition's entries, for the MACD pane: an arrow under the line where a large bearish gap is confirmed
 *  (signal line above the MACD line by at least the percentile) - the buy. */
function macdMarks(p: Prepared, res: StrategyResult): Pick<Overlays, "macdMarkers" | "macdNote" | "macdZ"> {
  if (!res.chosen.includes("macd")) return { macdMarkers: [] };
  const o = res.options, m = macdRows(p, o), t = p.chart.time, out: ChartMarker[] = [];
  for (let i = 0; i < t.length; i++) {
    if (m.signal[i] < 0) out.push({ time: t[i], position: "belowBar", shape: "arrowUp", color: MACD_COLORS.up, text: "Gap" });
  }
  const ad = m.adaptive, d = (i: number) => p.start + i;
  return {
    macdMarkers: out,
    macdZ: { time: t, z: t.map((_, i) => ad.z[d(i)]), thr: t.map((_, i) => -ad.bearThr[d(i)]) },
    macdNote: `MACD (${macdSetLabel(o.macdSet).split("/").join(", ")}) lines (scaled to fit) · bars: gap z-score (right axis) · dotted: entry threshold (P${o.macdPct} of the last 252 K lines' bearish z-scores) · dark bars: beyond it · arrows: entries`,
  };
}

type Role = "buy" | "sell" | "open";

const EXIT_WORD: Record<string, string> = { target: "take profit", stop: "cut loss", time: "max hold", open: "still held" };

/** A buy arrow's tooltip: the K line, each chosen entry condition (✓ = it held / fired) with its value there, and
 *  how the buy ended. `fired`: the conditions that made the buy. */
function buyTip(p: Prepared, res: StrategyResult, i: number, fired: string[], trades: StrategyTrade[]): string[] {
  const o = res.options, c = p.chart;
  const lines = [`Buy · ${c.date[i]} · close ${price(c.close[i])}`];
  lines.push(o.combine === "all" ? `Entry: all checked conditions${o.window > 1 ? ` within ${o.window} K lines` : ""}` : "Entry: any checked condition");
  const now = condsAt(p, o, i);
  for (const k of res.chosen) {
    const earlier = !now[k] && fired.includes(k);       // "all" with a window: it held on an earlier K line of the window
    lines.push(`${now[k] || earlier ? "✓" : "✗"} ${COND_LABEL[k]}: ${condValue(p, o, k, i)}${earlier ? ` (held within the last ${o.window} K lines)` : ""}`);
  }
  for (const t of trades) {
    lines.push(t.reason === "open"
      ? `Held: ${ret(t.net)} so far${tpPart(t.target)}${t.stop !== null ? ` · SL ${price(t.stop)}` : ""}`
      : `Sold ${c.date[t.exit]} ${ret(t.net)} · ${EXIT_WORD[t.reason] ?? t.reason} · ${t.exit - t.entry} K lines`);
  }
  return lines;
}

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
      markers.push({ time: c.time[i], position: "belowBar", shape: "arrowUp", color: COLORS.buy, id: `buy-${i}`,
        text: now ? `Buy${tpPart(t.target)}${t.stop !== null ? ` · SL ${price(t.stop)}` : ""}` : "Buy",
        tip: buyTip(p, res, i, [...new Set(buys.flatMap((b) => b.fired))], buys) });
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
  if (res.pending) markers.push({ time: c.time[last], position: "belowBar", shape: "arrowUp", color: COLORS.buy, size: 2, id: "buy-next",
    tip: [...buyTip(p, res, last, [], []), "Buys at the next open"],
    text: `Buy next open${tpPart(res.pending.target)}${res.pending.stop !== null ? ` · SL ${price(res.pending.stop)}` : ""}` });
  return { markers, ...macdMarks(p, res) };
}
