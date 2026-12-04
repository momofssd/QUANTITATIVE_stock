/**
 * The current K line: the short-term BUY (model + setup) with its entry plan checked against the live price, the
 * long-term BUY L (rebound + reward / risk in points), the projected entries, the setup checklists, and today's
 * 5-minute action (refreshed every minute) as confirmation.
 */
import { DAY_TEXT, SETUP_LABEL } from "../../chart/markers";
import { TF_LABEL } from "../../config/timeframes";
import { isNum, price } from "../../lib/format";
import type {
  AnalysisResult, CurrentSignal, DayCurrent, DaySide, DayTrade, IntradayCheck, LongResult, Projection, ProjectedSide,
  SetupExplain, StrategyKey,
} from "../../types/api";
import { MomentumBox } from "./MomentumBox";

const pct = (v: number | null | undefined) => (isNum(v) ? `${Math.round(v * 100)}%` : "—");
type Tone = "ok" | "soft" | "warn" | "bad" | "none";
const NAME: Record<StrategyKey, string> = { short: "short-term BUY", long: "long-term BUY L" };
const TAG: Record<StrategyKey, string> = { short: "BUY", long: "BUY L" };

function Checklist({ title, s }: { title: string; s: SetupExplain }) {
  return (
    <div className={`ck-setup ${s.active ? "on" : ""}`}>
      <div className="ck-setup-h"><b>{title}</b> {s.active ? "✓ in setup" : "not in setup"} <small>({s.rule})</small></div>
      <ul>{s.checks.map((c) => <li key={c.label} className={c.ok ? "ok" : ""}>{c.ok ? "✓" : "✗"} {c.label}</li>)}</ul>
    </div>
  );
}

/** Where the live price stands relative to a short-term BUY plan. */
function liveStatus(c: CurrentSignal, live: number): { tone: Tone; text: string } {
  const a = c.atr || 1;
  const chase = c.chase_limit ?? c.entry;
  if (live >= c.target) return { tone: "warn", text: `Live ${price(live)} is already at/above the profit-take — the move happened; don't chase.` };
  if (live <= c.stop) return { tone: "bad", text: `Live ${price(live)} is at/below the stop-loss — this BUY is invalidated.` };
  if (live > chase) {
    return { tone: "warn", text: `Live ${price(live)} is ${((live - c.entry) / a).toFixed(2)} ATR above the entry, beyond the chase limit ${price(chase)} — wait for a pullback.` };
  }
  if (live >= c.entry) return { tone: "ok", text: `Live ${price(live)} is inside the entry zone (${price(c.entry)} – ${price(chase)}).` };
  return {
    tone: "ok",
    text: `Live ${price(live)} is below the entry — a better price. Reward : risk from here ${((c.target - live) / (live - c.stop)).toFixed(2)}.`,
  };
}

function shortText(c: CurrentSignal, iv: IntradayCheck | null): { tone: Tone; title: string; sub: string } {
  const v = iv?.available ? iv.buy?.verdict : undefined;
  if (!c.signal) {
    const why = [
      !c.ml_signal && `model ${pct(c.prob)} is below its ${pct(c.threshold)} threshold`,
      !c.setup && "no rebound or trend setup on this bar",
    ].filter(Boolean).join("; ");
    return { tone: "none", title: "NO short-term BUY", sub: why };
  }
  const setup = c.setup ? SETUP_LABEL[c.setup] : "";
  if (v === "supports") return { tone: "ok", title: "BUY — confirmed", sub: `${setup} setup; today's 5-minute action supports it` };
  if (v === "against") return { tone: "warn", title: "WAIT — 5-minute action is against the BUY", sub: `${setup} setup; the model says BUY but today's tape disagrees` };
  if (v === "mixed") return { tone: "soft", title: "BUY — unconfirmed", sub: `${setup} setup; today's 5-minute action is mixed` };
  return { tone: "soft", title: "BUY", sub: `${setup} setup; no 5-minute check available` };
}

const DAY_SETUP: Record<string, string> = {
  orb: "opening-range breakout", pullback: "trend pullback", vwap: "VWAP reclaim", reversal: "reversal",
};

