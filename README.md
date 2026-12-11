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
- Intraday intervals (1 min to 1 hour):
  - A dashed divider marks the start of each trading day, in every pane, and the time axis names the day ("Wed 12/9").
  - A dashed "Prev close" line shows the previous trading day's close (the official daily close when loaded).
  - With Extended hours on, pre-market and after-hours candles are lightly shaded.
  - The VIX line is hidden: it is a daily close, so intraday it would only be a flat line with a step each day. Its
    value stays in the legend.
- Fibonacci drawing (toolbar: Off / Retracement / Extension / Both, and the swing size 2 / 3 / 5 ATR). It is a
  drawing only: it needs no backtest and the strategy never uses it. The swings come from a ZigZag on the chart's
  candles (a swing high or low is confirmed once price reverses that many ATR (14) from it):
  - Retracement: the latest up-leg (swing low → highest high since) with its 38.2 / 50 / 61.8 / 78.6% levels.
  - Extension: the latest completed down-leg (swing high → swing low) with its 127.2 / 161.8 / 200% levels below
    that low.
  - Each swing is drawn as a solid line with labelled swing points. Its 0% / 100% ends and levels run to the latest
    candle and are named on the price axis (Fib … purple, Ext … orange). A line or point both swings share is drawn
    once, with both names.

### Strategy backtest (below the chart)

Pick entry conditions, then test them on the chart's symbol and candle interval, up to the last 5,000 completed
candles.
The server keeps each download until the next candle completes (at most 10 minutes). Pressing Back Test again, the
hover on the current candle and the Benchmark reuse it instead of asking Alpaca again. If Alpaca's limit (200 requests
a minute on the free plan) is still reached, the server waits for the limit to reset and retries (up to 3 times).

| Entry condition | Holds when |
|---|---|
| Breaks the lower Bollinger band | the candle's low (or close) is below the lower band, 2 / 2.5 / 3 standard deviations below SMA 20. While the condition is checked, the chart's Bollinger band uses the same band (20, the chosen width); your own Bollinger setting comes back when it is unchecked |
| RSI reaches the level | RSI (14) on the close is at or below 15 / 20 / 25 / 30 / 35 / 40 |
| MACD bearish gap | buy into bearish momentum when the MACD gap is relatively large. Choose the MACD (5, 13, 4 · 7, 21, 5 · 8, 21, 5 · 12, 26, 9) and the percentile (80 / 85 / 90 / 95). The gap is the histogram, standardised as a z-score against the mean and standard deviation of the 252 candles before the current one (never the current one); an entry needs the signal line above the MACD line (histogram below 0) with the z-score at or beyond that percentile of those candles' bearish z-scores, and the histogram and MACD line still falling. One buy per bearish stretch; it ends when the MACD line crosses back above the signal line. While the condition is shown, the MACD pane draws the z-score (bars), the entry threshold (dotted) and the entries (arrows) |
| VIX jumps | VIX is at least 10–30% above the average VIX of the previous 1 / 3 / 5 / 7 candles (default +30% above the 7-candle average; intraday candles use Yahoo's intraday VIX of the same interval) |

Combine them as "all must be met" (optionally within the last N candles) or "any one is enough".

**How close is it now.** Put the mouse over the chart's current candle (anywhere in its column) to see, before it
closes, how close each checked condition is to an entry. No Back Test needed. For each condition it shows how far the
price (or the VIX) must move, the level that triggers it, and its value now; a met condition shows how far it can move
and stay met. Amber = within one average candle's range (ATR), or at least 60% of the VIX rise. It updates with every
live trade. The VIX is Yahoo's latest, which can be about 15 minutes old (its time is shown). Once the candle has
closed it shows the final state.

**Stronger reading (optional).** Stops the strategy from buying on every candle of a long slide. After a buy, the
next buy needs a condition it fires on to read stronger than it did at the last buy by at least one step:

| Condition | One step ("Stronger") |
|---|---|
| Bollinger band | 0.5 ATR further below the band (ATR of that candle) |
| RSI | 5 points lower |
| MACD gap | z-score 0.5 further past its threshold |
| VIX jumps | a rise 10 percentage points larger (e.g. +40% instead of +30%) |

"A bit stronger" is half a step and "Much stronger" two steps. A condition that wasn't met at the last buy needs to be
one step past its own level. **Reset:** once 10 candles in a row pass with none of the checked conditions met, the
next signal buys as usual (and becomes the new reference). For example: bought on day 0, signals on days 1–3 (not
stronger, not bought), nothing from day 4 on → from day 14 any signal buys again. Selling the lots doesn't reset it.
"A bit stronger" by default (Reset sets it back to that). The hover on the current candle takes it into account: it shows the last buy, the
quiet candles so far and the reading each condition needs. With the default settings on 20 large US tickers (about 6
years of daily candles), "Stronger" cut the buys from 1,833 to 826. The win rate went from 67% to 68% and profit on
peak capital from 35% to 48% (better on 16 of 20 tickers), while dollar profit fell, since fewer buys were made.

**Results table (selected range vs last 10 years).** Besides ROI on peak capital, it shows the realized, unrealized
and total return on the **average capital used**: profit ÷ the money tied up in lots, averaged over every candle of
the range (candles with nothing held count as $0). It is higher than ROI on peak capital whenever the money is not
invested all the time.

**Win rate on each card.** After a backtest, every checked condition's card shows its win rate. It counts each
candle in the date range where that condition held, judged as if bought there (at your "Buy at" price; levels in
ATR (14) of that candle, from the buy price):

- **Won** if the price reaches +3.5 ATR within 20 candles, or the lot's own take profit sells it at a profit (your
  stop and max hold apply).
