# Quant Trading Model V3 — Web

A quote and chart research app on Alpaca market data. It shows historical and live candlestick (K-line) charts with indicators.
A **Find entry points** button retrains a quantitative analysis on the chart's own K-lines, for any range and interval. It marks short-term BUYs (a model: +1 ATR profit-take before a −1.5 ATR stop-loss within 5 sessions, both adjustable) (on 1-minute to 1-hour intervals a day trade replaces them: BUY D / SHORT D, setup + model, always closed by the 16:00 close, judged after costs) and long-term BUYs (panic selling - daily RSI < 30 with VIX ≥ 25 - or a rebound with reward ≥ 2× risk; held), with an entry plan for the current K line, using factors from Yahoo Finance and validated walk-forward. The app does not place trades.
The **Portfolio Strategy** tab compares buying a mix of stocks every week (default $100 of the chart's stock, over the last 10 years, up to 30) with the same weekly money in 100% SPY and in 100% QQQ, and with buying all of it once at the start, on total-return prices - held as bought, or rebalanced back to the target weights every year or whenever a holding drifts a chosen number of points from its target. Picking an optimizer goal finds the best weights of the chosen stocks (best risk-adjusted, highest value or smallest drawdown) and checks them on years the optimizer never saw.

- **Backend:** Python / FastAPI (`backend/`)
- **Frontend:** React 18 + TypeScript + Vite (`frontend/`)
- **Developer guide:** [`dev.md`](dev.md) covers the structure of every module and file, the API, the live-stream design, conventions, and how to extend.

## Quick start

```powershell
pip install -r requirements.txt
cd frontend; npm install; cd ..

.\dev.ps1     # development: backend :8000 + Vite :5173 with hot reload -> open http://127.0.0.1:5173
.\run.ps1     # production-style: builds frontend/dist if needed, serves everything on http://127.0.0.1:8000
```

Put your Alpaca credentials in `.env` in the project root (see `.env.example`). The server re-reads the file when it changes.

```
ALPACA_API_KEY=...
ALPACA_SECRET_KEY=...
ALPACA_ENDPOINT=https://paper-api.alpaca.markets
ALPACA_DATA_FEED=auto
```

## Tests

```powershell
python -m pytest                    # backend, no network needed
cd frontend; npm run typecheck      # frontend types
```
"# QUANTITATIVE_stock" 
