# Quant Trading Model V3 — Web

A stock research app on Alpaca market data: live candlestick charts with indicators, a rule-based **strategy
backtest** you configure yourself, and a **Portfolio Strategy** page that compares weekly investing in a mix of stocks
with SPY and QQQ.

**It never places orders.** Everything it shows is historical simulation, not investment advice.

| Part | Stack | Folder |
|---|---|---|
| Backend | Python 3.11+, FastAPI, pandas, httpx, yfinance | [`backend/`](backend/) |
| Frontend | React 18, TypeScript, Vite 5, Lightweight Charts | [`frontend/`](frontend/) |
| Data | Alpaca (bars, quotes, live stream) · Yahoo Finance (VIX, dividend-adjusted history) | |

---

## What it does

### Live Charts

- Quote header (price, day change, 52-week range, volume) and symbol search.
- Candlestick chart from 1-minute to monthly candles, with live updates over a WebSocket while the market is open.
  Pre- and post-market candles are optional.
- Overlays: three SMAs, two EMAs, Bollinger Bands (20, 2) and VWAP. Panes below the chart: VIX, RSI (14), MACD and
  volume. Every length is adjustable.

### Strategy backtest (below the chart)

Pick entry conditions, then test them on the chart's symbol and candle interval, up to the last 5,000 completed
candles.

| Entry condition | Holds when |
|---|---|
| Breaks the lower Bollinger band | the candle's low (or close) is below the lower band |
| RSI reaches the level | RSI (14) is at or below 15 / 20 / 25 / 30 |
| Bullish divergence | price makes a lower low while RSI makes a higher low (confirmed 3 candles later) |
| SMA 5 and 10 very close | SMA 5 is within 0.25 / 0.5 / 1 ATR of SMA 10; optionally SMA 5 has been above SMA 10 for the last 5 / 10 / 20 candles |
| VIX jumps | VIX is up 10–30% over the last 1 / 3 / 5 candles (intraday candles use Yahoo's intraday VIX of the same interval) |

Combine them as "all must be met" (optionally within the last N candles) or "any one is enough".

**Exits and sizing**

- **Exits:** each lot has its own take profit (+1 to +3 ATR), an optional stop, and a max hold (or none).
- **Size of each buy:** a fixed number of shares, or a fixed dollar amount (fractional shares). You can also cap the
  number of lots held at once.
- **When a sell level is hit, sell:** that lot only, the oldest lot first (FIFO), or everything held.

**Results**

- Win rate, average return, edge over entering on random candles, and profit.
- Capital used and return on that capital, most shares held at once, and a comparison with buy & hold.
- Results year by year, a full trade log with the position and average cost after every trade, and the lots still
  held.
- Buys and sells are marked on the chart.

**How the simulation stays honest**

- **No look-ahead:** a signal uses only data known at its candle's close. The candle still forming is never used.
- **Fills:** a take profit or stop fills at its level during a candle. If the price gaps through the level at the
  open, it fills at the open. If both levels are hit in one candle, the stop counts.
- **No trading costs:** returns are price changes only.
- **Optimal simulation:** tries roughly 760,000 combinations of conditions, levels and exits. They are ranked on the
  first 70% of the history and checked on the last 30%, which the ranking never saw, to separate a real edge from luck.

All of this runs in the browser. The server only supplies the candles, so a backtest costs it nothing.

### Portfolio Strategy

- Buys a mix of up to 30 stocks every week, using dividend-adjusted prices over up to 10+ years.
- Compares it with the same weekly money in 100% SPY and in 100% QQQ, and with investing everything at once at the
  start.
- Holdings can be kept as bought, rebalanced every year, or rebalanced whenever one drifts from its target weight.
- An optimizer finds weights for a goal (best risk-adjusted return, most value, smallest drawdown, beat SPY). It then
  checks them on later years it never saw.

---

## Quick start

You need **Python 3.11+**, **Node.js 18+** and a free **[Alpaca](https://alpaca.markets) account**. Paper-trading
keys are enough, because the app only reads market data.

```powershell
pip install -r requirements.txt
cd frontend; npm install; cd ..
copy .env.example .env      # then put your Alpaca keys in .env
```

`.env` in the project root:

```ini
ALPACA_API_KEY=...
ALPACA_SECRET_KEY=...
ALPACA_ENDPOINT=https://paper-api.alpaca.markets
ALPACA_DATA_FEED=auto        # auto | iex | sip
```

`auto` uses the full-market SIP feed if your plan allows it, otherwise IEX. The server re-reads `.env` when it changes.

### Run

```powershell
.\dev.ps1      # development: API on :8000 + Vite on :5173 with hot reload -> open http://127.0.0.1:5173
.\run.ps1      # production-style: builds the frontend if needed, serves everything on http://127.0.0.1:8000
```

If PowerShell scripts are blocked, use `dev.bat` / `run.bat`. To run it by hand, use two terminals:

```powershell
python -m uvicorn backend.app.main:app --reload --host 127.0.0.1 --port 8000
cd frontend; npm run dev
```

API docs are at <http://127.0.0.1:8000/docs>.

### Tests

```powershell
python -m pytest                 # backend (uses a fake Alpaca, no network)
cd frontend; npm run typecheck   # TypeScript
cd frontend; npm run build       # typecheck + production bundle (what a deploy runs)
```

---

## Deploying

The app is a single web service: FastAPI serves the API and the built React app from `frontend/dist`. On a host such
as Render:

| Setting | Value |
|---|---|
| Build command | `pip install -r requirements.txt && cd frontend && npm install && npm run build` |
| Start command | `python -m uvicorn backend.app.main:app --host 0.0.0.0 --port $PORT` |
| Environment | the `ALPACA_*` variables from `.env` |

The build fails on any TypeScript error anywhere in `frontend/src`, so keep unfinished drafts outside it (for
example in `frontend/wip/`).

---

## Project layout

| Path | Contents |
|---|---|
| `backend/app/api/routes/` | HTTP and WebSocket endpoints: quote, bars, search, live stream, strategy data, portfolio |
| `backend/app/services/` | business logic: chart bars, quotes, strategy data, portfolio |
| `backend/app/alpaca_api/`, `yahoo_api/` | all calls to Alpaca and Yahoo Finance |
| `backend/app/indicators/`, `quant/` | indicator maths, portfolio simulation and optimizer (pure functions) |
| `backend/tests/` | backend tests |
| `frontend/src/chart/` | the chart engine (Lightweight Charts), legend, markers |
| `frontend/src/strategy/` | the strategy backtest: indicators, signals, simulation, Optimal simulation (Web Worker) |
| `frontend/src/components/` | React UI: chart page, strategy panel, portfolio page |
| `frontend/wip/` | unfinished drafts, not part of the build |
| `ml_models/` | saved models from an earlier version, not used by the current app |

For every module and file, the API, the live-stream design and how to extend the app, see the developer guide
[`dev.md`](dev.md). It doesn't yet cover the strategy backtest.

---

## Disclaimer

For research and education only. Backtests show how fixed rules would have done on past prices, without trading
costs, and are not a forecast or investment advice. Market data is subject to Alpaca's and Yahoo's terms.
