/**
 * Assets over time, under the Benchmark's tables: each ticker's total assets (its own max budget + the profit of the
 * lots sold so far + the lots held at that close) at every K line of the picked range, and all the tickers together.
 * Two panels on one time axis - the total is about N times a ticker, so one y scale would flatten the tickers:
 *   top     all tickers together: the strategy (solid) and buy & hold of every whole budget (dashed gray)
 *   bottom  each ticker: the strategy solid, its buy & hold dashed in the same color (colors by the ticker's place in
 *           the list, 9th on in gray)
 * Buy & hold puts each ticker's whole max budget in at the close before the range, as the tables' B&H %.
 * x is K lines (no gaps for weekends / nights, as the charts); hover or arrow keys move a crosshair over both panels.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { BenchRange, BenchStats } from "../../strategy/benchmark";
import { Seg } from "../strategy/ui";

/** categorical slots in fixed order (validated: adjacent CVD and normal-vision separation, light surface) */
const HUES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const OTHER = "#a3a3a3", TOTAL = "#1a1a1a", BH = "#8c8c8c";
const colorOf = (i: number) => HUES[i] ?? OTHER;

const M = { l: 58, r: 150, t: 10, b: 24 };
const TOP_H = 190, BOT_H = 250;
const MAX_POINTS = 700;

const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
const signedUsd = (v: number) => (Math.round(v) === 0 ? "$0" : `${v > 0 ? "+" : "−"}$${Math.round(Math.abs(v)).toLocaleString("en-US")}`);
const tickUsd = (v: number) => {
  const a = Math.abs(v), sign = v < 0 && Math.round(a) > 0 ? "−" : "";
  return `${sign}$${a >= 10000 ? `${(a / 1000).toFixed(a % 1000 === 0 ? 0 : 1)}k` : Math.round(a).toLocaleString("en-US")}`;
};

/** ticks for a log scale over [10^a, 10^b]: 1-2-5 steps, thinned to 1-3 or powers of ten when the span is wide */
function logTicks(a: number, b: number): number[] {
  for (const ms of [[1, 1.5, 2, 3, 5, 7], [1, 2, 5], [1, 3], [1]]) {
    const out: number[] = [];
    for (let e = Math.floor(a); e <= Math.ceil(b); e++) for (const m of ms) {
      const v = m * 10 ** e, l = Math.log10(v);
      if (l >= a && l <= b) out.push(v);
    }
    if (out.length <= 7) return out;
  }
  return [];
}

