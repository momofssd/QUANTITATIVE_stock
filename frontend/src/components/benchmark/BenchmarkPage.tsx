/**
 * Backtest Benchmark page: the user's strategy - the Live Charts backtest's own settings, shared (a change on either
 * page, or the optimization loading its pick, applies to both) - on several tickers at once, to see which ones it fits
 * best. Each ticker is tested over 3M, 6M, 1Y, 3Y, 5Y and 10Y ending at its latest completed K line (1 hour / 4 hours:
 * 3M, 6M, 1Y, 2Y - see strategy/benchmark.ts) and compared by a % yield: total return on the average capital used.
 *   data     /api/strategy/data per ticker (the longest range of K lines, 3 at a time), cached per interval while the page lives
 *   compute  in a Web Worker (benchWorker.ts), one ticker per message; settings changes re-run from the cached data
 *            (debounced), results stream in
 * Tickers are typed one at a time (Enter adds one; Enter on an empty box runs the benchmark).
 * Tickers, interval and money are kept in localStorage; the strategy settings are the Live Charts backtest's (the defaults after a refresh).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, isAbort } from "../../services/api";
import { BENCH_INTERVALS, BENCH_MONEY, loadLimit, moneyOk, longYears, periodLabel, rangesFor, spanLabel, yearsFor, type BenchInterval, type BenchPeriod, type BenchStats, type BenchMoney } from "../../strategy/benchmark";
import type { BenchJob, BenchReply } from "../../strategy/benchWorker";
import { COND_KEYS, prepare, STRONGER_QUIET, strongerRuleText, type Prepared, type StrategyOptions } from "../../strategy/custom";
import { WIN_WITHIN } from "../../strategy/simulate";
import type { AdminApi } from "../../hooks/useAdmin";
import { AdminLock } from "../strategy/AdminLock";
import { StrategySettings } from "../strategy/StrategySettings";
import { AssetChart } from "./AssetChart";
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

/** money: dollars a buy and the max budget */
interface Saved { tickers: string[]; interval: BenchInterval; money: BenchMoney }

/** The saved money ({budget, buy}; a version that saved {by: "pct", pct}: that % of the budget in dollars; one that
 *  saved shares a buy: the default dollars). */
function savedMoney(m: unknown): BenchMoney | null {
  if (!m || typeof m !== "object") return null;
  const { budget, by, buy, pct } = m as Record<string, unknown>;
  if (typeof budget !== "number") return null;
  const out: BenchMoney = {
    budget,
    buy: (by === "pct" || typeof buy !== "number") && typeof pct === "number" ? Math.round(budget * pct) / 100
      : by !== "shares" && typeof buy === "number" ? buy : BENCH_MONEY.buy,
  };
  return moneyOk(out) ? out : null;
}

