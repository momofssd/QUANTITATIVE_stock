/**
 * Backtest Benchmark page: the user's strategy - the Live Charts backtest's own settings, shared (a change on either
 * page, or the optimization loading its pick, applies to both) - on several tickers at once, to see which ones it works best on. Each ticker is tested over two date
 * ranges ending at its latest completed K line: the range picked here (3M ... 5Y) and a long range (10 years daily,
 * 2 years at 4 hours / 1 hour - see strategy/benchmark.ts), at 1 day, 4 hours or 1 hour.
 *   data     /api/strategy/data per ticker (the long range of K lines, 3 at a time), cached per interval while the page lives
 *   compute  in a Web Worker (benchWorker.ts), one ticker per message; settings and range changes re-run from the
 *            cached data (debounced), results stream in
 * Tickers are typed one at a time (Enter adds one; Enter on an empty box runs the benchmark).
 * Tickers, interval and range are kept in localStorage (the strategy settings with the Live Charts backtest's).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { price } from "../../lib/format";
import { api, ApiError, isAbort } from "../../services/api";
import { BENCH_INTERVALS, BENCH_MONEY, BENCH_RANGES, loadLimit, moneyOk, sharesAt, longYears, rangesFor, benchSpans, spanLabel, type BenchInterval, type BenchRange, type BenchSpan, type Approach, type BenchStats, type BenchMoney } from "../../strategy/benchmark";
import type { BenchJob, BenchReply } from "../../strategy/benchWorker";
import { COND_KEYS, prepare, STRONGER_QUIET, strongerText, type Prepared, type StrategyOptions } from "../../strategy/custom";
import { WIN_WITHIN } from "../../strategy/simulate";
import { StrategySettings } from "../strategy/StrategySettings";
import { cls, Ctl, pct, Seg, sp, usd } from "../strategy/ui";

const STORE = "qm.bench.v1";
const DEFAULT_TICKERS = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA"];
const MAX_TICKERS = 20;
const SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** histories loaded at once: daily 3; intraday 1 (Alpaca sends it in many small pieces - see strategy/benchmark.ts) */
const concurrency = (tf: BenchInterval) => (tf === "1Day" ? 3 : 1);
/** Alpaca's request limit reached (429): wait this long, at most RETRIES times */
const RETRY_MS = 30000, RETRIES = 3;

/** Resolves after `ms`, or at once when `signal` aborts. */
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  const t = setTimeout(done, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
});

/** money: the max budget (every approach gets it) and the strategy's dollars or shares a buy */
interface Saved { tickers: string[]; interval: BenchInterval; range: BenchRange; money: BenchMoney }

/** The saved money ({budget, by, buy, shares, pct}; an older {budget, buy}: dollars; an older version that saved a %
 *  a buy without `by` ({budget, pct}): that % of the budget in dollars). */
function savedMoney(m: unknown): BenchMoney | null {
  if (!m || typeof m !== "object") return null;
  const { budget, by, buy, shares, pct } = m as Record<string, unknown>;
  if (typeof budget !== "number") return null;
  const out: BenchMoney = {
    budget, by: by === "shares" || by === "pct" ? by : "dollars",
    buy: typeof buy === "number" ? buy : typeof pct === "number" ? Math.round(budget * pct) / 100 : BENCH_MONEY.buy,
    shares: typeof shares === "number" ? shares : BENCH_MONEY.shares,
    pct: by === "pct" && typeof pct === "number" ? pct : BENCH_MONEY.pct,
  };
  return moneyOk(out) ? out : null;
}

function loadSaved(): Saved {
  const fresh: Saved = { tickers: DEFAULT_TICKERS, interval: "1Day", range: "1Y", money: BENCH_MONEY };
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? "null") as Partial<Saved> | null;
    if (!s || typeof s !== "object") return fresh;
    return {
      tickers: Array.isArray(s.tickers) ? splitTickers(s.tickers.join(" ")).symbols
        : typeof s.tickers === "string" ? splitTickers(s.tickers).symbols : fresh.tickers,     // a string: saved by an older version
      interval: BENCH_INTERVALS.some(([k]) => k === s.interval) ? s.interval! : fresh.interval,
      range: BENCH_RANGES.includes(s.range!) ? s.range! : fresh.range,     // a range too long for the interval: see `range` below
      money: savedMoney(s.money) ?? fresh.money,
    };
  } catch {
    return fresh;
  }
}

