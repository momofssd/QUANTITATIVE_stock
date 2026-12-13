/**
 * Optimization results, Avg return goal: each entry card's best level by the card's own average return over ROI_YEARS
 * picked years before the chart's end year - the worst, the best and two near the average annual yield (every K line
 * where it held, as a lot with your exits - the Avg return the card shows), with its win rate,
 * pullback and the Back Test's ROI with only that card checked beside it. No card is turned on or off and the combine
 * is kept; Apply loads the levels into the backtest.
 */
import { useState } from "react";
import { COND_LABEL, type CondKey, type CondWins, type StrategyOptions } from "../../strategy/custom";
import { AVG_MIN, ROI_YEARS, sameSearched, type PickedYear, type RoiCard, type RoiLevel, type RoiOptimal } from "../../strategy/optimize";
import { exitText } from "./Optimal";
import { levelText } from "./WinOptimal";
import { cls, sp } from "./ui";

const pct = (v: number) => `${v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(2)}%`;

function CardCells({ w }: { w: CondWins }) {
  const n = w.won + w.lost;
  return (
    <>
      <td>
        <b className={cls(w.avg)}>{w.avg === null ? "—" : sp(w.avg, 2)}</b>
        <small className="op-sub">{w.n} K line{w.n === 1 ? "" : "s"}{w.held ? ` · ${w.held} held` : ""}{w.n > 0 && w.n < AVG_MIN ? " · too few" : ""}</small>
      </td>
      <td title={`${w.won} won, ${w.lost} lost${w.open ? `, ${w.open} open` : ""}`}>
        {n ? `${Math.round((w.won / n) * 100)}%` : "—"}<small className="op-sub">{n ? `${w.won} of ${n}` : "none"}</small>
      </td>
      <td className={w.dip !== null && w.dip < 0 ? "down" : ""}>{w.dip === null ? "—" : pct(w.dip)}</td>
    </>
  );
}

const ROLE: Record<PickedYear["role"], string> = { worst: "worst year", best: "best year", average: "near the average" };
const yearsText = (ys: PickedYear[]) => ys.map((y) => y.year).join(" · ");

const same = (a: RoiLevel | null, b: RoiLevel | null) => !!a && !!b && JSON.stringify(a.lv) === JSON.stringify(b.lv);
function status(q: RoiCard, base: number | null): { text: string; cls: string } {
  if (q.off) return { text: !q.best ? `Turned off · no level with ${AVG_MIN} K lines` : `Turned off · best ${sp(q.best.card.avg!, 2)} is not above a random entry (${base === null ? "—" : sp(base, 2)})`, cls: "down" };
  if (!q.best) return { text: `Kept · no level with ${AVG_MIN} K lines`, cls: "down" };
  if (same(q.best, q.current)) return { text: "Kept · already the best", cls: "" };
  return { text: `Changed${q.current ? ` from ${levelText(q.key, q.current.lv)}` : ""}`, cls: "up" };
}

interface Props {
  r: RoiOptimal;
  o: StrategyOptions;
  stale: boolean;
  onApply: (x: StrategyOptions) => void;
  before: StrategyOptions;
  onClose: () => void;
}

