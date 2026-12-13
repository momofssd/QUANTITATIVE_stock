/**
 * The entry conditions on the K line that is still forming: which hold at the price right now and, for each, the price
 * (or VIX) where it starts or stops holding - "how close is it to an entry". The same formulas as the backtest
 * (custom.ts condsAt), as if the K line closed at that price: the history before it comes from /api/strategy/data, the
 * K line itself from the chart (moved by the live ticks).
 */
import { ADAPTIVE_DEFAULTS, adaptiveMacd, atr, lowerBand, macdOf, MACD_SETS, percentileOf, rsi, type StrategyInput } from "./indicators";
import { bookTrades, COND_KEYS, condsAt, convAt, convBuys, convState, maOf, prepare, signalsOf, strongerGate, strongerNeed, type CondKey, type Prepared, type StrategyOptions } from "./custom";

/** The K lines on the chart (oldest first; the last one is the current one). */
export interface ChartBars { time: number[]; open: number[]; high: number[]; low: number[]; close: number[] }

export interface CondWatch {
  key: CondKey;
  /** holds if the K line closed at its price now */
  met: boolean;
  /** stronger reading (after a buy): it also reads a step stronger than at the last buy - a buy on it; null = no such
   *  gate now. level / move / near are then about this stronger reading. */
  strong: boolean | null;
  /** stronger reading: what it needs, in words ("RSI 22.0 or less") */
  needs: string | null;
  /** "all conditions" within the last N K lines: it held on an earlier one of them */
  recent: boolean;
  /** not met, but within one average K line's range (ATR 14) of it; VIX: at least 60% of the rise is there */
  near: boolean;
  /** where it changes: not met - the price (VIX) it needs; met - the price (VIX) up to / from which it stays met;
   *  null = no such level */
  level: number | null;
  /** the move from now to that level (0.02 = +2%) */
  move: number | null;
  /** the value now, in words */
  now: string;
}

export interface Watch {
  /** false: the chart's last K line has closed (the conditions as they were at its close) */
  forming: boolean;
  price: number;
  conds: CondWatch[];
  /** the conditions that make an entry if it closed now ([] = no entry) */
  fired: CondKey[];
  /** stronger reading: the date of the last buy (the backtest of the loaded history) and the K lines in a row with no
   *  checked condition met since (STRONGER_QUIET reset it); null = no gate */
  gate: { last: string; quiet: number } | null;
}

/** Stronger reading at the K line after the loaded history (forming) or at its last one: the last buy, the quiet K
 *  lines before it, and the depth (custom.ts depthAt) each condition needs. */
interface Gate { last: string; quiet: number; need: Record<CondKey, number> }
type Bar = { open: number; high: number; low: number; close: number };

/** What comes before the current K line. */
interface History {
  close: number[]; vix: (number | null)[];
  /** ATR 14 of the K line before (atr) and what the current one's ATR is from its true range */
  atr: number; atrOf: (tr: number) => number;
  macd: Map<string, { hist: number; line: number; mean: number; sd: number; thr: number; state: number; ok: boolean }>;
}

/** One load of history (the completed K lines of /api/strategy/data), with what it needs worked out once. */
export class EntryWatch {
  readonly prep: Prepared;
  /** the last completed K line it has */
  readonly lastTime: number;
  private hist: { key: string; h: History } | null = null;
  private memo: { key: string; w: Watch } | null = null;
  private gates = new Map<string, Gate | null>();

  constructor(private readonly d: StrategyInput) {
    this.prep = prepare(d);
    this.lastTime = d.time[d.time.length - 1];
  }