- **Otherwise won** only if it never drops below −2 ATR within 20 candles **and** never below −5 ATR within 60.
- **Otherwise lost**, as of the latest candle.
- **Open** (not counted) while there is too little history after it to tell.

Hover the rate for how many won each way. Below it, **Avg return** is the average return of the same candles, each as
a lot with your take profit, stop and max hold on its own: sold at its sell, or valued at the latest close if still
held (without trading costs). **Avg pullback** is how far those lots fell on average: each lot's deepest drop below
its buy price (by the candles' lows) until it is sold, or until now if still held. A lot sold at a loss counts at
least that loss; one that never went below its buy price counts as 0%. Beside it: the worst pullback and how many lots
were sold at a loss.

**How the signals decide an entry**

The backtest walks through the history one completed candle at a time. At each candle's close it does this:

1. **Compute the indicators** from that candle and the ones before it, never later ones:
   - Bollinger lower band (20, 2 / 2.5 / 3) = SMA 20 of the closes − 2, 2.5 or 3 × their standard deviation
     (your choice). The 20 closes include this candle's own close.
   - RSI (14) and ATR (14), both with Wilder's smoothing.
   - The MACDs (EMA fast − EMA slow of the closes, and the signal line = EMA of that).
   - The VIX's % change, using the VIX value known at this candle's close.
   - The 30 candles before the tested range are only used to warm these up.
2. **Check each chosen condition** on this candle. For example, "breaks the lower band" holds when the candle's
   low (or close, your choice) is below this candle's lower band. A MACD signal counts on the candle whose close
   completes it; every MACD value uses closed candles only.
3. **Combine the conditions:**
   - **Any one is enough:** a signal fires if at least one chosen condition holds on this candle.
   - **All must be met:** a signal fires if every chosen condition held on at least one of the last N candles
     (N = 1 means all of them on this candle) and at least one holds on this candle. The signal fires on the
     candle that completes the set, not again on every candle after it.
4. **Buy** at this candle's close (default) or at the next candle's open. Every signal buys a new lot, unless you
   capped the lots held and the cap is reached; that signal is then skipped. With **"After a buy, the next buy
   needs: stronger"** turned on, a signal after a buy buys only if a condition it fires on reads at least one step
   stronger than at the last buy (see below); otherwise it is skipped as "not stronger than the last buy".
5. **Set the lot's sell levels when it is bought, from the signal candle:**
   - take profit = close + target × ATR
   - stop = close − stop × ATR
   - optional max hold of N candles

   The levels never move after that.

If the rules fire on the latest completed candle and the buy is at the next open, the panel shows it as a pending
buy with its levels.

**Exits and sizing**

- **Exits:** each lot has its own take profit (+1 to +5 ATR in steps of 0.5, +6 to +10 ATR, or Indefinite: none), an optional stop (0.5–6 ATR in steps of 0.5), and a max hold (or none).
- **Defaults (and Reset):** all four conditions on, any one is enough; Bollinger 2.5 SD on the close; RSI ≤ 30; MACD
  7/21/5 P95; VIX +30% vs the 7-candle average; take profit +3.5 ATR, max hold indefinite, stop 6 ATR; $100 each buy,
  no max lots; size by win rate on; sell FIFO: cost, keep profit (the oldest lot; at a gain only its cost);
  buy at the signal close.
- **Size of each buy:** a fixed number of shares, or a fixed dollar amount (fractional shares). You can also cap the
  number of lots held at once.
- **Size by win rate (on by default):** the checked cards are ranked by their win rate (the card win rule above).
  The best card's buys get 1.5 times the amount, then 1 time, 0.5, and the worst card's 0.25 ($150 / $100 / $50 /
  $25 on $100). With fewer cards the ranks spread over the same steps (2 cards: 1.5 / 0.25; 1 card: always 1).
  - The rate comes from the whole loaded history, not just the date range. Each buy counts only the K lines whose
    outcome was already settled at that buy, so the backtest never sizes a buy with results from after it.
  - A card with fewer than 5 settled K lines ranks last. Ties share the better rank.
  - A buy fired by several cards takes the best of their shares. With "all checked conditions must be met" every
    buy is fired by all cards, so it is always 100%.
  - In Shares mode the size is rounded to whole shares (at least 1).
  - Hover a buy to see what it spent ("Bought $100.00 · 0.145 shares at 689.81") and why ("1× $100 · BB ranks
    2nd of 4 by win rate (85% of 66 settled K lines)").
  - The Optimization still compares exits with equal-size buys.
- **When a sell level is hit, sell:** that lot only, the oldest lot first (FIFO), everything held, **Lot: cost, keep profit** (that lot only): like
  "that lot", but a take profit sells only the shares worth what the lot cost (cost / take profit price, fractional
  shares) and keeps the rest held to the end with no sell level. The kept shares tie up no money (their cost came
  back), so they do not count toward peak capital; their profit is counted at the lot's buy price (sold part =
  realized, kept part = held). A stop or max hold still sells the whole lot. Or **Lot: profit, keep cost** (that lot only): the mirror - a
  take profit sells only the shares worth the lot's gain (gain / take profit price), so the whole gain is realized, and
  keeps shares worth what the lot cost, held to the end with no sell level. Those kept shares are counted at the take
  profit price and keep the lot's cost tied up (peak capital). Or **FIFO: cost, keep profit**: first in, first out, and
  when the oldest lot is sold at a gain (by any lot's take profit, stop or max hold) only the shares worth what it cost
  are sold; the rest is kept, held to the end with no sell level and tying up no money. At a loss the whole lot is sold.

**Results**

- Win rate, average return, edge over entering on random candles, and profit. A buy counts as won if it is sold at a
  profit and lost if it is sold at a loss, whenever it was sold. A lot still held is judged once, at the close of
  its 40th candle of the selected interval: won if that close is above its buy price (no unrealized loss then), lost if
  not, whatever it does afterward. Before its 40th candle it isn't counted.
- Capital used and return on that capital, most shares held at once, and a comparison with buy & hold.
- Results year by year, a full trade log with the position and average cost after every trade, and the lots still
  held.
- Buys and sells are marked on the chart.

**How the simulation stays honest**

- **No look-ahead:** a signal uses only data known at its candle's close. The candle still forming is never used.
- **Fills:** a take profit or stop fills at its level during a candle. If the price gaps through the level at the
  open, it fills at the open. If both levels are hit in one candle, the stop counts.
- **No trading costs:** returns are price changes only.

**Optimization**

The **Optimization** button searches the entry conditions and the exits together. It looks for the highest ROI on
capital used: total profit (sold + still held) ÷ the most money tied up at once. Ties go to the higher total profit.

- **What it searches:**
  - which conditions are on (any of the 15 sets) and how they combine (any one, or all within 1 / 3 / 5 / 10 candles);
  - each condition's levels: Bollinger width and price, RSI level, MACD set and percentile, VIX rise and candles;
  - the exits: take profit (+1 to +5 ATR in steps of 0.5, +6 to +10 ATR) × stop (none, 0.5–6 ATR)
    × max hold (5 / 10 / 20 / 40 candles or indefinite), 910 exits - in **Regular** mode.
  - **Long-term** mode (the Regular / Long-term switch next to the Optimization button): no take profit and max hold
    indefinite, × stop (none, 0.5–6 ATR) - 13 exits; with no stop a lot is never sold, held to the end. It carries the
    best 10 entries (not 3) through the stages, since it has so few exits. The switch is saved with the settings; a
    result from the other mode shows as out of date.
- **What it keeps as you set it:** buy at, the size of each buy, the max lots held and the
  selling order.
- **How it searches:** trying every combination would take millions of simulations, so it works in stages:
  1. condition sets × how they combine, at your current levels and exit;
  2. for the best 3 of those, each condition's levels in turn, twice over;
  3. for the best 3 entries, all 496 exits. (If your current exit has no take profit, stages 1 and 2 use +3 ATR.)

  That is about 1,500 simulations, a few seconds in the browser.
- **Ranking:** by ROI on capital used in the search part. A candidate with fewer than 10 buys in the search part is
  ranked last.
- **Honesty check:** the history is split in time. The check period is the last 2 years up to the end of the
  chart's selected range (usually today). The search period is the 5 years before that, taken from the loaded history
  whatever range the chart shows. The search never sees the check period; the table shows what each combination did
  there and where the pick ranks. A history too short for this (e.g. intraday) is split 70% search / 30% check
  instead. Each part starts with nothing held. Lots still held at the end of a part are valued at its last close.
- **Loaded automatically:** when the search ends, the best combination's conditions, levels and exits are loaded
  into the backtest, so its results, the Results card and the buys / sells on the chart update straight away.
  **Undo** puts your previous settings back; **Apply** on any other row loads that one instead.

**Optimization · Win rate goal**

Choose **Win rate** on the Regular / Long-term / Win rate switch to give the optimization a different goal: the best
level of each entry card by that card's win rate (the rule above, with your exits).

- **Each card on its own:** every level of the card is judged on the search period:
  - Bollinger: 3 widths × low / close;
  - RSI: 6 levels;
  - MACD: 4 sets × 4 percentiles;
  - VIX: 4 rises × 4 lengths.
- **The best level wins:** ties go to more candles judged. Levels with fewer than 10 candles judged don't count.
- **The 70% bar:** the card is turned on with its best level only if that wins **70% or more** in the search period.
  Otherwise it is turned off.
- **What it keeps as you set it:** exits, how the conditions combine, and everything else.
- **Same periods as above:** the search and check periods are the same. The table shows each card's best level with
  its win rate and average return in both periods. A card that is on but falls below 70% in the check period is
  marked. "Show every level tried" lists all the levels.
- **Loaded automatically:** the cards found are loaded into the backtest (Undo puts yours back). If no card reaches
  70%, nothing changes.

**Overfitting: what is guarded against and what isn't**

The manual backtest fits nothing: you choose the rules and the code only applies them. A backtest can still be
overfit by the person using it, though, for example by changing the settings until the result looks good.

Guarded against:

- **Too few trades.** A result needs at least 10 separate episodes before it is called reliable. Overlapping trades
  count as one episode.
- **Luck.** The 95% interval of the average return is bootstrapped by episode, and it must stay above zero.
- **A rule that only works because the stock went up.** The rule must beat buying on random candles with the same
  exits, over the whole range and in each half of it.
- **Picking the best of many combinations.** The optimization searches the 5 years before the last 2 years only, and
  shows those 2 years, which it never saw.
- **Too many knobs.** Indicator lengths (BB 20, RSI 14, ATR 14) are fixed, and each level has only a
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
- **Date ranges,** each ending at the ticker's latest completed candle: always year to date, 3, 5 and 10 years on
  daily candles (year to date, 1 and 2 years on 4-hour / 1-hour), plus the range you pick under "Also show" (3M, 6M,
  YTD, 1Y, 3Y or 5Y) when it isn't one of those.
- **Interval:** 1 day by default, or 4 hours or 1 hour. On 4-hour and 1-hour candles the longest range is the last
  2 years, and the range you pick goes up to 1Y. That's because Alpaca sends
  intraday history in small pieces: 10 years of one ticker would use the free plan's whole 200-requests-a-minute
  limit. Intraday tickers load one at a time, and if Alpaca's limit is reached the page waits 30 seconds and tries
  again.
- **Strategy:** the strategy backtest's own entry conditions and exits, shared between the two pages. A change on
  either page, or an Optimization loading its pick, applies to both; the benchmark re-runs when its page is shown.
- **Same budget:** set under "Each buy · max budget": a buy in Dollars ($100 by default), Shares (10 by default) or % of budget (10% by default),
  and a $10,000 max budget; all saved. Your strategy buys that at each signal; with "Size by win rate" on (shared with
  Live Charts) each buy is 1.5 / 1 / 0.5 / 0.25 times it by its entry card's win-rate rank ($150 / $100 / $50 / $25,
  or 15 / 10 / 5 / 3 shares: whole shares, at least 1), each ticker ranking its cards on its own history. Your strategy's max budget moves with its trading: it starts at the
  amount you enter and grows by the profit it realizes (losses take it down). At each buy, a buy that would take the
  money tied up in lots held (at cost, as "Peak capital" counts it) past the budget at that moment is skipped. The
  budget table shows where it ended ("budget $10,000 → $10,710"). **% of budget** sizes each buy as a share of that moving budget
  at the moment of the buy (times the card's share with "Size by win rate"). For example, at 10% of $10,000 a buy is
  $1,000; with "Everything" selling, once a sale takes the budget to $11,000 each buy is $1,100 (or less after a loss). The lump sum and weekly DCA keep the starting budget:
  the lump sum buys it at the range's first close, weekly DCA buys it ÷ the range's weeks at each week's first close. Cash
  not invested earns nothing. After the ticker
  tables, one budget table per date range shows, for each ticker, one row per approach: profit (and % of the budget),
  split into realized (sold) and unrealized (still held, at the last close; the lump sum and DCA never sell), the
  average holding (average dollars invested, and as a share of the budget), max drawdown (the largest fall of the
  budget's value), the holding at the range's end (what it cost and what it is worth), its average cost (vs the last
  close), and which approach made the most.
  The Benchmark's buy amount and budget are its own (no "Max lots held" control there); the Live Charts backtest keeps
  its own "Each buy" setting.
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
| `frontend/src/strategy/` | the strategy backtest: indicators, signals, simulation, optimization, benchmark (Web Workers) |
| `frontend/src/components/` | React UI: chart page, strategy panel, benchmark page, portfolio page |
| `frontend/wip/` | unfinished drafts, not part of the build |
| `ml_models/` | saved models from an earlier version, not used by the current app |

For every module and file, the API, the live-stream design and how to extend the app, see the developer guide
[`dev.md`](dev.md). It doesn't yet cover the strategy backtest.

---

## Disclaimer

For research and education only. Backtests show how fixed rules would have done on past prices, without trading
costs, and are not a forecast or investment advice. Market data is subject to Alpaca's and Yahoo's terms.
