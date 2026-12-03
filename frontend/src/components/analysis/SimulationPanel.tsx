/**
 * Shared labels and the by-setup / by-strategy tables for the simulated strategies (computed by the server,
 * quant/portfolio.py; shown on the Backtests page):
 *   long-term    BUY L decisions (rebound AND reward >= 2x risk); every BUY adds a lot ($100 or 1 share), held -
 *                judged by its unrealized gain / loss at the last close
 *   short-term   BUY decisions (the model); each lot sold at its own profit-take or stop-loss, no time limit
 *   combined     both of them together, each lot by its own rule
 * Win rate and P&L are per lot, split by the setup of the BUY (rebound / trend) and by strategy.
 */
import type { BacktestStrategy, SimRun, SimSizing, SimTally, SimTrade } from "../../types/api";
import { dirCls, pct, usd } from "./util";

export const SIM_LABEL: Record<BacktestStrategy, string> = {
  long: "Long-term",
  short: "Short-term",
  combined: "Long-term + short-term",
};

/** What each strategy does. */
export const SIM_RULE: Record<BacktestStrategy, string> = {
  long: "BUY L decisions (rebound setup with reward ≥ 2× risk) · every BUY adds a lot · held, no sell rule - judged by "
    + "its unrealized gain / loss at the last close",
  short: "BUY decisions (the short-term model) · each lot sold at its profit-take or stop-loss, whichever comes first "
    + "- no time limit, held until one is hit",
  combined: "both strategies at once: every BUY L lot held, every BUY lot sold at its own profit-take / stop-loss",
};

export const SIZING_LABEL: Record<SimSizing, string> = { usd: "$100 per BUY", share: "1 share per BUY" };

export const EXIT_BY: Record<SimTrade["reason"], string> = {
  target: "Profit-take", stop: "Stop-loss", open: "Still holding",
};

function TallyRow({ name, t, all }: { name: string; t: SimTally; all?: boolean }) {
  return (
    <tr className={all ? "sim-all" : ""}>
      <td className="l">{all ? <b>{name}</b> : name}</td>
      <td>{t.lots}</td>
      <td>{t.closed}</td>
      <td className={t.win_rate !== null && t.win_rate >= 0.5 ? "up" : ""}><b>{pct(t.win_rate)}</b>{t.closed > 0 && <small> {t.wins}/{t.closed}</small>}</td>
      <td className={dirCls(t.realized_pnl)}>{t.closed ? usd(t.realized_pnl) : "—"}</td>
      <td className={dirCls(t.open_pnl)}>{t.open ? <>{usd(t.open_pnl)}<small> {t.open_up}/{t.open} up</small></> : "—"}</td>
      <td className={dirCls(t.total_pnl)}><b>{usd(t.total_pnl)}</b></td>
      <td className={dirCls(t.return_on_invested_pct)}>
        {t.return_on_invested_pct === null ? "—" : `${t.return_on_invested_pct > 0 ? "+" : ""}${t.return_on_invested_pct.toFixed(2)}%`}
      </td>
    </tr>
  );
}

const HEAD = (first: string) => (
  <thead>
    <tr>
      <th className="l">{first}</th><th>Lots</th><th>Sold</th><th>Win rate (sold)</th><th>Realized P&amp;L</th>
      <th>Unrealized (held)</th><th>Total P&amp;L</th><th>Return / $ invested</th>
    </tr>
  </thead>
);

export function BySetup({ run }: { run: SimRun }) {
  return (
    <div className="table-scroll sim-setups">
      <table className="grid">
        {HEAD("BUY setup")}
        <tbody>
          <TallyRow name="Rebound" t={run.by_setup.rebound} />
          <TallyRow name="Trend" t={run.by_setup.trend} />
          {run.by_setup.panic && run.by_setup.panic.lots > 0 && <TallyRow name="Panic selling" t={run.by_setup.panic} />}
          <TallyRow name="All BUYs" t={run.summary} all />
        </tbody>
      </table>
    </div>
  );
}

/** Long-term sizing by SMA: the lots bought below vs above the SMA. */
export function BySma({ run, length }: { run: SimRun; length: number }) {
  if (!run.by_sma) return null;
  return (
    <div className="table-scroll sim-setups">
      <table className="grid">
        {HEAD(`Long-term lots vs SMA ${length}`)}
        <tbody>
          <TallyRow name="Bought below the SMA (bigger lot)" t={run.by_sma.below} />
          <TallyRow name="Bought at / above the SMA (smaller lot)" t={run.by_sma.above} />
          <TallyRow name="All lots" t={run.summary} all />
        </tbody>
      </table>
    </div>
  );
}

export function ByStrategy({ run }: { run: SimRun }) {
  return (
    <div className="table-scroll sim-setups">
      <table className="grid">
        {HEAD("Strategy")}
        <tbody>
          <TallyRow name="Long-term (BUY L, held)" t={run.by_strategy.long} />
          <TallyRow name="Short-term (BUY, profit-take / stop-loss)" t={run.by_strategy.short} />
          <TallyRow name="Both together" t={run.summary} all />
        </tbody>
      </table>
    </div>
  );
}