/** Where the live price stands against a day-trade plan (short: mirrored). */
function dayLive(side: DaySide, c: DayCurrent, live: number): { tone: Tone; text: string } {
  const up = side === "long" ? 1 : -1;
  if (up * (live - c.target) >= 0) return { tone: "warn", text: `Live ${price(live)} is already past the profit-take — the move happened; don't chase.` };
  if (up * (live - c.stop) <= 0) return { tone: "bad", text: `Live ${price(live)} is past the stop-loss — this ${DAY_TEXT[side]} is invalidated.` };
  return { tone: "ok", text: `Live ${price(live)}: reward : risk from here ${(Math.abs(c.target - live) / Math.abs(live - c.stop)).toFixed(2)}.` };
}

/** Intraday intervals: the current K line's BUY D and SHORT D decisions (setup + model, flat by the close). */
function DayBox({ d, live }: { d: Extract<DayTrade, { available: true }>; live: number | null }) {
  return (
    <div className="ck-box">
      {(["long", "short"] as DaySide[]).map((k) => {
        const c = d.sides[k].current;
        if (!c) return <div key={k} className="ck-decision none"><b>No {DAY_TEXT[k]} decision</b><small>not enough known outcomes to train</small></div>;
        const why = [
          !c.entry_window && `outside the ${d.spec.first_entry}–${d.spec.last_entry} entry window`,
          !c.setup && "no intraday setup on this bar",
          !c.ml_signal && `model ${pct(c.prob)} is below its ${pct(c.threshold)} threshold`,
        ].filter(Boolean).join("; ");
        const st = c.signal && isNum(live) ? dayLive(k, c, live) : null;
        return (
          <div key={k} className="ck-day">
            <div className={`ck-decision ${c.signal ? "ok" : "none"}`}>
              <b>{c.signal ? `${DAY_TEXT[k]} — ${k === "long" ? "buy" : "sell short"} for the day` : `NO ${DAY_TEXT[k]}`}</b>
              <small>{c.signal ? `${DAY_SETUP[c.setup] ?? c.setup} setup; close it by ${d.spec.close_by}` : why}
                {!d.sides[k].stats.reliable && " · model had no reliable edge for this stock"}</small>
            </div>
            <div className="ck-prob">P(profit-take before stop-loss and the close) <b>{pct(c.prob)}</b> vs threshold{" "}
              {pct(c.threshold)} · base rate {pct(c.base_rate)}</div>
            {c.signal && (
              <table className="kv ck-plan">
                <tbody>
                  <tr>
                    <th>Entry</th><td>{price(c.entry)}</td>
                    <th>Profit-take</th><td className="up">{price(c.target)} <small className="lvl-basis">{k === "long" ? "+" : "−"}{d.spec.tp_atr} ATR</small></td>
                  </tr>
                  <tr>
                    <th>Stop-loss</th><td className="down">{price(c.stop)} <small className="lvl-basis">{k === "long" ? "−" : "+"}{d.spec.sl_atr} ATR</small></td>
                    <th>Daily ATR</th><td>{price(c.atr)}</td>
                  </tr>
                </tbody>
              </table>
            )}
            {st && <div className={`ck-live ${st.tone}`}>{st.text}</div>}
          </div>
        );
      })}
      <p className="ta-note">Day trades are closed at the session's close if neither level is hit. Returns on the card
        are shown after {d.spec.cost_bps} bps per side of costs.</p>
    </div>
  );
}

