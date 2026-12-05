/**
 * Results of the "Backtest" button: entries the trained Analysis would have taken on K lines it predicted out of
 * sample, what each actually returned, and whether that beats entering at any K line. Recomputed instantly when an
 * option changes (no retraining).
 */
import { useState } from "react";
import { price } from "../../../lib/format";
import {
  PERIOD_LABEL, type BtOptions, type BtResult, type BtStats, type EntryRule, type EntryStatus, type Period,
} from "../../../ml/signal/backtest";
import type { SignalResult } from "../../../ml/signal/engine";
import { TARGETS } from "../../../ml/signal/features";
import { reliability } from "../../../ml/signal/reliability";

const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined ? "—" : `${(v * 100).toFixed(d)}%`);
const sp = (v: number | null | undefined, d = 2) => (v === null || v === undefined ? "—" : `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`);
const cls = (v: number | null | undefined) => (v === null || v === undefined ? "" : v > 0 ? "up" : v < 0 ? "down" : "");
const REASON = { target: "Target", stop: "Stop", time: "Time (10 K)", open: "Open" } as const;

const RULES: [EntryRule, string, string][] = [
  ["model", "Model", "Calibrated out-of-sample probability ≥ the model's high-probability threshold"],
  ["setup", "Setup", "All conditions of a discovered setup hold"],
  ["both", "Model + setup", "Both at once"],
];

