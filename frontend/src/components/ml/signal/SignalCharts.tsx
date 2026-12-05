/**
 * Small SVG charts of the Analysis panel: dependence (success rate per input bin, with interval, the
 * out-of-sample rate, base rate and the current value) and the ROC / precision-recall / calibration curves.
 * One blue series; out-of-sample = orange (validated pair); references in gray; hover shows the values.
 */
import { useState } from "react";
import type { ProfileBin } from "../../../ml/signal/discover";
import { SIGNAL_FEATURES } from "../../../ml/signal/features";

const BLUE = "#2a6ebb", ORANGE = "#f47230", INK = "#1a1a1a", GRID = "#e6e8eb", MUTED = "#6b7280";
const pct = (v: number | null, d = 0) => (v === null ? "—" : `${(v * 100).toFixed(d)}%`);

export function binLabel(f: number, b: { lo: number; hi: number }): string {
  const s = SIGNAL_FEATURES[f];
  if (s.binary) return b.hi <= 0.5 ? "no" : "yes";
  if (b.lo === -Infinity) return `≤ ${s.fmt(b.hi)}`;
  if (b.hi === Infinity) return `> ${s.fmt(b.lo)}`;
  return `${s.fmt(b.lo)} – ${s.fmt(b.hi)}`;
}

