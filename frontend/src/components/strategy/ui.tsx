/** Building blocks of the strategy backtest panel: segmented buttons, toolbar controls, number tiles, the growth
 * chart and the statistics table. */
import { useState, type MouseEvent, type ReactNode } from "react";
import { leftText, type PickedYear, type YearPick } from "../../strategy/optimize";
import { WIN_WITHIN, type BtStats } from "../../strategy/simulate";

export const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined ? "—" : `${(v * 100).toFixed(d)}%`);
export const sp = (v: number | null | undefined, d = 2) => (v === null || v === undefined ? "—" : `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`);
export const cls = (v: number | null | undefined) => (v === null || v === undefined ? "" : v > 0 ? "up" : v < 0 ? "down" : "");

/** money: "+$12.34" / "-$3.10" (signed) or "$12.34" */
export const usd = (v: number | null | undefined, signed = true) => (v === null || v === undefined || !Number.isFinite(v) ? "—"
  : `${signed ? (v >= 0 ? "+" : "−") : v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

const ROLE: Record<PickedYear["role"], string> = { worst: "worst year", best: "best year", average: "near the average" };
/** The years an optimization was judged on (Max profit, Avg return): each one's annual yield and why it was picked. */
export function PickedYears({ pick }: { pick: YearPick }) {
  return (
    <div className="op-years">
      {pick.years.map((y) => (
        <span key={y.year} className="op-year">
          <b>{y.year}</b>
          <span className={y.ret < 0 ? "down" : "up"}>{sp(y.ret, 1)}</span>
          <small>{ROLE[y.role]}</small>
        </span>
      ))}
      <small className="op-years-t">Average annual yield {sp(pick.avg, 1)} over {pick.of} full years ({pick.first}–{pick.last}); {leftText(pick.end)} left out</small>
    </div>
  );
}

export interface EquityCurve { time: number[]; strategy: number[]; hold: number[] }

export function Seg<T extends string | number | boolean | null>({ value, options, onChange, label, className }: {
  value: T; options: [T, string, string?][]; onChange: (v: T) => void; label: string;
  /** "seg-grid seg-grid-end" / "seg-grid seg-grid-start": two rows of buttons, the last / first one taking both rows */
  className?: string;
}) {
  return (
    <div className={`seg seg-sm${className ? ` ${className}` : ""}`} role="group" aria-label={label}>
      {options.map(([v, l, title]) => (
        <button key={String(v)} className={v === value ? "on" : ""} title={title} onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  );
}

/** Short dollar label for an axis: "$883", "−$3.5k", "$35k", "$1.2M". */
const usdShort = (v: number) => {
  const a = Math.abs(v), sign = v < 0 ? "−" : "";
  const short = (x: number, unit: string) => `${Number(x.toFixed(x >= 10 ? 0 : 1))}${unit}`;
  return `${sign}$${a >= 1e6 ? short(a / 1e6, "M") : a >= 1e3 ? short(a / 1e3, "k") : a.toFixed(0)}`;
};

/** A round step near `span / n` (1, 2, 2.5 or 5 x a power of ten). */
const niceStep = (span: number, n: number) => {
  const raw = span / n || 1, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
};

/** money = false: growth of 1 (values are multiples); true: dollars made (values are $, 0 = start). */
export function Equity({ e, label = "Strategy", holdLabel = "Buy & hold, same K lines", money = false }: {
  e: EquityCurve; label?: string; holdLabel?: string; money?: boolean;
}) {
  const fmt = (v: number, d: number) => (money ? usd(v) : sp(v - 1, d));
  const zero = money ? 0 : 1;
  const [hover, setHover] = useState<number | null>(null);
  if (e.time.length < 2) return null;
  const all = [...e.strategy, ...e.hold];
  const lo = Math.min(...all), hi = Math.max(...all);
  // round tick values inside the data range, labelled short so they fit left of the plot
  const step = niceStep(hi - lo, 4);
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(v);
  const axis = (v: number) => (money ? usdShort(v) : sp(v - 1, step < 0.01 ? 1 : 0));
  const W = 760, H = 220, R = 12, T = 12, B = 28;
  const L = Math.max(40, 12 + 6.5 * Math.max(...ticks.map((v) => axis(v).length)));   // ~6.5 px a character at 10.5 px
  const pw = W - L - R, ph = H - T - B;
  const x = (i: number) => L + (i / (e.time.length - 1)) * pw;
  const y = (v: number) => T + ph - ((v - lo) / (hi - lo || 1)) * ph;
  const path = (v: number[]) => v.map((z, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(z).toFixed(1)}`).join("");
  const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  const onMove = (ev: MouseEvent<SVGSVGElement>) => {
    const b = ev.currentTarget.getBoundingClientRect();
    const mx = ((ev.clientX - b.left) / b.width) * W;
    setHover(Math.max(0, Math.min(e.time.length - 1, Math.round(((mx - L) / pw) * (e.time.length - 1)))));
  };
  return (
    <figure className="bt-equity">
      <figcaption className="ml-legend">
        <span><i className="ml-sw strat" /> {label}</span>
        <span><i className="ml-sw hold" /> {holdLabel}</span>
        {hover !== null && <span className="bt-eq-h">{date(e.time[hover])}: strategy {fmt(e.strategy[hover], 1)} · hold {fmt(e.hold[hover], 1)}</span>}
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img"
        aria-label={money ? "Money made by the strategy vs buy and hold" : "Growth of 1 with the strategy vs buy and hold"}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#e6e8eb" />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" className="sg-ax">{axis(v)}</text>
          </g>
        ))}
        <line x1={L} x2={W - R} y1={y(zero)} y2={y(zero)} stroke="#9a9a9a" strokeDasharray="4 3" />
        <path d={path(e.hold)} fill="none" stroke="#9aa5b1" strokeWidth={1.5} />
        <path d={path(e.strategy)} fill="none" stroke="#368727" strokeWidth={2} />
        <text x={L} y={H - 8} className="sg-ax">{date(e.time[0])}</text>
        <text x={W - R} y={H - 8} textAnchor="end" className="sg-ax">{date(e.time[e.time.length - 1])}</text>
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={T + ph} stroke="#1a1a1a" strokeWidth={1} opacity={0.4} />}
      </svg>
    </figure>
  );
}

