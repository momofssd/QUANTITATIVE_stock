/**
 * The strategy's decisions on the K-line chart - marks on the candles only. The buys come from the entry
 * conditions alone: one on every K line where they fired (take profit / stop / max hold / buy at never move or
 * remove a buy; they only decide its sell):
 *   Buy                 green arrow under the K line where the entry rules fired (1 share); on the latest K line
 *                       with its take profit (TP) and cut loss (SL)
 *   Sell +1.2%          arrow over the K line where that share was sold, with its return (green = profit, red = loss);
 *   Sell ×3 avg +0.8%   several shares sold on the same K line; hover a sell: what triggered it (take profit, cut
 *                       loss or max hold), which lot it sold and why that one (sellTip)
 *   Holding ×2 +0.5%    shares still held at the latest K line
 *   Buy next open       the rules fired on the latest completed K line ("buy at" = next open)
 * The held lots' details are in the backtest's "Holding now" table.
 */
import type { ChartMarker, MacdZ, TipLine } from "../../chart/ChartEngine";
import { price, smaPosition } from "../../lib/format";
import { COND_LABEL, COND_SHORT, condsAt, condValue, entryWords, optsAt, PHASE_NAME, PHASES, rulesOf, ruleWindow, macdRows, macdSetLabel, qtyAt, sizeText, type Prepared, type Stake, type StrategyOptions, type StrategyResult, type StrategyTrade } from "../../strategy/custom";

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
  // settings by phase: each K line by its own phase's MACD; the note tells the latest K line's
  const t = p.chart.time, at = (i: number) => optsAt(res.options, p.chart, i), rows = (i: number) => macdRows(p, at(i));
  const o = at(t.length - 1), out: ChartMarker[] = [];
  for (let i = 0; i < t.length; i++) {
    if (rows(i).signal[i] < 0) out.push({ time: t[i], position: "belowBar", shape: "arrowUp", color: MACD_COLORS.up, text: "Gap" });
  }
  const d = (i: number) => p.start + i;
  return {
    macdMarkers: out,
    macdZ: { time: t, z: t.map((_, i) => rows(i).adaptive.z[d(i)]), thr: t.map((_, i) => -rows(i).adaptive.bearThr[d(i)]) },
    macdNote: `MACD (${macdSetLabel(o.macdSet).split("/").join(", ")}) lines (scaled to fit) · bars: gap z-score (right axis) · dotted: entry threshold (P${o.macdPct} of the last 252 K lines' bearish z-scores) · dark bars: beyond it · arrows: entries${res.options.phases ? " · bars and threshold by each K line's phase" : ""}`,
  };
}

type Role = "buy" | "sell" | "open";

const EXIT_WORD: Record<string, string> = { target: "take profit", stop: "cut loss", time: "max hold", open: "still held" };

const money = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sharesText = (q: number) => `${+q.toFixed(4)} share${q === 1 ? "" : "s"}`;
const ordinal = (n: number) => `${n}${n === 2 ? "nd" : n === 3 ? "rd" : "th"}`;

/** "1× $100 · RSI ranks 2nd of 4 by win rate (61% of 38 settled K lines)" */
function stakeText(o: StrategyOptions, st: Stake): string {
  const why = st.of === 1 ? "the only card"
    : st.rate === null ? `${COND_SHORT[st.card]}: fewer than 5 settled K lines yet, ranked last`
    : `${COND_SHORT[st.card]} ranks ${st.rank === 0 ? "best" : ordinal(st.rank + 1)} of ${st.of} by win rate (${Math.round(st.rate * 100)}% of ${st.judged} settled K lines)`;
  return `${st.frac}× ${sizeText(o)} · ${why}`;
}

/** What a buy spent: "Bought $75.00 · 0.1187 shares at 631.97" and, sized by win rate, why that much. */
function amountLines(o: StrategyOptions, t: StrategyTrade): TipLine[] {
  const out: TipLine[] = [{ text: `Bought ${money(t.qty * t.entry_price)} · ${sharesText(t.qty)} at ${price(t.entry_price)}`, strong: true }];
  if (t.stake) out.push(`Size by win rate: ${stakeText(o, t.stake)}`);
  return out;
}

/** The buy at the next open: its amount (shares at the latest close as an estimate) and, sized by win rate, why. */
function pendingAmount(o: StrategyOptions, pend: NonNullable<StrategyResult["pending"]>, close: number): TipLine[] {
  const st = pend.stake, frac = st?.frac ?? 1;
  const shares = st ? Math.max(1, Math.round(o.shares * frac)) : o.shares;
  const out: TipLine[] = [{ strong: true, text: o.sizeBy === "dollars"
    ? `Will buy ${money(o.dollars * frac)} · about ${sharesText(qtyAt(o, close) * frac)} at the latest close`
    : `Will buy ${sharesText(shares)} · about ${money(shares * close)} at the latest close` }];
  if (st) out.push(`Size by win rate: ${stakeText(o, st)}`);
  return out;
}

function positionLine(p: Prepared, i: number): string {
  const row = p.start + i;
  return smaPosition(p.chart.close[i], p.full.sma60[row], p.full.sma200[row]);
}

/** A buy arrow's tooltip: the K line, each entry condition that held / fired (✓) with its value there, the checked
 *  ones that did not on one line (✗, names only - keeps the tooltip short), what the buy spent (bold), and how the buy
 *  ended. `fired`: the conditions that made the buy. */