  /** The state of the chart's last K line. null: that K line is older than this history (not the current one).
   *  vix: the VIX right now and its time, e.g. "10:42 ET" (for a K line still forming). */
  at(c: ChartBars, o: StrategyOptions, vix: { value: number; at: string } | null): Watch | null {
    const n = c.time.length - 1, t = c.time[n];
    if (n < 0 || t < this.lastTime || !Number.isFinite(c.close[n])) return null;
    const forming = t > this.lastTime;
    const q = this.d.time.length - 1;
    const bar: Bar = forming ? { open: c.open[n], high: Math.max(c.high[n], c.close[n]), low: Math.min(c.low[n], c.close[n]), close: c.close[n] }
      : { open: this.d.open[q], high: this.d.high[q], low: this.d.low[q], close: this.d.close[q] };
    const vixNow = forming ? vix?.value ?? null : this.d.vix?.[q] ?? null, vixAt = forming && vix ? ` at ${vix.at}` : "";
    const key = JSON.stringify([t, c.time.length, bar, vixNow, vixAt, o]);
    if (this.memo?.key === key) return this.memo.w;
    const w = this.judge(this.history(c, t), bar, vixNow, vixAt, o, forming, this.gate(o, forming));
    this.memo = { key, w };
    return w;
  }

  /** The K lines before time t: the loaded ones, then any completed since from the chart. */
  private history(c: ChartBars, t: number): History {
    let first = c.time.length - 1;
    while (first > 0 && c.time[first - 1] > this.lastTime) first--;
    const extra = t > this.lastTime ? c.time.length - 1 - first : 0;
    const key = `${t}|${extra}`;
    if (this.hist?.key === key) return this.hist.h;
    const d = this.d;
    const m = d.time.findIndex((x) => x >= t), n = m < 0 ? d.time.length : m;
    const close = d.close.slice(0, n), high = d.high.slice(0, n), low = d.low.slice(0, n), vix = Array.from({ length: n }, (_, i) => d.vix?.[i] ?? null);
    for (let i = first; i < first + extra; i++) { close.push(c.close[i]); high.push(c.high[i]); low.push(c.low[i]); vix.push(null); }
    const a = atr(high, low, close), prev = a[a.length - 1] ?? NaN;
    // as indicators.ts atr: Wilder's average of the true range (14)
    const h: History = { close, vix, atr: prev, atrOf: (tr) => (prev * 13 + tr) / 14, macd: new Map() };
    this.hist = { key, h };
    return h;
  }

  /** Stronger reading: the loaded history's backtest (as the Back Test runs it, from the history's first K line) up to
   *  the K line before the one judged - the last buy, and the K lines since with no checked condition met. */
  private gate(o: StrategyOptions, forming: boolean): Gate | null {
    if (o.stronger == null) return null;
    const key = JSON.stringify([forming, o]);
    if (this.gates.has(key)) return this.gates.get(key)!;
    const p = this.prep, q = p.chart.time.length - 1, sg = signalsOf(p, o), g0 = strongerGate(p, o, sg);
    const to = forming ? q : q - 1, row = to + 1;
    const b = bookTrades(p.chart, o, sg.fires, 0, to, undefined, g0);
    // a signal on the last K line loaded, bought at the current K line's open, is the last buy too
    const last = b.pending ? q : b.trades.length ? b.trades[b.trades.length - 1].signal : null;
    let active = to;
    while (active >= 0 && !g0.active(active)) active--;
    const quiet = row - active - 1, need = strongerNeed(o, last, quiet, g0.depth);
    const g = need && last !== null ? { last: p.chart.date[last], quiet, need } : null;
    this.gates.set(key, g);
    return g;
  }

  private macd(h: History, o: StrategyOptions) {
    const key = `${o.macdSet}-${o.macdPct}`;
    const hit = h.macd.get(key);
    if (hit) return hit;
    const p = { ...ADAPTIVE_DEFAULTS, percentile: o.macdPct }, L = p.lookback, t = h.close.length;
    const [fast, slow, sig] = MACD_SETS[o.macdSet];
    const m = macdOf(h.close, fast, slow, sig), ad = adaptiveMacd(m, p);
    // the next K line's standardisation and threshold come from the L K lines before it (as in adaptiveMacd)
    const last = m.hist.slice(-L), ok = t >= L && last.every(Number.isFinite);
    const mean = last.reduce((s, v) => s + v, 0) / L, sd = Math.sqrt(last.reduce((s, v) => s + (v - mean) ** 2, 0) / L);
    const bear: number[] = [];
    for (let i = Math.max(0, t - L); i < t; i++) if (Number.isFinite(ad.z[i]) && m.hist[i] < 0) bear.push(-ad.z[i]);
    const thr = bear.length >= p.minSamples ? percentileOf(bear.sort((x, y) => x - y), p.percentile) : NaN;
    const r = { hist: m.hist[t - 1], line: m.line[t - 1], mean, sd, thr, state: ad.state[t - 1] ?? 0, ok: ok && sd > 0 };
    h.macd.set(key, r);
    return r;
  }

