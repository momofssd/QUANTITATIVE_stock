/**
 * Page composition and the wiring between hooks:
 *   settings -> bars (REST) -> chart + history table
 *   symbol   -> quote (REST) + live stream (WebSocket) -> quote header, chart's live candle
 *   timers   -> slow REST reconciliation (fast fallback polling when the stream is down)
 *   strategy -> the user's entry rules backtested on the symbol / interval's history, entries marked on the K lines
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChartCard } from "./components/chart/ChartCard";
import { Boundary } from "./components/strategy/Boundary";
import { StrategyPanel, StrategyStrip } from "./components/strategy/StrategyPanel";
import { buildStrategyOverlays } from "./components/strategy/strategyOverlays";
import type { PriceChartHandle } from "./components/chart/PriceChart";
import { HistoryTable } from "./components/history/HistoryTable";
import { PortfolioPage } from "./components/portfolio/PortfolioPage";
import { BenchmarkPage } from "./components/benchmark/BenchmarkPage";
import { Banner } from "./components/layout/Banner";
import { SiteFooter } from "./components/layout/SiteFooter";
import { SiteHeader } from "./components/layout/SiteHeader";
import { SubNav } from "./components/layout/SubNav";
import { QuoteHeader } from "./components/quote/QuoteHeader";
import { RecentSymbols } from "./components/quote/RecentSymbols";
import { DataSource } from "./components/sidebar/DataSource";
import { KeyStatistics } from "./components/sidebar/KeyStatistics";
import { useAnnualReturns } from "./hooks/useAnnualReturns";
import { useBanner } from "./hooks/useBanner";
import { isLiveRange, useBars } from "./hooks/useBars";
import { useChartSettings } from "./hooks/useChartSettings";
import { useClock } from "./hooks/useClock";
import { useHealth } from "./hooks/useHealth";
import { useLiveStream } from "./hooks/useLiveStream";
import { useEntryWatch } from "./hooks/useEntryWatch";
import { useCustomStrategy } from "./hooks/useCustomStrategy";
import { useAdmin } from "./hooks/useAdmin";
import { CONV_SETS, DEFAULT_STRATEGY, MACD_SETS, optsAt, optsIn, type BbK, type MacdSet } from "./strategy/custom";
import { isIntraday } from "./config/timeframes";
import { usePolling } from "./hooks/usePolling";
import { useQuote } from "./hooks/useQuote";
import { useRecentSymbols } from "./hooks/useRecentSymbols";
import { useRoute } from "./hooks/useRoute";
import { etEpoch } from "./lib/format";
import type { ChartMarker } from "./chart/ChartEngine";
import { fibDrawing } from "./chart/fibonacci";
import type { BarColumns, LiveMessage } from "./types/api";

const POLL_TICK_MS = 2500;
const MINUTE_BAR_REFRESH_DELAY = 1500;
const NO_MARKERS: ChartMarker[] = [];

const scrollTo = (id: string) => window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);

export default function App() {
  const page = useRoute(); // "#/portfolio" -> Portfolio Strategy; "#/benchmark" -> Backtest Benchmark; otherwise Quote & Chart
  const settings = useChartSettings();
  // a guest sees only the Back Test and its results; the admin (password) the strategy settings too
  const adminApi = useAdmin(), { admin } = adminApi;
  const { symbol, range, timeframe, from, to, extended, params } = settings;
  const banner = useBanner();
  const health = useHealth(banner.showApiError);
  const ready = !!health?.configured;
  const clock = useClock(ready);
  const recent = useRecentSymbols(symbol);

  const quote = useQuote(symbol, ready, banner.showApiError, banner.clear);
  const annual = useAnnualReturns(symbol, ready, quote.quote?.price ?? null);
  // the MACD pane follows the strategy's MACD (its MACD condition checked): the chart's own MACD setting is left as it
  // is and comes back when the condition is unchecked. Set from the strategy's options below (declared after this).
  const [stratMacd, setStratMacd] = useState<MacdSet | null>(() => { const o = DEFAULT_STRATEGY; return o.conds.macd ? o.macdSet : null; });
  // likewise the Bollinger band follows the strategy's band (its Bollinger condition checked): length 20, the card's width
  const [stratBb, setStratBb] = useState<BbK | null>(() => { const o = DEFAULT_STRATEGY; return o.conds.bb ? o.bbK : null; });
  // and while the early bullish MA transition card is checked the chart draws its three EMAs ("ema:5,10,20") as its
  // EMA lines; the SMAs stay as the Indicators menu has them (the user can still turn them on / off and change them)
  const [stratMa, setStratMa] = useState<string>(() => { const o = DEFAULT_STRATEGY; return o.conds.conv ? `ema:${CONV_SETS[o.convSet].join(",")}` : ""; });
  const chartParams = useMemo(() => {
    if (!stratMacd && stratBb === null && !stratMa) return params;
    const [ty, ls] = stratMa ? stratMa.split(":") : ["", ""];
    const lines = ls ? ls.split(",").map(Number) : null;
    return {
      ...params,
      ...(stratMacd ? { macd: [...MACD_SETS[stratMacd]] as [number, number, number] } : {}),
      ...(stratBb !== null ? { bb: [20, stratBb] as [number, number] } : {}),
      // two or three lines: the SMA slots always take three lengths (the third hidden when two are drawn)
      ...(lines ? (ty === "ema" ? { ema: lines as [number, number] | [number, number, number] }
        : { sma: [lines[0], lines[1], lines[2] ?? params.sma[2], params.sma[3]] as [number, number, number, number] }) : {}),
    };
  }, [params, stratMacd, stratBb, stratMa]);
  const chartSettings = useMemo(() => {
    if (!stratMa) return settings;
    // only the card's own lines are forced on; every other line is left to the Indicators menu
    const [ty, ls] = stratMa.split(":"), count = ls.split(",").length, enabledSet = new Set(settings.enabledSet);
    for (const k of ["sma1", "sma2", "sma3", "ema1", "ema2", "ema3"] as const) if (k.startsWith(ty) && Number(k[3]) <= count) enabledSet.add(k);
    return { ...settings, enabledSet };
  }, [settings, stratMa]);
  const barsApi = useBars({ symbol, range, timeframe, from, to, extended, params: chartParams }, ready, banner.showApiError);

  // Strategy backtest (the user's own entry rules): entries marked on the K lines, the latest K line's state above
  const intradayTf = isIntraday(timeframe);
  // the chart's selected date range (its first K line = view_start, to its last K line): only signals inside count
  const pay = barsApi.bars?.payload;
  const payTimes = pay?.columns.time;
  const spanFrom = pay && payTimes?.length ? pay.view_start ?? payTimes[0] : undefined;
  const spanTo = payTimes?.length ? payTimes[payTimes.length - 1] : undefined;
  const span = useMemo(() => (spanFrom !== undefined && spanTo !== undefined && pay?.symbol === symbol && pay.timeframe === timeframe
    ? { from: spanFrom, to: spanTo } : null), [spanFrom, spanTo, pay?.symbol, pay?.timeframe, symbol, timeframe]);
  const strat = useCustomStrategy(banner.showApiError, span, admin, symbol);
  // (settings by phase: the chart draws the latest K line's)
  const optsNow = strat.prep ? optsAt(strat.opts, strat.prep.chart, strat.prep.chart.time.length - 1) : optsIn(strat.opts, "above");
  // the chart's MACD pane follows the strategy's MACD while the MACD bearish gap condition is checked
  const wantMacd = optsNow.conds.macd ? optsNow.macdSet : null;
  useEffect(() => setStratMacd(wantMacd), [wantMacd]);
  // the chart's moving averages follow the early MA transition card's three EMAs while it is checked
  const wantMa = optsNow.conds.conv ? `ema:${CONV_SETS[optsNow.convSet].join(",")}` : "";
  useEffect(() => setStratMa(wantMa), [wantMa]);
  // and the chart's Bollinger band follows the card's band width while the Bollinger condition is checked
  const wantBb = optsNow.conds.bb ? optsNow.bbK : null;
  useEffect(() => setStratBb(wantBb), [wantBb]);
  const [stratOn, setStratOn] = useState(true);
  /** a guest's Back Test is still tuning: its results and marks wait for the tuned settings */
  const [stratBusy, setStratBusy] = useState(false);
  /** the column beside the chart, where the strategy backtest's settings card is shown */
  const [sideEl, setSideEl] = useState<HTMLElement | null>(null);
  const sp = strat.prep;
  const stratMatches = !!sp && sp.symbol === symbol && sp.timeframe === timeframe && (!intradayTf || sp.extended === extended);
  const stratShown = !!strat.result && stratMatches && stratOn && !stratBusy && strat.result.chosen.length > 0;
  const stratOv = useMemo(() => (stratShown && sp && strat.result ? buildStrategyOverlays(sp, strat.result) : null),
    [stratShown, sp, strat.result]);
  const runStrat = strat.run;
  const onRunStrategy = useCallback(() => { setStratOn(true); runStrat({ symbol, timeframe, extended: intradayTf && extended }); },
    [runStrat, symbol, timeframe, extended, intradayTf]);
  const openStrategy = useCallback(() => scrollTo("strategy"), []);
  const stratRes = strat.result, stratClear = strat.clear;
  // the Fibonacci drawing (chart toolbar): from the chart's own K lines, no backtest needed
  const fibCols = pay?.columns.time ? (pay.columns as BarColumns) : null;
  const fib = useMemo(() => (fibCols && settings.fib !== "off" ? fibDrawing(fibCols, settings.fib, settings.fibSwing) : null),
    [fibCols, settings.fib, settings.fibSwing]);
  // the mouse over the K line still forming: how close each checked entry condition is (no backtest needed)
  const entryTip = useEntryWatch({ symbol, timeframe, extended: intradayTf && extended }, strat.opts,
    ready && isLiveRange(range, to) && pay?.symbol === symbol && pay.timeframe === timeframe);
  const marks = useMemo(() => ({
    nowTip: entryTip,
    markers: fib?.markers.length ? [...(stratOv?.markers ?? []), ...fib.markers] : stratOv?.markers ?? NO_MARKERS,
    macdMarkers: stratOv?.macdMarkers ?? NO_MARKERS,
    macdZ: stratOv?.macdZ ?? null,
    segments: fib?.segments,
    macdNote: stratOv?.macdNote ?? (stratMacd ? "follows the strategy's MACD" : undefined),
    status: stratOv && stratRes && sp
      ? <Boundary label="The strategy check" onReset={stratClear}><StrategyStrip res={stratRes} dates={sp.chart.date} onOpen={openStrategy} /></Boundary>
      : null,
  }), [stratOv, fib, stratRes, sp, stratClear, openStrategy, stratMacd, entryTip]);

  const chartRef = useRef<PriceChartHandle>(null);
  const [tickVersion, setTickVersion] = useState(0);
  const minuteTimer = useRef(0);
  const live = useRef({ timeframe, extended, range, to });
  live.current = { timeframe, extended, range, to };

  const onLive = useCallback((m: LiveMessage) => {
    if (m.type === "tick") {
      quote.applyTick(m);
      const s = live.current;
      if (isLiveRange(s.range, s.to)
        && chartRef.current?.applyTick({ time: etEpoch(m.t), price: m.p, hi: m.hi, lo: m.lo }, s.timeframe, s.extended)) {
        setTickVersion((v) => v + 1);
      }
    } else if (m.type === "quote") {
      quote.applyLiveQuote(m);
    } else if (m.type === "bar" && m.kind === "minute" && isLiveRange(live.current.range, live.current.to)) {
      // A minute bar just closed: pull bars so indicators and volume include it.
      window.clearTimeout(minuteTimer.current);
      minuteTimer.current = window.setTimeout(() => void barsApi.load("silent"), MINUTE_BAR_REFRESH_DELAY);
    }
  }, [quote.applyTick, quote.applyLiveQuote, barsApi.load]);

  const stream = useLiveStream(ready ? symbol : null, onLive);
  const marketOpen = !!clock?.is_open;

  useEffect(() => {
    if (stream.state === "limit" || stream.state === "error") {
      banner.show({ kind: "warn", title: "Live stream:", message: stream.detail });
    }
  }, [stream.state, stream.detail, banner.show]);

  // With the stream up, polling is only a slow reconciliation (SIP volume, day stats, indicators).
  usePolling(() => {
    if (document.hidden) return;
    const streaming = stream.state === "live";
    const now = Date.now();
    const quoteEvery = streaming ? 30000 : marketOpen ? 5000 : 30000;
    const barsEvery = streaming ? 60000 : marketOpen ? 10000 : 60000;
    if (now - quote.lastLoadAt.current > quoteEvery) void quote.refresh(true);
    if (isLiveRange(range, to) && now - barsApi.lastLoadAt.current > barsEvery) void barsApi.load("silent");
  }, POLL_TICK_MS, ready);

  const bars = barsApi.bars;
  const fitKey = bars && bars.mode === "fit" ? `${bars.key}#${bars.seq}` : bars?.key ?? "";

  return (
    <>
      <header className="site-header">
        <SiteHeader page={page} onPickSymbol={settings.actions.setSymbol} />
        <SubNav clock={clock} />
      </header>

      <main className="wrap">
        {/* a page's own message (source "portfolio-…") shows on that page only */}
        <Banner banner={banner.banner?.source?.startsWith("portfolio") && page !== "portfolio" ? null : banner.banner} />
        {health && !health.configured && !banner.banner && (
          <Banner banner={{ kind: "error", title: "Alpaca credentials missing.", message: "", envHint: true }} />
        )}

        {/* Mounted from the start and kept (settings, results) - it runs its saved tickers the first time it is shown. */}
        <div hidden={page !== "benchmark"}>
          <Boundary label="The backtest benchmark">
            <BenchmarkPage active={page === "benchmark"} opts={admin ? strat.opts : DEFAULT_STRATEGY} setOpts={strat.setOpts} admin={adminApi}
              onOpen={(sym) => { settings.actions.setSymbol(sym); window.location.hash = "#/"; }} />
          </Boundary>
        </div>
        {/* Mounted from the start and kept (settings, results) - it runs its defaults the first time it is shown. */}
        <div hidden={page !== "portfolio"}>
          <PortfolioPage symbol={symbol} active={page === "portfolio"} onError={banner.showApiError}
            onOk={banner.clearFrom} />
        </div>
        {/* The chart page stays mounted (live stream, chart state) while Portfolio Strategy is shown. */}
        <div hidden={page !== "chart"}>
        <QuoteHeader symbol={symbol} quote={quote.quote} stream={stream} marketOpen={marketOpen} />
        <RecentSymbols symbols={recent} current={symbol} onPick={settings.actions.setSymbol} />
        <section className="card stats-strip">
          <KeyStatistics quote={quote.quote} />
          <DataSource quote={quote.quote} health={health} clock={clock} stream={stream} />
        </section>

        <div className="layout">
          <ChartCard
            ref={chartRef} settings={chartSettings} bars={bars}
            overlay={health && !health.configured ? { kind: "message", text: "Waiting for Alpaca credentials in .env." } : barsApi.overlay}
            busyNote={barsApi.busyNote} onNeedOlder={barsApi.loadOlder}
            onDateError={(msg) => (msg ? banner.show({ kind: "warn", message: msg }) : banner.clear())}
            annual={annual} marks={marks}
          />
          {/* the strategy backtest's settings card (StrategyPanel puts it here); its results go below */}
          <aside className="side" ref={setSideEl} />
        </div>

        <Boundary label="The strategy backtest" onReset={strat.clear}>
          <StrategyPanel key={symbol} s={strat} chart={{ symbol, timeframe, extended: intradayTf && extended }} onRun={onRunStrategy}
            shown={stratOn} onShown={setStratOn} matches={stratMatches} side={sideEl} admin={adminApi} onBusy={setStratBusy} />
        </Boundary>
        <HistoryTable payload={bars?.payload ?? null} version={tickVersion} resetKey={fitKey} />
        </div>
        <SiteFooter />
      </main>
    </>
  );
}
