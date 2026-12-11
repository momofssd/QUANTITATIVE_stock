/**
 * The entry conditions on the K line that is still forming: which hold at the price right now and, for each, the price
 * (or VIX) where it starts or stops holding - "how close is it to an entry". The same formulas as the backtest
 * (custom.ts condsAt), as if the K line closed at that price: the history before it comes from /api/strategy/data, the
 * K line itself from the chart (moved by the live ticks).
 */
import { ADAPTIVE_DEFAULTS, adaptiveMacd, atr, lowerBand, macdOf, MACD_SETS, percentileOf, rsi, type StrategyInput } from "./indicators";
import { COND_KEYS, condsAt, prepare, type CondKey, type Prepared, type StrategyOptions } from "./custom";

/** The K lines on the chart (oldest first; the last one is the current one). */
export interface ChartBars { time: number[]; low: number[]; close: number[] }

export interface CondWatch {
  key: CondKey;
  /** holds if the K line closed at its price now */
  met: boolean;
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
}

/** What comes before the current K line. */
interface History {
  close: number[]; vix: (number | null)[]; atr: number;
  macd: Map<string, { hist: number; line: number; mean: number; sd: number; thr: number; state: number; ok: boolean }>;
}

/** One load of history (the completed K lines of /api/strategy/data), with what it needs worked out once. */
export class EntryWatch {
  readonly prep: Prepared;
  /** the last completed K line it has */
  readonly lastTime: number;
  private hist: { key: string; h: History } | null = null;
  private memo: { key: string; w: Watch } | null = null;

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
    const bar = forming ? { low: Math.min(c.low[n], c.close[n]), close: c.close[n] } : { low: this.d.low[q], close: this.d.close[q] };
    const vixNow = forming ? vix?.value ?? null : this.d.vix?.[q] ?? null, vixAt = forming && vix ? ` at ${vix.at}` : "";
    const key = JSON.stringify([t, c.time.length, bar, vixNow, vixAt, o]);
    if (this.memo?.key === key) return this.memo.w;
    const w = this.judge(this.history(c, t), bar, vixNow, vixAt, o, forming);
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
    const close = d.close.slice(0, n), vix = Array.from({ length: n }, (_, i) => d.vix?.[i] ?? null);
    for (let i = first; i < first + extra; i++) { close.push(c.close[i]); vix.push(null); }
    const a = atr(d.high.slice(0, n), d.low.slice(0, n), d.close.slice(0, n));
    const h: History = { close, vix, atr: a[a.length - 1] ?? NaN, macd: new Map() };
    this.hist = { key, h };
    return h;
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

  private judge(h: History, bar: { low: number; close: number }, vix: number | null, vixAt: string, o: StrategyOptions, forming: boolean): Watch {
    const px = bar.close, chosen = COND_KEYS.filter((k) => o.conds[k]);
    const recentAt = (k: CondKey) => {
      if (o.combine !== "all") return false;
      const rows = this.prep.chart.time, n = forming ? rows.length : rows.length - 1;       // the rows before the current one
      for (let j = Math.max(0, n - Math.max(1, o.window) + 1); j < n; j++) if (condsAt(this.prep, o, j)[k]) return true;
      return false;
    };
    /** a condition that a lower price brings about: met now?, and the price where that changes */
    const onPrice = (key: CondKey, met: (x: number) => boolean, now: string): CondWatch => {
      const is = met(px);
      let yes = is ? px : px * 0.5, no = is ? px * 1.5 : px, level: number | null = null;
      if (met(yes) && !met(no)) {
        for (let k = 0; k < 50; k++) { const mid = (yes + no) / 2; if (met(mid)) yes = mid; else no = mid; }
        level = yes;
      }
      const move = level === null ? null : level / px - 1;
      return { key, met: is, recent: recentAt(key), near: !is && move !== null && -move * px <= h.atr, level, move, now };
    };
    const conds = chosen.map((key): CondWatch => {
      if (key === "bb") {
        const last = h.close.slice(-19);
        const band = (x: number) => lowerBand([...last, x], 20, o.bbK)[19];
        return onPrice(key, (x) => (o.bbPrice === "low" ? Math.min(bar.low, x) : x) < band(x), `band now ${band(px).toFixed(2)}, moving with the price`);
      }
      if (key === "rsi") {
        const at = (x: number) => rsi([...h.close, x])[h.close.length];
        return onPrice(key, (x) => at(x) <= o.rsiLevel, `RSI ${at(px).toFixed(1)}, needs ${o.rsiLevel} or less`);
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
        }, now);
      }
      const prev = h.vix.slice(-o.vixDays);
      const ok = vix !== null && Number.isFinite(vix) && prev.length === o.vixDays && prev.every((v) => v !== null && Number.isFinite(v));
      if (!ok) return { key, met: false, recent: recentAt(key), near: false, level: null, move: null, now: "no VIX data" };
      const avg = (prev as number[]).reduce((s, v) => s + v, 0) / o.vixDays, chg = (vix / avg - 1) * 100, level = avg * (1 + o.vixRise / 100);
      return { key, met: chg >= o.vixRise, recent: recentAt(key), near: chg < o.vixRise && chg >= 0.6 * o.vixRise, level, move: level / vix - 1,
        now: `VIX ${vix.toFixed(2)}${vixAt} is ${chg >= 0 ? "+" : "−"}${Math.abs(chg).toFixed(1)}% vs ${o.vixDays === 1 ? "the previous K line" : `its ${o.vixDays}-K-line average`}, needs +${o.vixRise}%` };
    });
    const met = conds.filter((x) => x.met).map((x) => x.key);
    const fired = o.combine === "any" ? met : met.length && conds.every((x) => x.met || x.recent) ? chosen : [];
    return { forming, price: px, conds, fired };
  }
}
