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
- Overlays: four SMAs (the fourth 200 by default), two EMAs, Bollinger Bands (20, 2.5) and VWAP. Panes below the chart: VIX, RSI (14), MACD and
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
- Volume profile (toolbar checkbox, on by default): support levels from a visible-range volume profile, drawn along
  the right edge of the price pane. It covers the candles on screen from the left edge to the current candle (at
  least 20), so scrolling or zooming changes it. The price span is cut into 60 rows and each candle's volume is
  spread evenly over its low-high range: a long bar = many shares traded at that price.
  - The current candle is the latest one. Click a past candle to see the profile as it stood then (no candle after it
    is used): a dashed line marks it ("Volume profile as of …") and the levels run on to the latest candle, so you can
    see whether they held. Click it again, click the latest candle or press Esc to go back to the latest.
  - V1 / V2 / V3 (purples) are the three biggest high-volume nodes (a row heavier than the 3 rows each way) among the
    rows below the current candle's close, nearest first, dashed and named on the price axis; their rows on the
    profile take the level's colour. "%" = the share of the profile's volume traded at the node (its row and the two
    beside it), POC = it holds the most traded price. Price near the profile's low leaves fewer levels. A drawing
    only: the strategy does not use it.
- Draw your own Fibonacci (toolbar: Draw Fib · Retracement / Extension): click two points on the chart. A preview
  follows the mouse after the first click; a point goes to the candle's high or low when you click within 8 px of it.
  - Retracement: the first point is 100%, the second 0%, with 23.6 / 38.2 / 50 / 61.8 / 78.6% between (draw low →
    high for a pullback in an up-move).
  - Extension: the first point is 0%, the second 100%, with 127.2 / 161.8 / 200% beyond the second (draw high → low
    for targets below a down-move).
  - The lines run from the earlier point to the latest candle, named on the price axis (Fib … purple, Ext … orange).
    Drawings are saved per symbol (this browser) and stay on every interval and range. Undo removes the last one,
    Clear all of the symbol's; Esc cancels a drawing under way. They are drawings only; the strategy does not use them (it has no Fibonacci condition).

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
| Early bullish MA transition | a weighted score (0 - 100) of an EMA set - fast / medium / slow: 5 / 8 / 13 aggressive, 5 / 10 / 20 balanced, 8 / 13 / 21 conservative (default) - at or above the minimum (50 / 60 / 70 / 80 / 90, default 80): MA compression ((max - min EMA) / ATR 14) in the lowest 20% of the 252 candles before, on this candle or one of the 4 before it, 20; the fast EMA's slope ((EMA - EMA 3 candles ago) / (3 ATR)) turned from negative to positive within 3 candles, 15; the medium EMA's slope accelerating, 15; the negative medium - slow gap (/ ATR) narrowing, 10; the slow EMA flat or rising (slope ≥ -0.03), 10; MACD (5, 13, 4) histogram up 2 candles in a row, 15; RSI (14) 40 - 60 and rising, 5; volume above 1.1 × its SMA 20, 5; the close crossing above the medium EMA, 5. The weights can be changed (0 - 50 each). It also needs the recent compression and the fast EMA rising, and optionally the close above SMA 50 / SMA 200 / both (default off); full alignment, every slope up, a MACD cross or ADX are not needed. One buy per setup: after a buy, none until the recent compression has ended. While it is checked the chart draws the three EMAs as its EMA lines; the SMAs stay as the Indicators menu has them. On by default |

