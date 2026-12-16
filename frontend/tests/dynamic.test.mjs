import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

// Load the same TypeScript modules as the worker without a separate test compiler.
const server = await createServer({
  configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
const { prepare, DEFAULT_STRATEGY, runStrategy, optsIn, phaseSetOf, PHASES, strategyForNewTicker } =
  await server.ssrLoadModule("/src/strategy/custom.ts");
const { optimizeDynamic, pickYears, applyCandidate, cut } =
  await server.ssrLoadModule("/src/strategy/optimize.ts");
const { buildStrategyOverlays } = await server.ssrLoadModule("/src/components/strategy/strategyOverlays.tsx");
const { EntryWatch } = await server.ssrLoadModule("/src/strategy/nowcast.ts");
const { nowTip } = await server.ssrLoadModule("/src/components/strategy/nowTip.ts");
await server.close();

const rsiOnly = {
  ...DEFAULT_STRATEGY, sizeByWin: false, sellOrder: "own",
  conds: { bb: false, rsi: true, macd: false, vix: false, conv: false },
  stronger: null, strongerBelow: false, strongerBelow60: false,
  target: null, stop: null, hold: null,
};

test("fresh loads and ticker changes select Dynamic without carrying over trained phases", () => {
  assert.equal(DEFAULT_STRATEGY.optDyn, true);
  assert.equal(DEFAULT_STRATEGY.phases, null);
  const shared = { ...rsiOnly, target: 4.5, stop: 7, hold: 40, dollars: 125 };
  for (const flag of ["optLong", "optWin", "optRoi", "optCombo"]) {
    assert.equal(DEFAULT_STRATEGY[flag], false);
    assert.deepEqual(strategyForNewTicker({ ...shared, optDyn: false, [flag]: true }), shared);
  }
  assert.deepEqual(strategyForNewTicker({ ...shared, optDyn: false }), shared);
  const trained = optimizeDynamic(trainingData(), shared, null).o;
  assert.ok(trained.phases);
  assert.deepEqual(strategyForNewTicker(trained), shared);
});

function input(years) {
  const date = [], close = [];
  for (const [year, prices] of Object.entries(years)) {
    prices.forEach((x, i) => {
      date.push(new Date(Date.UTC(+year, 11, 31 - prices.length + 1 + i)).toISOString().slice(0, 10));
      close.push(x);
    });
  }
  return {
    symbol: "TEST", timeframe: "1d", extended: false, date, time: date.map((d) => Date.parse(d) / 1000),
    close, open: close, high: close.map((x) => x + 1), low: close.map((x) => x - 1), limit: close.length,
  };
}

const history = (years) => prepare(input(years));
const flat = (x) => Array(220).fill(x);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} != ${expected}`);

test("Dynamic needs five distinct annual returns and excludes the last two years", () => {
  // Eligible annual returns in order: -50%, +100%, 0%, +5%, +10%, +30%, -30%.
  const p = history({
    2017: flat(100), 2018: [50], 2019: [100], 2020: [100], 2021: [105],
    2022: [115.5], 2023: [150.15], 2024: [105.105], 2025: [9000], 2026: [1],
  });
  const r = optimizeDynamic(p, rsiOnly, null);
  assert.deepEqual(r.pick.years.map(({ year, role }) => [year, role]), [
    [2018, "worst"], [2019, "best"], [2020, "average"], [2021, "average"], [2022, "average"],
  ]);
  const span = { from: p.chart.time[0], to: Date.UTC(2023, 11, 31) / 1000 };
  assert.equal(pickYears(p, span).years.length, 4);
  assert.equal(optimizeDynamic(p, rsiOnly, span), null);
});

function trainingData() {
  const prices = [100, 110, 130, 105, 110, 135, 100, 110, 120];
  const p = history({
    2019: flat(120), 2020: prices, 2021: prices, 2022: prices, 2023: prices, 2024: prices,
    2025: [10, 900], 2026: [500, 1],
  });
  // Isolate the entry search from indicator warmup and deliberately give each phase a different optimum.
  for (let i = p.chart.date.indexOf("2020-12-23"); i < p.chart.date.indexOf("2025-12-30"); i += prices.length) {
    p.rsi.splice(i, prices.length, 15, 20, 25, 20, 30, 35, 35, 40, 90);
    p.chart.phase.set([0, 0, 0, 1, 1, 1, 2, 2, 2], i);
    p.chart.atr.fill(1, i, i + prices.length);
    p.vixChg[7][i + 1] = 40;
  }
  return p;
}

test("total dollar profit wins even when stricter entries have higher ROI", () => {
  const p = trainingData(), r = optimizeDynamic(p, rsiOnly, null);
  assert.deepEqual(PHASES.map((ph) => r.o.phases[ph].rsiLevel), [20, 30, 40]);
  const gain = (price) => 100 * (120 / price - 1);
  near(r.all.profit, 5 * [100, 110, 105, 110, 100, 110].reduce((s, x) => s + gain(x), 0));
  assert.equal(r.all.realized, 0);
  assert.equal(r.all.profit, r.all.unrealized);
  assert.equal(r.all.buys, 30);
  assert.ok(r.all.profit > r.current.profit);
  const strict = 5 * (gain(100) * 2 + gain(105));
  assert.ok(strict < r.all.profit && strict / 300 > r.all.profit / 600);
  // Changing the held-out years cannot change training results.
  p.chart.close.fill(1e6, -4);
  const again = optimizeDynamic(p, rsiOnly, null);
  assert.deepEqual(again.all, r.all);
  assert.deepEqual(again.o.phases, r.o.phases);
});

test("a shared lot limit can favor skipping a profitable buy in an earlier phase", () => {
  const prices = [115, 100, 120];
  const p = history({
    2019: flat(120), 2020: prices, 2021: prices, 2022: prices, 2023: prices, 2024: prices,
    2025: [120], 2026: [120],
  });
  for (let i = p.chart.date.indexOf("2020-12-29"); i < p.chart.date.indexOf("2025-12-31"); i += 3) {
    p.rsi.splice(i, 3, 25, 20, 90);
    p.chart.phase.set([0, 2, 2], i);
  }
  const r = optimizeDynamic(p, { ...rsiOnly, maxLots: 1 }, null);
  near(r.current.profit, 500 * (120 / 115 - 1));
  near(r.all.profit, 100);
  assert.deepEqual(r.phases.map((ph) => ph.best.buys), [0, 0, 5]);
  assert.deepEqual(r.o.phases.between, phaseSetOf(rsiOnly));
});

test("training matches independent annual backtests with card sizing, FIFO and retained shares", () => {
  const p = trainingData(), o = {
    ...rsiOnly, conds: { ...rsiOnly.conds, vix: true }, sizeByWin: true,
    target: 3.5, stop: 10, hold: 5, sellOrder: "fifo_cost", maxLots: 2,
  };
  const r = optimizeDynamic(p, o, null);
  assert.ok(r.all.profit >= r.current.profit);
  assert.deepEqual({ ...r.o, phases: null }, o);
  for (const phase of PHASES) {
    for (const key of ["target", "stop", "hold"]) assert.ok(!(key in r.o.phases[phase]));
  }
  let realized = 0, unrealized = 0, kept = 0, sized = 0;
  for (const { year } of r.pick.years) {
    const lo = p.chart.date.findIndex((d) => d.startsWith(String(year)));
    const hi = p.chart.date.findLastIndex((d) => d.startsWith(String(year)));
    const chart = cut(p.chart, hi);
    const b = runStrategy({ ...p, chart }, r.o, { from: chart.time[lo], to: chart.time[hi] });
    realized += b.money.realized;
    unrealized += b.money.unrealized;
    kept += b.trades.filter((t) => t.kept > 0).length;
    sized += b.trades.filter((t) => t.stake && t.stake.frac !== 1).length;
  }
  assert.ok(kept > 0 && sized > 0);
  near(r.all.realized, realized);
  near(r.all.unrealized, unrealized);
  near(r.all.profit, realized + unrealized);
  near(r.phases.reduce((s, ph) => s + ph.best.profit, 0), r.all.profit);
  const edited = { ...o, hold: 40, target: 7, stop: null };
  const applied = applyCandidate(edited, r.o);
  assert.deepEqual(applied, { ...edited, phases: r.o.phases });
  assert.deepEqual(applyCandidate(applied, o), edited);
});

test("backtest uses the signal close with either SMA ordering and one fixed exit across phases", () => {
  for (const [first, recent] of [[80, 120], [120, 80]]) {
    const p = history({ 2026: [...flat(first), ...Array(60).fill(recent), 130, 100, 70, 130] });
    const lo = p.chart.close.length - 4;
    assert.deepEqual([...p.chart.phase.slice(lo)], [0, 1, 2, 0]);
    p.rsi.fill(25, lo);
    p.chart.atr.fill(1, lo);
    const phases = Object.fromEntries(PHASES.map((ph, j) =>
      [ph, { ...phaseSetOf(rsiOnly), rsiLevel: [15, 30, 20][j], target: 99, stop: 1, hold: 1 }]));
    const o = { ...rsiOnly, phases, entry: "next_open", target: 3.5, hold: 10 };
    assert.equal(optsIn(o, "between").hold, 10);
    const b = runStrategy(p, o, { from: p.chart.time[lo], to: p.chart.time[lo + 3] });
    assert.deepEqual(b.trades.map((t) => [t.signal, t.entry, t.exit, t.reason, t.target, t.stop]),
      [[lo + 1, lo + 2, lo + 3, "target", 103.5, null]]);
    const { markers } = buildStrategyOverlays(p, b);
    assert.equal(markers.find((m) => m.id === `buy-${lo + 1}`).tip[1], first === 80
      ? "Close · Below SMA 60 (119.83) · Above SMA 200 (92.35)"
      : "Close · Above SMA 60 (81.17) · Below SMA 200 (107.95)");
    assert.match(markers.find((m) => m.id === `sell-${lo + 3}`).tip[1], /Above SMA 60 .*Above SMA 200/);
  }
});

test("current candle tooltip includes the latest price in each average and flags missing history", () => {
  const d = input({ 2026: flat(100) }), watch = new EntryWatch(d);
  assert.equal(nowTip(watch.at(d, rsiOnly, null), rsiOnly)[1], "Close · At SMA 60 (100.00) · At SMA 200 (100.00)");
  const live = { time: [watch.lastTime + 86400], open: [100], high: [160], low: [99], close: [160] };
  assert.equal(nowTip(watch.at(live, rsiOnly, null), rsiOnly)[1], "Price · Above SMA 60 (101.00) · Above SMA 200 (100.30)");
  const short = input({ 2026: Array(80).fill(100) });
  assert.equal(nowTip(new EntryWatch(short).at(short, rsiOnly, null), rsiOnly)[1], "Close · At SMA 60 (100.00) · SMA 200 unavailable");
});
