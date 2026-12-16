/**
 * The entry conditions on the K line that is still forming: which hold at the price right now and, for each, the price
 * (or VIX) where it starts or stops holding - "how close is it to an entry". The same formulas as the backtest
 * (custom.ts condsAt), as if the K line closed at that price: the history before it comes from /api/strategy/data, the
 * K line itself from the chart (moved by the live ticks).
 */
import { ADAPTIVE_DEFAULTS, adaptiveMacd, atr, ema, lowerBand, macdOf, MACD_SETS, percentileOf, rsi, sma, type StrategyInput } from "./indicators";
import { bookTrades, COND_KEYS, condsAt, depthAt, optsIn, phaseOf, CONV_COMP_RECENT, CONV_SETS, convBuys, convComp, convCompThr, convRead, convScore, convState, convText, prepare, ruleWindow, rulesFire, rulesOf, signalsOf, strongerBy, strongerGate, strongerNeed, strongerScale, type BelowSma, type CondKey, type Phase, type Prepared, type StrategyOptions } from "./custom";

/** The K lines on the chart (oldest first; the last one is the current one). */
export interface ChartBars { time: number[]; open: number[]; high: number[]; low: number[]; close: number[]; volume?: number[] }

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
  /** Actual moving averages including the current price. */
  sma60: number | null;
  sma200: number | null;
  /** settings by phase: the phase if it closed at that price, whose levels the conditions use (null: none set) */
  phase: Phase | null;
  conds: CondWatch[];
  /** the conditions that make an entry if it closed now ([] = no entry) */
  fired: CondKey[];
  /** stronger reading: the date of the last buy (the backtest of the loaded history) and the K lines in a row with no
   *  checked condition met since (STRONGER_QUIET reset it); scale: the step size it needs at this price; by: the
   *  average that set it, the price being below it. null = no gate */
  gate: { last: string; quiet: number; scale: number; by: 60 | 200 | null } | null;
}

/** Stronger reading at the K line after the loaded history (forming) or at its last one: the last buy, the quiet K
 *  lines before it, and the depth (custom.ts depthAt) each condition needs for a close below
 *  its SMA 60 / SMA 200 or not (null: every signal buys). */
type Need = Record<CondKey, number>;
interface Gate { last: string; quiet: number; need: (b: BelowSma) => Need | null }
type Bar = { open: number; high: number; low: number; close: number; volume: number };