/** "spy, qqq aapl" -> ["SPY", "QQQ", "AAPL"] (no repeats), and the entries that aren't tickers. */
function splitTickers(text: string): { symbols: string[]; bad: string[] } {
  const parts = text.toUpperCase().split(/[\s,;]+/).filter(Boolean);
  const symbols = [...new Set(parts.filter((t) => SYMBOL_RE.test(t)))].slice(0, MAX_TICKERS);
  return { symbols, bad: parts.filter((t) => !SYMBOL_RE.test(t)) };
}

/**
 * The tickers to compare: one chip each (x removes it), and a box to type the next one in. Enter adds what is typed;
 * Enter on an empty box runs the benchmark; Backspace on an empty box removes the last ticker.
 */
function TickerBox({ tickers, onChange, onRun }: { tickers: string[]; onChange: (t: string[]) => void; onRun: () => void }) {
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const add = () => {
    if (!text.trim()) { setMsg(null); onRun(); return; }
    const { symbols, bad } = splitTickers(text);
    const have = symbols.filter((t) => tickers.includes(t));
    const room = Math.max(0, MAX_TICKERS - tickers.length);
    const fresh = symbols.filter((t) => !tickers.includes(t));
    const added = fresh.slice(0, room);
    if (added.length) onChange([...tickers, ...added]);
    const notes = [
      bad.length ? `${bad.join(", ")}: not a ticker` : "",
      have.length ? `${have.join(", ")} already in the list` : "",
      fresh.length > added.length ? `at most ${MAX_TICKERS} tickers: remove one first` : "",
    ].filter(Boolean);
    setMsg(notes.length ? notes.join(" · ") : null);
    setText(bad.join(" "));       // keep a typo in the box to fix it
  };
  const remove = (t: string) => { onChange(tickers.filter((x) => x !== t)); input.current?.focus(); };
  return (
    <div className="bm-tickers">
      <span>Tickers <small>(type one and press Enter · up to {MAX_TICKERS})</small></span>
      <div className="bm-tbox" onClick={() => input.current?.focus()}>
        {tickers.map((t) => (
          <span key={t} className="bm-tag">
            {t}
            <button type="button" className="bm-tag-x" onClick={(e) => { e.stopPropagation(); remove(t); }} aria-label={`Remove ${t}`} title={`Remove ${t}`}>×</button>
          </span>
        ))}
        <input ref={input} value={text} onChange={(e) => { setText(e.target.value); setMsg(null); }}
          placeholder={tickers.length ? (tickers.length < MAX_TICKERS ? "Add a ticker…" : "") : "Type a ticker, e.g. SPY, and press Enter"}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); add(); }
            else if (e.key === "Backspace" && !text && tickers.length) onChange(tickers.slice(0, -1));
          }}
          aria-label="Add a ticker" title="Enter adds the ticker · Enter on an empty box runs the benchmark" spellCheck={false} autoComplete="off" />
      </div>
      {msg && <small className="bm-tmsg">{msg}</small>}
    </div>
  );
}

type Load = { state: "loading"; note?: string } | { state: "ok"; p: Prepared } | { state: "error"; error: string };
/** one ticker's results: stats per range of `spans` */
interface Result { sig: string; p: Prepared; spans: BenchSpan[]; stats?: BenchStats[]; error?: string }

/** A column of the results tables. better: which way is better (the best value is highlighted). */
interface Col {
  key: string; label: string; title: string; better?: "high";
  value: (s: BenchStats) => number | null;
  cell: (s: BenchStats) => ReactNode;
}

const COLS: Col[] = [
  { key: "buys", label: "Buys", title: "buys in the range (sold · still held at its end)", value: (s) => s.buys,
    cell: (s) => <>{s.buys.toLocaleString()}<small className="op-sub">{s.sold} sold · {s.held} held</small></> },
  { key: "win", label: "Win rate", better: "high", value: (s) => s.winRate,
    title: `won / (won + lost): won = sold at a profit, lost = sold at a loss; a lot still held is not counted for its first ${WIN_WITHIN} K lines, then won / lost by its unrealized profit at the range's last close`,
    cell: (s) => <>{s.winRate === null ? "—" : pct(s.winRate, 0)}<small className="op-sub">{s.won} won · {s.lost} lost</small></> },
  { key: "avg", label: "Avg return / trade", better: "high", title: "average return of the sold trades", value: (s) => s.avg,
    cell: (s) => <b className={cls(s.avg)}>{sp(s.avg)}</b> },
  { key: "profit", label: "Total profit", better: "high", title: "sold + still held (valued at the range's last close)", value: (s) => s.profit,
    cell: (s) => <><b className={cls(s.profit)}>{usd(s.profit)}</b><small className="op-sub">{usd(s.realized)} sold · {usd(s.unrealized)} held</small></> },
  { key: "capital", label: "Peak capital", title: "the most money tied up in lots at once", value: (s) => s.capital,
    cell: (s) => usd(s.capital, false) },
  { key: "roi", label: "ROI on capital", better: "high", title: "total profit / peak capital", value: (s) => s.roi,
    cell: (s) => <b className={cls(s.roi)}>{s.roi === null ? "—" : sp(s.roi, 1)}</b> },
  { key: "shares", label: "Max held", title: "the most shares held at once", value: (s) => s.sharesPeak,
    cell: (s) => (s.sharesPeak > 0 ? s.sharesPeak.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "—") },
  { key: "bars", label: "Avg K lines held", title: "average K lines a sold trade was held", value: (s) => s.avgBars,
    cell: (s) => (s.avgBars === null ? "—" : s.avgBars.toFixed(1)) },
  { key: "edge", label: "Edge vs random", better: "high", title: "average return per trade minus entering at any K line with the same exits", value: (s) => s.edge,
    cell: (s) => <span className={cls(s.edge)}>{sp(s.edge)}</span> },
  { key: "hold", label: "Buy & hold", title: "holding the stock over the same K lines", value: (s) => s.hold,
    cell: (s) => <span className={cls(s.hold)}>{sp(s.hold, 1)}</span> },
];