/** about 5 round ticks over [lo, hi] */
function niceTicks(lo: number, hi: number): number[] {
  if (!(hi > lo)) { hi = lo + 1; lo -= 1; }
  const raw = (hi - lo) / 5, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

const NY = "America/New_York";
const FMT = new Map<string, Intl.DateTimeFormat>();
/** a date part in New York time, with one formatter per options (cached: making one is slow) */
const part = (t: number, o: Intl.DateTimeFormatOptions) => {
  const key = JSON.stringify(o);
  let f = FMT.get(key);
  if (!f) FMT.set(key, (f = new Intl.DateTimeFormat("en-US", { ...o, timeZone: NY })));
  return f.format(t * 1000);
};

/** x labels at calendar boundaries: the first K line of each year (spans over ~3 years) or month, every 1st / 2nd /
 *  3rd / 6th of them so they fit; a month shows its year on January and on the first label ("Jan 2026", "Mar"). */
function calendarTicks(time: number[], room: number): { k: number; label: string }[] {
  const n = time.length, years = (time[n - 1] - time[0]) / (365.25 * 86400) > 3;
  const keyOf = (t: number) => (years ? part(t, { year: "numeric" }) : part(t, { year: "numeric", month: "2-digit" }));
  const marks: number[] = [];
  for (let k = 1; k < n; k++) if (keyOf(time[k]) !== keyOf(time[k - 1])) marks.push(k);
  const steps = years ? [1, 2, 5] : [1, 2, 3, 6, 12];
  const step = steps.find((x) => marks.length / x <= room) ?? Math.ceil(marks.length / room);
  // keep the boundaries on a round step (every 2nd year from an even one, every 3rd month from Jan / Apr / ...)
  const unit = (k: number) => (years ? Number(part(time[k], { year: "numeric" })) : Number(part(time[k], { month: "numeric" })) - 1);
  const kept = marks.filter((k) => unit(k) % step === 0);
  return kept.map((k, i) => ({
    k,
    label: years ? part(time[k], { year: "numeric" })
      : unit(k) === 0 || i === 0 ? part(time[k], { month: "short", year: "numeric" }) : part(time[k], { month: "short" }),
  }));
}

const fullDate = (t: number, intraday: boolean) => part(t, intraday
  ? { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }
  : { weekday: "short", month: "short", day: "numeric", year: "numeric" });

/** a ticker on the shared timeline: v = the strategy's assets, h = buy & hold of the whole budget (null before its
 *  own first K line) */
interface Line { sym: string; color: string; v: (number | null)[]; h: (number | null)[] }

/** The tickers' paths on one timeline (every K line any of them has), thinned to at most MAX_POINTS; a ticker is null
 *  before its own first K line (its history starts later) and carries its last value over a K line it lacks. The totals
 *  count a ticker's budget before its first K line (the money waits in cash). */
function align(series: { sym: string; color: string; budget: number; t: number[]; v: number[]; h: number[] }[]) {
  const all = [...new Set(series.flatMap((s) => s.t))].sort((a, b) => a - b);
  const step = Math.max(1, Math.ceil(all.length / MAX_POINTS));
  const keep = all.filter((_, i) => i % step === 0 || i === all.length - 1);
  const lines: Line[] = series.map((s) => {
    const v: (number | null)[] = [], h: (number | null)[] = [];
    let j = 0, cv: number | null = null, ch: number | null = null;
    for (const t of keep) {
      while (j < s.t.length && s.t[j] <= t) { cv = s.v[j]; ch = s.h[j]; j++; }
      v.push(cv); h.push(ch);
    }
    return { sym: s.sym, color: s.color, v, h };
  });
  const sum = (f: (l: Line) => (number | null)[]) => keep.map((_, k) => series.reduce((a, s, i) => a + (f(lines[i])[k] ?? s.budget), 0));
  return { time: keep, lines, total: sum((l) => l.v), totalH: sum((l) => l.h), budget: series.reduce((a, s) => a + s.budget, 0) };
}

const lastOf = (v: (number | null)[]) => { for (let k = v.length - 1; k >= 0; k--) if (v[k] !== null) return v[k]; return null; };

/** a line key: solid for the strategy, dashed for buy & hold */
const Key = ({ color, dashed }: { color: string; dashed?: boolean }) => (
  <i className="ac-key" style={dashed ? { borderTop: `2px dashed ${color}` } : { borderTop: `2px solid ${color}` }} />
);

export function AssetChart({ ranges, tickers, statsOf, intraday }: {
  ranges: BenchRange[]; tickers: string[]; statsOf: (sym: string, r: BenchRange) => BenchStats | null; intraday: boolean;
}) {
  const [range, setRange] = useState<BenchRange>(ranges.includes("1Y") ? "1Y" : ranges[0]);
  // log: equal % moves the same height (buy & hold can run far above the strategy over years)
  const [log, setLog] = useState(false);
  const [hover, setHover] = useState<{ k: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(320, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { if (!ranges.includes(range)) setRange(ranges.includes("1Y") ? "1Y" : ranges[0]); }, [ranges, range]);

  // the stats shown (same objects until new results come in): aligned again only when one of them changes
  const now = tickers.map((sym) => statsOf(sym, range));
  const last = useRef<(BenchStats | null)[]>([]);
  if (now.length !== last.current.length || now.some((s, i) => s !== last.current[i])) last.current = now;
  const src = last.current;
  const data = useMemo(() => {
    const series = tickers.flatMap((sym, i) => {
      const s = src[i];
      return s?.path?.t.length && s.path.h ? [{ sym, color: colorOf(i), budget: s.assets - s.profit, t: s.path.t, v: s.path.v, h: s.path.h }] : [];
    });
    return series.length ? align(series) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  // everything that does not move with the pointer - scales, axes, lines, end labels - built once per data / width
  const geo = useMemo(() => {
    if (!data) return null;
    const { time, lines, total, totalH, budget } = data, n = time.length;
    const plotW = width - M.l - M.r;
    const x = (k: number) => M.l + (n > 1 ? (k / (n - 1)) * plotW : plotW / 2);
    const xTicks = calendarTicks(time, Math.max(2, Math.floor(plotW / 85)));
    const scale = (vals: (number | null)[], ref: number, h: number) => {
      let lo = ref, hi = ref;
      for (const v of vals) if (v !== null) { if (v < lo) lo = v; if (v > hi) hi = v; }
      const span = h - M.t - M.b;
      if (log) {
        const L = (v: number) => Math.log10(Math.max(v, 1e-6));
        const pad = (L(hi) - L(lo) || 0.02) * 0.06, a = L(lo) - pad, b = L(hi) + pad;
        return { ticks: logTicks(a, b), y: (v: number) => M.t + (1 - (L(v) - a) / (b - a)) * span };
      }
      const pad = (hi - lo || Math.abs(ref) * 0.02 || 1) * 0.06;
      const floor = lo >= 0 ? 0 : -Infinity;        // assets do not go below $0: no axis under it
      const ticks = niceTicks(Math.max(floor, lo - pad), hi + pad).filter((t) => t >= floor);
      const a = Math.max(floor, Math.min(ticks[0] ?? lo, lo - pad)), b = Math.max(ticks[ticks.length - 1] ?? hi, hi + pad);
      return { ticks, y: (v: number) => M.t + (1 - (v - a) / (b - a)) * span };
    };
    const path = (v: (number | null)[], y: (v: number) => number) => {
      const out: string[] = [];
      let pen = false;
      v.forEach((val, k) => {
        if (val === null) { pen = false; return; }
        out.push(`${pen ? "L" : "M"}${x(k).toFixed(1)},${y(val).toFixed(1)}`); pen = true;
      });
      return out.join("");
    };
    const perBudget = budget / lines.length;
    const top = scale([...total, ...totalH], budget, TOP_H);
    const bot = scale(lines.flatMap((l) => [...l.v, ...l.h]), perBudget, BOT_H);

    // end labels, pushed apart: top always both; bottom: strategy and buy & hold for up to 3 tickers, the strategy
    // alone for 4, none past that (the legend and the tooltip name them)
    type End = { key: string; color: string; dashed: boolean; name: string; v: number; y: number };
    const spread = (ends: End[], h: number) => {
      ends.sort((a, b) => a.y - b.y);
      for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
      // past the panel's bottom: push the stack back up
      const max = h - 8;
      for (let i = ends.length - 1; i >= 0; i--) ends[i].y = Math.min(ends[i].y, i === ends.length - 1 ? max : ends[i + 1].y - 13);
      return ends;
    };
    const topEnds = spread([
      { key: "s", color: TOTAL, dashed: false, name: "strategy", v: total[n - 1], y: top.y(total[n - 1]) },
      { key: "h", color: BH, dashed: true, name: "B&H", v: totalH[n - 1], y: top.y(totalH[n - 1]) },
    ], TOP_H);
    const botEnds = spread(lines.length > 4 ? [] : lines.flatMap((l) => {
      const v = lastOf(l.v), h = lastOf(l.h);
      const out: End[] = [];
      if (v !== null) out.push({ key: `${l.sym}-s`, color: l.color, dashed: false, name: l.sym, v, y: bot.y(v) });
      if (h !== null && lines.length <= 3) out.push({ key: `${l.sym}-h`, color: l.color, dashed: true, name: `${l.sym} B&H`, v: h, y: bot.y(h) });
      return out;
    }), BOT_H);
    const endLabels = (ends: End[]) => ends.map((e) => (
      <g key={e.key}>
        <line x1={width - M.r + 4} x2={width - M.r + 16} y1={e.y} y2={e.y} stroke={e.color} strokeWidth={2} strokeDasharray={e.dashed ? "4 3" : undefined} />
        <text x={width - M.r + 20} y={e.y + 4} className="ac-end">{e.name} <tspan className="ac-end-v">{usd(e.v)}</tspan></text>
      </g>
    ));

    const frame = (h: number, sc: { ticks: number[]; y: (v: number) => number }, ref: number, refLabel: string) => (
      <>
        {sc.ticks.map((t) => (
          <g key={t}>
            <line x1={M.l} x2={width - M.r} y1={sc.y(t)} y2={sc.y(t)} className="ac-grid" />
            <text x={M.l - 8} y={sc.y(t) + 4} className="ac-tick" textAnchor="end">{tickUsd(t)}</text>
          </g>
        ))}
        {xTicks.map(({ k, label }) => (
          <g key={k}>
            <line x1={x(k)} x2={x(k)} y1={h - M.b} y2={h - M.b + 4} className="ac-grid" />
            <text x={x(k)} y={h - 6} className="ac-tick" textAnchor="middle">{label}</text>
          </g>
        ))}
        <line x1={M.l} x2={width - M.r} y1={sc.y(ref)} y2={sc.y(ref)} className="ac-ref" />
        <text x={M.l + 4} y={sc.y(ref) - 4} className="ac-tick">{refLabel}</text>
      </>
    );
    const topLayer = (
      <g>
        {frame(TOP_H, top, budget, `budget ${usd(budget)}`)}
        <path d={path(totalH, top.y)} className="ac-line" stroke={BH} strokeWidth={2} strokeDasharray="6 4" />
        <path d={path(total, top.y)} className="ac-line" stroke={TOTAL} strokeWidth={2.5} />
        {endLabels(topEnds)}
      </g>
    );
    const botLayer = (
      <g>
        {frame(BOT_H, bot, perBudget, `budget ${usd(perBudget)}`)}
        {lines.map((l) => <path key={`${l.sym}-h`} d={path(l.h, bot.y)} className="ac-line" stroke={l.color} strokeWidth={1.5} strokeDasharray="5 4" opacity={0.85} />)}
        {lines.map((l) => <path key={l.sym} d={path(l.v, bot.y)} className="ac-line" stroke={l.color} strokeWidth={l.color === OTHER ? 1.5 : 2} />)}
        {endLabels(botEnds)}
      </g>
    );
    return { time, lines, total, totalH, budget, n, perBudget, plotW, x, top, bot, topLayer, botLayer };
  }, [data, width, log]);

  // the pointer: at most one update a frame, and none while it stays on the same K line
  const frameReq = useRef(0), pending = useRef<{ k: number; y: number } | null>(null);
  useEffect(() => () => cancelAnimationFrame(frameReq.current), []);
  const move = (next: { k: number; y: number } | null) => {
    pending.current = next;
    if (frameReq.current) return;
    frameReq.current = requestAnimationFrame(() => {
      frameReq.current = 0;
      const p = pending.current;
      setHover((h) => (p === null ? null : h && h.k === p.k && Math.abs(h.y - p.y) < 6 ? h : p));
    });
  };

  const head = (
    <div className="ac-bar">
      <Seg label="Asset chart range" value={range} onChange={setRange} options={ranges.map((r) => [r, r])} />
      <Seg label="Asset chart scale" value={log} onChange={setLog}
        options={[[false, "Linear", "dollars evenly spaced"], [true, "Log", "equal % changes the same height: reads both lines when buy & hold runs far above"]]} />
      <span className="ac-legend"><span><Key color={TOTAL} />strategy</span><span><Key color={BH} dashed />buy &amp; hold the whole budget</span></span>
      {data && data.lines.length < tickers.length && <small className="op-sub">{data.lines.length} of {tickers.length} tickers loaded</small>}
    </div>
  );
  if (!geo) return <div className="ac" ref={box}>{head}<p className="op-sub">No results yet.</p></div>;

  const { time, lines, total, totalH, budget, n, perBudget, plotW, x, top, bot } = geo;
  const pick = (clientX: number, clientY: number, svg: SVGSVGElement) => {
    const r = svg.getBoundingClientRect(), px = ((clientX - r.left) / r.width) * width;
    const k = Math.round(((px - M.l) / plotW) * (n - 1));
    move({ k: Math.max(0, Math.min(n - 1, k)), y: clientY - (box.current?.getBoundingClientRect().top ?? 0) });
  };
  const keys = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const step = e.shiftKey ? Math.max(1, Math.round(n / 20)) : 1;
    setHover((h) => {
      const k = h?.k ?? n - 1;
      const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : e.key === "ArrowLeft" ? k - step : k + step;
      return { k: Math.max(0, Math.min(n - 1, next)), y: h?.y ?? 40 };
    });
  };

  const at = hover && hover.k < n ? hover.k : null;
  const panel = (h: number, layer: JSX.Element, marks: React.ReactNode, label: string) => (
    <svg className="ac-svg" width={width} height={h} viewBox={`0 0 ${width} ${h}`} role="img" aria-label={label} tabIndex={0}
      onPointerMove={(e) => pick(e.clientX, e.clientY, e.currentTarget)} onPointerLeave={() => move(null)}
      onKeyDown={keys} onBlur={() => move(null)}>
      {layer}
      {at !== null && <line x1={x(at)} x2={x(at)} y1={M.t} y2={h - M.b} className="ac-cross" />}
      {marks}
    </svg>
  );
  const rows = at === null ? [] : lines.map((l) => ({ l, v: l.v[at], h: l.h[at] }))
    .filter((r): r is { l: Line; v: number; h: number } => r.v !== null && r.h !== null).sort((a, b) => b.v - a.v);
  const TIP_W = 270;
  const tipLeft = at === null ? 0 : x(at) + 14 + TIP_W > width ? x(at) - 14 - TIP_W : x(at) + 14;
  const tipRow = (key: string, color: string, name: string, v: number, h: number, base: number, cls?: string) => (
    <div key={key} className={`ac-tip-r${cls ? ` ${cls}` : ""}`}>
      <span className="ac-tip-n"><Key color={color} />{name}</span>
      <b>{usd(v)}</b><small>{signedUsd(v - base)}</small>
      <span className="ac-tip-bh">{usd(h)}</span>
    </div>
  );

  return (
    <div className="ac" ref={box}>
      {head}
      <div className="ac-title">All tickers together <small className="op-sub">{lines.length} × {usd(perBudget)} = {usd(budget)} to start</small></div>
      {panel(TOP_H, geo.topLayer,
        at !== null && <>
          <circle cx={x(at)} cy={top.y(totalH[at])} r={3.5} fill="var(--surface)" stroke={BH} strokeWidth={2} />
          <circle cx={x(at)} cy={top.y(total[at])} r={4.5} fill={TOTAL} className="ac-dot" />
        </>,
        `All tickers' total assets over ${range}: strategy ${usd(total[0])} to ${usd(total[n - 1])}, buy & hold to ${usd(totalH[n - 1])}`)}

      <div className="ac-title">Each ticker <small className="op-sub">solid = strategy · dashed = buy &amp; hold</small>
        {lines.length > 1 && (
          <span className="ac-legend">
            {lines.map((l) => <span key={l.sym}><Key color={l.color} />{l.sym}</span>)}
          </span>
        )}
      </div>
      {panel(BOT_H, geo.botLayer,
        at !== null && lines.map((l) => (
          <g key={l.sym}>
            {l.h[at] !== null && <circle cx={x(at)} cy={bot.y(l.h[at]!)} r={3} fill="var(--surface)" stroke={l.color} strokeWidth={1.5} />}
            {l.v[at] !== null && <circle cx={x(at)} cy={bot.y(l.v[at]!)} r={4} fill={l.color} className="ac-dot" />}
          </g>
        )),
        `Each ticker's total assets over ${range}, with buy & hold`)}

      {at !== null && (
        <div className="ac-tip" style={{ width: TIP_W, left: tipLeft, top: Math.max(30, Math.min(hover!.y - 20, TOP_H + BOT_H - 60)) }}>
          <div className="ac-tip-h">{fullDate(time[at], intraday)}</div>
          <div className="ac-tip-r ac-tip-cols"><span /><span>strategy</span><span /><span className="ac-tip-bh">B&amp;H</span></div>
          {tipRow("all", TOTAL, "All", total[at], totalH[at], budget, "ac-tip-total")}
          {rows.map((r) => tipRow(r.l.sym, r.l.color, r.l.sym, r.v, r.h, perBudget))}
        </div>
      )}
    </div>
  );
}