function LongBox({ l, s }: { l: LongResult; s: SetupExplain }) {
  const c = l.current;
  if (!c) return null;
  const sp = l.spec;
  const why = [
    "no panic selling",
    !c.rebound && "no rebound setup on this bar",
    isNum(c.rr) && c.rr < sp.min_rr && `reward / risk ${c.rr.toFixed(2)} is below ${sp.min_rr}`,
  ].filter(Boolean).join("; ");
  const yes = c.panic
    ? `panic selling: daily RSI ${c.rsi?.toFixed(1)} < ${sp.panic_rsi} with VIX ${c.vix?.toFixed(1)} ≥ ${sp.panic_vix}; the lot is held`
    : "rebound setup with a high reward against the risk; the lot is held";
  return (
    <div className="ck-box">
      <div className={`ck-decision ${c.signal ? "ok" : "none"}`}>
        <b>{c.signal ? "BUY L — long-term buy" : "NO long-term BUY"}</b>
        <small>{c.signal ? yes : why}</small>
      </div>
      <table className="kv ck-plan">
        <tbody>
          <tr>
            <th>Reward</th><td className="up">+{isNum(c.reward) ? c.reward.toFixed(2) : "—"} pts <small className="lvl-basis">to the {sp.reward_bars}-bar high {price(c.target)}</small></td>
            <th>Risk</th><td className="down">−{isNum(c.risk) ? c.risk.toFixed(2) : "—"} pts <small className="lvl-basis">to the {sp.risk_bars}-bar low {price(c.stop)}</small></td>
          </tr>
          <tr><th>Reward / risk</th><td><b>{isNum(c.rr) ? `${c.rr.toFixed(2)}×` : "—"}</b> (needs ≥ {sp.min_rr}×)</td><th>Price</th><td>{price(c.entry)}</td></tr>
        </tbody>
      </table>
      <p className="ta-note">A rule, not a model. A BUY L is held (no sell rule yet); the Backtests page shows how held
        BUY L lots did.</p>
      <Checklist title="Panic selling (oversold while the market is afraid)" s={l.panic_now} />
      <Checklist title="Rebound (falling momentum easing)" s={s} />
    </div>
  );
}

const signed = (v: number, d = 2) => `${v > 0 ? "+" : ""}${v.toFixed(d)}`;

/** "closes at or above $X" / "closes between $X and $Y" / "closes at about $X". */
function zoneText(v: ProjectedSide): string {
  if (v.zone_open) return `closes at or ${v.move_atr < 0 ? "below" : "above"} ${price(v.price)}`;
  if (!v.zone || v.zone[0] === v.zone[1]) return `closes at about ${price(v.price)}`;
  return `closes between ${price(v.zone[0])} and ${price(v.zone[1])}`;
}

function ScenarioLine({ side, v, live, main }: { side: StrategyKey; v: ProjectedSide; live: number | null; main: boolean }) {
  if (v.now) {
    return (
      <div className={`ck-proj-s buy ${main ? "main" : ""}`}>
        <span className={`ck-proj-tag ${side}`}>{TAG[side]}</span>
        <b>{NAME[side]} now</b> at {price(v.price)}: this K line already is a {TAG[side]} (see below).
      </div>
    );
  }
  const fromLive = isNum(live) ? (v.price / live - 1) * 100 : null;
  return (
    <div className={`ck-proj-s buy ${main ? "main" : ""}`}>
      <span className={`ck-proj-tag ${side}`}>{TAG[side]}</span>
      <b>Projected {NAME[side]} entry {price(v.price)}</b>{" "}
      <span className={v.move_pct >= 0 ? "up" : "down"}>
        ({signed(v.move_pct)}% · {signed(v.move_atr)} ATR from the close{fromLive !== null && <>; {signed(fromLive)}% from live</>})
      </span>
      {main && (
        <div className="ck-proj-d">
          The K line becomes a {TAG[side]} if it {zoneText(v)}
          {v.setup ? ` (${SETUP_LABEL[v.setup as Exclude<typeof v.setup, "">]} setup` : " ("}
          {side === "short" && isNum(v.prob) && isNum(v.threshold) && <>, model {pct(v.prob)} ≥ {pct(v.threshold)}</>}
          {side === "long" && v.setup !== "panic" && isNum(v.rr) && <>, reward / risk {v.rr.toFixed(2)} ≥ {v.min_rr}</>}).
          {side === "short" && isNum(v.target) && isNum(v.stop) && (
            <> At that entry: profit-take <b className="up">{price(v.target)}</b>, stop-loss <b className="down">{price(v.stop)}</b>.</>
          )}
        </div>
      )}
    </div>
  );
}