interface Row { symbol: string; load: Load | undefined; s: BenchStats | null; error?: string; current: boolean }

const APPROACHES: [keyof Omit<BenchStats["budget"], "weeks" | "close" | "budget">, string][] = [["strategy", "Your strategy"], ["lump", "Lump sum, day 1"], ["dca", "Weekly DCA"]];
const money0 = (v: number) => usd(v, false);

/** Each ticker: the strategy, a lump sum and weekly DCA on the same budget, one row each - profit (and % of the
 *  budget), split into realized and unrealized, the average dollars invested (and share of the budget), the largest
 *  fall of the budget's value, and what is held at the range's end (its cost and value) with its average cost. */
function BudgetTable({ title, rows }: { title: string; rows: Row[] }) {
  const done = rows.filter((r) => r.s);
  if (!done.length) return null;
  const wins = Object.fromEntries(APPROACHES.map(([k]) => [k, 0])) as Record<string, number>;
  const bestOf = (b: BenchStats["budget"]) => APPROACHES.reduce((a, [k]) => (b[k].profit > b[a].profit ? k : a), APPROACHES[0][0]);
  for (const r of done) wins[bestOf(r.s!.budget)]++;
  const BUDGET = done[0].s!.budget.budget;
  const cells = (a: Approach, best: boolean, close: number) => (
    <>
      <td className={best ? "bm-best" : undefined}><b className={cls(a.profit)}>{usd(a.profit)}</b><small className="op-sub">{sp(a.ret, 1)} of {money0(BUDGET)}</small></td>
      <td><span className={cls(a.realized)}>{Math.abs(a.realized) < 0.005 ? "—" : usd(a.realized)}</span></td>
      <td><span className={cls(a.unrealized)}>{Math.abs(a.unrealized) < 0.005 ? "—" : usd(a.unrealized)}</span></td>
      <td>{money0(a.avgHeld)}<small className="op-sub">{pct(a.inMarket, 0)} of the budget</small></td>
      <td className="down">{a.maxDD > 0 ? `−${pct(a.maxDD, 1)}` : "0%"}</td>
      <td>{a.heldCost > 0 ? <>{money0(a.heldCost)}<small className="op-sub">worth {money0(a.heldValue)}</small></> : "—"}</td>
      <td>{a.avgCost === null ? "—" : <>{price(a.avgCost)}<small className="op-sub">{sp(close / a.avgCost - 1, 1)} vs last close</small></>}</td>
    </>
  );
  return (
    <div className="bm-results">
      <div className="ml-section">{title} · the same {money0(BUDGET)} budget · most profit: {APPROACHES.map(([k, l]) => `${l} ${wins[k]}`).join(" · ")}</div>
      <div className="table-scroll">
        <table className="grid sg-small bm-table bm-budget">
          <thead>
            <tr>
              <th className="l">Ticker</th>
              <th className="l">Approach</th>
              <th title={`value at the range's end - ${money0(BUDGET)} (held shares at the last close); below: as a share of the budget`}>Profit</th>
              <th title="profit of the shares sold by the range's end (a partial take profit: the part sold); the lump sum and weekly DCA never sell">Realized</th>
              <th title="the shares still held at the range's end: their value at the last close minus what they cost">Unrealized</th>
              <th title="the average dollars invested (at cost) over the range; below: as a share of the budget">Avg holding</th>
              <th title="largest fall of the budget's value (cash + holdings) from a high">Max drawdown</th>
              <th title="what the shares held at the range's end cost; below: their value at the last close">Holding now</th>
              <th title="what the shares held at the range's end cost, per share; below: the last close vs it">Avg cost</th>
            </tr>
          </thead>
          {done.map((r) => {
            const b = r.s!.budget, best = bestOf(b);
            return (
              <tbody key={r.symbol} className={`bm-group${!r.current ? " bm-stale" : ""}`}>
                {APPROACHES.map(([k, l], q) => (
                  <tr key={k}>
                    {q === 0 && (
                      <td className="l" rowSpan={APPROACHES.length}>
                        <b>{r.symbol}</b><small className="op-sub">{b.weeks} weeks · last close {price(b.close)}</small>
                      </td>
                    )}
                    <td className="l">{l}
                      <small className="op-sub">{k === "dca" ? `${money0(b.budget / b.weeks)} a week × ${b.weeks} weeks` : k === "lump" ? `${money0(b.budget)} at the first close` : `your entries · budget ${money0(b.budget)} → ${money0(b.budget + b.strategy.realized)} with the profit realized`}</small>
                      {k === best && <small className="op-sub up">most profit</small>}</td>
                    {cells(b[k], k === best, b.close)}
                  </tr>
                ))}
              </tbody>
            );
          })}
        </table>
      </div>
    </div>
  );
}

