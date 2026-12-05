/**
 * Page composition and the wiring between hooks:
 *   settings -> bars (REST) -> chart + history table
 *   symbol   -> quote (REST) + live stream (WebSocket) -> quote header, chart's live candle
 *   timers   -> slow REST reconciliation (fast fallback polling when the stream is down)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChartCard } from "./components/chart/ChartCard";
import { EntryBadge } from "./components/ml/signal/EntryBadge";
import { buildOverlays, DEFAULT_OVERLAY, type SigOverlay } from "./components/ml/signal/overlays";
import { SignalBacktest } from "./components/ml/signal/SignalBacktest";
import { SignalPanel } from "./components/ml/signal/SignalPanel";
import type { PriceChartHandle } from "./components/chart/PriceChart";
import { HistoryTable } from "./components/history/HistoryTable";
import { PortfolioPage } from "./components/portfolio/PortfolioPage";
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
import { useSignalAnalysis } from "./hooks/useMlAnalysis";
import { isIntraday } from "./config/timeframes";
import { usePolling } from "./hooks/usePolling";
import { useQuote } from "./hooks/useQuote";
import { useRecentSymbols } from "./hooks/useRecentSymbols";
import { useRoute } from "./hooks/useRoute";
import { etEpoch } from "./lib/format";
import { DEFAULT_BT, entryStatus, runBacktest, type BtOptions } from "./ml/signal/backtest";
import type { LiveMessage } from "./types/api";

const POLL_TICK_MS = 2500;
const MINUTE_BAR_REFRESH_DELAY = 1500;

const scrollTo = (id: string) => window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);

export default function App() {
  const page = useRoute(); // "#/portfolio" -> Portfolio Strategy; otherwise Quote & Chart
  const settings = useChartSettings();
  const { symbol, range, timeframe, from, to, extended, params } = settings;
  const banner = useBanner();
  const health = useHealth(banner.showApiError);
  const ready = !!health?.configured;
  const clock = useClock(ready);
  const recent = useRecentSymbols(symbol);

  const quote = useQuote(symbol, ready, banner.showApiError, banner.clear);
  const annual = useAnnualReturns(symbol, ready, quote.quote?.price ?? null);
  const barsApi = useBars({ symbol, range, timeframe, from, to, extended, params }, ready, banner.showApiError);

  // Analysis (trains in the browser) -> Backtest (reuses the trained result) -> overlays + entry status on the chart
  const sig = useSignalAnalysis(symbol, banner.showApiError);
  const [overlay, setOverlay] = useState<SigOverlay>(DEFAULT_OVERLAY);
  const [btOpts, setBtOpts] = useState<BtOptions>(DEFAULT_BT);
  const [btOn, setBtOn] = useState(false);
  const r = sig.result;
  useEffect(() => {          // a new result: setup ids name other conditions now
    setBtOpts((o) => ({ ...o, rule: "model", setup: null }));
    setOverlay((o) => ({ ...o, setup: null }));
  }, [r]);
  const onOverlay = useCallback((o: SigOverlay) => {
    setOverlay(o);
    setBtOpts((b) => (b.target === o.target ? b : { ...b, target: o.target, rule: "model", setup: null }));
  }, []);
  const onBtOpts = useCallback((b: BtOptions) => {
    setBtOpts(b);
    setOverlay((o) => (o.target === b.target ? o : { ...o, target: b.target, setup: null }));
  }, []);
  const intradayTf = isIntraday(timeframe);
  const matches = !!r && r.symbol === symbol && r.timeframe === timeframe && (!intradayTf || r.extended === extended);
  const bt = useMemo(() => (r && btOn ? runBacktest(r, btOpts) : null), [r, btOn, btOpts]);
  const status = useMemo(() => (r ? entryStatus(r, btOpts) : null), [r, btOpts]);
  const ov = useMemo(() => (r && matches ? buildOverlays(r, overlay, bt, status) : null), [r, matches, overlay, bt, status]);
  const chartTimes = barsApi.bars?.payload.columns.time;
  // the chart has closed a newer K line than the analysed one (the last chart bar may still be forming)
  const stale = !!r && matches && !!chartTimes && chartTimes.filter((t) => t > r.current.time).length >= 2;
  const runAnalysis = sig.run;
  const onAnalyze = useCallback(() => runAnalysis({ symbol, timeframe, extended: intradayTf && extended }),
    [runAnalysis, symbol, timeframe, extended, intradayTf]);
  const onToggleBacktest = useCallback(() => setBtOn((v) => !v), []);
  useEffect(() => { if (btOn) scrollTo("ml-backtest"); }, [btOn]);
  const progress = sig.stage === "loading" ? "Loading K lines…"
    : sig.stage === "training" ? (sig.progress ? `Training ${Math.round((100 * sig.progress.done) / sig.progress.total)}%` : "Training…") : null;
  const ml = {
    analyzing: !!sig.stage, progress, onAnalyze,
    backtest: {
      on: btOn && !!bt, enabled: matches && !sig.stage, onToggle: onToggleBacktest,
      title: matches ? "Mark the entries the analysis would have taken on the K lines and check their actual returns"
        : "Run Analysis on this symbol and interval first",
    },
    markers: ov?.markers ?? [], priceLines: ov?.lines ?? [], tip: ov?.tip ?? null,
    badge: r && status && matches && !sig.stage
      ? <EntryBadge s={status} t={r.targets[btOpts.target]} stale={stale} onOpen={() => scrollTo(btOn ? "ml-backtest" : "ml-analysis")} />
      : null,
  };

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
        <SubNav page={page} clock={clock} />
      </header>

      <main className="wrap">
        {/* a page's own message (source "portfolio-…") shows on that page only */}
        <Banner banner={banner.banner?.source?.startsWith("portfolio") && page !== "portfolio" ? null : banner.banner} />
        {health && !health.configured && !banner.banner && (
          <Banner banner={{ kind: "error", title: "Alpaca credentials missing.", message: "", envHint: true }} />
        )}

        {/* Mounted from the start and kept (settings, results) - it runs its defaults the first time it is shown. */}
        <div hidden={page !== "portfolio"}>
          <PortfolioPage symbol={symbol} active={page === "portfolio"} onError={banner.showApiError}
            onOk={banner.clearFrom} />
        </div>
        {/* The chart page stays mounted (live stream, chart state) while Portfolio Strategy is shown. */}
        <div hidden={page !== "chart"}>
        <QuoteHeader symbol={symbol} quote={quote.quote} stream={stream} marketOpen={marketOpen} />
        <RecentSymbols symbols={recent} current={symbol} onPick={settings.actions.setSymbol} />

        <div className="layout">
          <ChartCard
            ref={chartRef} settings={settings} bars={bars}
            overlay={health && !health.configured ? { kind: "message", text: "Waiting for Alpaca credentials in .env." } : barsApi.overlay}
            busyNote={barsApi.busyNote} onNeedOlder={barsApi.loadOlder}
            onDateError={(msg) => (msg ? banner.show({ kind: "warn", message: msg }) : banner.clear())}
            annual={annual} ml={ml}
          />
          <aside className="side">
            <KeyStatistics quote={quote.quote} />
            <DataSource quote={quote.quote} health={health} clock={clock} stream={stream} />
          </aside>
        </div>

        {r && bt && btOn && (
          <SignalBacktest r={r} bt={bt} status={status} opts={btOpts} onOpts={onBtOpts} onClose={() => setBtOn(false)} matches={matches} />
        )}
        <SignalPanel sig={sig} overlay={overlay} onOverlay={onOverlay} chart={{ symbol, timeframe, extended }} matches={matches}
          onBacktest={r && matches ? () => (btOn ? scrollTo("ml-backtest") : setBtOn(true)) : null} backtestOn={btOn} />
        <HistoryTable payload={bars?.payload ?? null} version={tickVersion} resetKey={fitKey} />
        </div>
        <SiteFooter />
      </main>
    </>
  );
}