function loadSaved(): Saved {
  const fresh: Saved = { tickers: DEFAULT_TICKERS, interval: "1Day", money: BENCH_MONEY };
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? "null") as Partial<Saved> | null;
    if (!s || typeof s !== "object") return fresh;
    return {
      tickers: Array.isArray(s.tickers) ? splitTickers(s.tickers.join(" ")).symbols
        : typeof s.tickers === "string" ? splitTickers(s.tickers).symbols : fresh.tickers,     // a string: saved by an older version
      interval: BENCH_INTERVALS.some(([k]) => k === s.interval) ? s.interval! : fresh.interval,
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
interface Result { sig: string; p: Prepared; spans: BenchPeriod[]; stats?: BenchStats[]; error?: string }

/** A column of the results tables. better: which way is better (the best value is highlighted). */
interface Col {
  key: string; label: string; title: string; better?: "high";
  value: (s: BenchStats) => number | null;
  cell: (s: BenchStats) => ReactNode;
}

const yieldCell = (s: BenchStats) => (s.yield === null ? "—"
  : <><b className={cls(s.yield)}>{sp(s.yield, 1)}</b><small className="op-sub"><span className={cls(s.yieldSold)}>{sp(s.yieldSold ?? 0, 1)}</span> sold · <span className={cls(s.yieldHeld)}>{sp(s.yieldHeld ?? 0, 1)}</span> held</small></>);

const COLS: Col[] = [
  { key: "yield", label: "Total return on avg capital", better: "high", value: (s) => s.yield, cell: yieldCell,
    title: "total profit (sold + held at the range's last close) / the average capital used (the money tied up in lots, averaged over every K line of the range)" },
  { key: "buys", label: "Buys", title: "buys in the range (sold · still held at its end)", value: (s) => s.buys,
    cell: (s) => <>{s.buys.toLocaleString()}<small className="op-sub">{s.sold} sold · {s.held} held</small></> },
  { key: "win", label: "Win rate", better: "high", value: (s) => s.winRate,
    title: `won / (won + lost): won = sold at a profit, lost = sold at a loss; a lot still held is not counted for its first ${WIN_WITHIN} K lines, then won / lost by its unrealized profit at the range's last close`,
    cell: (s) => <>{s.winRate === null ? "—" : pct(s.winRate, 0)}<small className="op-sub">{s.won} won · {s.lost} lost</small></> },
  { key: "avg", label: "Avg return / trade", better: "high", title: "average return of the sold trades", value: (s) => s.avg,
    cell: (s) => <b className={cls(s.avg)}>{sp(s.avg)}</b> },
  { key: "capital", label: "Avg / peak capital", title: "the money tied up in lots: averaged over the range (what the yield is on) / the most at once", value: (s) => s.avgCapital,
    cell: (s) => <>{usd(s.avgCapital, false)}<small className="op-sub">peak {usd(s.capital, false)}</small></> },
  { key: "roi", label: "ROI on capital", better: "high", title: "total profit / peak capital", value: (s) => s.roi,
    cell: (s) => <b className={cls(s.roi)}>{s.roi === null ? "—" : sp(s.roi, 1)}</b> },
  { key: "bars", label: "Avg K lines held", title: "average K lines a sold trade was held", value: (s) => s.avgBars,
    cell: (s) => (s.avgBars === null ? "—" : s.avgBars.toFixed(1)) },
  { key: "edge", label: "Edge vs random", better: "high", title: "average return per trade minus entering at any K line with the same exits", value: (s) => s.edge,
    cell: (s) => <span className={cls(s.edge)}>{sp(s.edge)}</span> },
  { key: "hold", label: "Buy & hold", title: "holding the stock over the same K lines", value: (s) => s.hold,
    cell: (s) => <span className={cls(s.hold)}>{sp(s.hold, 1)}</span> },
];

interface Row { symbol: string; load: Load | undefined; s: BenchStats | null; error?: string; current: boolean }

const money0 = (v: number) => usd(v, false);

/** $12,345 -> "$12.3k", $1,234,567 -> "$1.23M", $1,034 -> "$1,034" (compact, for the yield tables) */
const kUsd = (v: number) => {
  const a = Math.abs(v), sign = v < 0 ? "−" : "";
  return a >= 1e6 ? `${sign}$${(a / 1e6).toFixed(2)}M` : a >= 1e4 ? `${sign}$${(a / 1e3).toFixed(1)}k` : `${sign}$${Math.round(a).toLocaleString("en-US")}`;
};

/** the ranges that span years: their Average / year row divides by these */
const YEARS_IN: Record<string, number> = { "2Y": 2, "3Y": 3, "5Y": 5, "10Y": 10 };

/** the return on the assets (profit / the max budget) beat buy & hold over the same period */
const beats = (s: BenchStats) => s.buys > 0 && s.profit / (s.assets - s.profit) > s.hold;
/** buy & hold did better than the strategy's return on the max budget (0 with no buys): its line is highlighted */
const holdBeats = (s: BenchStats) => s.hold > (s.buys > 0 ? s.profit / (s.assets - s.profit) : 0);

/** The tickers by the % yield the strategy made on them (total return on the average capital used), one column per
 *  period (ranges ending now, or calendar years); click a column to sort. A cell is green when its return on the
 *  assets (profit / the max budget) beat buy & hold over the same period. */
function YieldTable({ periods, rowsOf, sortFirst, onOpen }: {
  periods: BenchPeriod[]; rowsOf: (x: BenchPeriod) => Row[]; sortFirst: BenchPeriod; onOpen: (s: string) => void;
}) {
  const [sort, setSort] = useState<BenchPeriod>(sortFirst);
  const all = new Map(periods.map((x) => [x, rowsOf(x)]));
  const symbols = rowsOf(periods[0]).map((r) => r.symbol);
  const at = (x: BenchPeriod, sym: string) => all.get(x)!.find((r) => r.symbol === sym)!;
  const key = (sym: string) => (periods.includes(sort) ? at(sort, sym).s?.yield ?? null : null);
  const sorted = [...symbols].sort((a, b) => {
    const x = key(a), y = key(b);
    if (x === null || y === null) return x === null ? (y === null ? 0 : 1) : -1;     // no value last
    return y - x;
  });
  /** all the tickers together in period x, as one account (each with its own max budget): the yield is the total
   *  profit / the total average capital used; buy & hold the average of theirs (equal money in each); null = none yet */
  const totalOf = (x: BenchPeriod) => {
    const ss = symbols.map((sym) => at(x, sym).s).filter((s): s is BenchStats => !!s);
    if (!ss.length) return null;
    const sum = (f: (s: BenchStats) => number) => ss.reduce((a, s) => a + f(s), 0);
    const profit = sum((s) => s.profit), avgCapital = sum((s) => s.avgCapital), assets = sum((s) => s.assets);
    return {
      n: ss.length, profit, avgCapital, assets, budget: assets - profit, cash: sum((s) => s.cash), held: sum((s) => s.holding),
      buys: sum((s) => s.buys), yield: avgCapital > 0 ? profit / avgCapital : null, hold: sum((s) => s.hold) / ss.length,
    };
  };
  return (
    <div className="bm-results">
      <div className="table-scroll">
        <table className="grid sg-small bm-table bm-yield">
          <thead>
            <tr>
              <th className="l">Ticker</th>
              {periods.map((x) => (
                <th key={x} title={`${typeof x === "number" ? `${x}${periodLabel(x) !== String(x) ? " so far" : ""}` : spanLabel(x)}: total return on the average capital used`}>
                  <button className="link bm-sort" onClick={() => setSort(x)}>{periodLabel(x)}{sort === x ? " ▼" : ""}</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((sym) => {
              const first = at(periods[0], sym);
              return (
                <tr key={sym} className={first.s && !first.current ? "bm-stale" : ""}>
                  <td className="l"><button className="link bm-sym" onClick={() => onOpen(sym)} title={`Open ${sym} in Live Charts`}>{sym}</button></td>
                  {periods.map((x) => {
                    const row = at(x, sym), s = row.s;
                    if (!s) {
                      return <td key={x} className="bm-msg">{row.load?.state === "error" ? <span className="down" title={row.load.error}>error</span>
                        : row.error ? <span className="down" title={row.error}>error</span> : <span className="spinner spinner-sm bm-spin" />}</td>;
                    }
                    const win = beats(s);
                    return (
                      <td key={x} className={win ? "bm-win" : holdBeats(s) ? "bm-holdwin" : undefined}
                        title={`${s.start} → ${s.end} · total return ${s.yield === null ? "—" : sp(s.yield, 1)} on ${money0(s.avgCapital)} average capital (sold ${sp(s.yieldSold ?? 0, 1)}, held ${sp(s.yieldHeld ?? 0, 1)}) · buy & hold ${sp(s.hold, 1)}${s.yield === null ? "" : win ? " · beat buy & hold" : " · did not beat buy & hold"}`}>
                        {s.yield === null ? <span className="op-sub">no buys</span>
                          : <>
                            <small className="op-sub">{s.buys} buy{s.buys === 1 ? "" : "s"}</small>
                            <small className="op-sub">on avg used <b className={cls(s.yield)}>{sp(s.yield, 1)}</b></small>
                            <small className="op-sub bm-budget">on budget <span className={`bm-b ${cls(Math.round(s.profit))}`}>{sp(s.profit / (s.assets - s.profit), 1)}</span></small>
                          </>}
                        <small className="op-sub bm-bh">B&amp;H <span className={cls(s.hold)}>{sp(s.hold, 1)}</span>{s.clipped ? ` · from ${s.start}` : ""}</small>
                        <span className="bm-assets" title={`total assets at ${s.end}: ${money0(s.cash)} cash + ${money0(s.holding)} in shares held (at the last close) = ${money0(s.assets)}: the max budget + the period's total profit (${usd(s.profit)}) · return on the max budget ${sp(s.profit / (s.assets - s.profit), 1)}`}>
                          <b className={cls(Math.round(s.profit))}>{kUsd(s.assets)}</b> assets
                          <small className="op-sub">{kUsd(s.cash)} cash · {kUsd(s.holding)} held</small></span>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
          {symbols.length > 1 && (
            <tfoot>
              <tr className="bm-total">
                <td className="l" title="every ticker starts with its own max budget; the total is all of them together as one account">
                  <b>Total</b>{(() => {
                    const s = periods.map((x) => symbols.map((sym) => at(x, sym).s).find(Boolean)).find(Boolean);
                    return s ? <small className="op-sub">{symbols.length} × {kUsd(s.assets - s.profit)}</small> : null;
                  })()}
                </td>
                {periods.map((x) => {
                  const t = totalOf(x);
                  if (!t) return <td key={x}>—</td>;
                  const win = t.buys > 0 && t.profit / t.budget > t.hold, holdWin = t.hold > (t.buys > 0 ? t.profit / t.budget : 0);
                  return (
                    <td key={x} className={`bm-tcell${win ? " bm-win" : holdWin ? " bm-holdwin" : ""}`} title={`all ${t.n} tickers together: total profit ${usd(t.profit)} on ${money0(t.avgCapital)} average capital used = ${t.yield === null ? "—" : sp(t.yield, 1)} · buy & hold of the same tickers (equal money in each) ${sp(t.hold, 1)} · at the period's end ${money0(t.cash)} cash + ${money0(t.held)} in shares held = ${money0(t.assets)}, from ${money0(t.budget)} (${t.n} × the max budget)`}>
                      {t.yield === null ? <span className="op-sub">no buys</span>
                        : <>
                          <small className="op-sub">{t.buys} buys</small>
                          <small className="op-sub">on avg used <b className={cls(t.yield)}>{sp(t.yield, 1)}</b></small>
                          <small className="op-sub bm-budget">on budget <span className={`bm-b ${cls(Math.round(t.profit))}`}>{sp(t.profit / t.budget, 1)}</span></small>
                        </>}
                      <small className="op-sub bm-bh">B&amp;H <span className={cls(t.hold)}>{sp(t.hold, 1)}</span>{t.n < symbols.length ? ` · ${t.n} of ${symbols.length} tickers` : ""}</small>
                      <span className="bm-assets" title={`return on the max budget: ${usd(t.profit)} / ${money0(t.budget)} = ${sp(t.profit / t.budget, 1)}`}>
                        <b className={cls(Math.round(t.profit))}>{kUsd(t.assets)}</b> assets
                        <small className="op-sub">{kUsd(t.cash)} cash · {kUsd(t.held)} held</small></span>
                    </td>
                  );
                })}
              </tr>
              {periods.some((x) => YEARS_IN[String(x)]) && (
                <tr className="bm-avg">
                  <td className="l" title="the total's yield, buy & hold and return on the max budget divided by the range's years (3Y, 5Y, 10Y)"><b>Average / year</b></td>
                  {periods.map((x) => {
                    const yrs = YEARS_IN[String(x)], t = yrs ? totalOf(x) : null;
                    if (!yrs || !t || t.yield === null) return <td key={x} />;
                    const y = t.yield / yrs, h = t.hold / yrs, b = t.profit / t.budget / yrs;
                    return (
                      <td key={x} className={b > h ? "bm-win" : h > b ? "bm-holdwin" : undefined} title={`the total's yield ${sp(t.yield, 1)} ÷ ${yrs} years = ${sp(y, 1)} a year · buy & hold ${sp(t.hold, 1)} ÷ ${yrs} = ${sp(h, 1)} a year · return on the max budget ${sp(t.profit / t.budget, 1)} ÷ ${yrs} = ${sp(b, 1)} a year`}>
                        <small className="op-sub">on avg used <b className={cls(y)}>{sp(y, 1)}</b> / yr</small>
                        <small className="op-sub bm-budget">on budget <span className={`bm-b ${cls(b)}`}>{sp(b, 1)}</span> / yr</small>
                        <small className="op-sub bm-bh">B&amp;H <span className={cls(h)}>{sp(h, 1)}</span> / yr</small>
                      </td>
                    );
                  })}
                </tr>
              )}
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}

function Results({ title, rows, onOpen }: { title: string; rows: Row[]; onOpen: (s: string) => void }) {
  const [sort, setSort] = useState<{ key: string; desc: boolean }>({ key: "yield", desc: true });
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

/** The Benchmark's money: dollars a buy and the max budget (it moves with the strategy's realized profit). */
function MoneyBox({ money, sizeByWin, onChange }: { money: BenchMoney; sizeByWin: boolean; onChange: (m: BenchMoney) => void }) {
  const shown = { buy: String(money.buy), budget: String(money.budget) };
  const [text, setText] = useState(shown);
  useEffect(() => { setText({ buy: String(money.buy), budget: String(money.budget) }); }, [money.buy, money.budget]);
  const next = { buy: Number(text.buy), budget: Number(text.budget) };
  const err = !(next.buy >= 1) ? "A buy must be at least $1."
    : next.buy > 1e7 ? "A buy can be at most $10,000,000."
    : !(next.budget >= 1) ? "The max budget must be at least $1."
    : !(next.budget >= next.buy) ? "The max budget must be at least one buy."
    : next.budget > 1e9 ? "The max budget can be at most $1,000,000,000." : null;
  const edit = (k: keyof typeof text, v: string) => {
    const t = { ...text, [k]: v };
    setText(t);
    const m: BenchMoney = { buy: Math.round(Number(t.buy) * 100) / 100, budget: Math.round(Number(t.budget) * 100) / 100 };
    if (moneyOk(m)) onChange(m);       // invalid: keep the last good money
  };
  return (
    <div className="bm-money">
      <label><span>$</span><input type="number" min={1} step={50} inputMode="decimal" value={text.buy} aria-label="Dollars a buy"
        className={err ? "bad" : undefined} onChange={(e) => edit("buy", e.target.value)} onBlur={() => setText(shown)} /> a buy</label>
      <label><span>$</span><input type="number" min={1} step={1000} inputMode="decimal" value={text.budget} aria-label="Max budget"
        className={err ? "bad" : undefined} onChange={(e) => edit("budget", e.target.value)} onBlur={() => setText(shown)} /> max budget</label>
      <small className={err ? "bm-money-n down" : "bm-money-n"}>
        {err ?? <>{sizeByWin
          ? <>Each buy is {money0(money.buy * 1.5)} / {money0(money.buy)} / {money0(money.buy * 0.5)} / {money0(money.buy * 0.25)} by its entry card's win-rate rank (best to worst).</>
          : <>Each buy is {money0(money.buy)}.</>}
          {" "}The max budget starts here and moves with the profit the strategy realizes (losses take it down); a buy that would take the money in lots held (at cost) past it is skipped.</>}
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
  /** the strategy settings are shown to the admin only; a guest runs the defaults */
  admin: AdminApi;
}

export function BenchmarkPage({ active, onOpen, opts, setOpts, admin }: PageProps) {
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
  // the ranges ending now, then the calendar years (the current one so far)
  // calendar: the newest year (YTD) first, the oldest last
  const ranges = rangesFor(runTf), calendar = [...yearsFor(runTf)].sort((a, b) => b - a);
  const spans: BenchPeriod[] = [...ranges, ...calendar];
  const money = saved.money;
  const sig = JSON.stringify([opts, spans, money]);
  const [results, setResults] = useState<Record<string, Result>>({});
  // jobs sent and not answered yet, by id: the ticker and the history it was given
  const worker = useRef<{ w: Worker; sig: string; spans: BenchPeriod[]; jobs: Map<number, { symbol: string; p: Prepared }> } | null>(null);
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
  const rowsOf = (x: BenchPeriod): Row[] => shown.map((symbol) => {
    const load = loads[symbol], r = results[symbol];
    const fresh = !!r && load?.state === "ok" && r.p === load.p;
    const at = fresh && r.stats ? r.spans.indexOf(x) : -1;
    return { symbol, load, s: at >= 0 ? r.stats![at] : null, error: fresh ? r.error : undefined, current: fresh && r.sig === sig };
  });
  const o = opts;
  const intraday = runTf !== "1Day";
  const loading = run ? run.symbols.some((s) => loads[s]?.state === "loading") : false;

  return (
    <section className="card ml-card bt-page bm-page" id="benchmark">
      <div className="card-title">
        <h2>Backtest Benchmark <small>your strategy on several tickers · which tickers it fits best, by % yield over 3M, 6M, 1Y, 3Y, 5Y and 10Y (intraday: up to 2Y)</small></h2>
      </div>
      <div className="ml-body">
        <div className="bm-controls">
          <TickerBox tickers={saved.tickers} onChange={(t) => set({ tickers: t })} onRun={() => start()} />
          <Ctl label="Interval">
            <Seg label="Interval" value={saved.interval} onChange={(v) => { set({ interval: v }); if (run) start(v); }}
              options={BENCH_INTERVALS.map(([k, t]) => [k, t] as [BenchInterval, string])} />
          </Ctl>
          <button className="btn btn-primary bm-run" onClick={() => start()} disabled={!saved.tickers.length}>
            {loading ? <><span className="spinner spinner-sm" /> Loading…</> : "Run benchmark"}
          </button>
        </div>
        {added.length > 0 && <div className="ml-check warn">Not tested yet: {added.join(", ")} - press Run benchmark.</div>}

        {admin.admin ? <StrategySettings o={o} setOpts={setOpts} timeframe={saved.interval}
          fixedMoney sizing={<MoneyBox money={money} sizeByWin={o.sizeByWin} onChange={(m) => set({ money: m })} />}
          headExtra={<span className="cs-mode-t" title="the same settings as the Live Charts backtest: a change here or there applies to both">shared with Live Charts</span>} />
          : <div className="bt-bar"><Ctl label="Each buy · max budget" className="bt-size"><MoneyBox money={money} sizeByWin={o.sizeByWin} onChange={(m) => set({ money: m })} /></Ctl></div>}
        <AdminLock a={admin} />

        {run && shown.length > 0 && (
          <>
            <div className="ml-section bm-part">Tickers compared by % yield · total return on the average capital used · {ranges.join(" · ")}</div>
            <p className="bm-key">In each cell, top to bottom: buys · <b>on avg used</b> = the yield: profit ÷ the average money used  · <b>on budget</b> = the return on the assets: profit ÷ the max budget (green = it beat buy &amp; hold) · <b>B&amp;H</b> = buy &amp; hold&apos;s return (green = it beat the strategy on budget) · <b>assets</b> at
              the end = cash + shares held</p>
            <YieldTable periods={ranges} rowsOf={rowsOf} sortFirst="1Y" onOpen={onOpen} />
            <div className="ml-section bm-part">Each year · {periodLabel(calendar[0])} – {calendar[calendar.length - 1]} · one account carried from year to year</div>
            <p className="bm-key">The years are one account from 1 January {calendar[calendar.length - 1]}, starting from the max budget: lots, cash and the budget&apos;s use carry over. <b>on budget</b> = the
              year&apos;s profit ÷ the assets at its start; <b>on avg used</b> counts lots held at the year&apos;s start at their value then - so a year that starts fully invested and buys or sells nothing returns what the ticker did.</p>
            <YieldTable periods={calendar} rowsOf={rowsOf} sortFirst={calendar[1] ?? calendar[0]} onOpen={onOpen} />
            <div className="ml-section bm-part">Assets over time</div>
            <AssetChart ranges={ranges} tickers={shown} intraday={runTf !== "1Day"}
              statsOf={(sym, r) => rowsOf(r).find((x) => x.symbol === sym)?.s ?? null} />
            <details className="bt-more">
              <summary>More statistics per range (buys, win rate, average return, capital, edge vs random)</summary>
              {ranges.map((r) => <Results key={`r-${r}`} title={spanLabel(r)} rows={rowsOf(r)} onOpen={onOpen} />)}
            </details>
            <p className="ml-note">
              {run.interval === "1Day" ? "Daily" : run.interval === "4Hour" ? "4-hour" : "1-hour"} K lines, regular hours. The yield is the strategy's total profit (sold + still held, at the range's
              last close) ÷ its average capital used: the money tied up in lots (at cost), averaged over every K line of the range, with K lines holding nothing
              counted as $0 - so it compares tickers by how well the money worked, not by dollars. Below each: the buys, and buy &amp; hold over the same period; then the account at the period's end, starting from the
              max budget: total assets = cash + the shares held (at the last close); a green "on budget" marks a return on the assets (profit ÷ the
              max budget) above buy &amp; hold's return. The years are slices of one backtest from January 1 of the first year shown to the
              latest K line: each year starts with the lots and cash the previous one ended with; its profit is the change in total assets over the year (lots held
              at its start counted at their value then), and its buy &amp; hold runs from the previous year's last close, like the chart's annual returns.
              Your strategy buys {o.sizeByWin
                ? `${money0(money.buy)} × its card's share at each signal (size by win rate: the checked cards ranked by win rate get 1.5 / 1 / 0.5 / 0.25 times it, so ${money0(money.buy * 1.5)} to ${money0(money.buy * 0.25)}; each ticker ranks its own cards on its own history)`
                : `${money0(money.buy)} at each signal`}
              {" "}and holds at most its budget in lots (at cost): {money0(money.budget)} at the start, plus the profit it has realized so far (minus losses); a signal whose buy would go past it is skipped{strongerRuleText(o, COND_KEYS) ? `, and so is one after a buy (until ${STRONGER_QUIET} K lines in a row with no checked condition met) unless a condition it fires on reads stronger than at the last buy (${strongerRuleText(o, COND_KEYS.filter((k) => o.conds[k]))})` : ""}.
              {" "}A buy is won if sold at a profit, lost if sold at a loss; a lot still held is won if it is above its buy price at the close of its {WIN_WITHIN}th K line, lost if not (not counted before that). Click a column to sort,
              a ticker to open it in Live Charts; in More statistics, the best value of a column is highlighted.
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
