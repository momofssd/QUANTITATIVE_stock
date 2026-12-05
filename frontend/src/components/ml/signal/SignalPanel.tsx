/**
 * Results of the "Analysis" button (src/ml/signal/): which inputs and setups preceded a +1.5 / 2 / 2.5 / 3 ATR
 * rise within 10 K lines, how reliable that is out of sample, and the odds for the latest completed K line.
 */
import { useEffect, useState } from "react";
import { TF_LABEL } from "../../../config/timeframes";
import type { SignalApi } from "../../../hooks/useMlAnalysis";
import { price } from "../../../lib/format";
import { condText, type Stat } from "../../../ml/signal/discover";
import { FAMILY_LABEL, type SignalResult, type TargetResult } from "../../../ml/signal/engine";
import { DIV_MAX_AGE, SIGNAL_FEATURES, TARGETS } from "../../../ml/signal/features";
import { reliability } from "../../../ml/signal/reliability";
import type { Metrics } from "../../../ml/signal/stats";
import type { Timeframe } from "../../../types/api";
import { SIG_COLORS, type SigOverlay } from "./overlays";
import { AleChart, DependenceChart, XYChart, binLabel } from "./SignalCharts";

const pct = (v: number | null | undefined, d = 0) => (v === null || v === undefined ? "—" : `${(v * 100).toFixed(d)}%`);
const pts = (v: number | null | undefined, d = 1) => {
  if (v === null || v === undefined) return "—";
  const r = Number((v * 100).toFixed(d));
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toFixed(d)} pts`;
};
const ci = (c: [number, number] | null) => (c ? `${pct(c[0])} – ${pct(c[1])}` : "—");
const F = SIGNAL_FEATURES;
const fv = (f: number, v: number) => (Number.isFinite(v) ? F[f].fmt(v) : "missing");

type Tab = "overview" | "importance" | "dependence" | "ranges" | "setups" | "chart" | "performance";
const TABS: [Tab, string][] = [
  ["overview", "Overview"], ["importance", "Importance"], ["dependence", "Dependence"], ["ranges", "Optimal ranges"],
  ["setups", "Setups"], ["chart", "Chart overlays"], ["performance", "Model performance"],
];

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  return <>{Math.max(0, Math.round((now - since) / 1000))} s</>;
}


// ---------------------------------------------------------------------------------------------- overview

function Summary({ r, cached }: { r: SignalResult; cached: boolean }) {
  const s = r.summary;
  const tf = TF_LABEL[r.timeframe as Timeframe] ?? r.timeframe;
  return (
    <div className="sg-summary">
      <div><label>Ticker · interval</label><b>{r.symbol} · {tf}{r.extended ? " (ext.)" : ""}</b></div>
      <div><label>K lines scanned</label><b>{s.scanned.toLocaleString()}</b><small>limit {s.scan_limit.toLocaleString()} · +{s.warmup_bars} warm-up K lines (not counted)</small></div>
      <div><label>Eligible</label><b>{s.eligible.toLocaleString()}</b>
        <small>{s.excluded.length ? `excluded: ${s.excluded.map((e) => `${e.n} ${e.reason}`).join("; ")}` : "none excluded"}</small></div>
      <div><label>Train (≈70%, ≤ {s.max_train.toLocaleString()})</label><b>{s.train.n.toLocaleString()}</b><small>{s.train.start} → {s.train.end}</small></div>
      <div><label>Validation</label><b>{s.val.n.toLocaleString()}</b><small>{s.val.start} → {s.val.end}</small></div>
      <div><label>Test (untouched)</label><b>{s.test.n.toLocaleString()}</b><small>{s.test.start} → {s.test.end}</small></div>
      <div><label>Inputs</label><b>{s.features}</b><small>10 indicator groups; ≤ 25 kept per model after in-fold filters</small></div>
      <div><label>Latest completed K line</label><b>{r.current.date}</b><small>close {price(r.current.close)} · ATR (14) {price(r.current.atr)}</small></div>
      <div><label>Analysed</label><b>{new Date(r.created_at).toLocaleString()}</b><small>{cached ? "from cache (data unchanged)" : `in ${(r.elapsed_ms / 1000).toFixed(1)} s on this device`}</small></div>
      <div><label>VIX data</label><b>{pct(s.vix_available)} of K lines</b><small>{s.vix_rule}</small></div>
    </div>
  );
}

function Outcomes({ r }: { r: SignalResult }) {
  return (
    <table className="grid sg-small">
      <thead><tr><th className="l">Target (high within {r.horizon} K)</th><th>Positive (reached)</th><th>Negative</th><th>Baseline success rate</th><th>Train + validation</th><th>Test</th></tr></thead>
      <tbody>
        {r.targets.map((t) => (
          <tr key={t.mult}><td className="l">+{t.mult} ATR</td><td>{t.pos.toLocaleString()}</td><td>{t.neg.toLocaleString()}</td>
            <td><b>{pct(t.base_all, 1)}</b></td><td>{pct(t.base_dev, 1)}</td><td>{pct(t.base_test, 1)}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function Prediction({ r, k, onTarget }: { r: SignalResult; k: number; onTarget: (k: number) => void }) {
  return (
    <>
      <table className="grid sg-pred">
        <thead>
          <tr>
            <th className="l">ATR target</th><th>Target price</th><th>Baseline</th><th>Predicted</th><th>Improvement</th>
            <th className="l">Model</th><th className="l">Out-of-sample reliability</th>
          </tr>
        </thead>
        <tbody>
          {r.targets.map((t, j) => {
            const rel = reliability(t);
            return (
              <tr key={t.mult} className={j === k ? "sg-row-sel" : ""} onClick={() => onTarget(j)}>
                <td className="l"><b>+{t.mult} ATR</b></td>
                <td>{price(t.current.target)}</td>
                <td>{pct(t.base_all, 1)}</td>
                <td><b>{pct(t.current.prob, 1)}</b></td>
                <td className={t.current.prob - t.base_all > 0.005 ? "sg-up" : t.current.prob - t.base_all < -0.005 ? "sg-down" : ""}>
                  {pts(t.current.prob - t.base_all)}
                </td>
                <td className="l">{FAMILY_LABEL[t.selected]}</td>
                <td className="l"><span className={`sg-badge ${rel.ok ? "ok" : "warn"}`}>{rel.ok ? "useful" : "weak"}</span> {rel.text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="ml-note">
        P = probability that a high within the next {r.horizon} K lines touches close {price(r.current.close)} + m × ATR
        {" "}{price(r.current.atr)} (a wick is enough; no stop). Baseline = how often it happened over all{" "}
        {r.summary.labelled.toLocaleString()} labelled K lines. Calibrated on out-of-sample predictions
        {r.current.reconciled ? "; adjusted so a farther target is never more likely than a nearer one" : ""}. A
        probability, not a certainty.
      </p>
    </>
  );
}

function Findings({ r, t }: { r: SignalResult; t: TargetResult }) {
  const top = t.importance.filter((i) => !i.useless).slice(0, 3);
  const goodRanges = t.ranges.filter((g) => g.reliable).slice(0, 3);
  const setup = t.setups.find((s) => s.status === "confirmed");
  const rel = reliability(t);
  const useless = t.importance.filter((i) => i.useless);
  const matched = t.setups.filter((s) => s.current);
  return (
    <ol className="sg-findings">
      <li><b>Most predictive</b> (test-period permutation importance):{" "}
        {top.length ? top.map((i) => F[i.f].label).join(", ") : "no input measurably improved the test-period predictions"}.
        {" "}By indicator: {t.groups.slice(0, 3).map((g) => `${g.group} ${pct(g.perm_share)}`).join(", ")}.</li>
      <li><b>Best ranges</b> (found on train + validation, confirmed on test):{" "}
        {goodRanges.length ? goodRanges.map((g) => `${condText(g.cond)} → ${pct(g.dev.rate)} (test ${pct(g.test.rate)}) vs ${pct(g.base_dev)}`).join("; ") : "none passed both the interval and the out-of-sample check"}.</li>
      <li><b>Strongest setup</b>:{" "}
        {setup ? `${setup.text.join(" AND ")} → ${pct(setup.dev.rate)} on ${setup.dev.n} K lines, ${pct(setup.test.rate)} on ${setup.test.n} test K lines (base ${pct(setup.base_test)})` : "no setup was confirmed out of sample"}.</li>
      <li><b>Reliability</b>: the {FAMILY_LABEL[t.selected].toLowerCase()} is {rel.text}. Chosen because: {t.selection_note.charAt(0).toLowerCase() + t.selection_note.slice(1)}.</li>
      <li><b>Latest K line</b>: {matched.length ? `matches ${matched.length} setup${matched.length > 1 ? "s" : ""}` : "matches none of the setups"};
        {" "}inside {t.current.in_range.filter(Boolean).length} of {t.current.in_range.filter((v) => v !== null).length} optimal ranges.</li>
      <li><b>Probability</b> of reaching +{t.mult} ATR ({price(t.current.target)}) within {r.horizon} K lines:{" "}
        <b>{pct(t.current.prob, 1)}</b> vs {pct(t.base_all, 1)} usually.</li>
      {useless.length > 0 && <li><b>Little or no value</b> here: {useless.map((i) => F[i.f].label).join(", ")}.</li>}
    </ol>
  );
}

function Contributions({ t }: { t: TargetResult }) {
  const c = t.current.contributions.filter((x) => Math.abs(x.contrib) >= 0.0005);
  const max = Math.max(0.001, ...c.map((x) => Math.abs(x.contrib)));
  const col = (list: typeof c, up: boolean) => (
    <div>
      <div className="ml-section">{up ? "Raising" : "Lowering"} the probability</div>
      {list.length ? list.slice(0, 7).map((x) => (
        <div key={x.f} className="sg-contrib">
          <span>{F[x.f].label} <small>{fv(x.f, x.value)}</small></span>
          <div className="sg-cbar"><i className={up ? "up" : "down"} style={{ width: `${(Math.abs(x.contrib) / max) * 100}%` }} /></div>
          <b>{pts(x.contrib)}</b>
        </div>
      )) : <p className="ml-note">None.</p>}
    </div>
  );
  return (
    <>
      <div className="ml-grid2 sg-even">
        {col(c.filter((x) => x.contrib > 0), true)}
        {col(c.filter((x) => x.contrib < 0), false)}
      </div>
      <p className="ml-note">SHAP values of the latest K line ({FAMILY_LABEL[t.selected].toLowerCase()} on every labelled K
        line), scaled to probability points around the model's average. They explain this prediction; they do not prove
        cause.</p>
    </>
  );
}

function Alignment({ r, t }: { r: SignalResult; t: TargetResult }) {
  return (
    <table className="grid sg-small">
      <thead><tr><th className="l">Input</th><th>Now</th><th className="l">Best range (+{t.mult} ATR)</th><th>Rate there</th><th className="l">Now inside?</th></tr></thead>
      <tbody>
        {t.ranges.map((g) => (
          <tr key={g.f}>
            <td className="l">{F[g.f].label}</td>
            <td>{fv(g.f, r.current.features[g.f])}</td>
            <td className="l">{binLabel(g.f, g.cond)}{!g.reliable && <small className="sg-flag"> unconfirmed</small>}</td>
            <td>{pct(g.dev.rate)} <small>vs {pct(g.base_dev)}</small></td>
            <td className="l">{t.current.in_range[g.f] ? <b className="sg-up">yes</b> : "no"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Similar({ r }: { r: SignalResult }) {
  const s = r.current.similar;
  return (
    <div className="sg-similar">
      <p>The {s.k} past K lines whose inputs were closest to the latest one ({s.from} → {s.to}; overlapping windows count as
        roughly {s.independent} independent cases):</p>
      <table className="grid sg-small">
        <thead><tr><th className="l">Target</th>{TARGETS.map((m) => <th key={m}>+{m} ATR</th>)}</tr></thead>
        <tbody>
          <tr><td className="l">Reached</td>{s.p.map((p, j) => <td key={j}>{pct(p)}</td>)}</tr>
          <tr><td className="l">K lines to reach (avg)</td>{s.bars.map((b, j) => <td key={j}>{b === null ? "—" : b.toFixed(1)}</td>)}</tr>
        </tbody>
      </table>
      <p className="ml-note">Average best high +{s.mfe.toFixed(2)} ATR, average worst low −{s.mae.toFixed(2)} ATR within {r.horizon} K lines.</p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- importance

function ImportanceView({ r, t }: { r: SignalResult; t: TargetResult }) {
  const [mode, setMode] = useState<"perm" | "shap">("perm");
  const [level, setLevel] = useState<"feature" | "group">("feature");
  const [all, setAll] = useState(false);
  const sorted = level === "feature"
    ? [...t.importance].sort((a, b) => (mode === "perm" ? b.perm_share - a.perm_share : b.shap_share - a.shap_share)
        || Number(b.used) - Number(a.used) || (b.mi ?? -1) - (a.mi ?? -1))
      .map((i) => ({ key: F[i.f].key, label: F[i.f].label, share: mode === "perm" ? i.perm_share : i.shap_share, i, n: null as number | null }))
    : [...t.groups].sort((a, b) => (mode === "perm" ? b.perm_share - a.perm_share : b.shap_share - a.shap_share))
      .map((g) => ({ key: g.group, label: g.group, share: mode === "perm" ? g.perm_share : g.shap_share, i: null, n: g.n_used }));
  const rows = level === "feature" && !all ? sorted.slice(0, 30) : sorted;
  const max = Math.max(0.001, ...rows.map((x) => x.share));
  return (
    <>
      <div className="sg-toolbar">
        <div className="seg">
          <button className={mode === "perm" ? "on" : ""} onClick={() => setMode("perm")}>Permutation</button>
          <button className={mode === "shap" ? "on" : ""} onClick={() => setMode("shap")}>SHAP</button>
        </div>
        <div className="seg">
          <button className={level === "feature" ? "on" : ""} onClick={() => setLevel("feature")}>Inputs</button>
          <button className={level === "group" ? "on" : ""} onClick={() => setLevel("group")}>Indicators</button>
        </div>
      </div>
      <div className="sg-imp">
        <div className="sg-imp-head"><span>{level === "feature" ? "Input" : "Indicator"}</span><span>Share of importance</span><span />
          {level === "feature" && <><span>Direction</span><span>Shape</span><span>Across periods</span></>}</div>
        {rows.map((x) => (
          <div key={x.key} className={`sg-imp-row ${level}`}>
            <span>{x.label}
              {x.i && !x.i.used && <small className="sg-flag"> not used by the model{x.i.mi !== null ? ` · MI ${x.i.mi.toFixed(4)}` : " · filtered"}</small>}
              {x.i?.used && x.i.useless && <small className="sg-flag"> little / no value</small>}
              {x.n !== null && <small className="sg-flag"> {x.n} input{x.n === 1 ? "" : "s"} in the model</small>}</span>
            <div className="ml-imp-bar"><i style={{ width: `${(x.share / max) * 100}%` }} /></div>
            <b>{pct(x.share)}</b>
            {x.i && (
              <>
                <span className={x.i.direction > 0.3 ? "sg-up" : x.i.direction < -0.3 ? "sg-down" : ""}>
                  {x.i.direction > 0.3 ? "higher → more likely" : x.i.direction < -0.3 ? "higher → less likely" : "mixed"}
                </span>
                <span>{x.i.shape === "peaked" || x.i.shape === "U-shaped" ? <b>{x.i.shape} (non-linear)</b> : x.i.shape}</span>
                <span title={`univariate AUC per period: ${x.i.consistency.map((a) => (a === null ? "—" : a.toFixed(2))).join(" / ")} (3 train+validation thirds, test)`}>
                  {x.i.consistent}
                </span>
              </>
            )}
          </div>
        ))}
      </div>
      {level === "feature" && sorted.length > 30 && (
        <button className="btn btn-ghost sg-mt" onClick={() => setAll(!all)}>{all ? "Show the top 30" : `Show all ${sorted.length} inputs`}</button>
      )}
      <p className="ml-note">
        {mode === "perm"
          ? level === "group"
            ? `Grouped permutation: how much the test-period log loss rose when all of an indicator group's inputs were shuffled together (3 repeats), so correlated inputs within a group are not split up.`
            : `Permutation: how much the test-period log loss rose when one input was shuffled (3 repeats). Inputs with no rise beyond the noise are flagged; inputs the in-fold selection dropped have none.`
          : `SHAP: mean |SHAP value| of the ${FAMILY_LABEL[t.selected].toLowerCase()} on test-period K lines (${t.shap_units}).`}
        {" "}Direction = rank correlation between an input's value and its SHAP value; shape = success rate across the
        input's deciles (train + validation); across periods = sign of the input's univariate AUC in three
        train + validation thirds and the test period. Importance is not causation, and correlated inputs share it.
      </p>

      <div className="ml-grid2">
        <div>
          <div className="ml-section">Interactions (+{t.mult} ATR)</div>
          {t.interactions.length ? (
            <table className="grid sg-small">
              <thead><tr><th className="l">Inputs</th><th>Share</th><th>Both low</th><th>A high only</th><th>B high only</th><th>Both high</th></tr></thead>
              <tbody>
                {t.interactions.map((x) => {
                  const cell = (a: boolean, b: boolean) => x.cells.find((c) => c.a === a && c.b === b)!;
                  const show = (a: boolean, b: boolean) => { const c = cell(a, b); return <td key={`${a}${b}`}>{pct(c.rate)} <small>n {c.n}</small></td>; };
                  return (
                    <tr key={`${x.a}-${x.b}`}>
                      <td className="l">A {F[x.a].label} (&gt; {fv(x.a, x.cut_a)})<br />B {F[x.b].label} (&gt; {fv(x.b, x.cut_b)})</td>
                      <td>{pct(x.share)}</td>
                      {show(false, false)}{show(true, false)}{show(false, true)}{show(true, true)}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : <p className="ml-note">No interactions found.</p>}
          <p className="ml-note">Share = gain of splits on one input directly under a split on the other in the gradient
            boosting model (train + validation). Cells = success rate with each input above / below its median.
            Exact SHAP interaction values are not computed (too slow for the browser).</p>
        </div>
        <div>
          <div className="ml-section">Redundant inputs (|rank correlation| ≥ 0.8)</div>
          {r.redundancy.length ? (
            <table className="grid sg-small">
              <tbody>
                {r.redundancy.slice(0, 12).map((p) => (
                  <tr key={`${p.a}-${p.b}`}><td className="l">{F[p.a].label}</td><td className="l">{F[p.b].label}</td><td>{p.rho.toFixed(2)}</td></tr>
                ))}
              </tbody>
            </table>
          ) : <p className="ml-note">None.</p>}
          <p className="ml-note">Highly correlated inputs carry the same information, so importance is split between them
            (or given to one arbitrarily).</p>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------- dependence

const QUICK = ["rsi", "bb_pos", "sma_spread", "rel_vol", "macd_hist", "atr_r_5_14", "vix", "div_strength", "sma60_angle"];

function DependenceView({ r, t }: { r: SignalResult; t: TargetResult }) {
  const [f, setF] = useState(() => t.ale[0]?.f ?? SIGNAL_FEATURES.findIndex((s) => s.key === "rsi"));
  const bins = t.profiles[f];
  const ale = t.ale.find((a) => a.f === f);
  const imp = t.importance.find((i) => i.f === f)!;
  return (
    <>
      <div className="sg-toolbar">
        <select value={f} onChange={(e) => setF(Number(e.target.value))}>
          {[...new Set(SIGNAL_FEATURES.map((s) => s.group))].map((g) => (
            <optgroup key={g} label={g}>
              {SIGNAL_FEATURES.map((s, j) => (s.group === g ? <option key={s.key} value={j}>{s.label}</option> : null))}
            </optgroup>
          ))}
        </select>
        <div className="sg-chips">
          {QUICK.map((key) => {
            const j = SIGNAL_FEATURES.findIndex((s) => s.key === key);
            return <button key={key} className={j === f ? "on" : ""} onClick={() => setF(j)}>{SIGNAL_FEATURES[j].label}</button>;
          })}
        </div>
      </div>
      <figcaption className="ml-legend">
        <span><i className="ml-sw up" /> Success rate, train + validation (bars; 95% interval whiskers)</span>
        <span><i className="sg-dot" /> Test period</span>
        <span><i className="ml-sw-tick" /> Base rate {pct(t.base_dev)}</span>
        <span>Now: {fv(f, r.current.features[f])}</span>
      </figcaption>
      <DependenceChart f={f} bins={bins} base={t.base_dev} current={r.current.features[f]} shapUnits={t.shap_units} />
      <p className="ml-note">
        P(high reaches +{t.mult} ATR within {r.horizon} K lines) per decile of {F[f].label}. Shape: <b>{imp.shape}</b>
        {imp.shape === "peaked" || imp.shape === "U-shaped" ? " (non-linear)" : ""}. Intervals use the effective sample
        size (overlapping {r.horizon}-K windows, design effect {r.summary.deff.toFixed(1)}); faded bars have under 30 K lines.
        {F[f].group === "Bullish divergence" && ` Divergence inputs are 0 (and "K lines since" ${DIV_MAX_AGE}) when there was no confirmed divergence in the last ${DIV_MAX_AGE} K lines.`}
      </p>
      {ale ? (
        <>
          <div className="ml-section">Accumulated local effect (ALE) of {F[f].label} in the model</div>
          <AleChart curve={ale} current={r.current.features[f]} />
          <p className="ml-note">How the {FAMILY_LABEL[t.selected].toLowerCase()}'s calibrated probability changes as {F[f].label}{" "}
            moves through its range, other inputs held as they were (rows from the model's training window). Unlike the bars
            above it isolates this input from correlated ones; a flat line = the model hardly uses it.</p>
        </>
      ) : (
        <p className="ml-note">ALE is computed for the {t.ale.length} inputs the model relies on most
          ({t.ale.map((a) => F[a.f].label).join(", ") || "none"}).</p>
      )}
      <details className="ml-table">
        <summary>Show as a table</summary>
        <table className="grid sg-small">
          <thead><tr><th className="l">{F[f].label}</th><th>K lines</th><th>Reached</th><th>Rate</th><th>95% interval</th><th>Test K</th><th>Test rate</th><th>Mean SHAP</th></tr></thead>
          <tbody>
            {bins.map((b, i) => (
              <tr key={i}>
                <td className="l">{binLabel(f, b)}</td><td>{b.dev.n}</td><td>{b.dev.k}</td><td>{pct(b.dev.rate, 1)}</td>
                <td>{ci(b.dev.ci)}</td><td>{b.test.n}</td><td>{pct(b.test.rate, 1)}</td>
                <td>{b.shap === null ? "—" : b.shap.toFixed(3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}

// ---------------------------------------------------------------------------------------------- ranges / setups

const statCell = (s: Stat) => <>{s.n ? `${s.k}/${s.n}` : "0"}</>;

function RangesView({ r, t }: { r: SignalResult; t: TargetResult }) {
  return (
    <>
      <table className="grid sg-small sg-wide">
        <thead>
          <tr>
            <th className="l">Input</th><th className="l">Optimal range</th><th>K lines</th><th>Reached</th><th>Rate</th>
            <th>Base</th><th>Improvement</th><th>95% interval</th><th>Test K</th><th>Test rate</th><th>Test base</th>
            <th className="l">Status</th><th>Now</th>
          </tr>
        </thead>
        <tbody>
          {t.ranges.map((g) => (
            <tr key={g.f}>
              <td className="l">{F[g.f].label}</td>
              <td className="l">{binLabel(g.f, g.cond)}</td>
              <td>{g.dev.n}</td><td>{g.dev.k}</td><td><b>{pct(g.dev.rate, 1)}</b></td><td>{pct(g.base_dev, 1)}</td>
              <td className={g.lift > 0 ? "sg-up" : "sg-down"}>{pts(g.lift)}</td><td>{ci(g.dev.ci)}</td>
              <td>{g.test.n}</td><td>{pct(g.test.rate, 1)}</td><td>{pct(g.base_test, 1)}</td>
              <td className="l">{g.reliable ? <span className="sg-badge ok">reliable</span> : <span className="sg-badge warn">{g.flags.join("; ")}</span>}</td>
              <td>{t.current.in_range[g.f] ? "✓" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ml-note">
        For each input, the contiguous run of its deciles with the best confidence-adjusted success rate (Wilson lower
        bound on the effective sample size; at least {r.summary.min_n} K lines), found on train + validation only and
        then checked unchanged on the test period. Intervals: moving-block bootstrap (blocks of 20 K lines), because
        neighbouring K lines share most of their 10-K outcome window. Reliable = interval above the base rate and a
        higher-than-base test rate on at least 20 test K lines.
      </p>
    </>
  );
}

function SetupsView({ r, t, overlay, onOverlay }: { r: SignalResult; t: TargetResult; overlay: SigOverlay; onOverlay: (o: SigOverlay) => void }) {
  if (!t.setups.length) return <p className="ml-note">No combination beat the base rate with enough K lines on train + validation.</p>;
  return (
    <>
      <div className="bt-trades sg-setups">
        <table className="grid sg-small">
          <thead>
            <tr>
              <th>#</th><th className="l">Conditions (all true)</th><th>K lines</th><th>Rate</th><th>95% interval</th>
              <th>Improvement</th><th>Test</th><th>Test rate</th>
              {TARGETS.map((m) => <th key={m}>P +{m}</th>)}<th>K to +{t.mult}</th><th>MFE</th><th>MAE</th><th title="worst low before the target was reached (whole window if never)">MAE first</th><th>Stable</th>
              <th className="l">Status</th><th>Now</th><th>Chart</th>
            </tr>
          </thead>
          <tbody>
            {t.setups.map((s, i) => (
              <tr key={s.id} className={overlay.setup === s.id ? "sg-row-sel" : ""}>
                <td>{i + 1}</td>
                <td className="l sg-conds">{s.text.map((c, j) => <span key={j}>{j ? "AND " : ""}{c}</span>)}</td>
                <td>{s.dev.n}</td><td><b>{pct(s.dev.rate, 1)}</b></td><td>{ci(s.dev.ci)}</td>
                <td className="sg-up">{pts(s.lift)}</td>
                <td>{statCell(s.test)}</td><td>{pct(s.test.rate, 1)} <small>vs {pct(s.base_test)}</small></td>
                {s.p.map((p, j) => <td key={j}>{pct(p)}</td>)}
                <td>{s.bars[r.targets.indexOf(t)]?.toFixed(1) ?? "—"}</td>
                <td>+{s.mfe.toFixed(2)}</td><td>−{s.mae.toFixed(2)}</td><td>−{(s.mae_before ?? 0).toFixed(2)}</td>
                <td title="train + validation thirds where the setup beat that third's base rate">{s.stable[0]}/{s.stable[1]}</td>
                <td className="l"><span className={`sg-badge ${s.status === "confirmed" ? "ok" : "warn"}`}>{s.status}</span></td>
                <td>{s.current ? <b className="sg-up">✓</b> : ""}</td>
                <td>
                  <input type="radio" name="sg-setup" checked={overlay.setup === s.id}
                    onChange={() => onOverlay({ ...overlay, setup: s.id })} aria-label="Show this setup on the chart" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {overlay.setup && <button className="btn btn-ghost sg-mt" onClick={() => onOverlay({ ...overlay, setup: null })}>Hide setup on chart</button>}
      <p className="ml-note">
        Combinations of up to 3 conditions taken from 30 shallow decision trees grown on train + validation (no
        test-period data) over the most important inputs only (fewer candidates, fewer false finds), each pruned while that did not lower its confidence-adjusted rate, near-duplicates removed.
        Ranked: confirmed on the test period first, then by the lower bound of the train + validation rate. Rate and
        interval = train + validation; P +m, K lines to target, MFE / MAE = all labelled history. MFE / MAE: best high /
        worst low within {r.horizon} K lines, in ATR; MAE first = worst low before the target was touched (the K line that
        touched it excluded, since its high / low order is unknown). Few test cases → treat as unconfirmed.
      </p>
    </>
  );
}

// ---------------------------------------------------------------------------------------------- chart / performance

function ChartView({ r, t, overlay, onOverlay, matches }: {
  r: SignalResult; t: TargetResult; overlay: SigOverlay; onOverlay: (o: SigOverlay) => void; matches: boolean;
}) {
  const set = (k: keyof SigOverlay) => (e: React.ChangeEvent<HTMLInputElement>) => onOverlay({ ...overlay, [k]: e.target.checked });
  const setup = t.setups.find((s) => s.id === overlay.setup);
  const n = (k: number) => r.chart.y[r.targets.indexOf(t)].filter((v) => v === k).length;
  const hi = r.chart.oos[r.targets.indexOf(t)].filter((p) => p !== null && p >= t.threshold).length;
  return (
    <>
      {!matches && <div className="ml-check warn">The chart shows another symbol or interval, so nothing is drawn. Switch back to {r.symbol} · {TF_LABEL[r.timeframe as Timeframe] ?? r.timeframe}.</div>}
      <div className="sg-overlays">
        <label><input type="checkbox" checked={overlay.success} onChange={set("success")} /><i className="sg-mk circle" style={{ background: SIG_COLORS.hit }} />
          Reached +{t.mult} ATR <small>actual outcome · {n(1).toLocaleString()} K lines</small></label>
        <label><input type="checkbox" checked={overlay.failure} onChange={set("failure")} /><i className="sg-mk circle" style={{ background: SIG_COLORS.miss }} />
          Did not reach <small>actual outcome · {n(0).toLocaleString()} K lines</small></label>
        <label><input type="checkbox" checked={overlay.high} onChange={set("high")} /><i className="sg-mk arrow" style={{ borderBottomColor: SIG_COLORS.model }} />
          Model: high probability <small>out-of-sample P ≥ {pct(t.threshold)} · {hi} K lines</small></label>
        <label><input type="checkbox" checked={!!overlay.setup} disabled={!t.setups.length}
          onChange={(e) => onOverlay({ ...overlay, setup: e.target.checked ? t.setups[0]?.id ?? null : null })} />
          <i className="sg-mk square" style={{ background: SIG_COLORS.setup }} />
          Setup matches <small>{setup ? setup.text.join(" AND ") : "pick one in Setups"}</small></label>
        <label><input type="checkbox" checked={overlay.divergence} onChange={set("divergence")} /><i className="sg-mk arrow" style={{ borderBottomColor: SIG_COLORS.div }} />
          Bullish divergence (confirmed) <small>{r.divergences.length} in this history</small></label>
        <label><input type="checkbox" checked={overlay.levels} onChange={set("levels")} /><i className="sg-mk line" />
          Target levels of the latest K line <small>solid = +{t.mult} ATR</small></label>
      </div>
      <p className="ml-note">
        Circles below the bars are what actually happened (known for every labelled K line, train or test). Black
        arrows are the model's out-of-sample picks only: walk-forward validation K lines (each predicted by a model
        trained before it) and the untouched test period; the first training K lines have no out-of-sample
        prediction. Hover a marked K line for its inputs, outcome and time to target. Only K lines loaded on the chart
        are drawn; pick a longer range to see more of the {r.summary.labelled.toLocaleString()} analysed K lines
        ({r.summary.train.start} → {r.summary.test.end}).
      </p>
    </>
  );
}

function MetricsTable({ rows }: { rows: [string, Metrics][] }) {
  const line = (label: string, f: (m: Metrics) => string) => (
    <tr><td className="l">{label}</td>{rows.map(([n, m]) => <td key={n}>{f(m)}</td>)}</tr>
  );
  return (
    <table className="grid sg-small">
      <thead><tr><th className="l">Metric</th>{rows.map(([n]) => <th key={n}>{n}</th>)}</tr></thead>
      <tbody>
        {line("K lines", (m) => m.n.toLocaleString())}
        {line("Positives / negatives", (m) => `${m.pos} / ${m.neg}`)}
        {line("Base rate", (m) => pct(m.base, 1))}
        {line("Accuracy", (m) => pct(m.accuracy, 1))}
        {line("Precision (model-selected rate)", (m) => pct(m.precision, 1))}
        {line("Improvement over base", (m) => pts(m.lift))}
        {line("Recall", (m) => pct(m.recall, 1))}
        {line("F1", (m) => (m.f1 === null ? "—" : m.f1.toFixed(3)))}
        {line("ROC-AUC", (m) => (m.auc === null ? "—" : m.auc.toFixed(3)))}
        {line("PR-AUC", (m) => (m.pr_auc === null ? "—" : `${m.pr_auc.toFixed(3)} (base ${m.base.toFixed(3)})`))}
        {line("Brier (base-rate Brier)", (m) => `${m.brier.toFixed(4)} (${m.brier_base.toFixed(4)})`)}
        {line("K lines selected", (m) => m.selected.toLocaleString())}
      </tbody>
    </table>
  );
}

function PerformanceView({ r, t }: { r: SignalResult; t: TargetResult }) {
  const sel = t.models.find((m) => m.selected)!;
  const c = t.test.confusion;
  return (
    <>
      <div className="ml-section">Model comparison (+{t.mult} ATR)</div>
      <table className="grid sg-small sg-wide">
        <thead>
          <tr>
            <th className="l">Model</th><th className="l">Chosen settings</th><th>CV log loss</th><th>CV AUC per fold</th>
            <th>CV AUC mean ± sd</th><th>Test AUC</th><th>Test PR-AUC</th><th>Test Brier</th><th>Test precision</th><th />
          </tr>
        </thead>
        <tbody>
          {t.models.map((m) => (
            <tr key={m.family} className={m.selected ? "sg-row-sel" : ""}>
              <td className="l">{FAMILY_LABEL[m.family]}</td><td className="l">{m.config}</td>
              <td>{m.cv_logloss.toFixed(4)} <small>base {m.base_logloss.toFixed(4)}</small></td>
              <td>{m.cv_auc.map((a) => (a === null ? "—" : a.toFixed(2))).join(" · ")}</td>
              <td>{m.cv_auc_mean === null ? "—" : `${m.cv_auc_mean.toFixed(3)} ± ${m.cv_auc_sd!.toFixed(3)}`}</td>
              <td>{m.test.auc?.toFixed(3) ?? "—"}</td><td>{m.test.pr_auc?.toFixed(3) ?? "—"}</td>
              <td>{m.test.brier.toFixed(4)}</td><td>{pct(m.test.precision, 1)} <small>vs {pct(m.test.base)}</small></td>
              <td>{m.selected ? <b>selected</b> : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ml-note">Selection uses only train + validation: three walk-forward folds
        ({r.summary.folds.map((f, i) => `fold ${i + 1}: trained ${f.train.start} → ${f.train.end} (${f.train.n}), validated ${f.val.start} → ${f.val.end}`).join("; ")}),
        each trained on at most {r.summary.max_train.toLocaleString()} K lines before its window with a {r.summary.purge}-K purge, inputs
        selected on that fold's training rows only. Boosting round counts are picked on these folds (early stopping).
        {" "}{t.selection_note}. The test columns were computed afterwards (models refitted on {r.summary.fit_window.start} →{" "}
        {r.summary.fit_window.end}) and did not influence the choice.</p>
      <p className="ml-note">Inputs of the test-period model: {t.selection.feats.length} of {t.selection.candidates} kept
        ({t.selection.dropped.missing} &gt; 30% missing, {t.selection.dropped.low_variance} nearly constant,{" "}
        {t.selection.dropped.redundant} redundant with a more informative input, {t.selection.dropped.capped} beyond the
        cap by mutual information): {t.selection.feats.map((f) => F[f].label).join(", ")}.</p>
      {r.summary.missing.length > 0 && (
        <p className="ml-note">Missing values (share of eligible K lines): {r.summary.missing.slice(0, 12).map((m) => `${F[m.f].label} ${pct(m.share, 1)}`).join(", ")}
          {r.summary.missing.length > 12 ? ` and ${r.summary.missing.length - 12} more` : ""}. Trees send missing values one way; the logistic model uses the training mean.</p>
      )}

      <div className="ml-section">Train / validation / test — {FAMILY_LABEL[sel.family]}, threshold {pct(t.threshold, 1)}</div>
      <MetricsTable rows={[["Train + val (in-sample)", sel.train], ["Validation (fold 3)", sel.val], ["Test (out of sample)", sel.test]]} />

      <div className="sg-perf">
        <div>
          <div className="ml-section">Confusion matrix (test)</div>
          <table className="grid sg-cm">
            <thead><tr><th /><th>Reached</th><th>Not reached</th></tr></thead>
            <tbody>
              <tr><th className="l">Predicted yes</th><td className="ok">{c.tp}</td><td>{c.fp}</td></tr>
              <tr><th className="l">Predicted no</th><td>{c.fn}</td><td className="ok">{c.tn}</td></tr>
            </tbody>
          </table>
          <p className="ml-note">Predicted yes = P ≥ {pct(t.threshold, 1)}: the top 20% of the out-of-fold validation
            predictions (a precision-oriented cut that adapts to how common the target is, instead of 50%).</p>
        </div>
        <XYChart title="ROC curve (test)" xLabel="False positive rate" yLabel="True positive rate"
          series={{ points: t.test.roc, label: "ROC" }} reference="diagonal"
          fmt={([a, b]) => `FPR ${pct(a)} · TPR ${pct(b)}`} />
        <XYChart title="Precision–recall (test)" xLabel="Recall" yLabel="Precision"
          series={{ points: t.test.pr, label: "PR" }} reference={{ y: t.test.base, label: `base ${pct(t.test.base)}` }}
          fmt={([a, b]) => `recall ${pct(a)} · precision ${pct(b)}`} />
        <XYChart title="Calibration (test)" xLabel="Predicted probability" yLabel="Observed rate"
          series={{ points: t.test.calibration.map((b) => [b.avg_p, b.rate]), label: "calibration", dots: true,
            sizes: t.test.calibration.map((b) => 3 + Math.sqrt(b.n) / 3) }} reference="diagonal"
          fmt={(_, i) => { const b = t.test.calibration[i]; return `predicted ${pct(b.avg_p)} · observed ${pct(b.rate)} · ${b.n} K lines`; }} />
      </div>
      <p className="ml-note">Walk-forward stability: CV AUC per fold above (a model whose AUC swings from fold to fold is
        not stable). Calibration dots are sized by the number of K lines.</p>
    </>
  );
}

// ---------------------------------------------------------------------------------------------- panel

interface Props {
  sig: SignalApi;
  overlay: SigOverlay;
  onOverlay: (o: SigOverlay) => void;
  chart: { symbol: string; timeframe: Timeframe; extended: boolean };
  matches: boolean;
  /** open the Backtest of this result (null while there is no result) */
  onBacktest: (() => void) | null;
  backtestOn: boolean;
}

export function SignalPanel({ sig, overlay, onOverlay, chart, matches, onBacktest, backtestOn }: Props) {
  const [tab, setTab] = useState<Tab>("overview");
  const r = sig.result;
  if (!r && !sig.stage && !sig.error) return null;
  const k = overlay.target, t = r?.targets[k];
  const tf = r ? TF_LABEL[r.timeframe as Timeframe] ?? r.timeframe : "";
  return (
    <section className="card ml-card" id="ml-analysis">
      <div className="card-title">
        <h2>
          Analysis{" "}
          {r && <small>{r.symbol} · {tf} K lines · high reaches +1.5 to +3 ATR within {r.horizon} K lines</small>}
        </h2>
        <div className="ct-right">
          {r && (
            <div className="seg" role="group" aria-label="ATR target">
              {TARGETS.map((m, j) => (
                <button key={m} className={j === k ? "on" : ""} onClick={() => onOverlay({ ...overlay, target: j, setup: null })}>+{m} ATR</button>
              ))}
            </div>
          )}
          {onBacktest && (
            <button className={`btn ${backtestOn ? "btn-ghost" : "btn-outline"}`} onClick={onBacktest}
              title="Mark the entries this analysis would have taken on the K lines and check their actual returns">
              {backtestOn ? "Backtest shown ↓" : "Backtest"}
            </button>
          )}
          <button className="btn btn-ghost" onClick={sig.clear}>Clear</button>
        </div>
      </div>

      {sig.stage && (
        <div className="ml-loading">
          <div className="spinner" />
          {sig.stage === "loading" ? "Loading completed K lines and VIX…"
            : sig.progress ? `${sig.progress.step ?? "Training"} (${Math.min(sig.progress.done + 1, sig.progress.total)} of ${sig.progress.total})…`
            : "Training on this device…"}{" "}
          {sig.startedAt && <Elapsed since={sig.startedAt} />}
        </div>
      )}
      {sig.error && !sig.stage && <div className="ml-check warn">{sig.error}</div>}

      {r && t && !sig.stage && (
        <div className="ml-body">
          {(r.symbol !== chart.symbol || r.timeframe !== chart.timeframe) && (
            <div className="ml-check warn">Computed for {r.symbol} {tf}, not the chart now ({chart.symbol} {TF_LABEL[chart.timeframe]}).
              Press <b>Analysis</b> again for the current chart.</div>
          )}
          <nav className="sg-tabs" role="tablist">
            {TABS.map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>
            ))}
          </nav>

          {tab === "overview" && (
            <>
              <Summary r={r} cached={sig.cached} />
              {!r.targets.some((q) => reliability(q).ok) && (
                <div className="ml-check warn">
                  <b>No statistically reliable setup was discovered.</b> For every ATR target the selected model was weak or no
                  better than the base rate on the untouched test period, so its probabilities add little to the historical
                  success rates below. Setups and ranges are listed for research only.
                </div>
              )}
              <div className="ml-section">Qualified K lines per target</div>
              <Outcomes r={r} />
              <div className="ml-section">Latest completed K line ({r.current.date}): probability of reaching each target</div>
              <Prediction r={r} k={k} onTarget={(j) => onOverlay({ ...overlay, target: j, setup: null })} />
              <div className="ml-section">What the analysis found (+{t.mult} ATR)</div>
              <Findings r={r} t={t} />
              <Contributions t={t} />
              <div className="ml-grid2">
                <div>
                  <div className="ml-section">Latest K line vs the optimal ranges (+{t.mult} ATR)</div>
                  <Alignment r={r} t={t} />
                </div>
                <div>
                  <div className="ml-section">Matching setups</div>
                  {t.setups.filter((s) => s.current).length ? (
                    <ul className="sg-match">
                      {t.setups.filter((s) => s.current).map((s) => (
                        <li key={s.id}>{s.text.join(" AND ")} — {pct(s.dev.rate)} on {s.dev.n} K lines, test {pct(s.test.rate)} on {s.test.n}
                          {" "}<span className={`sg-badge ${s.status === "confirmed" ? "ok" : "warn"}`}>{s.status}</span></li>
                      ))}
                    </ul>
                  ) : <p className="ml-note">The latest K line matches none of the discovered setups for +{t.mult} ATR.</p>}
                  <div className="ml-section">Similar past conditions</div>
                  <Similar r={r} />
                </div>
              </div>
            </>
          )}
          {tab === "importance" && <ImportanceView r={r} t={t} />}
          {tab === "dependence" && <DependenceView r={r} t={t} />}
          {tab === "ranges" && <RangesView r={r} t={t} />}
          {tab === "setups" && <SetupsView r={r} t={t} overlay={overlay} onOverlay={onOverlay} />}
          {tab === "chart" && <ChartView r={r} t={t} overlay={overlay} onOverlay={onOverlay} matches={matches} />}
          {tab === "performance" && <PerformanceView r={r} t={t} />}

          <p className="ml-note sg-foot">
            Logistic regression, random forest, XGBoost-style and LightGBM-style gradient boosting, re-implemented for the
            browser and trained on this device (not the xgboost / lightgbm / shap libraries); SHAP = exact TreeSHAP (linear
            SHAP for the logistic model). {r.summary.labelled.toLocaleString()} eligible K lines of {r.summary.scanned.toLocaleString()}{" "}
            scanned (the forming K line is never used; warm-up K lines are extra). Inputs use only data up to each K line;
            VIX: {r.summary.vix_rule}. Statistical research output, not investment advice.
          </p>
        </div>
      )}
    </section>
  );
}
