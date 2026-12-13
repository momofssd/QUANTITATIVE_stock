/**
 * Optimization results, Best combo goal: which entry cards to use - one card alone, or 2 to 4 met together - ranked by
 * the cards' own win rate (every K line where it fires) over the whole history before the current year. Every combination at
 * COMBO_QUALIFY or more (with COMBO_MIN K lines judged) qualifies; Apply loads all of them together as combination rules (a
 * buy when any one fires). A row's own Apply loads that one combination instead.
 */
import { useState } from "react";
import { COND_KEYS, COND_SHORT, condNum, rulesOf, ruleText, WIN_DROP_LONG, WIN_DROP_SHORT, WIN_LONG, WIN_REACH, WIN_SHORT, type StrategyOptions } from "../../strategy/custom";
import { COMBO_MIN, COMBO_QUALIFY, COMBO_WINDOWS, comboText, sameSearched, type ComboOptimal, type ComboRow } from "../../strategy/optimize";
import { exitText, LEVEL_KEYS, levelText } from "./Optimal";
import { cls, sp } from "./ui";

const LIST = 15;
const pc = (v: number) => `${(v * 100).toFixed(1)}%`;
/** settings in words: "RSI alone" / "BB or RSI or MACD (any one)" / "RSI + MACD, within 3 K" / "3 rules (any one)" */
const yoursText = (x: ComboRow) => {
  const rules = rulesOf(x.o);
  if (rules) return rules.length === 1 ? ruleText(rules[0]) : `${rules.length} combination rules (any one)`;
  return x.cards.length > 1 && x.o.combine === "any" ? `${x.cards.map(condNum).join(" or ")} (any one)` : comboText(x.cards, x.window);
};
const wonText = (x: ComboRow) => (x.rate === null ? "no buy judged" : `${pc(x.rate)} won (${x.won} of ${x.won + x.lost})`);
const qualifies = (x: ComboRow) => x.rate !== null && x.won + x.lost >= COMBO_MIN && x.rate >= COMBO_QUALIFY - 1e-12;

function Row({ x, rank, note, o, covered, onApply }: { x: ComboRow; rank: number | null; note?: string; o: StrategyOptions; covered?: boolean; onApply: (x: StrategyOptions) => void }) {
  const n = x.won + x.lost, on = sameSearched(o, x.o), q = !note && qualifies(x);
  return (
    <tr className={`${on ? "op-on" : ""}${note ? " op-cur" : ""}`}>
      <td>{rank ?? "—"}</td>
      <td className="l">{q && <span className="up" title={`qualifies: ${pc(COMBO_QUALIFY)} or more won, ${COMBO_MIN} or more judged`}>✓ </span>}<b>{yoursText(x)}</b>{!note && <small className="op-sub">{x.cards.map((k) => COND_SHORT[k]).join(" + ")}</small>}{note && <small className="op-sub">{note}</small>}{q && covered && <small className="op-sub">covered by the other rules - adds no K line</small>}</td>
      <td title={`${x.won} won, ${x.lost} lost${x.open ? `, ${x.open} open (too recent to tell, not counted)` : ""}`}>
        <b className={x.rate === null || n < COMBO_MIN ? "" : x.rate >= COMBO_QUALIFY ? "up" : ""}>{x.rate === null ? "—" : pc(x.rate)}</b>
        <small className="op-sub">{n ? `${x.won} of ${n}` : "none"}{n > 0 && n < COMBO_MIN ? " · too few" : ""}</small>
      </td>
      <td>{x.lines}</td>
      <td className={cls(x.avg)}>{x.avg === null ? "—" : sp(x.avg, 2)}</td>
      <td>{on ? <span className="op-applied">Applied</span> : <button className="btn btn-ghost op-apply" onClick={() => onApply(x.o)}
        title={note ? "" : "load this one combination alone"}>Apply</button>}</td>
    </tr>
  );
}

interface Props {
  r: ComboOptimal;
  o: StrategyOptions;
  stale: boolean;
  onApply: (x: StrategyOptions) => void;
  before: StrategyOptions;
  onClose: () => void;
}