Early bullish MA transition test (2026-12-12, 61 tickers, about 15 years of daily candles, first half / second half;
the strategy data now carries volume for it). Average 20-candle return after a buy, in ATR, against 0.69 / 0.52 for a
random candle: the defaults 0.74 / 0.52 (2,775 / 2,950 buys; 29% / 31% fell 3 ATR or more within 20 candles, random
29% / 30%), 5 / 8 / 13 0.72 / 0.56, 8 / 13 / 21 0.73 / 0.60, score ≥ 90 0.82 / 0.64 (1,307 / 1,475), above SMA 200
0.77 / 0.53 - about random. Recent compression alone 0.78 / 0.53; with each feature 0.71 - 0.78 / 0.51 - 0.67 (the
narrowing gap best, 0.76 / 0.67). Back Test (ROI on peak capital): alone 55.6 / 86.9% (5 / 8 / 13 67.4 / 92.1%, 8 / 13
/ 21 55.2 / 81.6%, above SMA 200 45.8 / 59.8%); with the 4 other cards 82.9 / 109.5% (the 4 cards 81.0 / 91.1%). The user then made 8 / 13 / 21 with a score ≥ 80 the
default: alone 1,947 / 2,149 buys, 50.5 / 79.2%; with the 4 cards 80.9 / 103.7%. It
replaced (2026-12-12) "MA bullish alignment" (the cross into bullish alignment of 2 - 3 picked SMAs / EMAs, every line
rising, RSI of the cross candle at or below a level; last defaults SMA 5 / 10, RSI ≤ 55: alone 63.2 / 70.5%, with the 4
cards 77.5 / 101.3%; a plain EMA 5 / 20 cross was about random, 0.71 / 0.60), which replaced "MA merge breakout" (its
QQQ-picked defaults alone 60.7 / 70.6%, with the 4 cards 88.1 / 103.7%), "SMA merge" and "MACD merging".

Entry cards tried and removed (2026-12): Off the high (how far the close was below the 30-candle high, against a
percentile of the ticker's own history), Volume near the bottom (at most 5-25% of the last 250 candles' volume traded
below the close: about as good as Off the high next to the other cards, much weaker alone, and on the user's charts it
rarely or never fired), a down streak (better than random only over the next 5 candles, lowered ROI) and a selling
climax (worse than random).

Any one checked card is enough for an entry. The "all checked conditions must be met" switch was removed
(2026-12-13); to need cards together, use the Best combo goal's combination rules (below).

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
| Early bullish MA transition | a score 5 points higher |

"A bit stronger" is half a step and "Much stronger" two steps. A condition that wasn't met at the last buy needs to be
one step past its own level. **Reset:** once 7 candles in a row pass with none of the checked conditions met, the
next signal buys as usual (and becomes the new reference). For example: bought on day 0, signals on days 1–3 (not
stronger, not bought), nothing from day 4 on → from day 11 any signal buys again. Selling the lots doesn't reset it.
"A bit stronger" by default (Reset sets it back to that).

