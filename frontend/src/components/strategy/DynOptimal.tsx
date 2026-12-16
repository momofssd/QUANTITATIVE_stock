/** Dynamic compares complete portfolios, attributing each lot to its signal's SMA phase. */
import { COND_KEYS, PHASE_NAME, PHASE_TEXT, type PhaseSet, type StrategyOptions } from "../../strategy/custom";
import { leftText, STAGE_KEEP, type DynOptimal, type DynScore } from "../../strategy/optimize";
import { exitText, levelText } from "./Optimal";
import { cls, PickedYears, usd } from "./ui";

function Levels({ o, set }: { o: StrategyOptions; set: PhaseSet }) {
  const x = { ...o, ...set };
  return <>{COND_KEYS.filter((k) => o.conds[k]).map((k) => <span key={k} className="op-lv">{levelText(x, k)}</span>)}</>;
}

function Cells({ s }: { s: DynScore }) {
  return (
    <>
      <td>{s.buys}</td>
      <td className={cls(s.realized)}>{usd(s.realized)}</td>
      <td className={cls(s.unrealized)}>{usd(s.unrealized)}</td>
      <td><b className={cls(s.profit)}>{usd(s.profit)}</b></td>
    </>
  );
}

interface Props {
  r: DynOptimal;
  o: StrategyOptions;
  stale: boolean;
  onApply: (x: StrategyOptions) => void;
  before: StrategyOptions;
  onClose: () => void;
}

export function DynOptimalPanel({ r, o, stale, onApply, before, onClose }: Props) {
  const loaded = JSON.stringify(o.phases) === JSON.stringify(r.o.phases);
  const canUndo = JSON.stringify(before.phases) !== JSON.stringify(r.o.phases);
  const gain = r.all.profit - r.current.profit;
  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization · Dynamic</b>
        <span className="op-meta">Entry levels by phase · {r.tried.toLocaleString()} combinations · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Each close selects entry levels above both SMAs, between them, or below both. The search maximizes
        <b> realized plus unrealized profit</b> across all three phases. Each year starts fresh and values open lots
        and retained shares at its final close. The search excludes {leftText(r.pick.end)}.
      </p>
      <PickedYears pick={r.pick} />
      <p className="op-note"><b>Fixed exits for all phases</b> · {exitText(r.o)}</p>
      {stale && <div className="ml-check warn">Settings or dates changed. Run Optimization again to update these results.</div>}
      <div className="op-pick">
        <div>
          <b>Training profit <span className={cls(r.all.profit)}>{usd(r.all.profit)}</span></b>
          <span className="op-sub">Before {usd(r.current.profit)} · Change {usd(gain)} · {r.all.buys} buys</span>
        </div>
        {loaded ? (
          <span className="op-applied-box">
            <span className="op-applied">✓ Entries loaded into the backtest</span>
            {canUndo && <button className="btn btn-ghost op-apply" onClick={() => onApply(before)}>Undo</button>}
          </span>
        ) : <button className="btn btn-primary op-apply" onClick={() => onApply(r.o)}>Apply entries</button>}
      </div>
      <div className="table-scroll">
        <table className="grid sg-small op-table op-dyn">
          <thead>
            <tr>
              <th className="l">Signal phase</th><th className="l">Entry levels</th>
              <th>Buys</th><th>Realized</th><th>Unrealized</th><th>Total profit</th>
            </tr>
          </thead>
          <tbody>
            {r.phases.flatMap((q) => [
              <tr key={q.phase} className="op-on">
                <td className="l" title={PHASE_TEXT[q.phase]}><b>{PHASE_NAME[q.phase]}</b>
                  <small className="op-sub">{q.k ? `${q.k.toLocaleString()} K lines` : "No data · levels kept"}</small>
                </td>
                <td className="l op-exit"><Levels o={r.o} set={q.set} /></td>
                <Cells s={q.best} />
              </tr>,
              <tr key={`${q.phase}-was`}>
                <td className="l">Before</td>
                <td className="l op-exit"><Levels o={r.o} set={q.was} /></td>
                <Cells s={q.current} />
              </tr>,
            ])}
            <tr className="op-on"><td colSpan={2} className="l"><b>All phases</b></td><Cells s={r.all} /></tr>
            <tr><td colSpan={2} className="l">Before</td><Cells s={r.current} /></tr>
          </tbody>
        </table>
      </div>
      <p className="ml-note">
        The search tries each checked card twice per phase and keeps the best {STAGE_KEEP} combinations at each step.
        Each lot contributes to the phase where its signal fired. Use the excluded years to check performance on unseen data.
      </p>
    </div>
  );
}