export function StatsTable({ cols, size }: { cols: [string, BtStats][]; size: string }) {
  const row = (label: string, f: (s: BtStats) => ReactNode, title?: string) => (
    <tr title={title}><td className="l">{label}</td>{cols.map(([n, s]) => <td key={n}>{f(s)}</td>)}</tr>
  );
  return (
    <div className="table-scroll">
      <table className="grid sg-small bt-stats-t">
        <thead><tr><th className="l">Closed trades</th>{cols.map(([n]) => <th key={n}>{n}</th>)}</tr></thead>
        <tbody>
          {row("K lines", (s) => <small>{s.start} → {s.end}</small>)}
          {row("Trades", (s) => s.trades)}
          {cols.some(([, s]) => s.sales) ? <>
            {row("Win rate, per sale (sale profit > 0)", (s) => pct(s.win_rate, 0), "sell everything: the lots sold together count as one result")}
            {row("Sales / buys won", (s) => (s.sales ? `${s.sales.n} sales · ${pct(s.lot_win_rate, 0)} of buys` : "—"))}
          </> : row("Win rate", (s) => `${pct(s.win_rate, 0)} · ${s.judged.won} won / ${s.judged.lost} lost${s.judged.pending ? ` / ${s.judged.pending} not counted yet` : ""}`,
            `won: sold at a profit; lost: sold at a loss; a lot still held is judged at the close of its ${WIN_WITHIN}th K line: won if above its buy price, lost if not (not counted before that)`)}
          {row("Exits: target / stop / time", (s) => `${s.targets} / ${s.stops} / ${s.times}`)}
          {row("Average return per trade", (s) => <b className={cls(s.avg)}>{sp(s.avg)}</b>)}
          {row("95% interval of the average", (s) => (s.ci ? `${sp(s.ci[0])} to ${sp(s.ci[1])}` : "—"), "bootstrap over separate episodes (overlapping trades resampled together)")}
          {row("Median / best / worst", (s) => `${sp(s.median)} / ${sp(s.best, 1)} / ${sp(s.worst, 1)}`)}
          {row("Average win / loss", (s) => `${sp(s.avg_win)} / ${sp(s.avg_loss)}`)}
          {row("Profit factor", (s) => (s.profit_factor === null ? "—" : s.profit_factor.toFixed(2)))}
          {row("Average return (ATR)", (s) => `${s.avg_r >= 0 ? "+" : "−"}${Math.abs(s.avg_r).toFixed(2)}`)}
          {row("Average K lines held", (s) => s.avg_bars.toFixed(1))}
          {row("Separate episodes (overlapping trades grouped)", (s) => s.clusters)}
          {row("Random entry: average per K line", (s) => (s.base ? sp(s.base.avg) : "—"), cols.some(([, s]) => s.sales)
            ? "entering at every eligible K line with the same exits, all sold together at the first level hit (your sell rule)"
            : "entering at every eligible K line with the same exits (overlapping)")}
          {row("Edge over random entry", (s) => (s.base ? <b className={cls(s.avg - s.base.avg)}>{sp(s.avg - s.base.avg)}</b> : "—"))}
          {row("Random entry: target reached", (s) => (s.base ? pct(s.base.hit, 0) : "—"))}
          {row("Buy & hold, same K lines", (s) => <span className={cls(s.hold)}>{sp(s.hold, 1)}</span>)}
          {row(`Profit, ${size} at every buy (sum)`, (s) => <b className={cls(s.pnl)}>{usd(s.pnl)}</b>)}
          {row("Average profit per trade", (s) => usd(s.pnl_avg))}
          {row("Best / worst trade", (s) => `${usd(s.pnl_best)} / ${usd(s.pnl_worst)}`)}
          {row(`Buy & hold ${size}, same K lines`, (s) => <span className={cls(s.pnl_hold)}>{usd(s.pnl_hold)}</span>)}
        </tbody>
      </table>
    </div>
  );
}

export function Tile({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: string }) {
  return (
    <div className={`bt-tile ${tone ?? ""}`}>
      <span className="bt-tile-l">{label}</span>
      <b className="bt-tile-v">{value}</b>
      {sub && <span className="bt-tile-s">{sub}</span>}
    </div>
  );
}

/** A labelled control of the settings bar; wide = a whole row in the narrow side panel (the others pair up);
 *  className places it in a page's own layout (the Benchmark's grid). */
export function Ctl({ label, children, wide, className }: { label: string; children: ReactNode; wide?: boolean; className?: string }) {
  return <div className={["bt-ctl", wide && "bt-wide", className].filter(Boolean).join(" ")}><span title={label}>{label}</span>{children}</div>;
}