  private judge(h: History, bar: Bar, vix: number | null, vixAt: string, o: StrategyOptions, forming: boolean, gate: Gate | null): Watch {
    const px = bar.close, chosen = COND_KEYS.filter((k) => o.conds[k]);
    // stronger reading: after a buy, until it resets
    const gated = (_x: number) => !!gate;
    const recentAt = (k: CondKey) => {
      if (o.combine !== "all") return false;
      const rows = this.prep.chart.time, n = forming ? rows.length : rows.length - 1;       // the rows before the current one
      for (let j = Math.max(0, n - Math.max(1, o.window) + 1); j < n; j++) if (condsAt(this.prep, o, j)[k]) return true;
      return false;
    };
    const prevClose = h.close[h.close.length - 1];
    /** the K line's ATR if it closed at x (its high / low stretched to x) */
    const atrAt = (x: number) => h.atrOf(Math.max(Math.max(bar.high, x) - Math.min(bar.low, x), Math.abs(Math.max(bar.high, x) - prevClose), Math.abs(Math.min(bar.low, x) - prevClose)));
    /** a condition that a lower price brings about: met now?, and the price where that changes. depth: how far past
     *  its level it reads at x (custom.ts depthAt) - with a stronger reading needed, the level is where it reads that */
    const onPrice = (key: CondKey, met: (x: number) => boolean, depth: (x: number) => number, now: string, needs: (d: number) => string): CondWatch => {
      const want = gate?.need[key];
      // ("all conditions": the reading alone - its being met on this K line is up to the window, as in the backtest)
      const buys = want === undefined ? met : (x: number) => (!gated(x) ? met(x) : (o.combine === "all" || met(x)) && depth(x) >= want);
      const is = buys(px), on = want !== undefined && gated(px);
      let yes = is ? px : px * 0.5, no = is ? px * 1.5 : px, level: number | null = null;
      if (buys(yes) && !buys(no)) {
        for (let k = 0; k < 50; k++) { const mid = (yes + no) / 2; if (buys(mid)) yes = mid; else no = mid; }
        level = yes;
      }
      const move = level === null ? null : level / px - 1;
      return { key, met: met(px), strong: on ? is : null, needs: on ? needs(want!) : null,
        recent: recentAt(key), near: !is && move !== null && -move * px <= h.atr, level, move, now };
    };
    const conds = chosen.map((key): CondWatch => {
      if (key === "bb") {
        const last = h.close.slice(-19);
        const band = (x: number) => lowerBand([...last, x], 20, o.bbK)[19];
        const at = (x: number) => (o.bbPrice === "low" ? Math.min(bar.low, x) : x);
        return onPrice(key, (x) => at(x) < band(x), (x) => (band(x) - at(x)) / atrAt(x), `band now ${band(px).toFixed(2)}, moving with the price`,
          (d) => `${o.bbPrice === "low" ? "the low" : "the close"} ${d.toFixed(2)} ATR or more below the band`);
      }
      if (key === "rsi") {
        const at = (x: number) => rsi([...h.close, x])[h.close.length];
        return onPrice(key, (x) => at(x) <= o.rsiLevel, (x) => o.rsiLevel - at(x), `RSI ${at(px).toFixed(1)}, needs ${o.rsiLevel} or less`,
          (d) => `RSI ${(o.rsiLevel - d).toFixed(1)} or less`);
      }
      if (key === "macd") {
        const b = this.macd(h, o), t = h.close.length, [fast, slow, sig] = MACD_SETS[o.macdSet];
        const at = (x: number) => { const m = macdOf([...h.close, x], fast, slow, sig); return { hist: m.hist[t], line: m.line[t] }; };
        const z = (at(px).hist - b.mean) / b.sd;
        const now = !b.ok || !Number.isFinite(b.thr) ? "not enough history" : b.state < 0 && at(px).hist < 0
          ? "already fired on this drop; it can fire again after the MACD line crosses back above its signal"
          : `gap z ${z.toFixed(2)}, needs ${(-b.thr).toFixed(2)} or less`;
        return onPrice(key, (x) => {
          const m = at(x);
          return b.ok && b.state >= 0 && m.hist < 0 && -(m.hist - b.mean) / b.sd >= b.thr && m.hist < b.hist && m.line < b.line;
        }, (x) => -(at(x).hist - b.mean) / b.sd - b.thr, now, (d) => `gap z ${(-b.thr - d).toFixed(2)} or less`);
      }
      if (key === "conv") {
        const t = h.close.length, p = this.prep, r = t - p.start, ty = o.convMa.toUpperCase();
        // the K line before, as the backtest has it: were the lines already lined up?
        const before = r >= 1 && convState(p, o).aligned[r - 1] === 1;
        // this K line closing at x: the lines, lined up and rising?, and its RSI
        const at = (x: number) => { const c = [...h.close, x]; return convAt(o.convMas.map((k) => maOf(c, k, o.convMa)), t); };
        const low = (x: number) => rsi([...h.close, x])[t];
        const met = (x: number) => convBuys(o, at(x), before, low(x));
        const q = at(px), rsiTxt = o.convRsi >= 100 ? "" : ` · RSI ${low(px).toFixed(1)}, needs ${o.convRsi} or less`;
        const now = `${ty} ${o.convMas.join(" / ")}: ${before ? "already lined up bullishly (no new cross on this K line)" : q.aligned ? "crossing into bullish alignment" : "not lined up bullishly"}${o.convRise ? ` · ${q.rising ? "all rising" : "not all rising (needed)"}` : ""}${rsiTxt}`;
        return onPrice(key, met, (x) => (o.convRsi >= 100 ? 70 : o.convRsi) - low(x), now, (d) => `RSI ${((o.convRsi >= 100 ? 70 : o.convRsi) - d).toFixed(1)} or less`);
      }
      const prev = h.vix.slice(-o.vixDays);
      const ok = vix !== null && Number.isFinite(vix) && prev.length === o.vixDays && prev.every((v) => v !== null && Number.isFinite(v));
      const want = gated(px) ? gate!.need.vix : undefined, needs = want === undefined ? null : `a rise of +${(o.vixRise + want).toFixed(1)}% or more`;
      if (!ok) return { key, met: false, strong: want === undefined ? null : false, needs, recent: recentAt(key), near: false, level: null, move: null, now: "no VIX data" };
      // stronger reading: the rise needed is the level's plus the depth needed
      const rise = o.vixRise + (want ?? 0);
      const avg = (prev as number[]).reduce((s, v) => s + v, 0) / o.vixDays, chg = (vix / avg - 1) * 100, level = avg * (1 + rise / 100);
      return { key, met: chg >= o.vixRise, strong: want === undefined ? null : chg >= rise, needs, recent: recentAt(key), near: chg < rise && chg >= 0.6 * rise, level, move: level / vix - 1,
        now: `VIX ${vix.toFixed(2)}${vixAt} is ${chg >= 0 ? "+" : "−"}${Math.abs(chg).toFixed(1)}% vs ${o.vixDays === 1 ? "the previous K line" : `its ${o.vixDays}-K-line average`}, needs +${o.vixRise}%` };
    });
    const met = conds.filter((x) => x.met).map((x) => x.key);
    let fired = o.combine === "any" ? met : met.length && conds.every((x) => x.met || x.recent) ? chosen : [];
    // stronger reading: a buy needs one of the conditions it fires on to read stronger than at the last buy
    if (gate) fired = o.combine === "any" ? fired.filter((k) => conds.find((x) => x.key === k)!.strong) : conds.some((x) => x.strong) ? fired : [];
    return { forming, price: px, conds, fired, gate: gate && { last: gate.last, quiet: gate.quiet } };
  }
}