**Below the 200 SMA: Much stronger (2026-12-14, on by default).** The step is dynamic: a signal on a candle that closed
below its SMA 200 (200 candles of the chart's interval) needs "Much stronger", whatever is picked; at or above it the
picked choice applies (with "Any signal" picked, only signals below the SMA 200 are held back). It is decided candle by
candle, with that candle's own close and SMA. The line under the buttons says which applies now. The Back Test, the buy
marks, the Benchmark, the live hover (which moves with the price across the SMA 200) and the Optimization's backtests all
follow it: Max profit and Long-term search with it on, and the Back Test columns of Avg return use it. Win rate, Avg
return and Best combo rank by the cards' own numbers - every candle where the card held, bought or not - which no
next-buy rule changes. With fewer than 200 candles loaded before a signal there is no SMA 200 yet and the picked choice
applies. Test (61 tickers, default settings, rule off → on): buys 8,665 → 7,586 over 2016 - 2026; ROI on peak capital
averaged 321% → 307% (median 123% → 146%) and was better on 19 of 61; most capital used $855 → $671 and profit $2,690 →
$2,231 a ticker. 2016 - 2021: 140% → 123% (better on 15); 2022 - 2026: 51% → 52% (better on 30). So it ties up less money
and earns less; it does not raise ROI on most tickers.

**Below the 60 SMA: Stronger (2026-12-15, on by default).** A second, milder tier that works the same way: a signal on a
candle that closed below its SMA 60 needs at least "Stronger" ("Much stronger" picked stays). Below the SMA 200 the rule
above comes first. Test (the same 61 tickers, 2016 - 2026, the 200 rule alone → with the 60 rule): buys 7,586 → 7,315, ROI
307% → 305% (median 146% → 134%), better on 24 of 61; most capital used $671 → $638 and profit $2,231 → $2,028 a ticker.

The hover on the current candle takes it into account: it shows the last buy, the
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
held (without trading costs). **Pullback** is how far those lots fell: each lot's deepest drop below its buy price
(by the candles' lows) until it is sold, or until now if still held. A lot sold at a loss counts at least that loss;
one that never went below its buy price counts as 0%. It shows three numbers: **P25** (a quarter of the lots fell
deeper than this), **avg** (the average) and **P75** (a quarter fell less than this). Below them: the worst pullback and
how many lots were sold at a loss. A few very deep drops can put the average below P25.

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
   - **Combination rules** (loaded by the Best combo goal): a signal fires if any one rule fires - a one-card rule
     when its card holds on this candle; a rule of 2-4 cards when one of them holds on this candle and every one held
     on it or one of the N - 1 candles before (N = 1: all on this candle).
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

- **Exits:** each lot has its own take profit (+1 to +5 ATR in steps of 0.5, +6 to +10 ATR, or Indefinite: none), an optional stop (0.5–6 ATR in steps of 0.5, 7 to 10 ATR), and a max hold (5, 10, 20, 40, 60, 90, 120 or 180 candles, or Indefinite: none).
- **Defaults (and Reset):** all five conditions on, any one is enough; Bollinger 2.5 SD on the close; RSI ≤ 30; MACD
  7/21/5 P90; VIX +30% vs the 7-candle average; early bullish MA transition EMA 8/13/21, score ≥ 80, no trend filter; take profit +3.5 ATR, max hold indefinite (2026-12-15; was 120 candles), stop 10 ATR; $100 each buy,
  no max lots; size by win rate on; sell FIFO: cost, keep profit (the oldest lot; at a gain only its cost);
  buy at the signal close; goal Max profit. The settings are never saved: refreshing or reopening the page goes back to
  these defaults. Moving between the app's own pages keeps them.
- **Size of each buy:** a fixed number of shares, or a fixed dollar amount (fractional shares). You can also cap the
  number of lots held at once.
- **Size by win rate (on by default):** the checked cards are ranked by their win rate (the card win rule above).
  The best card's buys get 1.5 times the amount, then 1 time, 0.5, and the worst card's 0.25 ($150 / $100 / $50 /
  $25 on $100). With fewer cards the ranks spread over the same steps (2 cards: 1.5 / 0.25; 1 card: always 1).
  - The rate comes from the whole loaded history, not just the date range. Each buy counts only the K lines whose
    outcome was already settled at that buy, so the backtest never sizes a buy with results from after it.
  - A card with fewer than 5 settled K lines ranks last. Ties share the better rank.
  - A buy fired by several cards takes the best of their shares (a multi-card combination rule fires with all its
    cards).
  - In Shares mode the size is rounded to whole shares (at least 1).
  - Hover a buy to see what it spent ("Bought $100.00 · 0.145 shares at 689.81") and why ("1× $100 · BB ranks
    2nd of 4 by win rate (85% of 66 settled K lines)").
  - The Optimization still compares exits with equal-size buys.
- **Hover a sell** on the chart for a short summary, two lines a sale: what triggered it (take profit, cut loss or max
  hold) with its return and profit, then the lot sold: "that lot", "FIFO" with the lot whose level was hit, or
  "everything". With FIFO a take profit can sell an older lot at a loss. Shares sold and kept are in the trades table.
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

**Guest and admin view (2026-12-15)**

A visitor is a **guest**: the Strategy backtest card shows only **Back Test** and the results. Back Test starts from the
default settings, tunes them with Dynamic for the symbol on the chart, then shows the result; with
too little history to tune, it shows the default settings' result and says so. Changing the symbol or interval clears it.
The **admin** clicks "Admin" at the bottom of the card and types the password to see and edit the entry conditions,
exits, goals and Optimization; "Admin · Lock" goes back. The unlock is never stored: refreshing, closing or leaving the
page is a guest again (moving between the app's own pages keeps it). The Backtest Benchmark
uses the same lock, as it shares the settings (a guest's benchmark runs the defaults). The admin's changes last until
the page is refreshed or closed and do not change what guests get. The lock only hides the settings on the page: the app runs in
the browser, password included (`frontend/src/hooks/useAdmin.ts`), so it is not real protection.

**Optimization**

The **Optimization** button uses the selected goal. **Max profit** ranks entries and max holds by ROI on peak
capital, breaking ties by total profit. **Dynamic** ranks phase-specific entries by total dollar profit and keeps
all exits fixed. Every goal keeps the selected take profit and stop.

**Dynamic is the default** on page load, refresh and every ticker change. Changing tickers clears the previous
symbol's trained phases and results. Changing the date range or timeframe keeps your selected goal.

**Switching to Dynamic** keeps your checked cards, combination rules, entry levels, max hold, sizing and other
order settings. Switching to any other goal restores the default cards, combination, levels and max hold before
searching. With history loaded the search starts automatically. Otherwise press **Optimization** to load it.
**Training years:** under the goal buttons, a line shows the years the selected goal trains on, from the loaded
history, before it runs - e.g. Max profit, Dynamic, Win rate and Avg return on SPY "2017 +19% near avg · 2019 +29% best · 2020 +16% near
avg · 2022 −19% worst · 2024 +23% near avg", Long-term "2019 – 2025", Best combo "2016 – 2025".

**Max profit, Dynamic, Win rate (since 2026-12-15) and Avg return judge on 5 picked years (2026-12-14), with this year and last year left out.** Every full
calendar year before last year gets its **annual yield** (the ticker's buy and hold: the year's last close ÷ the year
before's last close − 1). Picked: the **worst** year, the **best** year and the **3 years nearest the average**. Dynamic requires all five. The other goals in this group
can use three or four years when history is short. (So these goals do not run on 1-hour and
shorter charts, whose loaded history starts too late; daily, weekly and 4-hour charts are fine.) Nothing after the last year allowed is seen: a
lot still held then is valued at that year's last close.

Long-term judges on the **7 full calendar years before the current year** (Best combo: all the history before
it - see below): with the chart ending in 2026 that is 2019-01-01 → 2025-12-31, all the history before that year if
shorter. Every goal uses the loaded history, whatever range the chart shows.

**Max profit and Long-term**

- **What it searches:**
  - each checked condition's levels: Bollinger width and price, RSI level, MACD set and percentile, VIX rise and candles, early MA transition EMA set, minimum score and trend filter (its weights kept as set);
  - **Max profit** mode: the max hold (5 / 10 / 20 / 40 / 60 / 90 / 120 / 180 candles or indefinite - the same choices as the Max hold control), with your take profit and stop.
  - **Long-term** mode (the Max profit / Long-term switch next to the Optimization button): max hold indefinite - a
    lot is sold only by your take profit or stop, or held to the end. It carries the best 10 entries (not 3) through
    the stages. A result from the other mode shows as out of date.
- **What it keeps as you set it:** the take profit and the stop, which cards are checked, how they combine, buy at, the
  size of each buy, the max lots held and the selling order.
- **How it searches:** it works in stages:
  1. each checked card's levels in turn (the others held), keeping the best 3 settings at each step, twice over, at
     your current exit;
  2. for the best 3 entries, every max hold (Long-term: indefinite only).

  With all 5 cards checked that is about 600 simulations in Max profit mode, a few seconds in the browser.
- **Ranking:** by ROI on capital used over those years. A candidate with fewer than 10 buys there is ranked last.
  Max profit runs each of the 5 years on its own, starting with nothing held: the profits are added up and divided by the
  most money tied up at once in any of them. Long-term runs its 7 years in one go. Lots still held at the end are valued
  at the last close.
- **The pick always looks at least as good as your settings on the years it was chosen on** - no promise for the years
  ahead. The Back Test on the chart's range can include years the search left out, so it can show the pick doing worse
  than yours. Until 2026-12-13 it searched the 5 years before the last 2 and checked on those 2: on 61 tickers the
  pick then beat the default in the unseen 2 years on only 25 (ROI 18.9% vs 23.4% on average).
- **Loaded automatically:** when the search ends, the best combination's levels and exits are loaded into the
  backtest, so its results, the Results card and the buys / sells on the chart update straight away. **Undo** puts
  your previous settings back; **Apply** on any other row loads that one instead.

**Optimization · Dynamic goal (2026-12-15)**

Dynamic tunes the checked entry cards for three phases. The backtest selects the levels at the signal close,
including when the order fills at the next open. The middle phase works with either ordering of the averages.

| Phase | Signal close |
|---|---|
| Above SMA 60 | At or above both the 60 and 200 SMAs |
| Between SMA 60 & 200 | At or above the lower average and below the higher one |
| Below SMA 200 | Below both averages |

The search uses exactly five years from before the last two years of the chart. It selects the worst annual
return, the best, and the three closest to the mean. Each year starts with an empty portfolio. The score adds
realized profit and the year-end unrealized profit on open lots and retained shares across the five years.
All phases share the same portfolio within a year, including FIFO sales, buy limits and sizing by card.

The search tries each checked card twice per phase and keeps the three highest-profit combinations after each
step. It can miss the global optimum. The result panel shows profit before and after training. Check the excluded
years separately to evaluate performance on data outside the search.

The phase selector edits entry levels. Take profit, stop, max hold, sell order and sizing apply to every phase.
**Undo** restores the prior entry levels. **One setting everywhere** returns to the shared levels. The chart's
indicator lines use the latest phase while historical signals use each candle's own phase.

**Optimization · Win rate goal**

Choose **Win rate** on the Max profit / Long-term / Win rate / Avg return switch to give the optimization a different goal: the best
level of each entry card by that card's win rate (the rule above, with your exits).

- **Each card on its own:** every level of the card is judged on the 5 picked years (above):
  - Bollinger: 3 widths × low / close;
  - RSI: 6 levels;
  - MACD: 4 sets × 4 percentiles;
  - VIX: 4 rises × 4 lengths;
  - Early bullish MA transition: 3 EMA sets × 5 minimum scores × 4 trend filters (the weights kept).
- **The best level wins:** ties go to more candles judged. Levels with fewer than 10 candles judged don't count.
- **The 70% bar:** a mark only. A best level that wins **70% or more** is shown as reaching it;
  one below is marked "Below 70%". No card is turned on or off.
- **What it keeps as you set it:** which cards are checked, exits, how the conditions combine, and everything else.
- **The table:** each card's best level with its win rate and average return in the picked years. "Show every level
  tried" lists all the levels.
- **Loaded automatically:** each card's best level is loaded into the backtest (Undo puts yours back). A card with no
  level judged on 10 candles or more keeps its level; if none has one, nothing changes.

**Optimization · Avg return goal**

Choose **Avg return** to find the best level of each entry card by that card's own **Avg return** in
**5 picked years** (this year and last year left out) - the number the card shows on those years: every candle
where it held, as a lot with your exits, sold or still held.

- **The 5 years:** the same as Max profit's (above): the worst, the best and the 3 nearest the average annual yield. The
  panel shows them, e.g. "2022 −65.0% worst year".

- **Each card on its own:** every level of the card (the same levels as the Win rate goal, 104 in all) goes through
  the Back Test with only that card checked, with your exits and everything else, on those 5 years.
- **The best level wins:** the highest Avg return; ties go to the higher win rate, then more candles. A level that held
  on fewer than 5 candles ranks last (marked "too few"); a card with no level reaching 5 keeps its level.
- **Cards turned off (2026-12-13):** a checked card is turned off when its best Avg return is not above a **random
  entry** - a lot bought at every candle of the same 5 years with your exits, shown in the panel - or when no level
  reaches 5 candles. No card is turned on; the exits stay as set. Unchecked cards get their best level too, for when
  they are checked. Undo turns them back on.
- **The table:** each card's best level and yours with the card's Avg return, win rate and pullback, and beside them
  the Back Test with only that card checked, each picked year run on its own (its buys added up - fewer when the
  Stronger reading or max lots skip some - and the average of the years' ROI). "Show every level tried" lists them all.
- **Nothing held back:** the best level is the best in those 5 years, not a forecast. With the chart on a shorter range
  the card's numbers can differ from the table's.
- **Loaded automatically:** the levels found are loaded into the backtest; Undo puts yours back.

Test of the earlier 4-year pick (2026-12-13, last year still included; 61 tickers, 305 cards, default settings): in 2026, which neither pick saw, the
cards' Avg return at the levels picked on the 4 years was +2.6% (2,140 candles) vs +2.8% at the levels picked on the 7
full years and +2.8% at the default levels; the 4-year level was better than the 7-year one on 120 of 248 cards, about
a coin flip. It changes which years decide, not how well the levels hold up. TSLA picks 2020 (+743%, best), 2022
(−65%, worst), 2023 and 2024 (+102%, +63%, nearest its +109% average - pulled up by 2020).

Test of the 5 picked years (2026-12-14, 61 tickers, 2025 and 2026 both unseen): average Back Test ROI in 2025 / 2026 was
+12.8% / +7.6% with Max profit's pick, +16.1% / +6.6% with Avg return's and +16.5% / +9.2% at the defaults. Neither goal
beat the defaults on most tickers in either year (Avg return 2025: 31 of 61).

Turning cards off (2026-12-13, 65 tickers incl. TSLA, QQQ, SPY, IWM): 31 of 325 cards were turned off (MACD 11, BB
8, the others 4 each), never all five. SPY: BB (+2.31%) and MACD (+1.60%) vs a random entry +3.08%. In 2026, which the
pick did not see, the entry with those cards off averaged +2.04% a candle (1,599) vs +2.31% (2,004) with all five on at
the same levels - better on 35 of 65 tickers: mixed, no clear gain.

It first ranked by ROI on capital (2026-12-12), which favoured levels that buy more often: on SOXX over 3 years it
picked RSI ≤ 35 (Avg return +6.23%, 27 candles) over ≤ 30 (+14.95%, 6 candles). Ranked by Avg return it picks ≤ 30.

**Optimization · Best combo goal**

Choose **Best combo** to find every combination of entry cards with a **win rate of 85% or more**: one card alone, or
2 to 4 cards met together (on the same candle, or within 3 / 5 / 10 candles) - 5 single cards and 25 sets of 2-4 cards
× 4 windows, 105 combinations.

- **Win rate: the same as on the cards.** Every candle where the combination fires is judged as if bought there with
  your exits: won if the price reached +3.5 ATR within 20 candles, your take profit sold it at a profit, or it never fell
  2 ATR within 20 candles nor 5 ATR within 60; otherwise lost. A one-card row matches that card's win rate over the same
  period. (It first used the Back Test's buys - after the Stronger reading, Max lots and FIFO sells - which did not match
  the cards: on TSLA every card showed 80%+ but almost nothing qualified. Changed 2026-12-13.)
- **Period:** the whole loaded history before the current year (with the chart ending in 2026: from 2016 to
  2025-12-31), the chart cut there so 2026 decides nothing, whatever range the chart shows.
- **Ranking:** the highest win rate; ties go to more candles judged. A combination needs **20 candles judged** to rank
  - fewer are listed as "too few" at the bottom (a 100% from 6 candles says little).
- **Qualified:** every combination at 85% or more with 20 candles judged (marked ✓) - single cards and combinations
  alike. There can be none, one or many.
- **Card numbers:** each card has a number (1 BB, 2 RSI, 3 MACD, 4 VIX, 5 Early MA) and results are written with
  them: "2" is RSI alone, "1+2 (within 10 K)" is BB and RSI met within 10 candles. The panel lists every qualified
  combination, then the rules applied (by card number).
- **Loaded automatically: all qualified together** as **combination rules** - a buy when **any one** of them fires.
  Left out, as they add no candle: the same cards at a shorter window (the longest is kept), and a combination the
  other rules cover (e.g. BB + RSI when BB alone and RSI alone are both rules). The panel judges the rules together the
  same way. Unlike the other goals it turns cards on and off - choosing them is its purpose; levels and exits stay as
  set. A row's own Apply loads that one combination alone. Nothing qualifies: **every card is unchecked** (no buys) -
  the cards of an earlier search or another ticker are not left checked, as they would look like this result; Undo puts
  yours back.
- **Combination rules elsewhere:** the Back Test, the buy marks, the buy tooltips and the hover over the current candle
  all use the rules (the hover gives the same buy / no buy as the backtest). The settings card lists them above the
  cards; **Back to checked cards**, checking or unchecking a card, or Turn all on drops them. The other goals keep them
  (they tune levels only).
- **Same settings, same result:** which cards are checked before the search does not change it (checked on 4
  tickers from 30 starting selections, and in the browser). Every card's level (checked or not) and the exits do; the
  panel lists the levels it judged with and warns if one changed since. Other goals change levels (Max profit only the
  checked cards'), and Reset puts every level back to its default.
- The Back Test's own win rate of the rules can differ: it buys once per signal, and its Stronger reading and Max
  lots skip some.

Runs (2026-12-13, default settings, 2016-2025, well under a second each):

- TSLA: RSI alone 100% (90 of 90), BB alone 93.1%, VIX alone 86.9%, MACD alone 85.2% qualify (and BB + RSI within 10,
  covered by BB and RSI); together 93.1% (175 of 188) vs 91.0% for all five. QQQ: BB, Early MA, RSI alone and BB + VIX,
  RSI + VIX within 10 - together 91.4%. SPY: VIX and Early MA alone. IWM: Early MA alone.
- 61 tickers: 59 had a qualifier (17.3 qualified, 5.4 rules each). Before 2026 the rules together won 91.1% vs 87.7%
  for all five cards. In 2026, which no pick saw: 76.3% (800 judged) vs 75.9% (1,054 judged) for all five, at least as
  good on 48 of 58 tickers. So the gap before 2026 mostly did not carry into 2026.

**Overfitting: what is guarded against and what isn't**

The manual backtest fits nothing: you choose the rules and the code only applies them. A backtest can still be
overfit by the person using it, though, for example by changing the settings until the result looks good.

Guarded against:

- **Too few trades.** A result needs at least 10 separate episodes before it is called reliable. Overlapping trades
  count as one episode.
- **Luck.** The 95% interval of the average return is bootstrapped by episode, and it must stay above zero.
- **A rule that only works because the stock went up.** The rule must beat buying on random candles with the same
  exits, over the whole range and in each half of it.
- **Too many knobs.** Indicator lengths (BB 20, RSI 14, ATR 14) are fixed, and each level has only a
  few choices.

Not guarded against, so keep these in mind:

- **Picking the best of many combinations.** Every optimization goal picks on its training years, so its pick always
  looks good on those years; only the current year (Max profit and Avg return: and last year) is left out. Judge it on other years (move the chart's end date) before trusting it.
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

Runs your strategy on several tickers at once, to find the ones it fits best. Tickers are compared by a % yield, not
by dollars.

- **Tickers:** type a ticker and press Enter to add it to the list (up to 20); the × on a ticker removes it, as does Backspace in the empty box. **Run benchmark**, or Enter on the empty box, tests the list.
- **Date ranges,** each ending at the ticker's latest completed candle: 3M, 6M, 1Y, 3Y, 5Y and 10Y on daily candles;
  3M, 6M, 1Y and 2Y on 4-hour / 1-hour candles. Alpaca sends intraday history in small pieces, and 10 years of one
  ticker would use the free plan's whole 200-requests-a-minute limit. Intraday tickers load one at a time, and if
  Alpaca's limit is reached the page waits 30 seconds and tries again.
- **Interval:** 1 day by default, or 4 hours or 1 hour.
- **Strategy:** the strategy backtest's own entry conditions and exits, shared between the two pages. A change on
  either page, or an Optimization loading its pick, applies to both; the benchmark re-runs when its page is shown.
- **Money:** "Each buy · max budget": dollars a buy ($100 by default) and a max budget ($1,000 by default), both
  saved. With "Size by win rate" on (shared with Live Charts), each buy is 1.5 / 1 / 0.5 / 0.25 times the amount by its
  entry card's win-rate rank, each ticker ranking its cards on its own history. The max budget starts at the amount
  you enter and moves with the profit the strategy realizes (losses take it down). A buy that would take the money
  tied up in lots held (at cost) past the budget at that moment is skipped. Live Charts' "Max lots held" is not used
  here (the page hides it): only the budget limits the buys, so with no sells they go on until it is used up.
- **Yield table:** one row per ticker, one column per range. Each cell is the **total return on the average capital
  used**: total profit (sold + still held, at the range's last close) ÷ the money tied up in lots, averaged over every
  candle of the range (candles holding nothing count as $0). Below it: the number of buys and buy & hold over the
  same range. Hover a cell for its dates and the sold / held parts. Click a range to sort by it (1Y by default); the best
  ticker in each range is highlighted. Click a ticker to open it in Live Charts.
- **Who won:** each cell highlights the winner in green: the "on budget" line when the return on the assets (profit ÷
  the max budget) beat buy & hold's return over the same period, otherwise the "B&H" line when buy & hold did better
  (also on the Total and Average / year rows).
- **Each year:** a second table with the same yield per calendar year: the last 10 years on daily candles, the current
  year so far (YTD) first, then back to the oldest on the right; on intraday candles the current year and the 2 before it. The years are **one account**
  (2026-12-13): a single backtest from 1 January of the oldest year to the latest candle, starting from the max budget;
  each year starts with the lots and cash the previous one ended with, so the budget, once used up, stays used up. A
  year's profit is the change in total assets over it; "on budget" is that ÷ the assets at the year's start; "on avg
  used" counts lots held at the year's start at their value then (as if bought at that close) and lots bought in the
  year at cost. So a year that starts fully invested and neither buys nor sells returns exactly what the ticker did
  (QQQ, $100 a buy, $2,000 budget, no take profit / stop / max hold: 2020 +47.6%, 2022 −33.1%, the same as buy & hold).
  Buys, win rate and average return are the lots bought in the year. Its buy & hold runs from the previous year's last
  close, like the chart's annual returns. Until 2026-12-13 each year was tested on its own, from nothing held.
- **Assets:** under each yield, the account at the period's end, starting from the max budget: total assets, then
  the cash and the shares still held (at the last close). Total assets = the max budget + the period's total profit;
  each cell lists, one per line and in one font size: buys, "on avg used" (the yield), "on budget" (profit ÷ the max
  budget: what the whole allocation made, idle cash included), buy & hold, the assets, cash · held;
  it is green above the budget (a profit), red below it. Every negative % on the page is red.
- **Total:** below the tickers in both tables, all the tickers as one account, each with its own max budget (e.g.
  3 × $1,000), laid out like a ticker: the total yield (all the profit / all the average capital used), the buys, buy &
  hold of the same tickers with equal money in each, then the total assets = cash + held;.
- **Average / year:** only for the ranges that span years (3Y, 5Y, 10Y; intraday 2Y): the total's yield and its buy &
  hold, and the return on the max budget, divided by the years (simple, not compounded).
- **Assets over time:** below the tables, pick a range (3M … 10Y): the top chart is all the tickers' total assets
  together (from N × the max budget, dashed), the bottom one each ticker's (from its budget). A point = the budget +
  the profit of the lots sold so far + the lots held at that K line's close, so the last one equals the table's
  assets. Beside each, dashed, buy & hold of the whole max budget (bought at the close before the range, as the
  tables' B&H %). Hover (or focus and use the arrow keys) for every line's value at a date, strategy and buy & hold;
  colors follow the ticker's place in the list (the 9th on in gray). Linear / Log: on a log scale equal % moves are the
  same height, so both lines stay readable when buy & hold runs far above the strategy over years.
- **More statistics** (collapsed): one table per range with buys, win rate, average return per trade, the yield, the
  average and peak capital, ROI on peak capital, average candles held, edge over random entries, buy & hold and the
  verdict.
- **Where it runs:** each ticker's history is downloaded once (`/api/strategy/data?limit=...`). The tests run in the browser, in a Web Worker, so
  changing a setting updates the tables at once.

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