function Seg<T extends string | number | null>({ value, options, onChange, label }: {
  value: T; options: [T, string, string?][]; onChange: (v: T) => void; label: string;
}) {
  return (
    <div className="seg seg-sm" role="group" aria-label={label}>
      {options.map(([v, l, title]) => (
        <button key={String(v)} className={v === value ? "on" : ""} title={title} onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  );
}

function Equity({ e }: { e: BtResult["equity"] }) {
  const [hover, setHover] = useState<number | null>(null);
  if (e.time.length < 2) return null;
  const W = 760, H = 220, L = 48, R = 12, T = 12, B = 28, pw = W - L - R, ph = H - T - B;
  const all = [...e.strategy, ...e.hold];
  const lo = Math.min(...all), hi = Math.max(...all);
  const x = (i: number) => L + (i / (e.time.length - 1)) * pw;
  const y = (v: number) => T + ph - ((v - lo) / (hi - lo || 1)) * ph;
  const path = (v: number[]) => v.map((z, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(z).toFixed(1)}`).join("");
  const ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * i) / 4);
  const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  const onMove = (ev: React.MouseEvent<SVGSVGElement>) => {
    const b = ev.currentTarget.getBoundingClientRect();
    const mx = ((ev.clientX - b.left) / b.width) * W;
    setHover(Math.max(0, Math.min(e.time.length - 1, Math.round(((mx - L) / pw) * (e.time.length - 1)))));
  };
  return (
    <figure className="bt-equity">
      <figcaption className="ml-legend">
        <span><i className="ml-sw strat" /> Backtest entries (closed trades, compounded)</span>
        <span><i className="ml-sw hold" /> Buy &amp; hold, same K lines</span>
        {hover !== null && <span className="bt-eq-h">{date(e.time[hover])}: entries {sp(e.strategy[hover] - 1, 1)} · hold {sp(e.hold[hover] - 1, 1)}</span>}
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img"
        aria-label="Growth of 1 with the backtest entries vs buy and hold">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#e6e8eb" />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" className="sg-ax">{sp(v - 1, 0)}</text>
          </g>
        ))}
        <line x1={L} x2={W - R} y1={y(1)} y2={y(1)} stroke="#9a9a9a" strokeDasharray="4 3" />
        <path d={path(e.hold)} fill="none" stroke="#9aa5b1" strokeWidth={1.5} />
        <path d={path(e.strategy)} fill="none" stroke="#368727" strokeWidth={2} />
        <text x={L} y={H - 8} className="sg-ax">{date(e.time[0])}</text>
        <text x={W - R} y={H - 8} textAnchor="end" className="sg-ax">{date(e.time[e.time.length - 1])}</text>
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={T + ph} stroke="#1a1a1a" strokeWidth={1} opacity={0.4} />}
      </svg>
    </figure>
  );
}

function StatsTable({ cols }: { cols: [string, BtStats][] }) {
  const row = (label: string, f: (s: BtStats) => React.ReactNode, title?: string) => (
    <tr title={title}><td className="l">{label}</td>{cols.map(([n, s]) => <td key={n}>{f(s)}</td>)}</tr>
  );
  return (
    <div className="table-scroll">
      <table className="grid sg-small bt-stats-t">
        <thead><tr><th className="l">Closed trades</th>{cols.map(([n]) => <th key={n}>{n}</th>)}</tr></thead>
        <tbody>
          {row("K lines", (s) => <small>{s.start} → {s.end}</small>)}
          {row("Trades", (s) => s.trades)}
          {row("Win rate (net > 0)", (s) => pct(s.win_rate, 0))}
          {row("Exits: target / stop / time", (s) => `${s.targets} / ${s.stops} / ${s.times}`)}
          {row("Average net return per trade", (s) => <b className={cls(s.avg)}>{sp(s.avg)}</b>)}
          {row("95% interval of the average", (s) => (s.ci ? `${sp(s.ci[0])} to ${sp(s.ci[1])}` : "—"), "bootstrap over the trades (they do not overlap)")}
          {row("Median / best / worst", (s) => `${sp(s.median)} / ${sp(s.best, 1)} / ${sp(s.worst, 1)}`)}
          {row("Average win / loss", (s) => `${sp(s.avg_win)} / ${sp(s.avg_loss)}`)}
          {row("Profit factor", (s) => (s.profit_factor === null ? "—" : s.profit_factor.toFixed(2)))}
          {row("Average return (ATR)", (s) => `${s.avg_r >= 0 ? "+" : "−"}${Math.abs(s.avg_r).toFixed(2)}`)}
          {row("Average K lines held", (s) => s.avg_bars.toFixed(1))}
          {row("Compounded return", (s) => <span className={cls(s.total)}>{sp(s.total, 1)}</span>)}
          {row("Max drawdown (trade to trade)", (s) => sp(s.max_dd, 1))}
          {row("Random entry: average per K line", (s) => (s.base ? sp(s.base.avg) : "—"), "entering at every eligible K line of the period with the same exits (overlapping)")}
          {row("Edge over random entry", (s) => (s.base ? <b className={cls(s.avg - s.base.avg)}>{sp(s.avg - s.base.avg)}</b> : "—"))}
          {row("Random entry: target reached", (s) => (s.base ? pct(s.base.hit, 0) : "—"))}
          {row("Buy & hold, same K lines", (s) => <span className={cls(s.hold)}>{sp(s.hold, 1)}</span>)}
          {row("Time in a trade", (s) => pct(s.exposure, 0))}
        </tbody>
      </table>
    </div>
  );
}

interface Props {
  r: SignalResult; bt: BtResult; status: EntryStatus | null; opts: BtOptions; onOpts: (o: BtOptions) => void;
  onClose: () => void; matches: boolean;
}

export function SignalBacktest({ r, bt, status, opts, onOpts, onClose, matches }: Props) {
  const [showAll, setShowAll] = useState(false);
  const T = r.targets[opts.target];
  const set = (p: Partial<BtOptions>) => onOpts({ ...opts, ...p });
  const setups = T.setups;
  const cols: [string, BtStats][] = [];
  (["val", "test", "live"] as Period[]).forEach((p) => { const s = bt.stats[p]; if (s && (s.trades || p !== "live")) cols.push([PERIOD_LABEL[p], s]); });
  if (bt.oos) cols.push(["All out of sample", bt.oos]);
  if (bt.stats.insample) cols.unshift([PERIOD_LABEL.insample, bt.stats.insample]);
  const trades = [...bt.trades].reverse();
  const shown = showAll ? trades : trades.slice(0, 40);
  const rel = reliability(T);
  const mult = TARGETS[opts.target];

  return (
    <section className="card ml-card" id="ml-backtest">
      <div className="card-title">
        <h2>Backtest <small>{r.symbol} · entries from the Analysis on K lines it predicted out of sample · +{mult} ATR target</small></h2>
        <div className="ct-right"><button className="btn btn-ghost" onClick={onClose}>Close</button></div>
      </div>
      <div className="ml-body">
        {!matches && <div className="ml-check warn">The chart shows another symbol or interval, so no entries are drawn on it.</div>}
        <div className="bt-controls">
          <label className="bt-field"><span>Target</span>
            <Seg label="ATR target" value={opts.target} options={TARGETS.map((m, j) => [j, `+${m} ATR`])}
              onChange={(v) => {
                const ss = r.targets[v].setups;
                set({ target: v, setup: opts.rule === "model" ? null : (ss.find((q) => q.status === "confirmed") ?? ss[0])?.id ?? null });
              }} />
          </label>
          <label className="bt-field"><span>Entry rule</span>
            <Seg label="Entry rule" value={opts.rule} options={RULES.map(([v, l, t]) => [v, l, t])}
              onChange={(v) => set({ rule: v, setup: v === "model" ? null : opts.setup ?? setups.find((s) => s.status === "confirmed")?.id ?? setups[0]?.id ?? null })} />
          </label>
          {opts.rule !== "model" && (
            <label className="bt-field"><span>Setup</span>
              <select value={opts.setup ?? ""} onChange={(e) => set({ setup: e.target.value || null })} disabled={!setups.length}>
                {!setups.length && <option value="">no setups for +{mult} ATR</option>}
                {setups.map((s, i) => <option key={s.id} value={s.id}>#{i + 1} ({s.status}) {s.text.join(" AND ")}</option>)}
              </select>
            </label>
          )}
          <label className="bt-field"><span>Buy at</span>
            <Seg label="Entry price" value={opts.entry} options={[["next_open", "Next open", "the open of the K line after the signal (the signal is known at its close)"], ["close", "Signal close", "the close of the signal K line (needs an order right at the close)"]]}
              onChange={(v) => set({ entry: v })} />
          </label>
          <label className="bt-field"><span>Stop</span>
            <Seg label="Stop loss" value={opts.stop} options={[[null, "None", "as in the Analysis labels: no stop"], [1, "1 ATR"], [1.5, "1.5 ATR"], [2, "2 ATR"]]}
              onChange={(v) => set({ stop: v })} />
          </label>
          <label className="bt-field"><span>Costs per side</span>
            <Seg label="Costs" value={opts.cost_bps} options={[[0, "0"], [5, "0.05%"], [10, "0.1%"], [20, "0.2%"]]}
              onChange={(v) => set({ cost_bps: v })} />
          </label>
        </div>

        <div className={`ml-check ${bt.verdict.ok ? "ok" : "warn"}`}>{bt.verdict.text}</div>
        {!rel.ok && <div className="ml-check warn">The +{mult} ATR model itself is {rel.text}; its entries are unlikely to hold up.</div>}
        {status && (
          <div className={`bt-now st-${status.state}`}>
            <b>Latest completed K line ({status.date}):</b> {status.summary}.
            {bt.pending && <> Entry at the next open; target {price(bt.pending.target)}{bt.pending.stop !== null ? `, stop ${price(bt.pending.stop)}` : ""}, exit after 10 K lines at the latest.</>}
          </div>
        )}

        <p className="bt-summary">
          {bt.signals.toLocaleString()} signals · {bt.trades.filter((t) => t.reason !== "open").length} closed trades
          {bt.trades.some((t) => t.reason === "open") ? " · 1 open" : ""}
          {bt.skipped.in_trade ? ` · ${bt.skipped.in_trade.toLocaleString()} skipped while already in a trade` : ""}
          {bt.skipped.gap_above ? ` · ${bt.skipped.gap_above} skipped (opened above the target)` : ""}
          {bt.skipped.gap_below ? ` · ${bt.skipped.gap_below} skipped (opened below the stop)` : ""}
        </p>

        {cols.length > 0 && <StatsTable cols={cols} />}
        <div className="ml-section">Growth of 1 from the first out-of-sample K line</div>
        <Equity e={bt.equity} />

        <div className="ml-section">Trades (newest first)</div>
        {trades.length ? (
          <div className="bt-trades">
            <table className="grid sg-small">
              <thead>
                <tr>
                  <th>#</th><th className="l">Signal</th><th>P</th><th className="l">Entry</th><th>Price</th><th className="l">Exit</th>
                  <th>Price</th><th className="l">Why</th><th>K</th><th>Net</th><th>ATR</th><th className="l">Period</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t, i) => (
                  <tr key={t.signal} className={t.reason === "open" ? "bt-open-row" : ""}>
                    <td>{trades.length - i}</td><td className="l">{r.chart.date[t.signal]}</td><td>{pct(t.prob, 0)}</td>
                    <td className="l">{r.chart.date[t.entry]}</td><td>{price(t.entry_price)}</td>
                    <td className="l">{t.reason === "open" ? "—" : r.chart.date[t.exit]}</td><td>{price(t.exit_price)}</td>
                    <td className="l">{REASON[t.reason]}</td><td>{t.bars}</td>
                    <td><b className={cls(t.net)}>{sp(t.net)}</b></td><td>{t.r_atr >= 0 ? "+" : "−"}{Math.abs(t.r_atr).toFixed(2)}</td>
                    <td className="l"><small>{PERIOD_LABEL[t.period]}</small></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {trades.length > 40 && <button className="btn btn-ghost sg-mt" onClick={() => setShowAll(!showAll)}>{showAll ? "Show the newest 40" : `Show all ${trades.length}`}</button>}
          </div>
        ) : <p className="ml-note">No entries under this rule.</p>}

        <p className="ml-note">
          Signals use only out-of-sample information: model probabilities from walk-forward validation folds (each model
          trained on earlier K lines only), the untouched test period, and the newest {r.horizon} K lines (live model, never
          trained on them). Setups were discovered on train + validation, so their matches there are marked in-sample.
          A trade: buy at the {opts.entry === "next_open" ? "next K line's open" : "signal K line's close"}; sell at
          close + {mult} × ATR (the analysed target){opts.stop !== null ? `, or at close − ${opts.stop} × ATR (stop)` : ""},
          a gap through a level fills at the open{opts.stop !== null ? ", target and stop in one K line count as the stop" : ""};
          otherwise at the close of the {r.horizon}th K line after the signal. One position at a time; {opts.cost_bps / 100}% costs
          per side. Random entry = the same exits from every eligible K line of the period. The interval is a bootstrap over
          the trades. Past results, not a forecast; not investment advice.
        </p>
      </div>
    </section>
  );
}
