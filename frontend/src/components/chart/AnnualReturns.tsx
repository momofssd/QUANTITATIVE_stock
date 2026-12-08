/** Strip under the chart: the symbol's return in each of the last 10 calendar years (current year = YTD, live). */
import { ANNUAL_YEARS, type YearReturn } from "../../hooks/useAnnualReturns";
import { dirClass, pct, price } from "../../lib/format";

interface Props {
  rows: YearReturn[] | null;
  loading: boolean;
  /** the year shown on the chart (its card is highlighted), null = none */
  active?: number | null;
  /** a card clicked: show that calendar year on the chart (the year in progress: Jan 1 to now) */
  onPick?: (year: number, ytd: boolean) => void;
}

export function AnnualReturns({ rows, loading, active = null, onPick }: Props) {
  if (!rows?.length) {
    return loading ? <div className="annual"><span className="annual-k">Annual return</span>
      <span className="note"><span className="spinner spinner-sm" /> loading…</span></div> : null;
  }
  const max = Math.max(...rows.map((r) => Math.abs(r.pct)), 1);
  const full = rows.filter((r) => r.partial !== "ytd");
  const avg = full.length ? full.reduce((s, r) => s + r.pct, 0) / full.length : null;
  // compound annual growth over the full years shown
  const cagr = full.length
    ? (Math.pow(full.reduce((g, r) => g * (1 + r.pct / 100), 1), 1 / full.length) - 1) * 100 : null;
  return (
    <div className="annual" aria-label={`Annual return, last ${ANNUAL_YEARS} years`}>
      <div className="annual-head">
        <span className="annual-k">Annual return · last {rows.length} years</span>
        {cagr !== null && (
          <span className="note" title="Full calendar years only (the year in progress is left out). Split-adjusted closes, dividends not included.">
            CAGR <b className={dirClass(cagr)}>{pct(cagr)}</b> · avg <b className={dirClass(avg)}>{pct(avg)}</b>
            {" "}· {full.filter((r) => r.pct > 0).length}/{full.length} up years
          </span>
        )}
      </div>
      <div className="annual-grid">
        {rows.map((r) => (
          <button type="button" key={r.year} className={`annual-cell ${dirClass(r.pct)}${active === r.year ? " on" : ""}`}
            aria-pressed={active === r.year} onClick={() => onPick?.(r.year, r.partial === "ytd")}
            title={`${r.year}${r.partial === "ytd" ? " (year to date)" : r.partial === "listed" ? " (from first trade)" : ""}: `
              + `${price(r.base)} → ${price(r.last)} · click to show ${r.partial === "ytd" ? "this year to date" : `${r.year}`} on the chart`}>
            <span className="annual-y">{r.year}{r.partial === "ytd" && <small> YTD</small>}{r.partial === "listed" && <small>*</small>}</span>
            <b>{pct(r.pct)}</b>
            <span className="annual-bar"><i style={{ width: `${(Math.abs(r.pct) / max) * 100}%` }} /></span>
          </button>
        ))}
      </div>
    </div>
  );
}
