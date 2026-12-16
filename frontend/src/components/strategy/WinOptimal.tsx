/**
 * Optimization results, win-rate goal: each entry card's best level by its win rate over the picked years (pickYears:
 * the worst, the best and those nearest the average annual yield). One below WIN_MIN is marked; no card is turned on or
 * off.
 * Apply loads the levels into the backtest (the cards checked, exits and everything else are unchanged).
 */
import { useState } from "react";
import {
  COND_LABEL, convSetLabel, macdSetLabel, WIN_DROP_LONG, WIN_DROP_SHORT, WIN_LONG, WIN_REACH, WIN_SHORT, type CondKey, type CondWins, type StrategyOptions,
} from "../../strategy/custom";
import { leftText, MIN_BUYS, sameSearched, WIN_MIN, winRate, type WinCard, type WinLevel, type WinOptimal } from "../../strategy/optimize";
import { entryText, exitText } from "./Optimal";
import { cls, PickedYears, sp } from "./ui";

/** One level of a card in words: "2.5 SD (close)", "≤ 30", "7/21/5 P95", "+20% vs 5 K". */
export function levelText(k: CondKey, lv: Partial<StrategyOptions>): string {
  if (k === "bb") return `${lv.bbK} SD (${lv.bbPrice})`;
  if (k === "rsi") return `≤ ${lv.rsiLevel}`;
  if (k === "macd") return `${macdSetLabel(lv.macdSet!)} P${lv.macdPct}`;
  if (k === "conv") return `EMA ${convSetLabel(lv.convSet!)}, score ≥ ${lv.convMin}${lv.convTrend === "off" ? "" : `, > SMA ${lv.convTrend === "both" ? "50 & 200" : lv.convTrend}`}`;
  return `+${lv.vixRise}% vs ${lv.vixDays} K`;
}

const pct = (v: number) => `${Math.round(v * 100)}%`;

function Rate({ w }: { w: CondWins }) {
  const n = w.won + w.lost, r = winRate(w);
  return (
    <td title={`${w.won} won, ${w.lost} lost${w.open ? `, ${w.open} open (too little history after them)` : ""}`}>
      {n ? <b className={r === null ? "" : r >= WIN_MIN ? "up" : "down"}>{pct(w.won / n)}</b> : "—"}
      <small className="op-sub">{n ? `${w.won} of ${n}` : "none"}{n > 0 && n < MIN_BUYS ? " · too few" : ""}</small>
    </td>
  );
}

function LevelCells({ l }: { l: WinLevel }) {
  return (
    <>
      <Rate w={l.search} />
      <td className={cls(l.search.avg)}>{sp(l.search.avg, 2)}</td>
    </>
  );
}

function status(q: WinCard): { text: string; cls: string } {
  if (!q.best) return { text: `Kept · fewer than ${MIN_BUYS} K lines`, cls: "down" };
  if (!q.on) return { text: `Below ${pct(WIN_MIN)}`, cls: "down" };
  return { text: `${pct(WIN_MIN)} or more`, cls: "up" };
}

interface Props {
  r: WinOptimal;
  o: StrategyOptions;
  stale: boolean;
  onApply: (x: StrategyOptions) => void;
  before: StrategyOptions;
  onClose: () => void;
}