export function ComboOptimalPanel({ r, o, stale, onApply, before, onClose }: Props) {
  const [all, setAll] = useState(false);
  const loaded = sameSearched(o, r.o), year = Number(r.range.end.slice(0, 4)) + 1, nq = r.qualified.length;
  const list = all ? r.rows : r.rows.slice(0, Math.max(LIST, nq));
  const curIn = list.some((x) => sameSearched(x.o, r.current.o)) || (!!r.combined && sameSearched(r.combined.o, r.current.o));
  const merged = nq - r.rules.length;
  // the result depends on every card's level (checked or not) and the exits - not on which cards are checked
  const levelsChanged = LEVEL_KEYS.some((k) => JSON.stringify(o[k]) !== JSON.stringify(r.o[k]));
  return (
    <div className="op-box" id="optimal">
      <div className="op-head">
        <b>Optimization · best combo</b>
        <span className="op-meta">every combination of 1 to 4 cards · {r.tried} backtests · {(r.ms / 1000).toFixed(1)} s</span>
        <button className="link op-close" onClick={onClose} aria-label="Close the optimization">Close ✕</button>
      </div>
      <p className="op-note">
        Goal: every combination of entry cards whose <b>win rate is {pc(COMBO_QUALIFY)} or more</b> with at least {COMBO_MIN} K lines
        judged - one card alone, or 2 to 4 cards met together (on the same K line, or within
        {" "}{COMBO_WINDOWS.filter((w) => w > 1).join(" / ")} K lines). Apply uses all of them together: a buy when <b>any one</b> of
        them fires. Win rate: <b>the same as on the cards</b> - every K line where it fires, as if bought there: won if the price
        reached +{WIN_REACH} ATR within {WIN_SHORT} K lines, your take profit sold it at a profit, or it never fell {WIN_DROP_SHORT} ATR
        within {WIN_SHORT} K lines nor {WIN_DROP_LONG} ATR within {WIN_LONG}. Each card&apos;s level and your exits ({exitText(o)}) are kept. Judged on <b>{r.range.start} → {r.range.end}</b>: the whole loaded history before {year}
        {" "}({r.range.k.toLocaleString()} K lines; {year} left out, the chart cut there), whatever range the chart shows.
      </p>
      <p className="op-note">
        Judged with these levels (every card, checked or not): {COND_KEYS.map((k) => `${condNum(k)} ${levelText(r.o, k)}`).join(" · ")}; exits {exitText(r.o)}.
        {" "}Which cards are checked before the search does not change the result; a different level or exit does - other goals
        (Max profit: only the checked cards&apos; levels) and Reset change levels.
      </p>
      {(stale || levelsChanged) && <div className="ml-check warn">A card level or exit changed since this search (the win rates depend on them): press Optimization again.</div>}

      <div className="op-pick">
        <div>
          <b>{nq ? `${nq} combination${nq === 1 ? "" : "s"} qualif${nq === 1 ? "ies" : "y"} (${pc(COMBO_QUALIFY)}+ won, ${COMBO_MIN}+ judged)`
            : `No card or combination reached ${pc(COMBO_QUALIFY)} with ${COMBO_MIN} K lines judged: all cards unchecked (no buys)`}</b>
          {r.combined && (
            <span className="op-sub">
              Together, a buy when any one fires: <b>{wonText(r.combined)}</b>, {r.combined.lines} K lines
              {r.combined.avg !== null && <>, avg return <span className={cls(r.combined.avg)}>{sp(r.combined.avg, 2)}</span></>}.
              {" "}Qualified: <b>{r.qualified.map((x) => comboText(x.cards, x.window)).join(", ")}</b>. Applied as rules: <b>{r.rules.map(ruleText).join(", ")}</b>
              {merged > 0 && ` (${merged} more qualified but ${merged === 1 ? "adds" : "add"} no K line: the same cards at a shorter window, or cards the other rules already buy on)`}.
            </span>
          )}
          {!nq && r.best && <span className="op-sub">Highest: {comboText(r.best.cards, r.best.window)} - {wonText(r.best)}.</span>}
          <span className="op-sub">
            Yours ({yoursText(r.current)}): {wonText(r.current)}.
            {" "}This goal does turn cards on and off - choosing them is its purpose; levels and exits stay as set.
          </span>
        </div>
        {(loaded ? (
          <span className="op-applied-box">
            <span className="op-applied">✓ Loaded into the backtest</span>
            {!sameSearched(before, r.o) && <button className="btn btn-ghost op-apply" onClick={() => onApply(before)}
              title="Put back the cards you had checked before the search">Undo</button>}
          </span>
        ) : <button className="btn btn-primary op-apply" onClick={() => onApply(r.o)} title="buy when any qualified combination fires">{r.rules.length > 1 ? `Apply all ${r.rules.length}` : "Apply"}</button>)}
      </div>

      <div className="table-scroll">
        <table className="grid sg-small op-table">
          <thead>
            <tr><th>Rank</th><th className="l">Cards</th><th>Win rate</th><th>K lines</th><th>Avg return</th><th /></tr>
          </thead>
          <tbody>
            {list.map((x, q) => <Row key={q} x={x} rank={x.won + x.lost >= COMBO_MIN ? r.rows.indexOf(x) + 1 : null} o={o} onApply={onApply}
              covered={!r.rules.some((u) => u.window === x.window && u.cards.join() === x.cards.join())} />)}
            {!curIn && <Row x={r.current} rank={null} o={o} note="your current settings" onApply={onApply} />}
          </tbody>
        </table>
      </div>
      <p className="ml-note">
        <button className="link" onClick={() => setAll(!all)}>{all ? `Show the best ${Math.max(LIST, nq)}` : `Show all ${r.rows.length} combinations`}</button>
        {" "}· ✓ qualifies. A row&apos;s Apply loads that one combination alone. More cards met together fire less often: their
        win rate rests on fewer K lines, so it is less sure - look at the K lines judged beside it. Neighbouring K lines of one
        drop count one by one, as on the cards. This is not the Back Test&apos;s win rate: the Back Test buys once per signal and
        its Stronger reading and Max lots skip some, so its rate can differ. Picked from {r.rows.length} combinations on one
        history, so the rates are flattered; chosen on these years, not a forecast. Avg return: each K line as a lot with your
        exits, sold or still held at {r.range.end}&apos;s close. Without trading costs; past results on one symbol, not advice.
      </p>
    </div>
  );
}
