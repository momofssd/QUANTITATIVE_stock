/**
 * Results of the "Analysis" button (src/ml/): where the close may be HORIZON K lines after the newest one, in
 * 0.5-ATR buckets from -3 to +3 (the model's probabilities vs how often each happened), the inputs now, and which
 * inputs the model relied on (measured on held-out bars).
 */
import { useEffect, useState } from "react";
import { TF_LABEL } from "../../config/timeframes";
import type { MlApi } from "../../hooks/useMlAnalysis";
import { price } from "../../lib/format";
import { BUCKETS, FEATURES } from "../../ml/features";
import type { MlResult } from "../../ml/analyze";
import type { Timeframe } from "../../types/api";

const pct = (v: number, d = 0) => `${(v * 100).toFixed(d)}%`;
/** "+0.42" / "−1.10" / "0.00" (a value that rounds to zero gets no sign). */
function signed(v: number, d = 2): string {
  const r = Number(v.toFixed(d));
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toFixed(d)}`;
}
const dir = (v: number) => (Number(v.toFixed(2)) > 0 ? "up" : Number(v.toFixed(2)) < 0 ? "down" : "");
const LAST = BUCKETS.length - 1;

/** "−1.5", "≤ −3", "≥ +3" */
function bucketName(k: number): string {
  const b = BUCKETS[k];
  const s = `${b > 0 ? "+" : b < 0 ? "−" : ""}${Math.abs(b)}`;
  return k === 0 ? `≤ ${s}` : k === LAST ? `≥ ${s}` : s;
}

/** The closes a bucket stands for: close + [b − 0.25, b + 0.25] × ATR (open-ended at both ends). */
function bucketPrices(r: MlResult, k: number): string {
  const { close, atr } = r.current;
  const lo = close + (BUCKETS[k] - 0.25) * atr, hi = close + (BUCKETS[k] + 0.25) * atr;
  if (k === 0) return `below ${price(hi)}`;
  if (k === LAST) return `above ${price(lo)}`;
  return `${price(lo)} – ${price(hi)}`;
}

const tone = (k: number) => (BUCKETS[k] < 0 ? "down" : BUCKETS[k] > 0 ? "up" : "flat");

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  return <>{Math.max(0, Math.round((now - since) / 1000))} s</>;
}

function Distribution({ r }: { r: MlResult }) {
  const [hover, setHover] = useState<number | null>(null);
  const p = r.current.probs, base = r.base;
  const top = Math.max(...p, ...base);
  const step = top > 0.4 ? 0.1 : top > 0.2 ? 0.05 : 0.02;
  const max = Math.ceil(top / step) * step;
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  const likeliest = r.current.likeliest;
  return (
    <figure className="ml-dist">
      <figcaption className="ml-legend">
        <span><i className="ml-sw up" /><i className="ml-sw flat" /><i className="ml-sw down" /> This K line: the model's
          probability (blue = higher, red = lower)</span>
        <span><i className="ml-sw-tick" /> How often it happened over the {r.train.rows.toLocaleString()} training K lines</span>
      </figcaption>
      <div className="ml-plot" onMouseLeave={() => setHover(null)}>
        <div className="ml-yaxis">
          {ticks.map((t) => <span key={t} style={{ bottom: `${(t / max) * 100}%` }}>{pct(t)}</span>)}
        </div>
        <div className="ml-area">
          {ticks.map((t) => <i key={t} className="ml-grid" style={{ bottom: `${(t / max) * 100}%` }} />)}
          {p.map((v, k) => (
            <div key={k} className={`ml-slot ${hover === k ? "hover" : ""}`} onMouseEnter={() => setHover(k)}
              aria-label={`${bucketName(k)} ATR: model ${pct(v)}, usually ${pct(base[k])}`}>
              <div className={`ml-bar ${tone(k)}`} style={{ height: `${(v / max) * 100}%` }} />
              {k === likeliest && (    /* above the bar and the history tick, whichever is higher */
                <b className="ml-cap" style={{ bottom: `calc(${(Math.max(v, base[k]) / max) * 100}% + 5px)` }}>{pct(v)}</b>
              )}
              <i className="ml-base" style={{ bottom: `${(base[k] / max) * 100}%` }} />
              {hover === k && (
                <div className={`ml-tip ${k > LAST - 3 ? "left" : ""}`}>
                  <b>{bucketName(k)} ATR</b>
                  <span>close {bucketPrices(r, k)}</span>
                  <span>model <b>{pct(v, 1)}</b> · usually {pct(base[k], 1)}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="ml-xaxis">
        {p.map((_, k) => <span key={k}>{bucketName(k)}</span>)}
      </div>
      <div className="ml-xtitle">Move of the close {r.horizon} K lines later, in ATR (today's ATR {price(r.current.atr)})</div>
      <details className="ml-table">
        <summary>Show as a table</summary>
        <table className="grid">
          <thead><tr><th className="l">Move (ATR)</th><th className="l">Close {r.horizon} K lines later</th><th>Model</th><th>Usually</th></tr></thead>
          <tbody>
            {p.map((v, k) => (
              <tr key={k} className={k === likeliest ? "ml-hl" : ""}>
                <td className="l">{bucketName(k)}</td><td className="l">{bucketPrices(r, k)}</td>
                <td>{pct(v, 1)}</td><td>{pct(base[k], 1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

function Importance({ r }: { r: MlResult }) {
  if (!r.holdout) {
    return <p className="ml-note">Not enough K lines to hold some back for an importance check on this interval.</p>;
  }
  const all0 = r.importance.every((f) => f.weight === 0);
  return (
    <>
      {all0
        ? <p className="ml-note">No input made the held-out predictions better when it was present.</p>
        : (
          <div className="ml-imp">
            {r.importance.map((f) => (
              <div key={f.key} className="ml-imp-row">
                <span>{f.label}</span>
                <div className="ml-imp-bar"><i style={{ width: `${f.weight}%` }} /></div>
                <b>{f.weight.toFixed(0)}%</b>
              </div>
            ))}
          </div>
        )}
      <p className="ml-note">
        Measured on the last {r.holdout.rows.toLocaleString()} training K lines ({r.holdout.start} → {r.holdout.end}),
        held out from a model trained on the bars before them: how much worse its predictions got when one input was
        shuffled. Importance, not direction.
      </p>
    </>
  );
}

function Check({ r }: { r: MlResult }) {
  const h = r.holdout;
  if (!h) return null;
  const better = h.logloss_model < h.logloss_base;
  return (
    <div className={`ml-check ${better ? "ok" : "warn"}`}>
      <b>{better ? "Better than the plain history" : "No better than the plain history"}</b> on the held-out K lines:
      log loss {h.logloss_model.toFixed(3)} vs {h.logloss_base.toFixed(3)} for simply using how often each move
      happened (lower is better).
      {h.dir_hit !== null && h.dir_base !== null && (
        <> The direction of its expected move was right {pct(h.dir_hit)} of the time, vs {pct(h.dir_base)} for always
          guessing the more common direction.</>
      )}
      {!better && " Treat the distribution above as the history of similar setups, not a forecast."}
    </div>
  );
}

interface Props {
  ml: MlApi;
  /** The chart now, to flag a result computed for other bars. */
  chart: { symbol: string; timeframe: Timeframe; extended: boolean };
}

export function MlPanel({ ml, chart }: Props) {
  const r = ml.result;
  if (!r && !ml.stage && !ml.error) return null;
  const stale = r && (r.timeframe !== chart.timeframe || r.extended !== (chart.extended && !["1Day", "1Week", "1Month"].includes(chart.timeframe)));
  const c = r?.current;
  return (
    <section className="card ml-card" id="ml-analysis">
      <div className="card-title">
        <h2>
          Analysis · machine learning{" "}
          {r && <small>{r.symbol} · {TF_LABEL[r.timeframe as Timeframe] ?? r.timeframe} K lines · newest K {c!.date} ·
            close {r.horizon} K lines ahead</small>}
        </h2>
        <div className="ct-right">
          <button className="btn btn-ghost" onClick={ml.clear}>Clear</button>
        </div>
      </div>

      {ml.stage && (
        <div className="ml-loading">
          <div className="spinner" />
          {ml.stage === "loading" ? "Loading the K lines and VIX…" : "Training the model on this device…"}{" "}
          {ml.startedAt && <Elapsed since={ml.startedAt} />}
        </div>
      )}
      {ml.error && !ml.stage && <div className="ml-check warn">{ml.error}</div>}

      {r && c && !ml.stage && (
        <div className="ml-body">
          {stale && (
            <div className="ml-check warn">
              Computed on {TF_LABEL[r.timeframe as Timeframe] ?? r.timeframe} bars{r.extended ? " (extended hours)" : ""},
              not the interval on the chart now. Press <b>Analysis</b> again for the current chart.
            </div>
          )}
          <div className="ml-kpis">
            <div>
              <label>Expected move</label>
              <b className={dir(c.expected_atr)}>{signed(c.expected_atr)} ATR</b>
              <small>{signed(c.expected_pct)}% · ≈ {price(c.expected_price)} from {price(c.close)}</small>
            </div>
            <div><label>Higher (≥ +0.5 ATR)</label><b>{pct(c.p_up)}</b><small>usually {pct(r.base.slice(7).reduce((a, b) => a + b, 0))}</small></div>
            <div><label>About flat (±0.25 ATR)</label><b>{pct(c.p_flat)}</b><small>usually {pct(r.base[6])}</small></div>
            <div><label>Lower (≤ −0.5 ATR)</label><b>{pct(c.p_down)}</b><small>usually {pct(r.base.slice(0, 6).reduce((a, b) => a + b, 0))}</small></div>
            <div><label>Most likely</label><b>{bucketName(c.likeliest)} ATR</b><small>{pct(c.probs[c.likeliest])} · close {bucketPrices(r, c.likeliest)}</small></div>
          </div>

          <div className="ml-section">Where the close may be {r.horizon} K lines after {c.date}</div>
          <Distribution r={r} />
          <Check r={r} />

          <div className="ml-grid2">
            <div>
              <div className="ml-section">Inputs now</div>
              <table className="grid ml-inputs">
                <tbody>
                  {FEATURES.map((f, j) => (
                    <tr key={f.key}><td className="l">{f.label}</td><td>{f.fmt(c.features[j])}</td></tr>
                  ))}
                </tbody>
              </table>
              <p className="ml-note">VIX: {r.vix_rule}. ATR (14) {price(c.atr)}.</p>
            </div>
            <div>
              <div className="ml-section">What the model relied on</div>
              <Importance r={r} />
            </div>
          </div>

          <p className="ml-note">
            Random forest (150 trees) trained in your browser on the last {r.train.rows.toLocaleString()} K lines whose
            result is known ({r.train.start} → {r.train.end}), in {(r.elapsed_ms / 1000).toFixed(1)} s. Each K line's
            label is its close {r.horizon} K lines later minus its close, in ATR (14), rounded to 0.5 and capped at ±3
            (so the end buckets hold every bigger move). Inputs use only bars up to that K line. Statistical research
            output, not investment advice.
          </p>
        </div>
      )}
    </section>
  );
}