/** Is a live price inside the zone of closes that would trigger this scenario? */
function inZone(v: ProjectedSide | null | undefined, live: number | null): boolean {
  if (!v || v.now || !isNum(live)) return false;
  if (v.zone_open) return v.move_atr < 0 ? live <= v.price : live >= v.price;
  return !!v.zone && live >= v.zone[0] && live <= v.zone[1];
}

/** Live price inside a BUY zone during the session: the signal is reached now (provisional until the close). */
function IntradayTrigger({ side, v, live, unit }: { side: StrategyKey; v: ProjectedSide; live: number; unit: string }) {
  return (
    <div className="ck-trigger buy">
      <b>{TAG[side]} signal reached intraday</b>: live {price(live)} is inside the {NAME[side]} zone
      ({zoneText(v).replace(/^closes /, "")}). Buying now = an intraday entry at about {price(live)} instead of waiting
      for the close. Provisional: the {unit} K line becomes a {TAG[side]} only if it <i>closes</i> in the zone.
    </div>
  );
}

/** The closer of the two scenarios (to the live price, else the analysed close), with the other one below it. */
function ProjectionBox({ pj, live, unit }: { pj: Projection; live: number | null; unit: string }) {
  const ref = isNum(live) ? live : pj.close;
  const dist = (v: ProjectedSide | null | undefined) => (v ? (v.now ? 0 : Math.abs(v.price - ref)) : Infinity);
  const sides = (["short", "long"] as const).filter((s) => pj.sides[s]);
  const lo = pj.close - pj.range_atr * pj.atr, hi = pj.close + pj.range_atr * pj.atr;
  if (sides.length === 0) {
    return (
      <div className="ck-proj none">
        <b>Projection:</b> no BUY within ±{pj.range_atr} daily ATR of the close ({price(lo)} – {price(hi)}): no close in
        that range would turn this K line into a short-term or a long-term BUY.
      </div>
    );
  }
  const closer: StrategyKey = dist(pj.sides.short) <= dist(pj.sides.long) ? "short" : "long";
  const other: StrategyKey = closer === "short" ? "long" : "short";
  return (
    <div className="ck-proj buy">
      <div className="ck-proj-h">
        <b>Projection · closer scenario: {TAG[closer]}</b>
        <small>closes from {price(lo)} to {price(hi)} (±{pj.range_atr} daily ATR) tested; closer to {isNum(live) ? "the live price" : "the close"}</small>
      </div>
      {(["short", "long"] as const).map((s) => inZone(pj.sides[s], live) && (
        <IntradayTrigger key={s} side={s} v={pj.sides[s]!} live={live!} unit={unit} />
      ))}
      <ScenarioLine side={closer} v={pj.sides[closer]!} live={live} main />
      {pj.sides[other]
        ? <ScenarioLine side={other} v={pj.sides[other]!} live={live} main={false} />
        : <div className="ck-proj-s muted">No {NAME[other]} within ±{pj.range_atr} ATR.</div>}
      <p className="ta-note ck-proj-note">
        Decisions are made on the K line's <b>close</b> (the backtest buys at that close). While the {unit} K line is still
        forming, the live price is checked against these zones on every tick (provisional until the close). Zones use the
        bar as it was at analysis time; press Find entry points to refresh them.
      </p>
    </div>
  );
}