/** What comes before the current K line. */
interface History {
  close: number[]; vix: (number | null)[]; volume: number[];
  /** ATR 14 of the K line before (atr; atrs: of every K line) and what the current one's ATR is from its true range */
  atr: number; atrs: number[]; atrOf: (tr: number) => number;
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
    const bar: Bar = forming ? { open: c.open[n], high: Math.max(c.high[n], c.close[n]), low: Math.min(c.low[n], c.close[n]), close: c.close[n], volume: c.volume?.[n] ?? NaN }
      : { open: this.d.open[q], high: this.d.high[q], low: this.d.low[q], close: this.d.close[q], volume: this.d.volume?.[q] ?? NaN };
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
    const volume = Array.from({ length: n }, (_, i) => d.volume?.[i] ?? NaN);
    for (let i = first; i < first + extra; i++) { close.push(c.close[i]); high.push(c.high[i]); low.push(c.low[i]); vix.push(null); volume.push(c.volume?.[i] ?? NaN); }
    const a = atr(high, low, close), prev = a[a.length - 1] ?? NaN;
    // as indicators.ts atr: Wilder's average of the true range (14)
    const h: History = { close, vix, volume, atr: prev, atrs: a, atrOf: (tr) => (prev * 13 + tr) / 14, macd: new Map() };
    this.hist = { key, h };
    return h;
  }

  /** Stronger reading: the loaded history's backtest (as the Back Test runs it, from the history's first K line) up to
   *  the K line before the one judged - the last buy, and the K lines since with no checked condition met. */
  private gate(o: StrategyOptions, forming: boolean): Gate | null {
    if (o.stronger == null && !o.strongerBelow && !o.strongerBelow60) return null;
    const key = JSON.stringify([forming, o]);
    if (this.gates.has(key)) return this.gates.get(key)!;
    const p = this.prep, q = p.chart.time.length - 1, sg = signalsOf(p, o), g0 = strongerGate(p, o, sg);
    const to = forming ? q : q - 1, row = to + 1;
    const b = bookTrades(p.chart, o, sg.fires, 0, to, undefined, g0);
    // a signal on the last K line loaded, bought at the current K line's open, is the last buy too
    const last = b.pending ? q : b.trades.length ? b.trades[b.trades.length - 1].signal : null;
    let active = to;
    while (active >= 0 && !g0.active(active)) active--;
    const quiet = row - active - 1, needs = new Map<string, Need | null>();
    // (settings by phase: the last buy is read against the levels of the phase the K line judged closes in)
    const need = (b: BelowSma) => {
      const x = strongerScale(o, b), ox = optsIn(o, phaseOf(b)), id = `${x}|${o.phases ? phaseOf(b) : ""}`;
      if (!needs.has(id)) needs.set(id, strongerNeed(x, last, quiet, (k, i) => depthAt(p, ox, k, i)));
      return needs.get(id)!;
    };
    const g = last !== null && need({ s60: true, s200: true }) ? { last: p.chart.date[last], quiet, need } : null;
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
    const rules = rulesOf(o), px = bar.close;
    const chosen = COND_KEYS.filter((k) => (rules ? rules.some((r) => r.cards.includes(k)) : o.conds[k]));
    // "all" / combination rules: a card's reading alone counts (whether it buys is up to the window or rules, as in the backtest)
    const each = o.combine === "all" || !!rules;
    // the price where this K line's close meets its SMA n: x < (the n - 1 closes before + x) / n is x < their average
    // (fewer of them: never below)
    const crossOf = (n: number) => (h.close.length >= n - 1 ? h.close.slice(1 - n).reduce((s, v) => s + v, 0) / (n - 1) : null);
    const cross = { 60: crossOf(60), 200: crossOf(200) };
    // The crossover price averages the preceding n - 1 closes. Include this K line for display.
    const average = (n: 60 | 200) => {
      const prev = cross[n];
      return prev === null ? null : prev + (px - prev) / n;
    };
    const below = (x: number): BelowSma => ({ s60: cross[60] !== null && x < cross[60], s200: cross[200] !== null && x < cross[200] });
    /** the settings if it closed at x: with settings by phase, that phase's */
    const O = (x: number) => (o.phases ? optsIn(o, phaseOf(below(x))) : o);
    // stronger reading: after a buy, until it resets - what is needed closing at x (more below the SMA 60, the SMA 200)
    const needAt = (x: number): Need | null => gate?.need(below(x)) ?? null;
    const gated = (x: number) => !!needAt(x);
    /** card k held on one of the w - 1 K lines before the current one */
    const earlier = (k: CondKey, w: number) => {
      const rows = this.prep.chart.time, n = forming ? rows.length : rows.length - 1;       // the rows before the current one
      for (let j = Math.max(0, n - w + 1); j < n; j++) if (condsAt(this.prep, o, j)[k]) return true;
      return false;
    };
    const recentAt = (k: CondKey) => (rules ? earlier(k, ruleWindow(rules, k)) : o.combine === "all" && earlier(k, Math.max(1, o.window)));
    const prevClose = h.close[h.close.length - 1];
    /** the K line's ATR if it closed at x (its high / low stretched to x) */
    const atrAt = (x: number) => h.atrOf(Math.max(Math.max(bar.high, x) - Math.min(bar.low, x), Math.abs(Math.max(bar.high, x) - prevClose), Math.abs(Math.min(bar.low, x) - prevClose)));
    /** a condition that a lower price brings about: met now?, and the price where that changes. depth: how far past
     *  its level it reads at x (custom.ts depthAt) - with a stronger reading needed, the level is where it reads that */
    const onPrice = (key: CondKey, met: (x: number) => boolean, depth: (x: number) => number, now: string, needs: (d: number) => string): CondWatch => {
      const want = needAt(px)?.[key];
      // ("all conditions": the reading alone - its being met on this K line is up to the window, as in the backtest)
      const buys = (x: number) => { const n = needAt(x); return !n ? met(x) : (each || met(x)) && depth(x) >= n[key]; };
      const is = buys(px), on = want !== undefined;
      let yes = is ? px : px * 0.5, no = is ? px * 1.5 : px, level: number | null = null;
      // what is needed (and, by phase, the levels) changes at each average: look for the nearest change first
      if (gate || o.phases) {
        const at = Object.values(cross).filter((v): v is number => v !== null && (is ? v * (1 - 1e-9) > px : v * (1 + 1e-9) < px)).sort((a, b) => (is ? a - b : b - a));
        for (const v of at) {
          const over = v * (1 + 1e-9), under = v * (1 - 1e-9);
          if (!is) {
            if (buys(over)) { yes = over; break; }                                  // falls into a buy before it goes below
            if (buys(under)) { no = over; yes = under; break; }                     // a buy as soon as it is below
            no = under;
          } else {
            if (!buys(under)) { no = under; break; }                                // stops being one before it is back above
            if (!buys(over)) { yes = under; no = over; break; }                     // ... as soon as it is back above
            yes = over;
          }
        }
      }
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
        const band = (x: number) => lowerBand([...last, x], 20, O(x).bbK)[19];
        const at = (x: number) => (O(x).bbPrice === "low" ? Math.min(bar.low, x) : x);
        return onPrice(key, (x) => at(x) < band(x), (x) => (band(x) - at(x)) / atrAt(x), `band now ${band(px).toFixed(2)}, moving with the price`,
          (d) => `${O(px).bbPrice === "low" ? "the low" : "the close"} ${d.toFixed(2)} ATR or more below the band`);
      }
      if (key === "rsi") {
        const at = (x: number) => rsi([...h.close, x])[h.close.length];
        return onPrice(key, (x) => at(x) <= O(x).rsiLevel, (x) => O(x).rsiLevel - at(x), `RSI ${at(px).toFixed(1)}, needs ${O(px).rsiLevel} or less`,
          (d) => `RSI ${(O(px).rsiLevel - d).toFixed(1)} or less`);
      }
      if (key === "macd") {
        const t = h.close.length, B = (x: number) => this.macd(h, O(x)), b = B(px);
        const at = (x: number) => { const [fast, slow, sig] = MACD_SETS[O(x).macdSet], m = macdOf([...h.close, x], fast, slow, sig); return { hist: m.hist[t], line: m.line[t] }; };
        const z = (at(px).hist - b.mean) / b.sd;
        const now = !b.ok || !Number.isFinite(b.thr) ? "not enough history" : b.state < 0 && at(px).hist < 0
          ? "already fired on this drop; it can fire again after the MACD line crosses back above its signal"
          : `gap z ${z.toFixed(2)}, needs ${(-b.thr).toFixed(2)} or less`;
        return onPrice(key, (x) => {
          const m = at(x), b = B(x);
          return b.ok && b.state >= 0 && m.hist < 0 && -(m.hist - b.mean) / b.sd >= b.thr && m.hist < b.hist && m.line < b.line;
        }, (x) => { const b = B(x); return -(at(x).hist - b.mean) / b.sd - b.thr; }, now, (d) => `gap z ${(-b.thr - d).toFixed(2)} or less`);
      }
      if (key === "conv") {
        const t = h.close.length, p = this.prep, r = t - p.start;
        // what comes before this K line, per settings (one, or a phase's)
        const prior = new Map<StrategyOptions, { armed: boolean; thr: number; before: boolean }>();
        const priorOf = (o: StrategyOptions) => {
          const had = prior.get(o);
          if (had) return had;
          const [f, m, sl] = CONV_SETS[o.convSet], st = convState(p, o);
          // the K line before, as the backtest has it: no buy since the last compression ended?
          const armed = r < 1 || (st.armed[r - 1] ?? 1) === 1;
          // the compression's lowest-20% threshold and the K lines before: the history alone (as convState's)
          const base = { F: ema(h.close, f), M: ema(h.close, m), S: ema(h.close, sl), A: h.atrs };
          const comp = (j: number) => convComp(base, j);
          const thr = convCompThr(comp, t);
          let before = false;
          for (let j = t - CONV_COMP_RECENT + 1; j < t; j++) if (comp(j) <= convCompThr(comp, j)) before = true;
          const got = { armed, thr, before };
          prior.set(o, got);
          return got;
        };
        // this K line closing at x
        const read = (x: number) => {
          const { thr, before } = priorOf(O(x)), [f, m, sl] = CONV_SETS[O(x).convSet];
          const c = [...h.close, x];
          return convRead({ F: ema(c, f), M: ema(c, m), S: ema(c, sl), A: [...h.atrs, atrAt(x)], close: c, rsi: rsi(c), hist: macdOf(c, 5, 13, 4).hist,
            vol: [...h.volume, bar.volume], sma50: sma(c, 50), sma200: sma(c, 200) }, t, thr, before);
        };
        const met = (x: number) => convBuys(O(x), read(x), priorOf(O(x)).armed);
        return onPrice(key, met, (x) => convScore(O(x), read(x)) - O(x).convMin, convText(O(px), read(px), priorOf(O(px)).armed, false), (d) => `score ${O(px).convMin + d} or more`);
      }
      const { vixDays, vixRise } = O(px), prev = h.vix.slice(-vixDays);
      const ok = vix !== null && Number.isFinite(vix) && prev.length === vixDays && prev.every((v) => v !== null && Number.isFinite(v));
      const want = gated(px) ? needAt(px)!.vix : undefined, needs = want === undefined ? null : `a rise of +${(vixRise + want).toFixed(1)}% or more`;
      if (!ok) return { key, met: false, strong: want === undefined ? null : false, needs, recent: recentAt(key), near: false, level: null, move: null, now: "no VIX data" };
      // stronger reading: the rise needed is the level's plus the depth needed
      const rise = vixRise + (want ?? 0);
      const avg = (prev as number[]).reduce((s, v) => s + v, 0) / vixDays, chg = (vix / avg - 1) * 100, level = avg * (1 + rise / 100);
      return { key, met: chg >= vixRise, strong: want === undefined ? null : chg >= rise, needs, recent: recentAt(key), near: chg < rise && chg >= 0.6 * rise, level, move: level / vix - 1,
        now: `VIX ${vix.toFixed(2)}${vixAt} is ${chg >= 0 ? "+" : "−"}${Math.abs(chg).toFixed(1)}% vs ${vixDays === 1 ? "the previous K line" : `its ${vixDays}-K-line average`}, needs +${vixRise}%` };
    });
    const met = conds.filter((x) => x.met).map((x) => x.key);
    const cw = (k: CondKey) => conds.find((x) => x.key === k)!;
    let fired = rules ? rulesFire(rules, (k) => cw(k).met, (k, w) => cw(k).met || earlier(k, w))
      : o.combine === "any" ? met : met.length && conds.every((x) => x.met || x.recent) ? chosen : [];
    // stronger reading: a buy needs one of the conditions it fires on to read stronger than at the last buy
    if (gated(px)) fired = o.combine === "any" && !rules ? fired.filter((k) => cw(k).strong) : fired.some((k) => cw(k).strong) ? fired : [];
    const by = strongerBy(o, below(px));
    return { forming, price: px, sma60: average(60), sma200: average(200),
      phase: o.phases ? phaseOf(below(px)) : null, conds, fired, gate: gate && gated(px)
      ? { last: gate.last, quiet: gate.quiet, scale: strongerScale(o, below(px))!, by } : null };
  }
}