export function WinOptimalPanel({ r, o, stale, onApply, before, onClose }: Props) {
  const [all, setAll] = useState(false);
  const found = r.cards.filter((q) => q.best);
  const loaded = sameSearched(o, r.o);
  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization · win rate</b>
        <span className="op-meta">each card's levels judged on their own · {r.tried} levels · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: for each entry card, the level with the highest <b>win rate</b> (at least {MIN_BUYS} K lines
        judged; a card with none keeps its level). No card is turned on or off - a best level below <b>{pct(WIN_MIN)}</b> is marked.
        Win rate: every K line where the condition held, as if bought there - won if it reaches +{WIN_REACH} ATR within {WIN_SHORT} K
        lines or its take profit sells it at a profit (your exits: {exitText(o)}), else won only if it never drops below
        −{WIN_DROP_SHORT} ATR within {WIN_SHORT} K lines and −{WIN_DROP_LONG} ATR within {WIN_LONG}.
        Judged on {r.pick.years.length} years picked from {r.pick.first}–{r.pick.last} ({leftText(r.pick.end)} left out) by the
        ticker&apos;s annual yield (buy and hold): the worst year, the best year and the {r.pick.years.length - 2} nearest the
        average - {r.range.k.toLocaleString()} K lines, whatever range the chart shows.
      </p>
      <PickedYears pick={r.pick} />
      {(stale || o.target !== r.o.target || o.stop !== r.o.stop || o.hold !== r.o.hold) && (
        <div className="ml-check warn">The exits, another kept setting or the chart's date range changed since this search (win rates depend on them): press Optimization again.</div>
      )}

      <div className="op-pick">
        <div>
          {found.length ? <b>Levels: {entryText(r.o)}</b> : <b>No card had {MIN_BUYS} K lines judged: nothing changed</b>}
          <span className="op-sub">
            {found.length ? `${r.cards.some((q) => q.best && !q.on) ? `Below ${pct(WIN_MIN)}: ${r.cards.filter((q) => q.best && !q.on).map((q) => COND_LABEL[q.key]).join(", ")}. ` : ""}Cards on / off, combine (${o.combine === "any" ? "any one" : "all"}) and exits kept as set.`
              : "Your settings are unchanged. Try other exits (the take profit counts toward a win)."}
          </span>
        </div>
        {found.length > 0 && (loaded ? (
          <span className="op-applied-box">
            <span className="op-applied">✓ Loaded into the backtest</span>
            {!sameSearched(before, r.o) && <button className="btn btn-ghost op-apply" onClick={() => onApply(before)}
              title="Put back the entry conditions you had before the search">Undo</button>}
          </span>
        ) : <button className="btn btn-primary op-apply" onClick={() => onApply(r.o)}>Apply</button>)}
      </div>

      <div className="table-scroll">
        <table className="grid sg-small op-table op-win">
          <thead>
            <tr>
              <th rowSpan={2} className="l">Card</th><th rowSpan={2} className="l">Level</th>
              <th colSpan={2} className="op-grp">The card, in {r.pick.years.map((y) => y.year).join(" · ")}</th>
              <th rowSpan={2} className="l">Result</th>
            </tr>
            <tr><th>Win rate</th><th>Avg return</th></tr>
          </thead>
          <tbody>
            {r.cards.flatMap((q) => {
              const st = status(q);
              const rows = (all ? q.levels : q.best ? [q.best] : []);
              if (!rows.length) return [(
                <tr key={q.key}><td className="l"><b>{COND_LABEL[q.key]}</b></td><td className="l">—</td><td colSpan={2}>no K line held</td>
                  <td className={`l ${st.cls}`}>{st.text}</td></tr>
              )];
              return rows.map((l, j) => (
                <tr key={`${q.key}-${j}`} className={l === q.best && q.on ? "op-on" : ""}>
                  <td className="l">{j === 0 && <b>{COND_LABEL[q.key]}</b>}</td>
                  <td className="l">{levelText(q.key, l.lv)}{l === q.best && all && <small className="op-sub">best</small>}</td>
                  <LevelCells l={l} />
                  <td className={`l ${l === q.best ? st.cls : ""}`}>{l === q.best ? st.text : ""}</td>
                </tr>
              ));
            })}
          </tbody>
        </table>
      </div>
      <p className="ml-note">
        <button className="link" onClick={() => setAll(!all)}>{all ? "Show only each card's best level" : "Show every level tried"}</button>
        {" "}· Each card is judged alone (the "any / all" combine does not change a card's win rate). Ties go to the level
        with more K lines judged; open K lines (too little history after them) are not counted. The best of several levels
        on one history is flattered, more so with few K lines - no promise for the years ahead.
        Avg return: the same K lines as lots with your exits, each on its own. Without trading costs; past results on one
        symbol, not advice.
      </p>
    </div>
  );
}
