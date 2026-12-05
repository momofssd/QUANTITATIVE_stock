# Quant Trading Model V3 (Web): Developer Guide

A quote & chart research app on Alpaca market data: historical and live K-line (candlestick) charts with
indicators, plus a **Portfolio Strategy** page (weekly DCA or a one-time purchase of a mix vs SPY and QQQ, with a
weights optimizer).
**Nothing in the app places orders.**

| Part | Stack | Folder |
|---|---|---|
| Backend | Python 3.11+, FastAPI, httpx, pandas (< 3), yfinance, websockets | `backend/` |
| Frontend | React 18 + TypeScript, Vite 5, Lightweight Charts 4.2.0 | `frontend/` |

## Contents

1. [Running](#1-running)
2. [Repository layout](#2-repository-layout)
3. [Backend](#3-backend)
4. [Backend behaviour worth knowing](#4-backend-behaviour-worth-knowing)
5. [Frontend](#5-frontend)
6. [Conventions](#6-conventions)
7. [How to extend](#7-how-to-extend)
8. [Next phase](#8-next-phase)

---

## 1. Running

### First time

```powershell
pip install -r requirements.txt
cd frontend; npm install
```

### Development (hot reload on both sides)

```powershell
.\dev.ps1        # or dev.bat if PowerShell scripts are blocked
```

- Opens a window running the backend on <http://127.0.0.1:8000> (auto-reload on `.py` changes).
- Runs Vite on <http://127.0.0.1:5173>. **Open this one.** Vite proxies `/api` and `/ws` to `:8000`.

Or by hand, in two terminals:

```powershell
python -m uvicorn backend.app.main:app --reload --host 127.0.0.1 --port 8000
cd frontend; npm run dev
```

### Production-style (one server)

```powershell
.\run.ps1          # or run.bat: builds frontend/dist if missing, then serves UI + API on :8000
.\run.ps1 -Build   # force a rebuild first
```

FastAPI checks for `frontend/dist` on every request, so `npm run build` while the server runs just works.

### Tests and checks

| Command | What it checks |
|---|---|
| `python -m pytest` | backend tests (fake Alpaca, no network) |
| `cd frontend; npm run typecheck` | TypeScript |
| `cd frontend; npm run build` | typecheck + production bundle |

### Configuration

`.env` in the project root, re-read automatically when it changes:

```ini
ALPACA_API_KEY=...
ALPACA_SECRET_KEY=...
ALPACA_ENDPOINT=https://paper-api.alpaca.markets
ALPACA_DATA_FEED=auto        # auto | iex | sip  (see 4.2)
```

- Other common names (`APCA_API_KEY_ID`, `APCA_API_SECRET_KEY`, `APCA_API_BASE_URL`, ...) are accepted.
- `.env` is git-ignored; `.env.example` documents the variables.

---

## 2. Repository layout

| Path | Purpose |
|---|---|
| `.env` / `.env.example` | credentials (never committed) / template |
| `requirements.txt` | Python dependencies |
| `pytest.ini` | test discovery (`backend/tests`) |
| `run.ps1`, `run.bat` | production-style run (build if needed + serve) |
| `dev.ps1` | development run (backend window + Vite) |
| `README.md` | short overview |
| `dev.md` | this file (developer guide) |
| `backend/` | Python API ([section 3](#3-backend)) |
| `frontend/` | React app ([section 5](#5-frontend)) |

---

## 3. Backend

All backend code is in `backend/app`. **Layering: imports only point downwards.**

```text
api/routes    HTTP / WebSocket only: parse + validate input, call a service, return JSON
    |
services      business logic (no HTTP types); unit-testable with a fake Alpaca
live          live-stream hub (WebSocket fan-out)
    |
indicators    pure pandas maths (chart indicators)
quant         pure Portfolio Strategy maths (DCA simulation, weights optimizer)
alpaca_api    everything that talks to Alpaca
yahoo_api     everything that talks to Yahoo Finance
    |
core          settings, errors, time + symbol helpers (imports nothing from the app)
```

> **Rule of thumb:** a route never calls Alpaca directly, and only `alpaca_api/` knows Alpaca URLs and field names.

### `main.py`

`create_app()` installs the error handlers and includes `api_router`. It also adds the catch-all that serves the
built React app from `frontend/dist` (`index.html` for unknown paths, real files for assets; `/api` and `/ws` paths
are never swallowed). Lifespan shutdown closes the live hub and the shared HTTP client. `app = create_app()` is what
uvicorn loads.

### `core/`

| File | Contents |
|---|---|
| `config.py` | `Settings` dataclass from `.env` (hot-reloaded by file mtime); accepts many variable names. Normalises the trading URL (adds https, strips `/v2`). Paths: `PROJECT_ROOT`, `ENV_PATH`, `FRONTEND_DIST`. |
| `errors.py` | `ApiError(status, message)` and `install_error_handlers()` → `{"detail": message}` JSON. Raise `ApiError` anywhere in a request to return a clean HTTP error. |
| `timeutil.py` | `ET` zone, `EARLIEST` (2016-01-01, start of Alpaca history), `iso()` for Alpaca timestamps, `et_epoch()` for the chart time encoding ([6.1](#61-time-encoding)), `et_date()`. |
| `symbols.py` | `clean_symbol()` / `require_symbol()`: ticker validation (`[A-Z][A-Z0-9.-]{0,9}`). |

### `alpaca_api/`

| File | Contents |
|---|---|
| `http.py` | Shared `httpx.AsyncClient`, auth headers, `AlpacaError` (subclass of `ApiError`, so Alpaca status codes pass through), `get()`, `data_get()` with optional SIP → IEX fallback on 403. |
| `market_data.py` | `fetch_bars()`: one feed, paginated newest-first so a cap keeps the latest bars, returned oldest-first. `fetch_snapshot()`. |
| `feeds.py` | Which feed to use ([4.2](#42-data-feeds)): `resolve_feed_mode()` probes once; `feed_mode()`, `feed_label()`, `live_feed()`. `get_bars()` = deepest history + live tail (hybrid merge via `merge_tail()`). `get_snapshot()`. **Services call `feeds.*`, never `market_data.*` directly.** |
| `trading.py` | `get_clock()`, `get_asset()`, `list_assets()` (cached 12 h, for search). Reference data only. |

### `yahoo_api/`

| File | Contents |
|---|---|
| `client.py` | `fetch_vix(start)`: daily ^VIX **raw** closes (`auto_adjust=False`) for the chart's VIX line, cached 15 min. `fetch_total_return(symbol, start)`: dividend-adjusted daily closes for the Portfolio Strategy page's long look-backs. Synchronous (yfinance), so call them in a worker thread; `ApiError(502)` when Yahoo fails. Dates are normalised to nanosecond timestamps (pandas 3 would parse to microseconds). |

### `quant/` (pure functions, no I/O)

| File | Contents |
|---|---|
| `mix_optimizer.py` | Portfolio Strategy optimizer: weekly DCA without rebalancing is linear in the weights, so `score()` rates thousands of weight vectors with matrix products (identical to `dca.simulate()`; tested); `candidates()` (every mix in 5% steps with each stock ≥ 5% when ≤ 20,000, else seeded Dirichlet samples, fewer on long windows); `best()` for a goal: `sharpe` (annualized mean / std of the daily time-weighted returns), `value` (final value), `drawdown` (smallest max drawdown), `beat_spy` (most value with the drop within a limit - default SPY's own over the window; none within it -> the smallest drop). A drop is measured (`measure`) as the worst calendar-year loss (`year`, default; `year_bounds()` = full years) or the max peak-to-trough drawdown (`peak`); `drawdown`, `beat_spy` and the trade-off use it. `frontier()` (the value / drop Pareto front, thinned to 10, the suggestion always kept). With yearly rebalancing (`rebalance` mask) the value is linear in the weights within each year, so `_segments()` / `_paths()` chain one set of matrix products per year by the value at each rebalance close (identical to `dca.simulate(..., rebalance)`; tested). Drift rebalancing (`band`) is path-dependent per mix, so `_paths_band()` steps every candidate through the sessions together (fewer candidates: `WORK_BAND`; identical to `dca.simulate(..., band=)`; tested). |
| `dca.py` | Portfolio Strategy page: `weekly_buy_days()` (one buy a week on the chosen weekday, a holiday buys the next session), `simulate()` (fractional shares by weight, never sold - or, with `rebalance` = `rebalance_days()`, traded back to the weights at the first close of every year, or with `band` (drift rebalancing) at any close where a holding's share is more than `band` (fraction) off its weight - no cost or tax; summary `rebalances` / `rebalance_traded`, positions `rebalanced` per asset: invested / value / time-weighted index per session; per calendar year also the worst pullback inside the year (`annual()` `max_drawdown_pct`, with its peak / bottom dates and `recovery_info()`: the date it was back at that peak and the days peak -> bottom -> back, shown for the last 5 years in the comparison table); average annual return = plain average of the full calendar years' returns, best / worst year (`year_stats()`; the page shows these), money-weighted XIRR and time-weighted annual return (in the API only), max drawdown of the index (+ its recovery), `longest_underwater()` (the longest time below a previous peak, however shallow: peak -> back, its deepest point; still below = counted to the last session), largest paper loss, year-by-year table; `positions`: each asset's end shares / dollars put in / last close / value), `xirr()`. `portfolio_service.allocation()` turns the positions into the page's "Allocation on <last date>" table (target vs now %, drift in points, money in, net bought / sold by rebalancing, shares, value, profit = value - money in - rebalancing in) for the plan and for the one-time comparison. |

### `indicators/`

| File | Contents |
|---|---|
| `params.py` | `IndicatorParams` (frozen dataclass; lengths in bars): `sma`(3), `ema`(2), `bb_len`, `bb_mult`, `rsi`, `macd`(fast, slow, signal). `warmup_bars()` = bars needed before the first visible bar. `parse_params()` validates the query-string form (1–500, MACD fast < slow, BB length ≥ 2). |
| `compute.py` | `sma`, `ema`, `rsi` (Wilder), `vwap` (resets per session), `compute_all()` → positional columns `sma1 sma2 sma3 ema1 ema2 bb_mid bb_upper bb_lower rsi macd macd_signal macd_hist vwap`. Names are positional so they stay stable when lengths change; the lengths used are returned alongside as `params`. |

### `services/`

| File | Contents |
|---|---|
| `frames.py` | `bars_frame()`: Alpaca bar dicts → UTC-indexed DataFrame (`open high low close volume bar_vwap trades`). |
| `bars_service.py` | `build_bars(BarsRequest)`, the chart's data: range → display window (`display_window`); daily+ always loads full history from 2016; intraday loads the window (+ `load_from` for scroll-back); warm-up days from the indicator lengths (`warmup_days`); regular-session filter unless extended; indicators, trim, `view_start` / `has_more` / `truncated`, column-oriented JSON. Constants `TIMEFRAME_MINUTES`, `RANGE_DEFAULT_TF`, `SESSION_RANGES` (1D, 5D), `MAX_BARS`. Shared helpers `resolve_range()` (validate range + interval) and `fetch_frame()` (an interval's bars exactly as the chart shows them). Column `vix` (`vix_column()`): the VIX daily close for each bar's day (daily, intraday), week or month (latest close so far for the current one), fetched from Yahoo in parallel with the Alpaca bars; if Yahoo fails the column is empty and the bars still load. `vwap` on daily+ bars: anchored at the start of the selected range (`anchored_vwap`: cumulative bar VWAP x volume / volume; intraday stays per session). `range_base`: the bar before the selected range (intraday: the previous session's official daily close, `official_close_before` on the quote's cached daily bars); `range_last` (intraday, regular hours): the session's official close - the range's gain / loss ends there until a live tick moves the last bar. |
| `quote_service.py` | `build_quote()`: asset + snapshot + ~1 y daily bars (cached 15 s) → price, change vs previous close, day OHLCV, 52-week range, average volumes. `day_and_prev()` handles pre-market (latest daily bar is yesterday's session). |
| `search_service.py` | `rank()`: exact symbol, then symbol prefix, then name contains. `search()`. |

### `live/` and `api/`

| File | Contents |
|---|---|
| `live/hub.py` | `LiveHub` ([4.3](#43-live-stream)); `hub` is the process-wide instance. |
| `api/__init__.py` | `api_router` = all route modules combined. |
| `api/routes/system.py` | `GET /api/health`, `GET /api/clock` |
| `api/routes/search.py` | `GET /api/search?q=` |
| `api/routes/quote.py` | `GET /api/quote/{symbol}` |
| `api/routes/bars.py` | `GET /api/bars/{symbol}` (query parameters documented in the signature; see `/docs`) |
| `api/routes/portfolio.py` | `GET /api/portfolio/dca?holdings=AAPL:60,MSFT:40&amount=100&years=10&weekday=Monday` (Portfolio Strategy page; `services/portfolio_service.py`: parses / validates the mix, fetches total-return daily closes for the mix + SPY + QQQ - Alpaca `adjustment=all` when the window starts in 2016 or later, Yahoo Finance `auto_adjust` (`yahoo_api.client.fetch_total_return`) for longer look-backs, one source per run - starts the window at the latest first trading day of the mix's stocks, extends QQQ before 1999-03-10 with ^NDX joined at its first close, runs `quant/dca.py` for the three series (`rebalance=none|yearly|band&band=5`: the mix held as bought, rebalanced yearly, or rebalanced whenever a holding drifts more than `band` points from its target - in the one-time comparison and the optimizer too), plus a one-time purchase on the first session - `lump` dollars, default the weekly plan's total - for each: `dca.simulate()` with a single buy). `GET /api/portfolio/optimize?symbols=AAPL,MSFT,KO&goal=sharpe&amount&years&weekday`: the best weights over the window (`quant/mix_optimizer.py`) vs equal weights, and a holdout check - weights picked on the first 70% of the window, then a fresh weekly DCA over the last 30%: picked vs equal vs SPY vs QQQ, and whether the picked weights beat equal weights on the goal's metric (beat_spy: whether they made more than SPY and fell no more than SPY). Also returns 100% SPY over the window, the drawdown limit used, and the trade-off table (`frontier`) |
| `api/routes/live.py` | `WS /ws/live/{symbol}`, `GET /api/live/status` |

### `backend/tests/`

| File | Covers |
|---|---|
| `conftest.py` | `fake_alpaca` fixture (monkeypatches feeds / trading with deterministic synthetic bars), `client` fixture (FastAPI `TestClient`). Async tests use `pytest.mark.anyio`. |
| `test_indicators.py` | maths + parameter validation |
| `test_feeds.py` | hybrid merge |
| `test_services.py` | ranges, warm-up, session filter, extended hours, scroll-back (`load_from`), quote logic, search ranking |
| `test_api.py` | route-level shapes and error codes |


---

## 4. Backend behaviour worth knowing

### 4.1 API

Interactive docs: <http://127.0.0.1:8000/docs>

| Endpoint | Parameters | Returns |
|---|---|---|
| `GET /api/health` | | `{configured, account: paper\|live, trading_url, feed}` |
| `GET /api/clock` | | Alpaca clock `{is_open, next_open, next_close, ...}` |
| `GET /api/search` | `q` | `[{symbol, name, exchange}]` (max 10) |
| `GET /api/quote/{sym}` | | quote header + key statistics (see `services/quote_service.py`) |
| `GET /api/bars/{sym}` | `range=1D\|5D\|1M\|3M\|6M\|YTD\|1Y\|3Y\|5Y\|10Y\|MAX\|CUSTOM`, `timeframe=1Min..1Month`, `start` / `end` (CUSTOM, `YYYY-MM-DD`, end inclusive), `extended=true`, `load_from=YYYY-MM-DD` (intraday scroll-back), `sma=20,50,200`, `ema=12,26`, `bb=20,2`, `rsi=14`, `macd=12,26,9` | `{symbol, range, timeframe, intraday, feed, params, count, truncated, has_more, view_start, load_from, start, end, columns: {time, open, ...}}` |
| `GET /api/live/status` | | hub state, watched symbols, upstream open / closed counters |
| `WS /ws/live/{sym}` | | live messages ([4.3](#43-live-stream)) |

### 4.2 Data feeds

Logic is in `alpaca_api/feeds.py`. On free Alpaca plans:

- **SIP** (consolidated, all exchanges) has history back to 2016, but not the latest 15 minutes.
- **IEX** is real-time but covers one exchange only (history from mid-2020).

| `ALPACA_DATA_FEED` | Result | UI label |
|---|---|---|
| `auto` → recent SIP allowed | `sip`: everything from SIP | sip |
| `auto` → recent SIP blocked | `hybrid`: bars = SIP up to now − 16 min + IEX after it (merged); snapshots and the stream use IEX | sip+iex |
| `iex` | IEX only | iex |

`auto` probes once whether recent SIP is allowed.

### 4.3 Live stream

Free plans allow **one** market-data stream connection (30 symbols). The hub (`live/hub.py`):

- holds the only upstream connection and fans messages out to browser sockets per symbol;
- rebuilds the upstream (close old, then open new) whenever the set of watched symbols changes, debounced 0.3 s, so
  **switching ticker terminates the old connection**; no watchers = no connection;
- coalesces trades to ~4 pushes/s per symbol (`{p, hi, lo, v, t, n}`), quotes to the latest, and forwards minute
  bars, updated bars and daily bars as they arrive;
- reconnects with backoff (2 s .. 30 s); auth failure (402) stops; the connection limit (406) shows "limit".

Browser messages: `{type: status|tick|quote|bar, ...}` (`frontend/src/types/api.ts` has the exact shapes).
To verify closure: `/api/live/status` → `upstream.opened_total` / `closed_total` / `open.local_port`.

---

## 5. Frontend

**Layering: imports only point downwards.**

```text
App.tsx               composition + wiring between hooks
    |
components/*          presentational React components (props in, callbacks out)
    |
hooks/*               state, data loading, timers, WebSocket lifecycle
    |
chart/  services/     imperative chart engine; REST + WebSocket clients
    |
config/ lib/ types/   constants, pure helpers, API types (no React)
```

### Project files

| File | Purpose |
|---|---|
| `index.html` | Vite entry HTML (mount point `#root`, favicon) |
| `package.json` | scripts: `dev`, `build`, `typecheck`, `preview`. Versions are pinned exactly. |
| `tsconfig.json` | strict TypeScript |
| `vite.config.ts` | dev server `:5173`, proxy `/api` and `/ws` → `:8000`, build → `dist/` |
| `src/main.tsx` | `createRoot` + `StrictMode` + global CSS |
| `src/styles/global.css` | the whole look (brokerage-research style: white surfaces, `#368727` green, grey rules). Class names are used directly by components; no CSS-in-JS. |

### `src/App.tsx`: page layout and data flow

- `useChartSettings` → `useBars` → `ChartCard` / `HistoryTable`
- symbol → `useQuote` + `useLiveStream` → `QuoteHeader`, chart live candle (via ref)
- `usePolling` → slow REST reconciliation (fast fallback when the stream is down)
- `useRoute` → page: `#/portfolio` shows `PortfolioPage` (mounted from the start, kept); the chart page stays
  mounted but hidden, so the live stream and chart state survive switching pages

Live ticks go to the chart through a ref (`PriceChartHandle.applyTick`) so they do not re-render React; the history
table is told to re-read via a version counter.

### `types/`, `config/`, `lib/`, `services/`

| File | Contents |
|---|---|
| `types/api.ts` | Backend response types (Quote, BarsPayload, BarColumns, Health, Clock, Asset), live message types (StreamStatus, TickMessage, QuoteMessage, BarMessage) and Portfolio Strategy types (DcaResult, DcaSummary, DcaAllocation, OptimizeResult, ...). |
| `config/timeframes.ts` | `TF_LABEL`, `TF_UNIT`, `RANGE_BUTTONS`, `RANGE_TFS` (intervals allowed per range), `RANGE_DEFAULT_TF`, `OLDER_STEP_DAYS` (scroll-back step), `isIntraday`, `effectiveTimeframe`. |
| `config/indicators.ts` | `IndicatorKey`, `IndicatorParams`, `PRESETS` per interval, `INDICATOR_ROWS` (menu layout), `DEFAULT_ENABLED` (volume, SMA 1-2, VWAP, VIX, RSI, MACD), `NEW_DEFAULTS` (VIX, VWAP: switched on once for settings saved before they were defaults, `useChartSettings`), get/setField, `validateField`, `paramQuery` (→ `/api/bars` query). |
| `config/feeds.ts` | feed display names |
| `lib/format.ts` | price / pct / volume / compact formatting, ET date formatting, `barTime` (chart time → text), `etEpoch` (ISO → chart time) |
| `lib/storage.ts` | localStorage load / save with `qtm.` prefix, failure-safe |
| `lib/csv.ts` | bars → CSV (indicator columns named by their lengths, e.g. `sma_20`) + download |
| `lib/stream.ts` | `streamView()`: stream state → badge tone / text and detail text |
| `services/api.ts` | fetch wrapper (`ApiError` with status + server detail); endpoints `health`, `clock`, `search`, `quote`, `bars`, `portfolioDca`, `portfolioOptimize` |
| `services/liveFeed.ts` | `LiveFeed`: one WebSocket per tab; `open(symbol)` closes the previous socket first; keep-alive ping 25 s; auto-reconnect with backoff; closes on `pagehide` |

### `chart/` (imperative, no React)

| File | Contents |
|---|---|
| `ChartEngine.ts` | Lightweight Charts wrapper: price pane (candles / OHLC / line) + overlays + volume, RSI pane, MACD pane; scroll + crosshair sync; `setData` (incremental tail update, prepend-with-stable-view for scroll-back, full replace for new lengths), `applyTick` (live candle), `setType`, `setIndicators`, `onNeedOlder` when scrolled past the left edge, `onLegend` callback. View controls: `zoom(factor)` zooms time and price around the centre of the view (price zoom = an `autoscaleInfoProvider` on every price-pane series that scales the visible candles' low–high range around its middle, so they stay vertically centred); `fitView()` returns to the selected range with auto-scaled prices on every pane (also done on every new symbol / range / interval, so a dragged price axis never carries over). Price margins are symmetric: the candles sit in the middle of the area above the volume band. **VIX pane**: its own pane between the price pane and RSI (`vixChart`, light-pink line `COLORS.vix`, dashed reference lines at 20 and 30), synced like RSI / MACD; the bottom-most visible pane shows the time axis. Indicator key `vix` (menu: Lower panes), on by default (switched on once for settings saved before it existed), value in the legend. |
| `legend.ts` | `buildLegend()`: pure legend model (OHLC, change, indicator values incl. VIX); `buildRangeChange()`: the selected range's gain / loss (latest close vs the close before the range - an official daily close on intraday charts, the first bar's open when nothing earlier is loaded, e.g. Max) |
| `buckets.ts` | `bucketFor()`: which bar a live trade belongs to; `inRegularSession()` |
| `theme.ts` | colours and `OVERLAYS` (series definitions with labels from params). Bollinger: bold cyan bands + dashed middle; VWAP: dashed pink. |
| `bandSeries.ts` | `BandFillSeries`: custom series that shades the area between the Bollinger bands (the library has no fill-between); created before the price series so it sits under the candles. |

### `hooks/`

| File | Contents |
|---|---|
| `useChartSettings.ts` | reducer for symbol, range, interval, custom dates, chart type, extended hours, enabled indicators, per-interval indicator overrides. Derives timeframe + params. Persists to the URL (`?symbol=&range=&tf=&from=&to=`) and localStorage. Opens on `DEFAULT_SYMBOL` (SPY) unless the URL names a symbol. Switching the range keeps the interval when the new range offers it (1Y Daily → 5Y / MAX stay Daily), so a range switch is a view change. |
| `useBars.ts` | loads bars with modes `fit` / `replace` / `silent` / `older`; aborts superseded requests, drops stale responses, keeps the scroll-back position (`load_from`); exposes overlay + busy note. `isLiveRange()`. |
| `useQuote.ts` | REST quote + `applyTick` / `applyLiveQuote` merges from the stream |
| `useLiveStream.ts` | owns a `LiveFeed`; reopens on symbol change; returns `StreamStatus` |
| `useHealth.ts` | `/api/health`; re-checks every 5 s until credentials are configured |
| `useClock.ts` | `/api/clock` every 60 s |
| `useBanner.ts` | page banner state + `showApiError` (friendly text per HTTP status) |
| `usePolling.ts` | interval with latest-callback semantics |
| `useRecentSymbols.ts` | last 10 symbols in localStorage |
| `useRoute.ts` | page from the URL hash: `#/portfolio` → Portfolio Strategy, anything else → Quote & Chart. `useChartSettings` keeps the hash when it rewrites the query string. |

### `components/`

| Component | Contents |
|---|---|
| `layout/SiteHeader.tsx` | brand, primary nav (Live Charts = `#/`, Portfolio Strategy = `#/portfolio`, active by page), SearchBox |
| `layout/SubNav.tsx` | secondary tab per page (Quote & Chart / Weekly DCA vs SPY & QQQ) + market open / closed |
| `layout/Banner.tsx` | error / warning bar (with `.env` hint) |
| `layout/SiteFooter.tsx` | data notes + TradingView attribution (required by the chart library licence) |
| `search/SearchBox.tsx` | debounced autocomplete, arrow keys, Enter, click |
| `quote/QuoteHeader.tsx` | name, price (flash on change), change, as-of, bid / ask / volume |
| `quote/LivePill.tsx` | LIVE / CONNECTING / RECONNECTING / STREAM BUSY / STREAM OFF badge |
| `quote/RecentSymbols.tsx` | recent-symbol chips |
| `sidebar/KeyStatistics.tsx` | open, prev close, ranges, volumes, VWAP + RangeBar ×2 |
| `sidebar/RangeBar.tsx` | low–high track with price marker |
| `sidebar/DataSource.tsx` | provider, feed, stream state, account, next open / close |
| `chart/ChartCard.tsx` | card frame + status note, ChartToolbar, PriceChart, annual returns; title badge with the **selected range's gain / loss** (e.g. "1Y −49.00 (−12.40%) from 395.23 · close 11/20/2025"), from the engine's `onRange` callback, so live ticks update it |
| `chart/ChartToolbar.tsx` | ranges, interval, chart type, IndicatorMenu, extended hours, custom dates |
| `chart/IndicatorMenu.tsx` | toggles + editable lengths; per-field validation; debounced commit that captures the interval at edit time |
| `chart/PriceChart.tsx` | hosts ChartEngine (create / dispose), forwards props, exposes `applyTick` via ref, renders legend, panes, loading / empty overlay, and the view buttons on the price pane: **− / +** (zoom time and price together) and **Fit** (selected range, prices re-centred) |
| `chart/ChartLegend.tsx` | renders the legend model |
| `history/HistoryTable.tsx` | paged OHLCV table (newest first) + CSV button |
| `portfolio/PortfolioPage.tsx` | Portfolio Strategy page (`#/portfolio`): holdings editor (ticker + weight %, up to 10, equal-weights helper; follows the chart's symbol until edited; settings in localStorage `portfolioDca`), $ per week, years (1-30), buy day, **Rebalance** Never / Every year / On drift ± N pts (re-runs at once, the band after typing settles; the optimizer follows), Run; headline vs SPY / QQQ, comparison table, `DcaChart.tsx` (value over time per series + money put in, hover legend, log-scale toggle - on by default over 10 years), year-by-year table, **How you invest**: Weekly DCA (each week + buy day; results + **One-time purchase instead** = the same total bought on the first day: table with CAGR and the gain / loss vs the same money weekly, chart) or One-time purchase (only the amount: bought on the first trading day and held; the results ARE the one-time purchases, and the optimizer optimizes that). API: `mode=once&lump=...`. Kept mounted; runs its defaults the first time it is shown. Optimizer: picking a goal runs it at once (2+ stocks; weights not needed; no goal is preselected, nothing runs on load), and with a goal picked, other stocks / amount / years / day re-run it after 800 ms -> `OptimizerPanel.tsx` (now / suggested / equal weights, suggested vs equal over the window, the holdout table and verdict, **Apply these weights** = put them in the editor and run). |

---

## 6. Conventions

### 6.1 Time encoding

Chart times are epoch seconds of the **New York wall-clock time** (encoded as if UTC), so the chart library, which
renders UTC, shows ET without time-zone code.

- Backend: `core/timeutil.et_epoch()`
- Frontend: `lib/format.barTime()` (format with `timeZone: UTC`), `lib/format.etEpoch()` for live trades

### 6.2 Indicator lengths are in bars

Lengths are in **bars of the chosen interval**. Presets differ per interval (`config/indicators.ts` `PRESETS`);
user edits are stored per interval. Changing the interval recalculates everything; changing the range only changes
the view (daily+ always has full history loaded).

### 6.3 Positional indicator columns

`sma1..3`, `ema1..2` + `params` in the payload. Labels and CSV names are derived from `params`, never hard-coded.

### 6.4 Errors

The backend raises `ApiError` → `{"detail"}`; the frontend `ApiError` carries status + detail; `useBanner` maps the
status to friendly text (503 = missing `.env` credentials).

### 6.5 No orders

Nothing in the app places orders.

---

## 7. How to extend

### Add an indicator

1. `backend/app/indicators/params.py`: add the length(s) to `IndicatorParams` + `parse_params` + `warmup_bars`
2. `backend/app/indicators/compute.py`: add the column in `compute_all`
3. `backend/app/api/routes/bars.py`: add the query parameter
4. `frontend/src/config/indicators.ts`: add to `IndicatorKey`, `IndicatorParams`, `PRESETS`, `INDICATOR_ROWS`, `paramQuery`
5. `frontend/src/types/api.ts`: add the column / params field
6. `frontend/src/chart/theme.ts`: overlay entry (price pane), or a new pane in `ChartEngine` + `PriceChart`
7. `frontend/src/chart/legend.ts`, `lib/csv.ts`: legend item / CSV column name
8. Tests in `backend/tests/test_indicators.py`

### Add an endpoint

Service function in `services/` (logic) → route module in `api/routes/` (exposes `router`) → include it in
`api/__init__.py` → client function in `frontend/src/services/api.ts` → hook → component.

---

## 8. Next phase

Suggested placement for more models / strategies:

| Where | What |
|---|---|
| `backend/app/quant/` | new pure modules (features, labels, models) |
| `backend/app/services/` | orchestration (fetch → features → model → result) |
| `backend/app/api/routes/` | endpoints exposing results |
| frontend | new hooks + components; a new page can get its own tab in `layout/SubNav.tsx` |
