# Quant Trading Model V3 (Web): Developer Guide

A quote & chart research app on Alpaca market data: historical and live K-line (candlestick) charts with
indicators, plus an on-demand quantitative **BUY analysis, short-term and long-term** ([section 8](#8-buy-analysis-short-term-and-long-term)).
**Nothing in the app places orders.**

| Part | Stack | Folder |
|---|---|---|
| Backend | Python 3.11+, FastAPI, httpx, pandas, scikit-learn, websockets | `backend/` |
| Frontend | React 18 + TypeScript, Vite 5, Lightweight Charts 4.2.0 | `frontend/` |

## Contents

1. [Running](#1-running)
2. [Repository layout](#2-repository-layout)
3. [Backend](#3-backend)
4. [Backend behaviour worth knowing](#4-backend-behaviour-worth-knowing)
5. [Frontend](#5-frontend)
6. [Conventions](#6-conventions)
7. [How to extend](#7-how-to-extend)
8. [BUY analysis: short-term and long-term](#8-buy-analysis-short-term-and-long-term)
9. [Backtests page](#9-backtests-page)
10. [Next phase](#10-next-phase)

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
quant         pure analysis maths (labels, features, models, setups, levels, simulations)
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
| `client.py` | `FACTORS` (spy `SPY`, qqq `QQQ`, vix `^VIX`, oil `CL=F`, gasoline `RB=F`, rate `^IRX`) and `fetch_factors(start)`: daily **raw** closes via yfinance (`auto_adjust=False`: Yahoo's dividend-adjusted closes differ by ~$0.0002 on every download, which made identical trainings disagree; raw closes are identical every time), forward-filled, cached in memory for 4 h. Synchronous, so call it in a worker thread. Raises `ApiError(502)` when Yahoo fails. `fetch_vix(start)`: daily ^VIX raw closes only, for the chart's VIX line, cached 15 min. |

### `quant/` (pure functions, no I/O)

| File | Contents |
|---|---|
| `targets.py` | `TargetSpec` (horizon, `target_atr`, `stop_atr`, cooldown, model, trailing-stop settings, `horizon_mode`, `atr_basis`). `SHORT` = the short-term BUY (profit-take +1 before stop-loss −1.5 daily ATR within 5 sessions). Wilder `atr()`. `triple_barrier()` → label (1 / 0 / NaN), `resolved_at` (bar on which the outcome became known), outcome (target / stop / expired / pending); optional per-bar `levels`. |
| `brackets.py` | `Levels` + `fixed_levels()`: profit-take / stop-loss per bar = entry ± multiples of the daily ATR, with a short "basis" text per bar (`1 ATR`). |
| `longterm.py` | Long-term BUY L ([8.3](#83-long-term-buy-l--rebound-and-reward--2-risk)): `levels()` (reward = 60-bar high − close, risk = close − 20-bar low ≥ 0.5 ATR, reward / risk), `panic_daily()` / `panic_bars()` (panic selling: daily RSI(14) < 30 AND VIX ≥ 25, mapped onto the analysed interval), `decisions()` ((rebound AND reward ≥ min_rr × risk) OR panic, one per cooldown). A rule; no label. |
| `trades.py` | `simulate()`: trade one entry (stop, target, optional trailing stop, optional take-profit signal, time limit only when `complete`; gaps fill at the open; conservative same-bar rule; optional explicit levels). The short-term BUY passes the last bar with `complete=False` = no time limit. `summarize()`: win rate, avg / median return, R, profit factor, holding bars, exit reasons. |
| `mix_optimizer.py` | Portfolio Strategy optimizer: weekly DCA without rebalancing is linear in the weights, so `score()` rates thousands of weight vectors with matrix products (identical to `dca.simulate()`; tested); `candidates()` (every mix in 5% steps with each stock ≥ 5% when ≤ 20,000, else seeded Dirichlet samples, fewer on long windows); `best()` for a goal: `sharpe` (annualized mean / std of the daily time-weighted returns), `value` (final value), `drawdown` (smallest max drawdown), `beat_spy` (most value with the drop within a limit - default SPY's own over the window; none within it -> the smallest drop). A drop is measured (`measure`) as the worst calendar-year loss (`year`, default; `year_bounds()` = full years) or the max peak-to-trough drawdown (`peak`); `drawdown`, `beat_spy` and the trade-off use it. `frontier()` (the value / drop Pareto front, thinned to 10, the suggestion always kept). With yearly rebalancing (`rebalance` mask) the value is linear in the weights within each year, so `_segments()` / `_paths()` chain one set of matrix products per year by the value at each rebalance close (identical to `dca.simulate(..., rebalance)`; tested). Drift rebalancing (`band`) is path-dependent per mix, so `_paths_band()` steps every candidate through the sessions together (fewer candidates: `WORK_BAND`; identical to `dca.simulate(..., band=)`; tested). |
| `dca.py` | Portfolio Strategy page: `weekly_buy_days()` (one buy a week on the chosen weekday, a holiday buys the next session), `simulate()` (fractional shares by weight, never sold - or, with `rebalance` = `rebalance_days()`, traded back to the weights at the first close of every year, or with `band` (drift rebalancing) at any close where a holding's share is more than `band` (fraction) off its weight - no cost or tax; summary `rebalances` / `rebalance_traded`, positions `rebalanced` per asset: invested / value / time-weighted index per session; per calendar year also the worst pullback inside the year (`annual()` `max_drawdown_pct`, with its peak / bottom dates and `recovery_info()`: the date it was back at that peak and the days peak -> bottom -> back, shown for the last 5 years in the comparison table); average annual return = plain average of the full calendar years' returns, best / worst year (`year_stats()`; the page shows these), money-weighted XIRR and time-weighted annual return (in the API only), max drawdown of the index (+ its recovery), `longest_underwater()` (the longest time below a previous peak, however shallow: peak -> back, its deepest point; still below = counted to the last session), largest paper loss, year-by-year table; `positions`: each asset's end shares / dollars put in / last close / value), `xirr()`. `portfolio_service.allocation()` turns the positions into the page's "Allocation on <last date>" table (target vs now %, drift in points, money in, net bought / sold by rebalancing, shares, value, profit = value - money in - rebalancing in) for the plan and for the one-time comparison. |
| `backtest.py` | Backtests page ([section 9](#9-backtests-page)): `select()` (short-term BUYs: setup, P >= threshold - the model's own per bar unless the user sets one - one per cooldown), `select_long()` (BUY L: panic, or reward / risk >= the bar, one per cooldown), `backtest(run, i0, i1, ...)` (long-term, short-term and combined scenarios over bars [i0, i1) with their baselines from the period's first bar + YTD of the period's last year, a rebound / trend / both comparison of the short-term one, how many decisions qualify, the stock's buy & hold). |
| `portfolio.py` | Simulation of BUY decisions ([8.6](#86-100-simulation-decision-logs)): `run(buys, last, sizing)` (every BUY buys a lot of $100 or 1 share; a lot with an `exit` - short-term profit-take / stop-loss - is sold there, otherwise held and marked to the last close; totals + `by_setup` + `by_strategy`, max lots / money / shares held at once, optional `year_start` → `summary.ytd`), `_variant(..., start)` (+ same BUYs never sold, all at `start`, weekly DCA from `start`; `start` = the backtest period's first bar, or the first BUY; an exit after `last` = still held), `simulate_decisions(long, short, last)` (each strategy's 30 most recent BUYs and both together × both sizings). |
| `explain.py` | `explain_decision()`: what supported one decision (expanded decision row): the deciding fold's P vs threshold and base rate, `group_effects()` (P with the bar's real values minus P with one factor group at its training medians, per group), the setup checklist(s) on that bar, ~15 readable indicator values. |
| `features.py` | `stock_features()` on the analysed interval's bars + `market_features()` per day (stock daily closes + Yahoo factors), attached to bars by `align()`: `same` (daily), `week_end` (weekly), `previous` (intraday: previous day's values only). `build_features()` combines them: 54 features, each tagged with a group in `GROUPS` (Stock momentum, Stock trend, Stock volatility & volume, Momentum shift & setups, SPY, QQQ, VIX, Oil & gasoline, Interest rate). |
| `setups.py` | `compute_setups()`: rule-based setups per bar (`rebound`, `trend`, `top`), their component conditions and numeric momentum-shift values (MACD-histogram / RSI change, ADX, +DI−DI, wicks, streaks, bars since 20-bar high / low). `explain()` lists which conditions hold on a bar (the current K line in the UI). |
| `daytrade.py` | Day trade, in place of the short-term BUY on 1Min-1Hour intervals (`analysis_service.DAYTRADE_TFS`): BUY D (long) and SHORT D (short), flat by the session's close. `context()` (session minute, VWAP, 30-min opening range, previous day's daily ATR, EMA20, RSI), `setups()` (orb / pullback / vwap / reversal per side, entries 9:45-15:00 only), `features()` (time of day, VWAP & opening range, previous-day levels, intraday momentum, setups + the previous day's market features), `outcomes()` (profit-take +0.5 before stop-loss -0.3 previous-day ATR, else exit at the session's last bar; a bar touching both = stop), `analyze()`: one walk-forward HGB per side (120-session window, retrained every 5 sessions, >= 60 evaluation sessions), signals = setup AND P >= base rate + 10 pts, one per 30 min per side; trade summaries before / after `COST_BPS` per side vs "setup only"; the verdict needs AUC, hit rate AND a profit after costs (time of day inflates the AUC). The analysis loads WARMUP + TRAIN + MIN_EVAL sessions for it (raw bars counted with extended hours). Settings fixed in advance, not tuned. |
| `intraday.py` | `intraday_check()`: five checks on one session's 5-minute bars (VWAP, last hour, 5-min RSI direction, lows, position in the day range) → BUY / SELL score and verdict. |
| `projection.py` | `project()`: projected BUY entry / SELL price for the current K line ([8.4](#84-current-k-line)): re-evaluates setup + current models with the last bar closing at other prices (±3 daily ATR, 0.2 ATR grid refined to 0.05 ATR, features on the last 600 bars), returns the nearest trigger price per side, its zone, probability, levels and which side is closer. |
| `model.py` | `make_model(kind)`, `train_mask()` (no-look-ahead rule), `walk_forward(keep=, pre_start=, pre_step=)` - folds fitted in **parallel worker processes** (joblib, one thread each; identical results; `N_JOBS`, fewer than `PARALLEL_MIN_FOLDS` folds run in-process); `keep=True` keeps each fold's model + training medians (`WalkForward.fold_at(i)`); `pre_start` / `pre_step` add sparser folds before `start`. `fit_latest()`, `threshold_for()`, `reliability()` verdict, `group_importance()` (AUC drop when a whole factor group is shuffled together). |
| `relations.py` | `factor_relations()`: correlation (5 y, 60 d), beta (SPY / QQQ), 5-day lead correlation per factor. |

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
| `analysis_service.py` | `run_analysis(AnalysisRequest(symbol, range, timeframe, start, end, extended, tp_atr, sl_atr))`: the chart's bars + the stock's daily bars + Yahoo factors → `compute()` in a worker thread → payload ([section 8](#8-buy-analysis-short-term-and-long-term)): `targets.short` (the model) and `long` (the rule). `eval_window()` → `(r0, w0, w1)` = chart range and model-check window. The UI always sends `refresh=true`; results are also cached 10 minutes per request. Each run gets a `run_id`; its backtest data (`short_candidates` with P and the profit-take / stop-loss exit, `long_candidates` with reward / risk, the last bar, the year start, weekly bars) is kept in memory (`_runs`, the last 30 runs) for `run_backtest()`. |

### `live/` and `api/`

| File | Contents |
|---|---|
| `live/hub.py` | `LiveHub` ([4.3](#43-live-stream)); `hub` is the process-wide instance. |
| `api/__init__.py` | `api_router` = all route modules combined. |
| `api/routes/system.py` | `GET /api/health`, `GET /api/clock` |
| `api/routes/search.py` | `GET /api/search?q=` |
| `api/routes/quote.py` | `GET /api/quote/{symbol}` |
| `api/routes/bars.py` | `GET /api/bars/{symbol}` (query parameters documented in the signature; see `/docs`) |
| `api/routes/analysis.py` | `GET /api/analysis/{symbol}` and `GET /api/analysis/{symbol}/intraday` (today's 5-minute check; the UI polls it every minute) |
| `api/routes/backtest.py` | `GET /api/backtest/{run_id}` (Backtests page) |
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
| `test_quant.py` | triple-barrier labels, no-look-ahead training mask, walk-forward, thresholds, verdicts |
| `test_trades.py` | bracket / trailing / take-profit-signal / time exits, gap fills, open trades |
| `test_setups.py` | rebound / trend / interim-top setups, `explain()`, the 5-minute check |
| `test_projection.py` | projected prices = the nearest trigger (stub models), zone, closer side, "now" case |
| `test_backtest.py` | decision selection (setup, threshold, cooldown), YTD accounting, per-trade averages, comparison, periods (decisions inside, trades ending at the period's last bar, every baseline from its first bar, which presets a training covers, custom dates clamped to the first out-of-sample bar), missing run / bad parameters |
| `test_brackets_portfolio.py` | fixed levels, simulation (lots, SELL sells all, bracket exits, same-bar order, per-setup totals, 1-share sizing) |
| `test_analysis_service.py` | full analysis pipeline on synthetic data (short-term model with custom levels and no time limit, long-term rule, range window, simulation, projection, decision explanations, backtest reproduces the analysis' decisions); features unchanged by later bars |
| `test_vectorised.py` | the vectorised labeler (`triple_barrier`) and trade simulator (`simulate`, plain bracket) give exactly the results of the original bar-by-bar loops (random markets, horizons 5 / 20 / 80 bars) |
| `test_backtest.py` / `test_brackets_portfolio.py` | also: each strategy uses its own BUY model's decisions and period |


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
| `GET /api/analysis/{sym}` | `range`, `timeframe` (not 1Month), `start` / `end` (CUSTOM), `extended`, `tp_atr` / `sl_atr` (short-term profit-take / stop-loss, × daily ATR; defaults 1 / 1.5), `refresh` | the analysis payload ([section 8](#8-buy-analysis-short-term-and-long-term)); takes 5–30 s |
| `GET /api/analysis/{sym}/intraday` | | today's (latest session's) 5-minute check: checks, BUY / SELL verdicts |
| `GET /api/backtest/{run_id}` | `sma_len` (5–400; long-term sizing by SMA, off when omitted) + `sma_below` / `sma_above` (lot multipliers, default 2 / 0.5), `period` (`1D` / `5D` intraday only, `1M` `3M` `6M` `YTD` `1Y` `3Y` `5Y` `10Y`, `MAX` = all out-of-sample bars (default), `CUSTOM` + `start` / `end` YYYY-MM-DD), `setups=rebound\|trend\|both` (short-term), `min_prob` (0-1; omitted = the model's own threshold), `min_rr` (long-term reward / risk; omitted = 2), `sizing=usd\|share` | long-term / short-term / combined scenarios on that training ([section 9](#9-backtests-page)); 404 when the run is no longer on the server |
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
- `useAnalysis` → markers / price lines (while the chart shows the trained bars: same symbol, interval and
  extended hours; a range inside the trained window is only a view change) + `AnalysisPanel`. A range that starts
  **before** the trained window (e.g. MAX or 10Y after a 1Y training) retrains automatically for that range, so MAX
  shows BUY / SELL decisions over all the history (the old markers stay until the new ones arrive; once per range).
- `useRoute` → page: `#/backtests` shows `BacktestPage` (same `useAnalysis` training); the chart page stays mounted
  but hidden, so the live stream, chart state and training survive switching pages

Live ticks go to the chart through a ref (`PriceChartHandle.applyTick`) so they do not re-render React; the history
table is told to re-read via a version counter.

### `types/`, `config/`, `lib/`, `services/`

| File | Contents |
|---|---|
| `types/api.ts` | Backend response types (Quote, BarsPayload, BarColumns, Health, Clock, Asset), live message types (StreamStatus, TickMessage, QuoteMessage, BarMessage) and analysis types (AnalysisResult, TargetResult, EntrySignal, CurrentSignal, RangeStats, Simulation, ...). |
| `config/timeframes.ts` | `TF_LABEL`, `TF_UNIT`, `RANGE_BUTTONS`, `RANGE_TFS` (intervals allowed per range), `RANGE_DEFAULT_TF`, `OLDER_STEP_DAYS` (scroll-back step), `isIntraday`, `effectiveTimeframe`. |
| `config/indicators.ts` | `IndicatorKey`, `IndicatorParams`, `PRESETS` per interval, `INDICATOR_ROWS` (menu layout), `DEFAULT_ENABLED` (volume, SMA 1-2, VWAP, VIX, RSI, MACD), `NEW_DEFAULTS` (VIX, VWAP: switched on once for settings saved before they were defaults, `useChartSettings`), get/setField, `validateField`, `paramQuery` (→ `/api/bars` query). |
| `config/feeds.ts` | feed display names |
| `lib/format.ts` | price / pct / volume / compact formatting, ET date formatting, `barTime` (chart time → text), `etEpoch` (ISO → chart time) |
| `lib/storage.ts` | localStorage load / save with `qtm.` prefix, failure-safe |
| `lib/csv.ts` | bars → CSV (indicator columns named by their lengths, e.g. `sma_20`) + download |
| `lib/stream.ts` | `streamView()`: stream state → badge tone / text and detail text |
| `services/api.ts` | fetch wrapper (`ApiError` with status + server detail); endpoints `health`, `clock`, `search`, `quote`, `bars`, `analysis`, `intraday` |
| `services/liveFeed.ts` | `LiveFeed`: one WebSocket per tab; `open(symbol)` closes the previous socket first; keep-alive ping 25 s; auto-reconnect with backoff; closes on `pagehide` |

### `chart/` (imperative, no React)

| File | Contents |
|---|---|
| `ChartEngine.ts` | Lightweight Charts wrapper: price pane (candles / OHLC / line) + overlays + volume, RSI pane, MACD pane; scroll + crosshair sync; `setData` (incremental tail update, prepend-with-stable-view for scroll-back, full replace for new lengths), `applyTick` (live candle), `setType`, `setIndicators`, `onNeedOlder` when scrolled past the left edge, `onLegend` callback, `setMarkers` / `setPriceLines`. View controls: `zoom(factor)` zooms time and price around the centre of the view (price zoom = an `autoscaleInfoProvider` on every price-pane series that scales the visible candles' low–high range around its middle, so they stay vertically centred); `fitView()` returns to the selected range with auto-scaled prices on every pane (also done on every new symbol / range / interval, so a dragged price axis never carries over). Price margins are symmetric: the candles sit in the middle of the area above the volume band. **VIX pane**: its own pane between the price pane and RSI (`vixChart`, light-pink line `COLORS.vix`, dashed reference lines at 20 and 30), synced like RSI / MACD; the bottom-most visible pane shows the time axis. Indicator key `vix` (menu: Lower panes), on by default (switched on once for settings saved before it existed), value in the legend. |
| `legend.ts` | `buildLegend()`: pure legend model (OHLC, change, indicator values incl. VIX); `buildRangeChange()`: the selected range's gain / loss (latest close vs the close before the range - an official daily close on intraday charts, the first bar's open when nothing earlier is loaded, e.g. Max) |
| `buckets.ts` | `bucketFor()`: which bar a live trade belongs to; `inRegularSession()` |
| `theme.ts` | colours and `OVERLAYS` (series definitions with labels from params). Bollinger: bold cyan bands + dashed middle; VWAP: dashed pink. |
| `bandSeries.ts` | `BandFillSeries`: custom series that shades the area between the Bollinger bands (the library has no fill-between); created before the price series so it sits under the candles. |
| `markers.ts` | analysis → markers, for **every decision of the analysed window**: short-term BUY (up-arrows, green = profit-take first, red = not, blue = open), long-term BUY L (purple up-arrows), short-term trade exits (dots labelled with the return). The current K line's decisions: "BUY" / "BUY L" (black) or "BUY –" / "BUY L –" (grey). Price lines: the current BUY's entry / profit-take / stop-loss, the open trade's levels, "Proj. BUY" / "Proj. BUY L". |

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
| `useAnalysis.ts` | runs `/api/analysis` on demand (always retrains) and keeps the query it was trained on (`App.tsx` hides the markers only when the chart shows other bars - another interval or extended-hours setting; another range keeps them, drawn for the new view, with a note that the "This chart range" figures are for the trained range); cleared on symbol change; marker visibility (BUY, BUY L and exits all start on after every run); the short-term profit-take / stop-loss multiples (localStorage key `shortBracket`, defaults 1 / 1.5); refreshes the 5-minute check every minute while results are shown. |
| `useRecentSymbols.ts` | last 10 symbols in localStorage |
| `useRoute.ts` | page from the URL hash: `#/backtests` → Backtests, anything else → Quote & Chart. `useChartSettings` keeps the hash when it rewrites the query string. |
| `useBacktest.ts` | Backtests settings (period / custom dates, strategy shown, short-term setups and P threshold %, long-term reward / risk bar, lot size; localStorage key `backtest3`; a remembered period the training does not cover falls back to All), debounced `/api/backtest/{run_id}` request whenever they or the training change; superseded requests aborted |

### `components/`

| Component | Contents |
|---|---|
| `layout/SiteHeader.tsx` | brand, primary nav (Live Charts = `#/`, Backtests = `#/backtests`, active by page), SearchBox |
| `layout/SubNav.tsx` | secondary tab per page (Quote & Chart / Backtest scenarios) + market open / closed |
| `layout/Banner.tsx` | error / warning bar (with `.env` hint) |
| `layout/SiteFooter.tsx` | data notes + TradingView attribution (required by the chart library licence) |
| `search/SearchBox.tsx` | debounced autocomplete, arrow keys, Enter, click |
| `quote/QuoteHeader.tsx` | name, price (flash on change), change, as-of, bid / ask / volume |
| `quote/LivePill.tsx` | LIVE / CONNECTING / RECONNECTING / STREAM BUSY / STREAM OFF badge |
| `quote/RecentSymbols.tsx` | recent-symbol chips |
| `sidebar/KeyStatistics.tsx` | open, prev close, ranges, volumes, VWAP + RangeBar ×2 |
| `sidebar/RangeBar.tsx` | low–high track with price marker |
| `sidebar/DataSource.tsx` | provider, feed, stream state, account, next open / close |
| `chart/ChartCard.tsx` | card frame + status note, ChartToolbar, PriceChart, the **Find entry points** button (retrains on the chart as shown); title badge with the **selected range's gain / loss** (e.g. "1Y −49.00 (−12.40%) from 395.23 · close 11/20/2025"), from the engine's `onRange` callback, so live ticks update it |
| `chart/ChartToolbar.tsx` | ranges, interval, chart type, IndicatorMenu, extended hours, custom dates |
| `chart/IndicatorMenu.tsx` | toggles + editable lengths; per-field validation; debounced commit that captures the interval at edit time |
| `chart/PriceChart.tsx` | hosts ChartEngine (create / dispose), forwards props, exposes `applyTick` via ref, renders legend, panes, loading / empty overlay, and the view buttons on the price pane: **− / +** (zoom time and price together) and **Fit** (selected range, prices re-centred) |
| `chart/ChartLegend.tsx` | renders the legend model |
| `history/HistoryTable.tsx` | paged OHLCV table (newest first) + CSV button |
| `analysis/AnalysisPanel.tsx` | "Short-term BUY & SELL Analysis" card: progress, stale notice, marker legend, Current K panel, reading guide, BUY + SELL cards, a pointer to the decision logs (now on the Backtests page), factor relations, method |
| `analysis/TrainingDates.tsx` | "Training dates for this run" (top of the results, after every retrain): BUY / SELL today's model and first walk-forward model date ranges (bars, years or sessions), retrain count, data / daily / Yahoo date ranges, model-check and chart range, short-history warning (< 1 year), disclaimer |
| `analysis/MomentumBox.tsx` | "Momentum vs previous K lines": the short-term model's P on the last 10 K lines (today's model) as a sparkline vs the threshold, change vs the previous K and 5 K ago, status, verdict (toward / away from a BUY), RSI / MACD price momentum |
| `analysis/CurrentKPanel.tsx` | current K line: momentum box, projection (BUY / BUY L), short-term BUY decision combined with the 5-minute check and its plan vs the live price, BUY L box (reward / risk in points), setup checklists |
| `analysis/TargetCard.tsx` | short-term BUY card: profit-take / stop-loss editor + exit rule (no time limit), open trade, **This chart range** (decisions, justified vs setup-only vs any bar, trades vs any-bar entry, buy & hold), **Model check** over ≥ 1,260 bars (verdict, AUC, by setup, trade backtest), marker toggle, factor-group importance. `analysis/LongCard.tsx`: the long-term BUY L card (rule, held results vs buy & hold) |
| `analysis/SimulationPanel.tsx` | shared strategy labels (`SIM_LABEL`, `SIM_RULE`, `SIZING_LABEL`, `EXIT_BY`) and `BySetup` (**win rate and P&L by BUY setup**: rebound / trend / all), used by the Backtests page; the old simulation & trade-log panel was removed |
| `analysis/DecisionTable.tsx` | `DecisionTable` (the 30 most recent short-term BUYs: setup, P, entry, levels, label, trade exit, sim) and `LongDecisionTable` (BUY L: reward / risk in points, held return, sim), newest first; rows inside the chart range highlighted. **Click a row** to expand `DecisionWhy` / `LongWhy`. |
| `analysis/DecisionWhy.tsx` | expanded decision row: P vs threshold, setup checklists on that bar (the one that fired is marked), "What moved the model" diverging bars per factor group, key indicator values |
| `analysis/ReadingGuide.tsx` | plain-language explanation of every number in the panel |
| `analysis/FactorRelations.tsx` | correlation / beta / lead table for SPY, QQQ, VIX, oil, gasoline, rate |
| `analysis/util.ts` | formatting helpers shared by the cards and tables (`pct`, `usd`, `span`, rule text, ...) |
| `portfolio/PortfolioPage.tsx` | Portfolio Strategy page (`#/portfolio`): holdings editor (ticker + weight %, up to 10, equal-weights helper; follows the chart's symbol until edited; settings in localStorage `portfolioDca`), $ per week, years (1-30), buy day, **Rebalance** Never / Every year / On drift ± N pts (re-runs at once, the band after typing settles; the optimizer follows), Run; headline vs SPY / QQQ, comparison table, `DcaChart.tsx` (value over time per series + money put in, hover legend, log-scale toggle - on by default over 10 years), year-by-year table, **How you invest**: Weekly DCA (each week + buy day; results + **One-time purchase instead** = the same total bought on the first day: table with CAGR and the gain / loss vs the same money weekly, chart) or One-time purchase (only the amount: bought on the first trading day and held; the results ARE the one-time purchases, and the optimizer optimizes that). API: `mode=once&lump=...`. Kept mounted; runs its defaults the first time it is shown. Optimizer: picking a goal runs it at once (2+ stocks; weights not needed; no goal is preselected, nothing runs on load), and with a goal picked, other stocks / amount / years / day re-run it after 800 ms -> `OptimizerPanel.tsx` (now / suggested / equal weights, suggested vs equal over the window, the holdout table and verdict, **Apply these weights** = put them in the editor and run). |
| `backtest/BacktestPage.tsx` | Backtests page: current-training line + training dates, settings, qualifying-decisions note, Overall / YTD / Per transaction blocks, by setup, rebound vs trend vs both (click a row to switch), trades, decision logs; "Train now" when there is no training |
| `backtest/DecisionLogs.tsx` | Backtests page, below the results: the analysis' own most recent BUY and BUY L decisions, sim columns from the analysis' simulation, lot size from **Each BUY** |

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

### Change the BUY definitions

- Short-term label: `backend/app/quant/targets.py` `SHORT` (horizon, `target_atr`, `stop_atr`, cooldown, model).
  The UI reads the spec from the payload.
- Long-term rule: the constants at the top of `backend/app/quant/longterm.py`.
- Setups: `backend/app/quant/setups.py`.

### Add a market / macro factor

`yahoo_api/client.py` `FACTORS` → `quant/features.py` (features + group). It appears in the relations table
automatically.

---

## 8. BUY analysis: short-term and long-term

Started by **Find entry points**. It runs on the chart **as shown**: same symbol, range, interval and
extended-hours setting, and every click retrains.

- Works on 1-minute to weekly bars. Monthly is refused (Alpaca history since 2016 ≈ 130 monthly bars).
- Two BUY strategies. The SELL (take-profit) model, the sell-signal strategy ("BUY S", every BUY adds a lot and the
  next SELL sells everything) and the Optimized-ATR mode were removed (Nov 29 2026). A sell rule for long-term lots is
  not built yet.

| Strategy | Decision | After the BUY |
|---|---|---|
| **BUY** (short-term, `targets.short`) | rebound / trend setup AND the model's P(profit-take before stop-loss within 5 sessions) ≥ threshold | sold at the profit-take or the stop-loss, whichever is hit first; **no time limit** |
| **BUY L** (long-term, `long`) | panic selling (daily RSI < 30 AND VIX ≥ 25) OR rebound setup AND reward ≥ 2× risk in points (a rule, no model) | **held** (no sell rule yet) |

### 8.1 Setups

`quant/setups.py`, on the analysed bars:

| Setup | Rule |
|---|---|
| `rebound`: falling momentum easing | below SMA20 and down over 5 bars (or RSI < 40 recently), plus ≥ 2 of: MACD histogram < 0 but rising · RSI turning up from a low · higher low or long-lower-wick candle |
| `trend`: clear bullish trend | close > SMA20 > SMA50, both rising, ADX(14) ≥ 20, above SMA200 when available |

Momentum-shift values and the setup flags are also model features (group "Momentum shift & setups").

### 8.2 Short-term BUY = setup AND model

**Label** (`quant/targets.py` `SHORT`, `HORIZON_SESSIONS = 5`; triple barrier): price reaches the profit-take
(+tp × daily ATR, default **1**) before the stop-loss (−sl × daily ATR, default **1.5**) within the next **5 trading
sessions** = 1; the stop-loss first, or neither within 5 sessions = 0; unknown until then = NaN. On every interval
(intraday: through the same time of day 5 sessions later; weekly: 1 bar). A bar touching both counts as a stop.

**Decision:** rebound or trend setup AND P ≥ training base rate + 10 pts (bounded 0.30–0.85), one per cooldown.

**Levels:** the BUY card's profit-take / stop-loss editor (remembered; 0.5–5 / 0.25–5 × daily ATR) retrains the
model on the new levels. The card shows reward : risk and the break-even win rate.

**Trade** (`quant/trades.py`, called with the last bar as the end and `complete=False`): sold at the profit-take or the
stop-loss, whichever is hit first (intrabar; a gap fills at the open; a bar touching both = the stop). **No time
limit**: a BUY that did not reach its profit-take within the 5 sessions the model looked at is still held, until it
reaches either level. Compared with **any-bar entry** (the same exits on every bar).

### 8.3 Long-term BUY L = panic selling, or rebound AND reward ≥ 2× risk

`quant/longterm.py`, a rule on past prices only (no model, **no success label**: the user's design - the backtest's
unrealized gain / loss shows how the held lots did). At bar t, in price points:

| | Definition |
|---|---|
| reward | highest high of the last 60 bars − close (the way back up to the recent high) |
| risk | close − lowest low of the last 20 bars, at least 0.5 × daily ATR (the way down to the rebound's low) |
| panic | the stock's **daily** RSI(14) < 30 AND VIX ≥ 25 (oversold while the market is afraid) |
| BUY L | panic OR (rebound setup AND reward ≥ 2 × risk), one per cooldown |

Why the panic path: the rebound path cannot fire at a sharp V-bottom. Its easing signs (MACD / RSI turning, higher
low) appear only after the turn, and by then the bounce has moved the close far off the 20-bar low, so reward / risk
drops under 2 (SPY, Nov 2026: reward / risk 13.5 at the 689.81 low with no rebound setup; 1.67 on the first bounce day
with one). Panic is always judged on daily data: daily bars the same day, weekly bars any panic day of the week,
intraday the first bar of the session after a panic day.

Settings fixed in advance (not tuned on any stock): `REWARD_BARS = 60`, `RISK_BARS = 20`, `MIN_RISK_ATR = 0.5`,
`MIN_RR = 2`, `PANIC_RSI = 30`, `PANIC_VIX = 25`. Check on 68 stocks / ETFs, daily 2016-2026: panic BUYs' median
60-day return +8.3% (rebound BUY L +3.5%), ahead of buying on any day at the same VIX level in both 2016-2020 and
2021-2026, 38% of entries within 1 ATR of the dip's low (22%); the cost is depth - 17% fell another 20%+ within 60
days (10%), clustered in crash months. The BUY L card shows, per chart range and model-check window, how many BUY L lots are above their entry
now and their average / median held return next to buy & hold.

### 8.4 Current K line

Component: `components/analysis/CurrentKPanel.tsx`.

- **Decisions** on the newest candle, shown even inside a marker cooldown; drawn on the chart as "BUY" / "BUY L"
  (black) or "BUY –" / "BUY L –" (grey).
- **Short-term BUY plan:** entry = the candle's price when the model decided; profit-take, stop-loss, chase limit
  (entry + 0.25 daily ATR). The live price (quote stream) is classified as: inside the entry zone · below the entry
  (better price, reward:risk shown) · above the chase limit (wait) · at / above profit-take · at / below stop-loss. Drawn
  as dashed "BUY entry" / "Profit-take" / "Stop-loss" price lines.
- **BUY L box:** reward and risk in points (to the 60-bar high / 20-bar low), reward / risk vs 2×, panic-selling and
  rebound checklists.
- **Today's 5-minute check** (`quant/intraday.py`, refreshed every minute via `/api/analysis/{sym}/intraday`):
  VWAP, last hour, 5-min RSI direction, lows, day-range position → score; confirms / does not confirm the short-term
  BUY. Not part of the backtest.
- **Momentum vs previous K lines** (`MomentumBox.tsx`; payload `current.recent`, `k_momentum`): the short-term model's P
  on the last 10 K lines, all scored by **today's** model, vs its threshold; ≥ +3 pts over 5 K lines = toward a BUY,
  ≤ −3 = away. Plus RSI(14) and MACD-histogram price momentum.
- **Projection** (`quant/projection.py`): each decision rule (`Rule`: short = setup AND model, long = rebound AND
  reward / risk) is re-run as if the bar closed at other prices, from −3 to +3 daily ATR around the current close (bar
  rebuilt with close = p, high / low extended; on daily / weekly bars the latest daily close = p too). Per strategy the
  price nearest to now that triggers it (payload `projection.sides.short` / `.long`), with its zone; the closer one is
  shown first. Drawn as dashed "Proj. BUY" / "Proj. BUY L" lines. Inside a zone during the session the panel says the
  signal is reached intraday (provisional until the close). A what-if on the close, not a forecast.

### 8.5 Chart range vs model check

`analysis_service.eval_window()` returns `(r0, w0, w1)`:

| Window | Bars | Used for |
|---|---|---|
| **Chart range** `[r0, w1)` | exactly the bars on the chart (1D = the latest session, 1Y = the last year) | chart markers, the "This chart range" blocks, highlighted rows in the decision tables. Payload: `range_window`, `range_stats`, `trades.range_*`, `long.summary.range`; each signal has `in_range`. |
| **Model check** `[w0, w1)` | the chart range widened to at least 1,260 bars of the same interval (5 years on Daily, ~3 weeks on 5-minute) | verdict, AUC, by-setup results, the window backtest, the BUY L window summary |

### 8.6 $100 simulation (decision logs)

`quant/portfolio.py` `simulate_decisions()`, each strategy's **30 most recent BUYs** (own period) and both together;
shown in the sim columns of the decision tables on the Backtests page.

- **Every BUY buys a lot** at that close, also while lots are already held: **$100** (fractional shares) or **1 share**.
- Short-term lots are sold at their profit-take / stop-loss (still held if neither was hit); long-term lots are held.
- Lots still held are valued at the last close (unrealized). Win rate counts sold lots. P&L is before costs.

### 8.7 Data

| Source | Used for |
|---|---|
| Alpaca bars of the chart's interval | features, labels, signals (the same bars as the chart) |
| Alpaca daily bars of the stock | daily ATR, market-relation features, relations table |
| Alpaca 5-minute bars, today | the 5-minute check |
| Yahoo Finance daily closes | SPY, QQQ, ^VIX, CL=F, RB=F, ^IRX (13-week T-bill yield, the Fed-rate proxy) |

Factor alignment (no look-ahead): daily bars use that day's values, weekly bars the end of the week, intraday bars
the previous day's.

### 8.8 Model and validation (short-term)

- 54 features per bar, all computable at that bar's close (tested).
- **Walk-forward:** every max(21, window / 60) bars a gradient-boosted-trees model is trained on the preceding
  1,260 bars whose outcome was **already known** (`resolved_at` before the block), and predicts the next block, so
  every marker is out-of-sample. Folds run in parallel worker processes, one thread each.
- **Training data:** daily / weekly bars are fetched from Jan 2016 (Alpaca's start); intraday bars only as far back
  as training + warm-up + model check need. Each fold learns from at most the 1,260 preceding bars (5 years of daily
  bars; on weekly bars that is all of them), never from all history at once.
- **Extra history for the Backtests page:** sparser folds (`pre_start` / `pre_step`, ≤ 60) also score the bars before
  the model-check window, from 260 bars (warm-up) on, as soon as ≥ 250 outcomes are known. The folds from the window
  on, and every number of the analysis, are unchanged by them (`WalkForward.pre_folds` is left out of the counts).
- One signal per cooldown (5 bars on Daily, one hour intraday). BUY L uses the same cooldown.
- **Verdict:** "reliable" only if AUC ≥ 0.53 **and** signals hit more often than the base rate (AUC < 0.47 = worse
  than chance). Stats also show **Setup only** (every setup bar, no model) to see what the model adds over the rules.
- **Training dates** (payload `training`, `TrainingDates.tsx`): the rows today's short-term model and the first
  walk-forward model learned from, retrains, data ranges; a warning when today's model covers less than a year.
- **Decision details** (click a row in the decision logs, `quant/explain.py`): short-term - P vs threshold, setup
  conditions, per factor group the points of P from its real values vs the fold's training medians (occlusion), key
  values; long-term (`explain_rule`) - reward / risk in points, rebound conditions, key values.

*Research output, not advice.*

---

## 9. Backtests page

Opened from **Backtests** in the header (`#/backtests`). It runs scenarios on the **current training** (the last
Find entry points run, or **Train now** on the chart as shown); nothing is retrained.

| Setting | Default | Meaning |
|---|---|---|
| Period | All | **1M 3M 6M YTD 1Y 3Y 5Y 10Y All** (intraday: also 1D 5D), like the chart's ranges, or **Custom** dates. Every strategy and every baseline covers the same period: its first bar → its last close. A preset that starts before the training's first out-of-sample bar is greyed out (a custom start is moved to it). |
| Strategy | Long-term + short-term | which strategy is shown in full: **Long-term** (BUY L, held), **Short-term** (BUY, profit-take / stop-loss) or both together |
| Short-term setups | Both | rebound, trend or both |
| Short-term BUY when P ≥ | Default | the model's own threshold (base rate + 10 pts, per retrain), or a custom % |
| Long-term BUY when reward ≥ | Default | 2× risk (the analysis' rule), or a custom multiple (0–20) |
| Long-term lot size by SMA | Off | **On**: a BUY L whose close is below the SMA (default 200 bars of the chart's interval, 5–400) buys **below ×** the usual lot (default 2), at or above it **above ×** (default 0.5; both 0.1–10); 1× while the SMA does not exist yet. Short-term lots are unchanged. The same-money baselines spend what the sized lots spent; a table compares the lots bought below vs above the SMA (`backtest.size_by_sma()`, lot `scale` / `sma` / `sma_side`, `by_sma`). |
| Each BUY | $100 | $100 worth or 1 share per BUY |

Which bars can be tested: every bar with an out-of-sample P, from the first walk-forward fold (see 8.8, "Extra
history") to the last bar - on Daily bars since 2016 about 2017 → today; the periods covered come with the analysis
(`backtest_periods`, `backtest_earliest`).

How decisions are chosen (`quant/backtest.py`), inside the period: short-term - every bar in the chosen setup with
P ≥ the threshold, one per cooldown (`short_candidates` carry each bar's profit-take / stop-loss exit); long-term -
every rebound bar with reward / risk ≥ the bar, one per cooldown (`long_candidates`). Over the analysis' model-check
window with the defaults these are exactly the analysis' decisions (tested). **Combined** runs both lists together,
each lot by its own rule. A short-term lot whose profit-take / stop-loss comes after the period's end is still held
at its end.

Results (`quant/portfolio.py`):

| Block | Contents |
|---|---|
| The three strategies | long-term, short-term, both: BUYs, sold / held, win rate (sold lots), realized, unrealized, total P&L, return on $ invested, the best-weekday weekly DCA of the same money (click a row to show it) |
| Overall | total P&L and return on $ invested, win rate, lots (sold / held / up), realized / unrealized, max money at work, average cost |
| Same money, other ways | over the same period: weekly DCA, all at its first bar, and (short-term) the same BUYs never sold. Weekly DCA (`backtest.dca_schedules()` + `portfolio.best_dca()`): equal amounts once a week at the stock's **daily session close** (regular session, from the daily bars, also on intraday / weekly charts) of one weekday - a holiday buys on the next session of that week, or its last one; Monday to Friday are all simulated and the **best** is shown (picked with hindsight: a demanding benchmark), with every weekday's result below the table |
| YTD | P&L since Jan 1 of the period's last year (lots held over the year end count from the previous year's last close) |
| Per transaction | sold lots only: average return, winners / losers, best / worst, average holding time (long-term: none sold) |
| By strategy / by setup | combined: long vs short lots; every view: rebound vs trend lots |
| Short-term setups | rebound vs trend vs both with the same period, threshold and lot size |
| Trades | every lot: bought, strategy, setup, P or reward / risk, size, prices, exit, holding time, P&L |

**Decision logs** (below the results, `DecisionLogs.tsx`): the analysis' own decisions (model threshold, rebound +
trend, 2× bar, the 30 most recent per strategy) - the short-term BUY and the long-term BUY L tables with what the
analysis' simulation did with each decision (lot size from **Each BUY**); click a row for what supported it.

Training runs live in server memory (the last 30); after a server restart the page asks to retrain.

## 10. Next phase

Suggested placement for more models / strategies:

| Where | What |
|---|---|
| `backend/app/quant/` | new pure modules (features, labels, models) |
| `backend/app/services/` | orchestration (fetch → features → model → result) |
| `backend/app/api/routes/` | endpoints exposing results |
| frontend | new hooks + components; a new page can get its own tab in `layout/SubNav.tsx` |
