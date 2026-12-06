# Quant Trading Model V3 — Web

A stock research app on Alpaca market data: live candlestick charts with indicators, a rule-based **strategy
backtest** you configure yourself, a **Backtest Benchmark** page that runs that strategy on many tickers to compare
them, and a **Portfolio Strategy** page that compares weekly investing in a mix of stocks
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
- Overlays: three SMAs, two EMAs, Bollinger Bands (20, 2.5) and VWAP. Panes below the chart: VIX, RSI (14), MACD and
  volume. Every length is adjustable.

### Strategy backtest (below the chart)

Pick entry conditions, then test them on the chart's symbol and candle interval, up to the last 5,000 completed
candles.

| Entry condition | Holds when |
|---|---|
| Breaks the lower Bollinger band | the candle's low (or close) is below the lower band, 2 / 2.5 / 3 standard deviations below SMA 20 |
| RSI reaches the level | RSI (14) is at or below 15 / 20 / 25 / 30 |
| Bullish divergence | price makes a lower low while RSI makes a higher low (two swing lows 5–60 candles apart; confirmed 2–5 candles after the second low, default 2) |
| SMA 5 and 10 very close | SMA 5 is within 0.25 / 0.5 / 1 ATR of SMA 10; optionally SMA 5 has been above SMA 10 for the last 5 / 10 / 20 candles |
| VIX jumps | VIX is up 10–30% over the last 1 / 3 / 5 candles (intraday candles use Yahoo's intraday VIX of the same interval) |

Combine them as "all must be met" (optionally within the last N candles) or "any one is enough".

**How the signals decide an entry**

The backtest walks through the history one completed candle at a time. At each candle's close it does this:

1. **Compute the indicators** from that candle and the ones before it, never later ones:
   - Bollinger lower band (20, 2 / 2.5 / 3) = SMA 20 of the closes − 2, 2.5 or 3 × their standard deviation
     (your choice). The 20 closes include this candle's own close.
   - RSI (14) and ATR (14), both with Wilder's smoothing.
   - SMA 5 and SMA 10 of the closes.
   - The VIX's % change, using the VIX value known at this candle's close.
   - The 30 candles before the tested range are only used to warm these up.
2. **Check each chosen condition** on this candle. For example, "breaks the lower band" holds when the candle's
   low (or close, your choice) is below this candle's lower band. A divergence counts only on the candle that
   confirms it, 2–5 candles after its swing low. It is never dated back to the low itself.
3. **Combine the conditions:**
   - **Any one is enough:** a signal fires if at least one chosen condition holds on this candle.
   - **All must be met:** a signal fires if every chosen condition held on at least one of the last N candles
     (N = 1 means all of them on this candle) and at least one holds on this candle. The signal fires on the
     candle that completes the set, not again on every candle after it.
4. **Buy** at this candle's close (default) or at the next candle's open. Every signal buys a new lot, unless you
   capped the lots held and the cap is reached; that signal is then skipped.
5. **Set the lot's sell levels when it is bought, from the signal candle:**
   - take profit = close + target × ATR
   - stop = close − stop × ATR
   - optional max hold of N candles

   The levels never move after that.

If the rules fire on the latest completed candle and the buy is at the next open, the panel shows it as a pending
buy with its levels.

**Exits and sizing**

- **Exits:** each lot has its own take profit (+1, +1.5, +2, +2.5 or +3 ATR), an optional stop, and a max hold (or none).
- **Size of each buy:** a fixed number of shares, or a fixed dollar amount (fractional shares). You can also cap the
  number of lots held at once.
- **When a sell level is hit, sell:** that lot only, the oldest lot first (FIFO), or everything held.

**Results**

- Win rate, average return, edge over entering on random candles, and profit. A buy counts as won if it is sold at a
  profit within 40 candles of the selected interval. It counts as lost if it is sold at a loss, or held longer than
  40 candles (whether it was sold later or is still held). A buy still held for 40 candles or less isn't counted yet.
- Capital used and return on that capital, most shares held at once, and a comparison with buy & hold.
- Results year by year, a full trade log with the position and average cost after every trade, and the lots still
  held.
- Buys and sells are marked on the chart.

**How the simulation stays honest**

- **No look-ahead:** a signal uses only data known at its candle's close. The candle still forming is never used.
- **Fills:** a take profit or stop fills at its level during a candle. If the price gaps through the level at the
  open, it fills at the open. If both levels are hit in one candle, the stop counts.
- **No trading costs:** returns are price changes only.

**Exit optimizer**

The **Optimize exits** button keeps your entry rules exactly as you set them and only tries exits. It tries 175 of
them: take profit (+1 / 1.5 / 2 / 2.5 / 3 ATR) × stop (none, 0.5–3 ATR) × max hold (5 / 10 / 20 / 40 candles or
indefinite). The entry rules it keeps are the conditions, their levels, the "all" window, buy at, the size of each
buy, the max lots held and the selling order.

- **Goal:** the highest ROI on capital used among the exits whose total profit (sold + still held) is at least 90%
  of the best total profit. That way it never gives up much profit for a higher ROI.
- **Honesty check:** the chart's selected date range is split in time. Exits are ranked on the first 70% only. Next
  to each exit, the table shows what it did on the last 30%, which the ranking never saw, and where the pick ranks
  there among all 175 exits. Each part starts with nothing held. Lots still held at the end of a part are valued at
  its last close, so the search never sees later prices.
- **Apply** loads an exit into the backtest.

**Overfitting: what is guarded against and what isn't**

The manual backtest fits nothing: you choose the rules and the code only applies them. A backtest can still be
overfit by the person using it, though, for example by changing the settings until the result looks good.

Guarded against:

- **Too few trades.** A result needs at least 10 separate episodes before it is called reliable. Overlapping trades
  count as one episode.
- **Luck.** The 95% interval of the average return is bootstrapped by episode, and it must stay above zero.
- **A rule that only works because the stock went up.** The rule must beat buying on random candles with the same
  exits, over the whole range and in each half of it.
- **Picking the best of 175 exits.** The exit optimizer ranks on the first 70% of the date range only, and shows
  the last 30% it never saw.
- **Too many knobs.** Indicator lengths (BB 20, RSI 14, ATR 14, SMA 5/10) are fixed, and each level has only a
  few choices.

Not guarded against, so keep these in mind:

- **Reusing the check period.** The 30% check is honest only the first time you look at it. If you change the
  settings until the check period looks good, it has become part of the search.
- **One stock and one period.** The check is the same symbol in the latest 30% of its history, which is one market
  regime. Before trusting a rule, run it on many other symbols, and also on symbols you didn't pick because they
  looked good.
- **No trading costs or slippage.** Rules that trade often on short intervals look much better than they would be.
- **Buying at the signal candle's close.** This assumes you can trade at the exact close the signal was computed
  from. In real trading you would need a market-on-close order placed just before the close, at a slightly
  different price. "Next open" avoids this.

**Bollinger band on the live chart vs in the backtest**

A candle's band uses that candle's own close. So while a candle is still forming, its band is provisional: it moves
with the price, the same as on any charting site. Once the candle closes, its band is final and never changes.
Earlier candles' bands never change.

On the live chart, a trade moves the forming candle immediately. That candle's band is recalculated only when the
bars are refreshed: shortly after each 1-minute bar closes, or on the slower polling cycle. Until then the band can
lag the price a little.

The backtest never sees this: it only uses completed candles, so every band it compares against is the final one.
A band break that shows up and then disappears again during a forming candle does not count. Only the position at
the close matters.

All of this runs in the browser. The server only supplies the candles, so a backtest costs it nothing.

### Backtest Benchmark

Runs your strategy on several tickers at once, to find the ones it works best on.

- **Tickers:** type a ticker and press Enter to add it to the list (up to 20); the × on a ticker removes it, as does Backspace in the empty box. **Run benchmark**, or Enter on the empty box, tests the list.
- **Two date ranges per ticker,** both ending at its latest completed candle: one you pick (3M, 6M, YTD, 1Y, 3Y or
  5Y) and a long range.
- **Interval:** 1 day by default, or 4 hours or 1 hour. On daily candles the long range is the last 10 years. On
  4-hour and 1-hour candles it is the last 2 years, and the range you pick goes up to 1Y. That's because Alpaca sends
  intraday history in small pieces: 10 years of one ticker would use the free plan's whole 200-requests-a-minute
  limit. Intraday tickers load one at a time, and if Alpaca's limit is reached the page waits 30 seconds and tries
  again.
- **Strategy:** the same entry-condition cards and exit settings as the strategy backtest. The defaults are the
  default strategy, and **Use my Live Charts settings** copies what you set on the chart page.
- **Results:** one table per date range, one row per ticker. Each row shows buys, win rate, average return per trade,
  total profit (sold + held), peak capital, ROI on capital, most shares held, average candles held, edge over random
  entries, buy & hold, and the verdict.
- **Reading the tables:** click a column to sort; the best value in each column is highlighted. Click a ticker to
  open it in Live Charts.
- **Size of each buy:** with a fixed number of shares, profit grows with the share price. Compare tickers by ROI,
  win rate and average return, or set the size of each buy to dollars.
- **Where it runs:** each ticker's history is downloaded once (`/api/strategy/data?limit=...`). The tests run in the browser, in a Web Worker, so
  changing a setting or the range updates the tables at once.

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
| `frontend/src/strategy/` | the strategy backtest: indicators, signals, simulation, exit optimizer, benchmark (Web Workers) |
| `frontend/src/components/` | React UI: chart page, strategy panel, benchmark page, portfolio page |
| `frontend/wip/` | unfinished drafts, not part of the build |
| `ml_models/` | saved models from an earlier version, not used by the current app |

For every module and file, the API, the live-stream design and how to extend the app, see the developer guide
[`dev.md`](dev.md). It doesn't yet cover the strategy backtest.

---

## Disclaimer

For research and education only. Backtests show how fixed rules would have done on past prices, without trading
costs, and are not a forecast or investment advice. Market data is subject to Alpaca's and Yahoo's terms.
