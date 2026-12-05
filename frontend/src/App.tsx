/**
 * Page composition and the wiring between hooks:
 *   settings -> bars (REST) -> chart + history table
 *   symbol   -> quote (REST) + live stream (WebSocket) -> quote header, chart's live candle
 *   timers   -> slow REST reconciliation (fast fallback polling when the stream is down)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChartCard } from "./components/chart/ChartCard";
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
import { usePolling } from "./hooks/usePolling";
import { useQuote } from "./hooks/useQuote";
import { useRecentSymbols } from "./hooks/useRecentSymbols";
import { useRoute } from "./hooks/useRoute";
import { etEpoch } from "./lib/format";
import type { LiveMessage } from "./types/api";

const POLL_TICK_MS = 2500;
const MINUTE_BAR_REFRESH_DELAY = 1500;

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
            annual={annual}
          />
          <aside className="side">
            <KeyStatistics quote={quote.quote} />
            <DataSource quote={quote.quote} health={health} clock={clock} stream={stream} />
          </aside>
        </div>

        <HistoryTable payload={bars?.payload ?? null} version={tickVersion} resetKey={fitKey} />
        </div>
        <SiteFooter />
      </main>
    </>
  );
}