export function RoiOptimalPanel({ r, o, stale, onApply, before, onClose }: Props) {
  const [all, setAll] = useState(false);
  const loaded = sameSearched(o, r.o), changed = r.cards.filter((q) => q.best && !same(q.best, q.current)), offs = r.cards.filter((q) => q.off);
  const name = (k: CondKey) => `${COND_LABEL[k]}${o.conds[k] ? "" : " (off)"}`;
  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization · avg return</b>
        <span className="op-meta">each card's levels judged alone · {r.tried} backtests · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: for each entry card, the level with the highest <b>Avg return</b> - the card's own number: every K line where
        it held, as a lot with your exits ({exitText(o)}), sold or still held. Ties go to the higher win rate, then more K
        lines; a level that held on fewer than {AVG_MIN} K lines ranks last. A checked card is <b>turned off</b> when its best
        Avg return is not above a <b>random entry</b> - a lot bought at every K line of those years with your exits:
        {" "}<b>{r.base === null ? "—" : sp(r.base, 2)}</b> - or no level reaches {AVG_MIN} K lines. No card is turned on
        (unchecked cards get their best level too, for when you check them).
        Judged on {ROI_YEARS} years picked from the whole history before {r.pick.left} ({r.pick.left} left out) by the
        ticker&apos;s annual yield (buy and hold, last close to last close): the worst year, the best year and the
        {" "}{ROI_YEARS - 2} nearest the average - {r.range.k.toLocaleString()} K lines, whatever range the chart shows, so the numbers
        here can differ from the card&apos;s. Nothing is held back, so the best level is the best in these years, not a forecast.
      </p>
      <div className="op-years">
        {r.pick.years.map((y) => (
          <span key={y.year} className={`op-year op-year-${y.role}`}>
            <b>{y.year}</b>
            <span className={y.ret < 0 ? "down" : "up"}>{sp(y.ret, 1)}</span>
            <small>{ROLE[y.role]}</small>
          </span>
        ))}
        <small className="op-years-t">Average annual yield {sp(r.pick.avg, 1)} over {r.pick.of} full years ({r.pick.first}–{r.pick.last})</small>
      </div>
      {(stale || o.target !== r.o.target || o.stop !== r.o.stop || o.hold !== r.o.hold) && (
        <div className="ml-check warn">The exits, another kept setting or the chart's date range changed since this search (each card's numbers depend on them): press Optimization again.</div>
      )}

      <div className="op-pick">
        <div>
          <b>{changed.length ? `New levels: ${changed.map((q) => `${COND_LABEL[q.key]} ${levelText(q.key, q.best!.lv)}`).join(" · ")}` : "Every card's level is already its best"}</b>
          {offs.length > 0 && <b className="op-off">Turned off (no edge over a random entry, {r.base === null ? "—" : sp(r.base, 2)}): {offs.map((q) => COND_LABEL[q.key]).join(" · ")}</b>}
          <span className="op-sub">Exits kept as set{offs.length ? "; Undo turns them back on" : ""}.</span>
        </div>
        {(changed.length > 0 || offs.length > 0) && (loaded ? (
          <span className="op-applied-box">
            <span className="op-applied">✓ Loaded into the backtest</span>
            {!sameSearched(before, r.o) && <button className="btn btn-ghost op-apply" onClick={() => onApply(before)}
              title="Put back the levels you had before the search">Undo</button>}
          </span>
        ) : <button className="btn btn-primary op-apply" onClick={() => onApply(r.o)}>Apply</button>)}
      </div>

      <div className="table-scroll">
        <table className="grid sg-small op-table op-win">
          <thead>
            <tr>
              <th rowSpan={2} className="l">Card</th><th rowSpan={2} className="l">Level</th>
              <th colSpan={3} className="op-grp">The card, in {yearsText(r.pick.years)}</th>
              <th colSpan={2} className="op-grp op-chk" title="each picked year run on its own (a fresh start each year): buys added up, ROI the average of the years">Back Test, this card alone, each year</th>
              <th rowSpan={2} className="l">Result</th>
            </tr>
            <tr><th>Avg return</th><th>Win rate</th><th>Avg pullback</th><th className="op-chk">Buys</th><th>ROI (avg of the years)</th></tr>
          </thead>
          <tbody>
            {r.cards.flatMap((q) => {
              const st = status(q, r.base);
              const rows = all ? q.levels : [q.best, q.current].filter((l, j, a): l is RoiLevel => !!l && a.indexOf(l) === j);
              if (!rows.length) return [(
                <tr key={q.key}><td className="l"><b>{name(q.key)}</b></td><td className="l">—</td><td colSpan={5}>the card never held</td>
                  <td className={`l ${st.cls}`}>{st.text}</td></tr>
              )];
              return rows.map((l, j) => (
                <tr key={`${q.key}-${j}`} className={l === q.best ? "op-on" : ""}>
                  <td className="l">{j === 0 && <b>{name(q.key)}</b>}</td>
                  <td className="l">{levelText(q.key, l.lv)}
                    {(l === q.best || l === q.current) && <small className="op-sub">{[l === q.best && "best", l === q.current && "yours"].filter(Boolean).join(" · ")}</small>}</td>
                  <CardCells w={l.card} />
                  <td>{l.search.buys}</td>
                  <td className={cls(l.search.roi)}>{l.search.roi === null ? "—" : sp(l.search.roi, 1)}</td>
                  <td className={`l ${l === q.best || (!q.best && j === 0) ? st.cls : ""}`}>{l === q.best || (!q.best && j === 0) ? st.text : ""}</td>
                </tr>
              ));
            })}
          </tbody>
        </table>
      </div>
      <p className="ml-note">
        <button className="link" onClick={() => setAll(!all)}>{all ? "Show only each card's best level and yours" : "Show every level tried"}</button>
        {" "}· Avg return, win rate and pullback are the card's own numbers: every K line where it held, each as its own lot
        (the card's "K lines"). Buys and ROI are the Back Test with only that card checked - fewer buys when the Stronger
        reading or max lots skip some. The years are picked again from the chart's end year (move it and press Optimization again).
        Without trading costs; past results on one symbol, not advice.
      </p>
    </div>
  );
}