function buyTip(p: Prepared, res: StrategyResult, i: number, fired: string[], trades: StrategyTrade[]): TipLine[] {
  const o = res.options, c = p.chart;
  const lines: TipLine[] = [`Buy · ${c.date[i]} · close ${price(c.close[i])}`, positionLine(p, i)];
  const rules = rulesOf(o);
  lines.push(`Entry: ${entryWords(o)}`);
  if (o.phases) {
    const x = optsAt(o, c, i);
    lines.push(`Phase: ${PHASE_NAME[PHASES[c.phase[i]]]} · ${x.target === null ? "no take profit" : `take profit +${x.target} ATR`} · ${x.stop === null ? "no stop" : `stop ${x.stop} ATR`} · ${x.hold === null ? "no max hold" : `max hold ${x.hold} K`}`);
  }
  const now = condsAt(p, o, i), missed: string[] = [];
  for (const k of res.chosen) {
    const earlier = !now[k] && fired.includes(k);       // "all" with a window: it held on an earlier K line of the window
    if (now[k] || earlier) lines.push(`✓ ${COND_LABEL[k]}: ${condValue(p, o, k, i)}${earlier ? ` (held within the last ${rules ? ruleWindow(rules, k) : o.window} K lines)` : ""}`);
    else missed.push(COND_SHORT[k]);
  }
  if (missed.length) lines.push(`✗ Not met: ${missed.join(" · ")}`);
  for (const t of trades) lines.push(...amountLines(o, t));
  for (const t of trades) {
    lines.push(t.reason === "open"
      ? `Held: ${ret(t.net)} so far${tpPart(t.target)}${t.stop !== null ? ` · SL ${price(t.stop)}` : ""}`
      : `Sold ${c.date[t.exit]} ${ret(t.net)} · ${EXIT_WORD[t.reason] ?? t.reason} · ${t.exit - t.entry} K lines`);
  }
  return lines;
}

const signedMoney = (v: number) => `${v >= 0 ? "+" : "−"}${money(Math.abs(v))}`;
/** sales (or lots, selling everything) of one K line listed in the tooltip; the rest are summed up on one line */
const TIP_SALES = 3;

/** What triggered a sale, in a few words: "Take profit 171.13", "Cut loss 260.90 (opened 259.94)", "Max hold 120 K";
 *  and the lot whose level it was. With FIFO the sold lot carries that lot's levels; otherwise they are its own. */
function triggerOf(res: StrategyResult, t: StrategyTrade): { lot: StrategyTrade; text: string } {
  const o = res.options, lot = t.sell_signal === undefined || t.sell_signal === t.signal ? t
    : res.trades.find((x) => x.signal === t.sell_signal) ?? t;
  const from = o.sellOrder === "all" ? lot : t, level = t.reason === "target" ? from.target : t.reason === "stop" ? from.stop : null;
  if (level === null) return { lot, text: `Max hold ${from.hold} K` };
  const past = Math.abs(t.exit_price - level) > 1e-9 * level;      // opened beyond the level: sold at that open
  return { lot, text: `${t.reason === "target" ? "Take profit" : "Cut loss"} ${price(level)}${past ? ` (opened ${price(t.exit_price)})` : ""}` };
}

/** A sell arrow's tooltip, two short lines a sale: what triggered it with its result (bold), then the lot it sold -
 *  that lot, or the oldest one (FIFO) and whose level was hit. Selling everything: the trigger, then the lots. */
function sellTip(p: Prepared, res: StrategyResult, i: number, sells: StrategyTrade[]): TipLine[] {
  const o = res.options, d = p.chart.date, n = sells.length, all = o.sellOrder === "all";
  const fifo = o.sellOrder === "fifo" || o.sellOrder === "fifo_cost";
  const lot = (t: StrategyTrade) => `${d[t.entry]} at ${price(t.entry_price)}`;
  const result = (t: StrategyTrade) => `${ret(t.net)} (${signedMoney(t.pnl)})`;
  const sum = (l: StrategyTrade[]) => signedMoney(l.reduce((s, t) => s + t.pnl, 0));
  const lines: TipLine[] = [`Sell${n > 1 ? ` ×${n}` : ""} · ${d[i]}${n === 1 || all ? ` at ${price(sells[0].exit_price)}` : ""}${n > 1 ? ` · ${sum(sells)}` : ""}`];
  lines.push(positionLine(p, i));
  if (all && n > 1) {
    const tr = triggerOf(res, sells[0]);
    lines.push({ text: tr.text, strong: true }, `Sold everything · hit by lot ${d[tr.lot.entry]}`);
    for (const t of sells.slice(0, TIP_SALES)) lines.push(`· ${lot(t)} · ${result(t)}`);
  } else {
    for (const t of sells.slice(0, TIP_SALES)) {
      const tr = triggerOf(res, t);
      lines.push({ text: `${tr.text} · ${result(t)}`, strong: true });
      lines.push(fifo ? `FIFO: sold lot ${lot(t)} · hit by ${tr.lot === t ? "its own level" : `lot ${d[tr.lot.entry]}`}`
        : `Sold ${all ? "everything" : "that lot"}: ${lot(t)}`);
    }
  }
  if (n > TIP_SALES) lines.push(`+ ${n - TIP_SALES} more: ${sum(sells.slice(TIP_SALES))}`);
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
      markers.push({ time: c.time[i], position: "aboveBar", shape: "arrowDown", color: avg > 0 ? COLORS.win : COLORS.loss, id: `sell-${i}`, tip: sellTip(p, res, i, sells),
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
    tip: [...buyTip(p, res, last, [], []), ...pendingAmount(res.options, res.pending, c.close[last]), "Buys at the next open"],
    text: `Buy next open${tpPart(res.pending.target)}${res.pending.stop !== null ? ` · SL ${price(res.pending.stop)}` : ""}` });
  return { markers, ...macdMarks(p, res) };
}