function Results({ title, rows, onOpen }: { title: string; rows: Row[]; onOpen: (s: string) => void }) {
  const [sort, setSort] = useState<{ key: string; desc: boolean }>({ key: "roi", desc: true });
  const col = COLS.find((c) => c.key === sort.key) ?? COLS[0];
  const val = (r: Row) => (r.s ? col.value(r.s) : null);
  const sorted = [...rows].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x === null || y === null) return x === null ? (y === null ? 0 : 1) : -1;     // no value last
    return sort.desc ? y - x : x - y;
  });
  const best = Object.fromEntries(COLS.filter((c) => c.better).map((c) => {
    const vs = rows.map((r) => (r.s ? c.value(r.s) : null)).filter((v): v is number => v !== null);
    return [c.key, vs.length > 1 ? Math.max(...vs) : null];
  }));
  const span = rows.find((r) => r.s && !r.s.clipped)?.s ?? rows.find((r) => r.s)?.s;
  return (
    <div className="bm-results">
      <div className="ml-section">{title}{span ? ` · ${span.start} → ${span.end}` : ""}</div>
      <div className="table-scroll">
        <table className="grid sg-small bm-table">
          <thead>
            <tr>
              <th className="l">Ticker</th>
              {COLS.map((c) => (
                <th key={c.key} title={c.title}>
                  <button className="link bm-sort" onClick={() => setSort({ key: c.key, desc: sort.key === c.key ? !sort.desc : true })}>
                    {c.label}{sort.key === c.key ? (sort.desc ? " ▼" : " ▲") : ""}
                  </button>
                </th>
              ))}
              <th className="l">Verdict</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => (
              <tr key={r.symbol} className={r.s && !r.current ? "bm-stale" : ""}>
                <td className="l">
                  <button className="link bm-sym" onClick={() => onOpen(r.symbol)} title={`Open ${r.symbol} in Live Charts`}>{r.symbol}</button>
                  {r.s?.clipped && <small className="op-sub" title="the history starts after the range's start">from {r.s.start}</small>}
                </td>
                {r.s ? (
                  <>
                    {COLS.map((c) => {
                      const v = c.value(r.s!);
                      return <td key={c.key} className={c.better && v !== null && v === best[c.key] ? "bm-best" : undefined}>{c.cell(r.s!)}</td>;
                    })}
                    <td className={`l ${r.s.verdict.ok ? "up" : ""}`}>{r.s.verdict.label}</td>
                  </>
                ) : (
                  <td className="l bm-msg" colSpan={COLS.length + 1}>
                    {r.load?.state === "error" ? <span className="down">{r.load.error}</span>
                      : r.error ? <span className="down">{r.error}</span>
                        : <><span className="spinner spinner-sm bm-spin" /> {r.load?.state === "ok" ? "Testing…" : r.load?.state === "loading" && r.load.note ? r.load.note : "Loading history…"}</>}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.some((r) => r.s?.clipped) && (
        <p className="ml-note">"from" = that ticker's history starts after the range's start (a younger listing, or the K lines the server keeps for this interval).</p>
      )}
    </div>
  );
}

const pctText = (v: number) => `${Number(v.toFixed(2))}%`;

/** The Benchmark's money: dollars or shares a buy, and the max budget (every approach starts with it; the strategy's moves with its realized profit). */
function MoneyBox({ money, sizeByWin, onChange }: { money: BenchMoney; sizeByWin: boolean; onChange: (m: BenchMoney) => void }) {
  const shown = { buy: String(money.buy), shares: String(money.shares), budget: String(money.budget), pct: String(money.pct) };
  const [text, setText] = useState(shown);
  useEffect(() => { setText({ buy: String(money.buy), shares: String(money.shares), budget: String(money.budget), pct: String(money.pct) }); }, [money.buy, money.shares, money.budget, money.pct]);
  const dollars = money.by === "dollars", pctBy = money.by === "pct";
  const next = { buy: Number(text.buy), shares: Number(text.shares), budget: Number(text.budget), pct: Number(text.pct) };
  const err = pctBy && !(next.pct >= 0.1 && next.pct <= 100) ? "A buy must be 0.1% to 100% of the budget."
    : dollars && !(next.buy >= 1) ? "A buy must be at least $1."
    : dollars && next.buy > 1e7 ? "A buy can be at most $10,000,000."
    : money.by === "shares" && !(Number.isInteger(next.shares) && next.shares >= 1) ? "A buy must be a whole number of shares, at least 1."
    : money.by === "shares" && next.shares > 1e7 ? "A buy can be at most 10,000,000 shares."
    : !(next.budget >= 1) ? "The max budget must be at least $1."
    : dollars && !(next.budget >= next.buy) ? "The max budget must be at least one buy."
    : next.budget > 1e9 ? "The max budget can be at most $1,000,000,000." : null;
  const commit = (t: typeof text, by = money.by) => {
    const m: BenchMoney = { by, buy: Math.round(Number(t.buy) * 100) / 100, shares: Number(t.shares), budget: Math.round(Number(t.budget) * 100) / 100, pct: Math.round(Number(t.pct) * 100) / 100 };
    if (moneyOk(m)) onChange(m);       // invalid: keep the last good money
  };
  const edit = (k: keyof typeof text, v: string) => { const t = { ...text, [k]: v }; setText(t); commit(t); };
  const sh = (f: number) => sharesAt(money.shares, f).toLocaleString("en-US");
  return (
    <div className="bm-money">
      <Seg label="Size each buy by" value={money.by} onChange={(v) => { setText(shown); commit(shown, v); }} options={[
        ["dollars", "Dollars", "the same dollar amount at every buy (fractional shares: amount / buy price)"],
        ["shares", "Shares", "the same number of shares at every buy"],
        ["pct", "% of budget", "a share of the strategy's budget at that moment: the start + the profit it has realized so far (minus losses). With 'Everything' selling it changes after each sale of everything: 10% of $10,000 is $1,000 a buy; once a sale takes the budget to $11,000, $1,100"]]} />
      {pctBy
        ? <label><input type="number" min={0.1} max={100} step={1} inputMode="decimal" value={text.pct} aria-label="% of the budget a buy"
            className={err ? "bad" : undefined} onChange={(e) => edit("pct", e.target.value)} onBlur={() => setText(shown)} /><span>%</span> of the budget a buy</label>
        : dollars
        ? <label><span>$</span><input type="number" min={1} step={50} inputMode="decimal" value={text.buy} aria-label="Dollars a buy"
            className={err ? "bad" : undefined} onChange={(e) => edit("buy", e.target.value)} onBlur={() => setText(shown)} /> a buy</label>
        : <label><input type="number" min={1} step={1} inputMode="numeric" value={text.shares} aria-label="Shares a buy"
            className={err ? "bad" : undefined} onChange={(e) => edit("shares", e.target.value)} onBlur={() => setText(shown)} /> shares a buy</label>}
      <label><span>$</span><input type="number" min={1} step={1000} inputMode="decimal" value={text.budget} aria-label="Max budget"
        className={err ? "bad" : undefined} onChange={(e) => edit("budget", e.target.value)} onBlur={() => setText(shown)} /> max budget</label>
      <small className={err ? "bm-money-n down" : "bm-money-n"}>
        {err ?? <>{pctBy
          ? <>Each buy is {sizeByWin ? <>{pctText(money.pct * 1.5)} / {pctText(money.pct)} / {pctText(money.pct * 0.5)} / {pctText(money.pct * 0.25)} (by its entry card's win-rate rank, best to worst)</> : pctText(money.pct)} of
            the strategy's budget at that moment: {money0((money.budget * money.pct) / 100)}{sizeByWin ? " (at " + pctText(money.pct) + ")" : ""} at the start, then more or less as its realized profit (or loss) moves the budget
            (with "Everything" selling, after each sale of everything).</>
          : dollars
          ? sizeByWin
            ? <>Each buy is {money0(money.buy * 1.5)} / {money0(money.buy)} / {money0(money.buy * 0.5)} / {money0(money.buy * 0.25)} by its entry card's win-rate rank (best to worst).</>
            : <>Each buy is {money0(money.buy)}.</>
          : sizeByWin
            ? <>Each buy is {sh(1.5)} / {sh(1)} / {sh(0.5)} / {sh(0.25)} shares by its entry card's win-rate rank (best to worst; whole shares, at least 1).</>
            : <>Each buy is {sh(1)} share{money.shares === 1 ? "" : "s"}.</>}
          {" "}Your strategy's max budget moves with its trading: it starts here and grows by the profit it realizes (losses take it down);
          a buy that would take the money in lots held (at cost) past it is skipped{money.by === "shares" ? " (with shares, a buy costs more as the price rises)" : ""}.
          {" "}The lump sum and weekly DCA keep the starting budget: all of it at the first close, or the budget ÷ the range's weeks each week.</>}
      </small>
    </div>
  );
}

interface PageProps {
  active: boolean;
  onOpen: (symbol: string) => void;
  /** the strategy settings - the Live Charts backtest's, shared with it */
  opts: StrategyOptions;
  setOpts: (o: StrategyOptions) => void;
}

export function BenchmarkPage({ active, onOpen, opts, setOpts }: PageProps) {
  const [saved, setSaved] = useState<Saved>(loadSaved);
  const set = (q: Partial<Saved>) => setSaved((s) => ({ ...s, ...q }));
  useEffect(() => {      // (strategy settings saved by an older version under this key are dropped)
    try { localStorage.setItem(STORE, JSON.stringify(saved)); } catch { /* storage full / disabled */ }
  }, [saved]);

  // the last run: its tickers and interval, and each ticker's history
  const [run, setRun] = useState<{ symbols: string[]; interval: BenchInterval } | null>(null);
  const [loads, setLoads] = useState<Record<string, Load>>({});
  const cache = useRef(new Map<string, Prepared>());       // `${interval}|${symbol}`
  const ctrl = useRef<AbortController | null>(null);

  const start = (interval = saved.interval) => {
    const symbols = saved.tickers;
    if (!symbols.length) return;
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const key = (s: string) => `${interval}|${s}`;
    for (const k of [...cache.current.keys()]) if (!symbols.some((s) => key(s) === k)) cache.current.delete(k);   // keep only this run's
    setLoads(Object.fromEntries(symbols.map((s) => {
      const p = cache.current.get(key(s));
      return [s, p ? { state: "ok", p } : { state: "loading" }];
    })));
    setRun({ symbols, interval });
    const todo = symbols.filter((s) => !cache.current.has(key(s)));
    let next = 0;
    const loader = async () => {
      while (next < todo.length && !c.signal.aborted) {
        const s = todo[next++];
        try {
          let d;
          for (let attempt = 1; ; attempt++) {
            try {
              d = await api.strategyData(s, { timeframe: interval, extended: false, limit: loadLimit(interval) }, c.signal);
              break;
            } catch (e) {
              if (!(e instanceof ApiError && e.status === 429) || attempt > RETRIES || c.signal.aborted) throw e;
              setLoads((prev) => ({ ...prev, [s]: { state: "loading", note: `Alpaca's request limit reached: trying again in ${RETRY_MS / 1000} s (${attempt} of ${RETRIES})…` } }));
              await wait(RETRY_MS, c.signal);
              if (c.signal.aborted) return;
              setLoads((prev) => ({ ...prev, [s]: { state: "loading" } }));
            }
          }
          if (!d.time?.length) throw new Error(`No completed ${interval} K lines for ${s}.`);
          const p = prepare(d);
          cache.current.set(key(s), p);
          if (!c.signal.aborted) setLoads((prev) => ({ ...prev, [s]: { state: "ok", p } }));
        } catch (e) {
          if (isAbort(e) || c.signal.aborted) return;
          setLoads((prev) => ({ ...prev, [s]: { state: "error", error: (e as Error).message || String(e) } }));
        }
      }
    };
    for (let i = 0; i < concurrency(interval); i++) void loader();
  };
  useEffect(() => () => ctrl.current?.abort(), []);
  // the first time the page is shown: run the saved tickers
  useEffect(() => { if (active && !run) start(); }, [active]);     // eslint-disable-line react-hooks/exhaustive-deps

  // compute in a worker: every ticker whose history is loaded and whose result is missing or out of date
  // the picked range, or the longest offered if it is longer than the run's interval allows (3Y / 5Y on 1H / 4H)
  const runTf = run?.interval ?? saved.interval, years = longYears(runTf);
  const range = rangesFor(runTf).includes(saved.range) ? saved.range : "1Y";
  const spans = benchSpans(runTf, range);
  const money = saved.money;
  const sig = JSON.stringify([opts, spans, money]);
  const [results, setResults] = useState<Record<string, Result>>({});
  // jobs sent and not answered yet, by id: the ticker and the history it was given
  const worker = useRef<{ w: Worker; sig: string; spans: BenchSpan[]; jobs: Map<number, { symbol: string; p: Prepared }> } | null>(null);
  const jobId = useRef(0);
  useEffect(() => {
    if (!run || !active) return;      // settings changed on Live Charts: re-run when this page is shown
    const t = setTimeout(() => {
      let wk = worker.current;
      if (wk && wk.sig !== sig) { wk.w.terminate(); wk = worker.current = null; }
      for (const s of run.symbols) {
        const l = loads[s];
        if (l?.state !== "ok") continue;
        const r = results[s];
        if ((r && r.sig === sig && r.p === l.p) || [...(wk?.jobs.values() ?? [])].some((j) => j.symbol === s && j.p === l.p)) continue;
        if (!wk) {
          const w = new Worker(new URL("../../strategy/benchWorker.ts", import.meta.url), { type: "module" });
          const mine = { w, sig, spans, jobs: new Map<number, { symbol: string; p: Prepared }>() };
          w.onmessage = (e: MessageEvent<BenchReply>) => {
            const m = e.data, job = mine.jobs.get(m.id);
            mine.jobs.delete(m.id);
            if (!job) return;
            const { symbol, p } = job;
            setResults((prev) => ({ ...prev, [symbol]: m.type === "done"
              ? { sig: mine.sig, p, spans: mine.spans, stats: m.stats } : { sig: mine.sig, p, spans: mine.spans, error: `Backtest failed: ${m.error}` } }));
          };
          w.onerror = (e) => {
            setResults((prev) => ({ ...prev, ...Object.fromEntries([...mine.jobs.values()].map(({ symbol, p }) => [symbol, { sig: mine.sig, p, spans: mine.spans, error: `Backtest failed: ${e.message}` }])) }));
            mine.jobs.clear();
          };
          wk = worker.current = mine;
        }
        const id = ++jobId.current;
        wk.jobs.set(id, { symbol: s, p: l.p });
        wk.w.postMessage({ id, symbol: s, p: l.p, o: opts, spans, money } satisfies BenchJob);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [run, loads, sig, active]);     // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => worker.current?.w.terminate(), []);

  // a ticker removed from the list leaves the tables at once; one added joins them at the next run
  const shown = (run?.symbols ?? []).filter((s) => saved.tickers.includes(s));
  const added = saved.tickers.filter((s) => run && !run.symbols.includes(s));
  // the rows of the q-th range; results of other ranges (an older run) are shown only where the range is the same
  const rows = (q: number): Row[] => shown.map((symbol) => {
    const load = loads[symbol], r = results[symbol];
    const fresh = !!r && load?.state === "ok" && r.p === load.p;
    const at = fresh && r.stats ? r.spans.indexOf(spans[q]) : -1;
    return { symbol, load, s: at >= 0 ? r.stats![at] : null, error: fresh ? r.error : undefined, current: fresh && r.sig === sig };
  });
  const o = opts;
  const intraday = runTf !== "1Day";
  const loading = run ? run.symbols.some((s) => loads[s]?.state === "loading") : false;

  return (
    <section className="card ml-card bt-page bm-page" id="benchmark">
      <div className="card-title">
        <h2>Backtest Benchmark <small>your strategy on several tickers · year to date, 3, 5 and 10 years (intraday: YTD, 1 and 2 years) plus the range you pick · which tickers it works best on</small></h2>
      </div>
      <div className="ml-body">
        <div className="bm-controls">
          <TickerBox tickers={saved.tickers} onChange={(t) => set({ tickers: t })} onRun={() => start()} />
          <Ctl label="Interval">
            <Seg label="Interval" value={saved.interval} onChange={(v) => { set({ interval: v }); if (run) start(v); }}
              options={BENCH_INTERVALS.map(([k, t]) => [k, t] as [BenchInterval, string])} />
          </Ctl>
          <Ctl label={`Also show · always ${benchSpans(saved.interval, "YTD").map((r) => (typeof r === "number" ? `${r}Y` : r)).join(", ")}`}>
            <Seg label="Range" value={rangesFor(saved.interval).includes(saved.range) ? saved.range : "1Y"} onChange={(v) => set({ range: v })}
              options={rangesFor(saved.interval).map((r) => [r, r, r === "YTD" ? "since January 1" : `the last ${r.replace("M", " months").replace("Y", " years")}`] as [BenchRange, string, string])} />
          </Ctl>
          <button className="btn btn-primary bm-run" onClick={() => start()} disabled={!saved.tickers.length}>
            {loading ? <><span className="spinner spinner-sm" /> Loading…</> : "Run benchmark"}
          </button>
        </div>
        {added.length > 0 && <div className="ml-check warn">Not tested yet: {added.join(", ")} - press Run benchmark.</div>}

        <StrategySettings o={o} setOpts={setOpts} timeframe={saved.interval}
          fixedMoney sizing={<MoneyBox money={money} sizeByWin={o.sizeByWin} onChange={(m) => set({ money: m })} />}
          headExtra={<span className="cs-mode-t" title="the same settings as the Live Charts backtest: a change here or there applies to both">shared with Live Charts</span>} />

        {run && shown.length > 0 && (
          <>
            <div className="ml-section bm-part">Tickers compared · {spans.map(spanLabel).join(" · ")}</div>
            {spans.map((r, q) => <Results key={`r-${r}`} title={spanLabel(r)} rows={rows(q)} onOpen={onOpen} />)}
            <div className="ml-section bm-part">Your strategy vs lump sum vs weekly DCA · the same {money0(money.budget)} budget</div>
            {spans.map((r, q) => <BudgetTable key={`b-${r}`} title={spanLabel(r)} rows={rows(q)} />)}
            <p className="ml-note">
              {run.interval === "1Day" ? "Daily" : run.interval === "4Hour" ? "4-hour" : "1-hour"} K lines, regular hours. Budget {money0(money.budget)} for every approach: your strategy buys {money.by === "pct"
                ? `${o.sizeByWin ? `${pctText(money.pct)} × its card's share (size by win rate: 1.5 / 1 / 0.5 / 0.25 times it by the card's rank, so ${pctText(money.pct * 1.5)} to ${pctText(money.pct * 0.25)})` : pctText(money.pct)} of its budget at that moment (the start + the profit realized so far, minus losses) at each signal`
                : money.by === "shares"
                ? o.sizeByWin
                  ? `${money.shares} shares × its card's share at each signal (size by win rate: the checked cards ranked by win rate get 1.5 / 1 / 0.5 / 0.25 times it, whole shares and at least 1, so ${sharesAt(money.shares, 1.5)} to ${sharesAt(money.shares, 0.25)}; each ticker ranks its own cards on its own history)`
                  : `${money.shares} share${money.shares === 1 ? "" : "s"} at each signal`
                : o.sizeByWin
                  ? `${money0(money.buy)} × its card's share at each signal (size by win rate: the checked cards ranked by win rate get 1.5 / 1 / 0.5 / 0.25 times it, so ${money0(money.buy * 1.5)} to ${money0(money.buy * 0.25)}; each ticker ranks its own cards on its own history)`
                  : `${money0(money.buy)} at each signal`}
              {" "}and holds at most its budget in lots (at cost): {money0(money.budget)} at the start, plus the profit it has realized so far (minus losses); a signal whose buy would go past it is skipped{o.maxLots !== null ? `, and so is one while ${o.maxLots} lots are held (your max lots held)` : ""}{o.stronger !== null ? `, and so is one after a buy (until ${STRONGER_QUIET} K lines in a row with no checked condition met) unless a condition it fires on reads stronger than at the last buy (${COND_KEYS.filter((k) => o.conds[k]).map((k) => strongerText(k, o.stronger!)).join(", ")})` : ""};
              the lump sum buys {money0(money.budget)} at the range's first close, weekly DCA buys {money0(money.budget)} / the range's weeks at each week's first close; cash not invested earns nothing.
              {" "}A buy is won if sold at a profit, lost if sold at a loss; a lot still held is won if it is above its buy price at the close of its {WIN_WITHIN}th K line, lost if not (not counted before that). Click a column to sort,
              a ticker to open it in Live Charts; the best value of a column is highlighted.
              {intraday && ` On ${run.interval === "4Hour" ? "4-hour" : "1-hour"} K lines the long range is ${years} years: Alpaca sends intraday history in small pieces, and 10 years of one ticker would use the free plan's whole request limit for a minute.`}
              {intraday && o.conds.vix && " Yahoo keeps about 2 years of hourly VIX: older K lines can't meet the VIX jumps condition."}
              {" "}Without trading costs; past results, not advice.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