function IntradayBox({ iv }: { iv: IntradayCheck | null }) {
  if (!iv) return null;
  if (!iv.available) return <div className="ck-intraday"><b>Today's 5-minute check:</b> unavailable — {iv.reason}</div>;
  return (
    <div className="ck-intraday">
      <div className="ck-intraday-h">
        <b>Today's 5-minute check</b> · session {iv.session}, {iv.bars} bars, as of {iv.asof} ET
        {isNum(iv.day_change_pct) && <> · day {iv.day_change_pct > 0 ? "+" : ""}{iv.day_change_pct.toFixed(2)}%</>}
        <span className="ck-scores">BUY: <b>{iv.buy ? `${iv.buy.verdict} (${iv.buy.score > 0 ? "+" : ""}${iv.buy.score})` : "—"}</b></span>
      </div>
      <table className="grid ck-checks">
        <tbody>
          {iv.checks!.map((c) => (
            <tr key={c.id}>
              <td className="l">{c.label}</td>
              <td>{c.detail}</td>
              <td className={`l sig ${c.signal > 0 ? "up" : c.signal < 0 ? "down" : ""}`}>
                {c.signal > 0 ? "▲ supports BUY" : c.signal < 0 ? "▼ against BUY" : "– neutral"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ta-note">Refreshes every minute. A sanity check on the live day; it is not part of the backtested model.</p>
    </div>
  );
}

interface Props {
  r: AnalysisResult;
  intraday: IntradayCheck | null;
  livePrice: number | null;
}

export function CurrentKPanel({ r, intraday, livePrice }: Props) {
  const buy = r.targets.short;
  const cb = buy?.current ?? null;
  const day = r.daytrade?.available ? r.daytrade : null;
  if (!cb && !day) return null;
  const db = cb ? shortText(cb, intraday) : null;
  const status = cb?.signal && isNum(livePrice) ? liveStatus(cb, livePrice) : null;
  const date = cb?.date ?? day?.sides.long.current?.date ?? day?.sides.short.current?.date ?? r.asof;
  return (
    <div className="ck">
      <div className="ck-title">
        Current K line <b>{date}</b> · {TF_LABEL[r.timeframe]}
        {isNum(livePrice) && <> · live price <b>{price(livePrice)}</b></>}
      </div>
      <MomentumBox r={r} />
      {r.projection && <ProjectionBox pj={r.projection} live={livePrice}
        unit={r.timeframe === "1Day" ? "daily" : r.timeframe === "1Week" ? "weekly" : TF_LABEL[r.timeframe]} />}
      <div className="ck-grid">
        {day && !cb && <DayBox d={day} live={livePrice} />}
        {cb && buy && db && <div className="ck-box">
          <div className={`ck-decision ${db.tone}`}>
            <b>{db.title}</b><small>{db.sub}{!buy.stats.reliable && " · model had no reliable edge for this stock"}</small>
          </div>
          <div className="ck-prob">Model P(profit-take first within {cb.horizon_days} sessions) <b>{pct(cb.prob)}</b> vs
            threshold {pct(cb.threshold)} · base rate {pct(cb.base_rate)}</div>
          {cb.signal && (
            <>
              <table className="kv ck-plan">
                <tbody>
                  <tr><th>Entry</th><td>{price(cb.entry)}</td><th>Chase limit</th><td>{price(cb.chase_limit)}</td></tr>
                  <tr>
                    <th>Profit-take</th>
                    <td className="up">{price(cb.target)} <small className="lvl-basis">+{cb.tp_atr?.toFixed(2)} ATR</small></td>
                    <th>Stop-loss</th>
                    <td className="down">{price(cb.stop)} <small className="lvl-basis">−{cb.sl_atr?.toFixed(2)} ATR</small></td>
                  </tr>
                  <tr>
                    <th>Daily ATR</th><td>{price(cb.atr)}</td>
                    <th>Reward : risk</th><td>{((cb.target - cb.entry) / (cb.entry - cb.stop)).toFixed(2)}</td>
                  </tr>
                </tbody>
              </table>
              {status && <div className={`ck-live ${status.tone}`}>{status.text}</div>}
              <p className="ta-note">
                Entry = the K line's price when the model decided. Enter at or below the chase limit (entry + {r.chase_atr} ATR);
                exit at the profit-take or the stop-loss - no time limit, the BUY is held until one is hit.
              </p>
            </>
          )}
          <Checklist title="Rebound (falling momentum easing)" s={r.setups_now.rebound} />
          <Checklist title="Trend (clear bullish trend)" s={r.setups_now.trend} />
        </div>}
        <LongBox l={r.long} s={r.setups_now.rebound} />
      </div>
      <IntradayBox iv={intraday} />
      <p className="ta-note">
        The decisions use the K line as it was when you pressed <b>Find entry points</b>; press it again to re-decide
        as the live K line develops.
      </p>
    </div>
  );
}