export function DependenceChart({ f, bins, base, current, shapUnits }: {
  f: number; bins: ProfileBin[]; base: number; current: number; shapUnits: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720, Hh = 250, L = 44, R = 12, T = 14, B = 58;
  const pw = W - L - R, ph = Hh - T - B;
  const top = Math.max(base, ...bins.map((b) => Math.max(b.dev.ci?.[1] ?? 0, b.test.rate ?? 0, b.dev.rate ?? 0)));
  const max = Math.min(1, Math.ceil((top + 0.02) * 10) / 10);
  const y = (v: number) => T + ph - (v / max) * ph;
  const bw = pw / bins.length;
  const cur = bins.findIndex((b) => Number.isFinite(current) && current > b.lo && current <= b.hi);
  const ticks = Array.from({ length: Math.round(max / 0.1) + 1 }, (_, i) => i * 0.1).filter((_, i, a) => a.length <= 6 || i % 2 === 0);
  const hb = hover === null ? null : bins[hover];
  return (
    <div className="sg-dep" onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${Hh}`} role="img" aria-label={`${SIGNAL_FEATURES[f].label}: success rate by value`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke={GRID} />
            <text x={L - 6} y={y(t) + 4} textAnchor="end" className="sg-ax">{pct(t)}</text>
          </g>
        ))}
        {bins.map((b, i) => {
          const x0 = L + i * bw, cx = x0 + bw / 2, w = Math.min(36, bw * 0.6);
          const r = b.dev.rate;
          return (
            <g key={i}>
              {i === cur && <rect x={x0 + 2} y={T} width={bw - 4} height={ph} className="sg-cur" />}
              {r !== null && b.dev.n > 0 && (
                <path d={`M${cx - w / 2},${y(0)} V${y(r) + 4} Q${cx - w / 2},${y(r)} ${cx - w / 2 + 4},${y(r)} H${cx + w / 2 - 4} Q${cx + w / 2},${y(r)} ${cx + w / 2},${y(r) + 4} V${y(0)} Z`}
                  fill={BLUE} opacity={b.dev.n < 30 ? 0.4 : 1} />
              )}
              {b.dev.ci && b.dev.n > 0 && (
                <g stroke={INK} strokeWidth={1.5}>
                  <line x1={cx} x2={cx} y1={y(b.dev.ci[0])} y2={y(b.dev.ci[1])} />
                  <line x1={cx - 5} x2={cx + 5} y1={y(b.dev.ci[0])} y2={y(b.dev.ci[0])} />
                  <line x1={cx - 5} x2={cx + 5} y1={y(b.dev.ci[1])} y2={y(b.dev.ci[1])} />
                </g>
              )}
              {b.test.rate !== null && b.test.n >= 5 && (
                <circle cx={cx + w / 2 + 6} cy={y(b.test.rate)} r={4.5} fill={ORANGE} stroke="#fff" strokeWidth={2} />
              )}
              <text x={cx} y={Hh - B + 16} textAnchor="middle" className="sg-ax">{binLabel(f, b)}</text>
              <text x={cx} y={Hh - B + 30} textAnchor="middle" className="sg-ax sg-n">n {b.dev.n}</text>
              {i === cur && <text x={cx} y={Hh - B + 46} textAnchor="middle" className="sg-now">▲ now</text>}
              <rect x={x0} y={T} width={bw} height={ph + 30} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
        <line x1={L} x2={W - R} y1={y(base)} y2={y(base)} stroke={INK} strokeDasharray="5 4" />
        <text x={W - R} y={y(base) - 5} textAnchor="end" className="sg-ax">base {pct(base)}</text>
        <line x1={L} x2={W - R} y1={y(0)} y2={y(0)} stroke="#bdbdbd" />
      </svg>
      {hb && hover !== null && (
        <div className={`sg-hover ${hover > bins.length / 2 ? "left" : ""}`} style={{ left: `${((L + (hover + 0.5) * bw) / W) * 100}%` }}>
          <b>{SIGNAL_FEATURES[f].label}: {binLabel(f, hb)}</b>
          <span>train + validation: {hb.dev.k} of {hb.dev.n} reached · <b>{pct(hb.dev.rate)}</b></span>
          <span>95% interval {hb.dev.ci ? `${pct(hb.dev.ci[0])} – ${pct(hb.dev.ci[1])}` : "—"} · base {pct(base)}</span>
          <span>test period: {hb.test.n ? `${hb.test.k} of ${hb.test.n} · ${pct(hb.test.rate)}` : "no K lines"}</span>
          {hb.shap !== null && <span>mean SHAP {hb.shap >= 0 ? "+" : "−"}{Math.abs(hb.shap).toFixed(3)} ({shapUnits})</span>}
          {hover === cur && <span className="sg-tip-sel">The latest K line is in this range</span>}
        </div>
      )}
    </div>
  );
}

export interface XYSeries { points: [number, number][]; label: string; dots?: boolean; sizes?: number[] }

/** A 0-1 x 0-1 chart with a gray reference line and one blue series; hover = nearest point. */
export function XYChart({ title, xLabel, yLabel, series, reference: refLine, fmt }: {
  title: string; xLabel: string; yLabel: string; series: XYSeries;
  reference: "diagonal" | { y: number; label: string }; fmt: (p: [number, number], i: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 280, Hh = 240, L = 38, R = 10, T = 10, B = 36, pw = W - L - R, ph = Hh - T - B;
  const sx = (v: number) => L + v * pw, sy = (v: number) => T + ph - v * ph;
  const pts = series.points;
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const mx = ((e.clientX - box.left) / box.width) * W, my = ((e.clientY - box.top) / box.height) * Hh;
    let best = -1, bd = Infinity;
    pts.forEach(([a, b], i) => { const d = (sx(a) - mx) ** 2 + (sy(b) - my) ** 2; if (d < bd) { bd = d; best = i; } });
    setHover(best >= 0 && bd < 900 ? best : null);
  };
  return (
    <figure className="sg-xy">
      <figcaption>{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${Hh}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={title}>
        {[0, 0.25, 0.5, 0.75, 1].map((t) => (
          <g key={t}>
            <line x1={sx(0)} x2={sx(1)} y1={sy(t)} y2={sy(t)} stroke={GRID} />
            <text x={L - 5} y={sy(t) + 4} textAnchor="end" className="sg-ax">{t}</text>
            <text x={sx(t)} y={Hh - B + 14} textAnchor="middle" className="sg-ax">{t}</text>
          </g>
        ))}
        {refLine === "diagonal"
          ? <line x1={sx(0)} y1={sy(0)} x2={sx(1)} y2={sy(1)} stroke={MUTED} strokeDasharray="4 4" />
          : (
            <>
              <line x1={sx(0)} x2={sx(1)} y1={sy(refLine.y)} y2={sy(refLine.y)} stroke={MUTED} strokeDasharray="4 4" />
              <text x={sx(1)} y={sy(refLine.y) - 4} textAnchor="end" className="sg-ax">{refLine.label}</text>
            </>
          )}
        {pts.length > 1 && <polyline points={pts.map(([a, b]) => `${sx(a)},${sy(b)}`).join(" ")} fill="none" stroke={BLUE} strokeWidth={2} />}
        {series.dots && pts.map(([a, b], i) => (
          <circle key={i} cx={sx(a)} cy={sy(b)} r={Math.max(3.5, Math.min(8, series.sizes?.[i] ?? 4))} fill={BLUE} stroke="#fff" strokeWidth={2} />
        ))}
        {hover !== null && <circle cx={sx(pts[hover][0])} cy={sy(pts[hover][1])} r={5} fill="none" stroke={INK} strokeWidth={2} />}
        <text x={L + pw / 2} y={Hh - 4} textAnchor="middle" className="sg-ax">{xLabel}</text>
        <text x={10} y={T + ph / 2} textAnchor="middle" className="sg-ax" transform={`rotate(-90 10 ${T + ph / 2})`}>{yLabel}</text>
      </svg>
      {hover !== null && <div className="sg-xy-tip">{fmt(pts[hover], hover)}</div>}
    </figure>
  );
}

/** Accumulated local effect of one input: change of the calibrated probability (points) across its range. */
export function AleChart({ curve, current }: { curve: { f: number; x: number[]; y: number[]; n: number[] }; current: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720, Hh = 200, L = 52, R = 12, T = 12, B = 36, pw = W - L - R, ph = Hh - T - B;
  const s = SIGNAL_FEATURES[curve.f];
  const x0 = curve.x[0], x1 = curve.x[curve.x.length - 1];
  const lo = Math.min(0, ...curve.y), hi = Math.max(0, ...curve.y), span = hi - lo || 0.01;
  const sx = (v: number) => L + ((v - x0) / (x1 - x0 || 1)) * pw;
  const sy = (v: number) => T + ph - ((v - lo) / span) * ph;
  const pts = curve.x.map((v, i) => `${sx(v)},${sy(curve.y[i])}`).join(" ");
  const ticks = [lo, (lo + hi) / 2, hi];
  const fmtPts = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)} pts`;
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    const mx = ((e.clientX - b.left) / b.width) * W;
    let best = 0;
    curve.x.forEach((v, i) => { if (Math.abs(sx(v) - mx) < Math.abs(sx(curve.x[best]) - mx)) best = i; });
    setHover(best);
  };
  return (
    <div className="sg-dep">
      <svg viewBox={`0 0 ${W} ${Hh}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img"
        aria-label={`${s.label}: accumulated local effect on the probability`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={sy(t)} y2={sy(t)} stroke={GRID} />
            <text x={L - 6} y={sy(t) + 4} textAnchor="end" className="sg-ax">{fmtPts(t)}</text>
          </g>
        ))}
        <line x1={L} x2={W - R} y1={sy(0)} y2={sy(0)} stroke={INK} strokeDasharray="5 4" />
        {Number.isFinite(current) && current >= x0 && current <= x1 && (
          <>
            <line x1={sx(current)} x2={sx(current)} y1={T} y2={T + ph} stroke={ORANGE} strokeWidth={2} />
            <text x={sx(current)} y={Hh - 6} textAnchor="middle" className="sg-now">now {s.fmt(current)}</text>
          </>
        )}
        <polyline points={pts} fill="none" stroke={BLUE} strokeWidth={2} />
        {curve.x.map((v, i) => <circle key={i} cx={sx(v)} cy={sy(curve.y[i])} r={hover === i ? 5 : 3} fill={BLUE} stroke="#fff" strokeWidth={1.5} />)}
        <text x={L} y={Hh - 6} className="sg-ax">{s.fmt(x0)}</text>
        <text x={W - R} y={Hh - 6} textAnchor="end" className="sg-ax">{s.fmt(x1)}</text>
      </svg>
      {hover !== null && (
        <div className={`sg-hover ${hover > curve.x.length / 2 ? "left" : ""}`} style={{ left: `${(sx(curve.x[hover]) / W) * 100}%` }}>
          <b>{s.label} = {s.fmt(curve.x[hover])}</b>
          <span>effect on P vs the average: <b>{fmtPts(curve.y[hover])}</b></span>
          {hover > 0 && <span>{curve.n[hover - 1]} K lines in the bin below</span>}
        </div>
      )}
    </div>
  );
}
