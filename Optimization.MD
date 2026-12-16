# Optimization: how the tuning works

The **Optimization** button in the Strategy backtest panel tunes the entry cards for the ticker on the chart. It runs in
the browser (a Web Worker, so the page stays responsive) on the history already loaded for the chart's symbol and
interval. There are six goals; each one tunes something different and judges it on its own years.

Code: `frontend/src/strategy/optimize.ts` (the search), `optimizeWorker.ts` (runs it in the background),
`components/strategy/StrategyPanel.tsx` (buttons, goal switch, auto-apply) and one result panel per goal
(`Optimal.tsx`, `DynOptimal.tsx`, `WinOptimal.tsx`, `RoiOptimal.tsx`, `ComboOptimal.tsx`).

## The cards

| # | Card | Levels tried | Count |
|---|------|--------------|------:|
| 1 | Breaks the lower Bollinger band | width 2 / 2.5 / 3 SD × price low / close | 6 |
| 2 | RSI reaches the level | RSI ≤ 15 / 20 / 25 / 30 / 35 / 40 | 6 |
| 3 | MACD bearish gap | MACD 5/13/4, 7/21/5, 8/21/5, 12/26/9 × percentile P80 / P85 / P90 / P95 | 16 |
| 4 | VIX jumps | rise +10 / +15 / +20 / +30 % × over 1 / 3 / 5 / 7 K lines | 16 |
| 5 | Early bullish MA transition | EMA 5/8/13, 5/10/20, 8/13/21 × score ≥ 50 / 60 / 70 / 80 / 90 × trend filter off / > SMA 50 / > SMA 200 / both | 60 |

104 levels in all. The early MA transition's feature weights are never tuned.

## Rules every goal follows

- **Never tuned:** take profit and stop, buy at (signal close / next open), the size of each buy, max lots held, the sell
  order and the Stronger reading ("After a buy, the next buy needs"). They are kept as you set them, but they are used
  while judging, so changing one changes the result.
- **The next-buy rule is dynamic and the backtests follow it** (2026-12-14): with "Below the 200 SMA: switch to Much
  stronger" on (the default), a signal on a K line that closed below its SMA 200 must read much stronger than the last
  buy, and with "Below the 60 SMA: switch to Stronger" on (also the default) one that closed below its SMA 60 at least
  stronger; otherwise the picked choice applies. Every backtest the search runs uses it: Max profit and Long-term rank by it,
  and Avg return's Back Test columns show it. Win rate, Avg return and Best combo *rank* by the cards' own numbers, which
  count every K line where a card held, bought or not, so no next-buy rule changes their pick.
- **Current year left out.** The year of the chart's selected range's end (usually this year) never takes part in the
  pick. Max profit, Win rate, Avg return and Dynamic leave out **last year too**. Which years are used depends on the goal (below).
- **Whatever range the chart shows.** The training years come from the loaded history, not from the chart's visible
  range.
- **Training years are shown** under the Optimization / Back Test buttons as soon as the history is loaded, before
  anything runs (e.g. Max profit, Win rate or Avg return on SPY: `2017 +19% near avg · 2019 +29% best · 2020 +16% near avg · 2022 −19% worst ·
  2024 +23% near avg`).
- **Loaded automatically.** When a search ends, its result is loaded into the backtest (cards, levels, max hold). The
  result panel has **Undo**, which puts back the settings from before.
- **Stale warning.** If a setting the result depends on changes afterwards (an exit, a card level, the chart's range),
  the panel says to press Optimization again.
- **Switching to Dynamic** keeps the current cards, levels, combination rules and max hold. Other goals reset those
  settings to their defaults when selected. Pressing Optimization again starts from the current settings.
- **Nothing is held back.** Each goal picks on its training years, so its pick always looks at least as good as your
  settings on those years. That is not a forecast (see "Tests" at the end).

## The 5 picked years (Max profit, Win rate, Avg return and Dynamic)

- Every full calendar year **before last year** gets its annual yield - the ticker's buy and hold, the year's last close
  ÷ the year before's last close − 1. The history's first year has no close before it, so it is skipped. **This year and
  last year are never used** (with the chart ending in 2026: 2026 and 2025).
- Picked: the **worst** year, the **best** year and the **3 years nearest the average** annual yield of all those years.
  - SPY (2017 – 2024, average +14.1 %): 2019 +28.7 % (best), 2022 −19.5 % (worst), 2017 +19.4 %, 2020 +16.3 % and 2024
    +23.3 % (nearest the average).
  - TSLA (average +121 %, pulled up by 2020): 2020 +743 % (best), 2022 −65 % (worst), 2021 +50 %, 2023 +102 % and 2024
    +63 %.
- **Shorter history** prevents Dynamic from running unless five annual returns are available. Max profit,
  Win rate and Avg return can run with three or four.
- **Nothing later is seen:** the price history is cut at the end of the last year allowed. A lot bought late in 2024 and
  still held is valued at 2024's last close, not by what it did in 2025.

## How a K line is judged ("the card's" numbers)

Several goals judge a card the way the card itself shows its numbers: **every K line where it held** is treated as if
bought there, with your exits, each as its own lot.

- **Avg return:** that lot's return - sold by its take profit / stop / max hold, or valued at the latest close if still
  held.
- **Win rate:** won if the price reached +3.5 ATR within 20 K lines, or the take profit sold it at a profit, or it never
  fell 2 ATR within 20 K lines nor 5 ATR within 60 K lines; otherwise lost; "open" while it is too recent to tell (not
  counted).
- **Pullback:** each lot's deepest drop below its buy price while held (P25 / average / P75, and the worst).

This is not the Back Test's own count: the Back Test buys once per signal and the Stronger reading and max lots skip
some buys, so its win rate and number of buys differ.

## The six goals

### 1. Max profit

- **Tunes:** the levels of the **checked** cards, and the max hold (5 / 10 / 20 / 40 / 60 / 90 / 120 / 180 K or
  indefinite).
- **Trains on:** the 5 picked years (above). Each year is run on its own, starting with nothing held.
- **Score:** ROI on capital used = total profit of the 5 years (sold + still held, valued at each year's last close) ÷
  the most money tied up at once in any of them, from the real Back Test (Stronger reading, max lots and the sell order
  included). Candidates are ranked by ROI; ties go to the higher total profit. A candidate with fewer than 10 buys over
  the 5 years ranks last.
- **Search (staged, since every combination would be far too many backtests):**
  1. With your max hold, each checked card's levels in turn, the other cards held; the best 3 entries are kept after
     each card.
  2. The same pass again over all checked cards.
  3. Each of the 3 best entries with every max hold; all of them ranked together.
- **Result:** the best candidate. No card is turned on or off. About 3.5 s for a daily ticker (≈ 640 backtests).

### 2. Long-term

The same search as Max profit, but the max hold is always **indefinite** (a lot is sold only by your take profit or stop, or
held), and the best 10 entries are carried from step to step instead of 3. Trains on the 7 full
calendar years before the current year (2019 – 2025 with the chart ending in 2026) in one run; all of the history before
it if shorter.

### 3. Win rate

- **Tunes:** every card's level (checked or not), each card on its own.
- **Trains on:** the 5 picked years (above; until 2026-12-15 the 7 full years before the current year).
- **Process:** every level of the card is judged by the card's own win rate there (see "How a K line is judged"); the
  highest win rate wins, ties going to more K lines judged. A level needs at least 10 K lines judged; a card with none
  keeps its level.
- **Result:** each card gets its best level. A best level below 70 % is marked, but no card is turned on or off.

### 4. Avg return

- **Tunes:** every card's level (checked or not), each card on its own, and it may **turn checked cards off**.
- **Trains on:** the 5 picked years (above).
- **Process:** every level (104 in all) is judged by the card's own **Avg return** over the K lines of those 5 years.
  Highest wins; ties go to the higher win rate, then more K lines. A level needs at least 5 K lines; a card with none
  keeps its level. Beside it the panel shows the Back Test with that card alone, each picked year run on its own (buys
  added up, ROI averaged over the years).
- **Turning cards off:** a checked card is turned off when its best Avg return is **not above a random entry** - a lot
  bought at every K line of the same 5 years with your exits (shown in the panel) - or when no level reaches 5 K lines.
  No card is turned on. Undo turns them back on.
  - SPY: random entry +2.50 %; BB best +2.13 % and MACD best +1.66 % are turned off; RSI ≤ 40 (+3.15 %), VIX
    (+2.83 %) and early MA (+5.23 %) stay on.
- **Result:** each card gets its best level; cards with no edge are unchecked.

### 5. Best combo

- **Tunes:** which cards are used - one card alone, or 2 to 4 cards met together.
- **Trains on:** the whole loaded history before the current year (2016 – 2025 for most daily tickers).
- **Combinations:** 5 single cards, plus every set of 2, 3 or 4 cards × 4 windows (all on the same K line, or within
  3 / 5 / 10 K lines: one of them on the K line and every one on it or one of the K lines before) - 105 in all. Card
  levels and exits are kept as set.
- **Judged:** each combination by the card win rate (every K line where it fires, see "How a K line is judged"). It
  needs at least 20 K lines judged to rank.
- **Qualified:** every combination with a win rate of **85 % or more** and 20 K lines judged - single cards and
  combinations alike, marked ✓.
- **Result: all qualified together** as *combination rules* - a buy when **any one** of them fires. Left out, as they
  would add no K line: the same cards at a shorter window (the longest is kept), and a combination the other rules
  cover (e.g. 1+2 when 1 alone and 2 alone are both rules). The panel judges the rules together the same way.
  Combinations are written with the card numbers: `2` = RSI alone, `1+2 (within 10 K)` = BB and RSI within 10 K lines.
  - TSLA (defaults): qualified 2 (100 %), 1+2 within 10 K (100 %), 1 (93.9 %), 4 (87.5 %); applied as rules 1, 2, 4;
    together 94.9 % won.
- **Nothing qualifies:** every card is unchecked (no buys), so the cards of an earlier search or another ticker never
  look like this result. Undo puts yours back.
- **Elsewhere:** the Back Test, the buy marks, the buy tooltips and the live hover all use the rules; the settings card
  lists them above the cards. "Back to checked cards", checking or unchecking a card, or Turn all on drops them.
- The result does not depend on which cards were checked before the search - only on every card's level and the exits
  (the panel lists the levels it judged with).

### 6. Dynamic (default goal)

Refreshing the page or selecting another ticker restores Dynamic. Changing tickers clears the previous
symbol's training results and phase levels while preserving the shared strategy settings.

- **Phases:** where a K line closed - **above** both its SMA 60 and SMA 200, **between** the two (above one, below the other), or
  **below** both. Known at the close, so nothing later is used. Before there are 200 K lines of history the SMA 200 counts as not below.
- Dynamic changes only the checked cards' levels in each phase. It preserves the selected take profit, stop,
  max hold, sell order, lot limit, buy timing, sizing, combination rules and Stronger reading.
- Each of the five picked years starts with an empty portfolio. Each candidate runs all three phases together.
  FIFO matching, Stronger reading, card-based sizing and lot limits can link buys across phases. Card sizing
  uses verdicts known at the signal close, as in the backtest.
- The score sums realized and unrealized dollar profit across the five years. Each year's final close values
  any unsold lots and shares kept after partial sales. The results attribute each lot to its signal phase.
- The search starts from the current levels, makes two passes over the checked cards in each phase and keeps
  the three highest-profit combinations at each step. Ties favor the incumbent. A phase absent from the selected
  years keeps its levels. The staged search can miss the global optimum.
- The backtest selects entry levels at the signal close, including for next-open buys. Apply and Undo change
  only the phase entries. Editing an exit changes it for every phase.

## Summary

| Goal | Tunes | Trains on | Ranked by | Cards on / off |
|------|-------|-----------|-----------|----------------|
| Max profit | checked cards' levels + max hold | 5 picked years before last year: worst, best, 3 near average | ROI on capital used (Back Test) | kept |
| Dynamic | checked entry levels by SMA phase | exactly 5 picked years | total realized + unrealized profit across phases | kept |
| Long-term | checked cards' levels (hold indefinite) | 7 full years before this year | ROI on capital used (Back Test) | kept |
| Win rate | every card's level, each alone | the same 5 picked years | the card's win rate | kept (below 70 % marked) |
| Avg return | every card's level, each alone | the same 5 picked years | the card's Avg return | checked cards with no edge over a random entry turned off |
| Best combo | which cards / combinations | all history before this year | the card win rate, 85 % to qualify | all qualified applied as rules |

## Tests (2026-12-13)

Tested on a broad set of tickers (61-65 daily tickers: index ETFs, sector ETFs, large caps), with 2026 - which no pick
saw - as the holdout. Named tickers were used to find problems, not to tune.

- **Max profit:** in an earlier 2-year check, its pick beat the default levels on only 25 of 61 tickers (ROI 18.9 % vs
  23.4 %).
- **Avg return, 4 picked years vs 7 years** (the rule of 2026-12-13, replaced by 5 years before last year): in 2026 the cards' Avg return was +2.6 % at the 4-year levels, +2.8 % at
  the 7-year levels and +2.8 % at the default levels; the 4-year level was better on 120 of 248 cards - a coin flip.
- **Avg return, cards turned off:** 31 of 325 cards were turned off (never all five). In 2026 the entry with them off
  averaged +2.04 % a K line vs +2.31 % with all five on at the same levels, better on 35 of 65 tickers - mixed.
- **5 picked years, this year and last year left out (2026-12-14, 61 tickers):** the Back Test's ROI in the two years the
  search never saw, averaged over the tickers:

  | Settings | 2025 | beat the defaults | 2026 | beat the defaults |
  |---|---:|---:|---:|---:|
  | Defaults | +16.5 % | - | +9.2 % | - |
  | Max profit | +12.8 % | 20 of 61 | +7.6 % | 26 of 61 |
  | Avg return | +16.1 % | 31 of 61 | +6.6 % | 18 of 61 |

  With the rules before this change (7 years / 4 years, last year included) 2026 was +8.3 % (24 of 61) for Max profit
  and +6.2 % (21 of 61) for Avg return - no real difference.
- **Historical comparison of the previous Dynamic implementation** (61 tickers). These results used varying exits and ROI scoring. They do not measure the fixed-exit optimizer.

  | Settings | Training years | 2025 | beat the defaults | 2026 | beat the defaults |
  |---|---:|---:|---:|---:|---:|
  | Defaults | +28.8 % | +15.7 % | - | +9.2 % | - |
  | Max profit | +71.4 % | +10.8 % | 25 of 61 | +6.9 % | 26 of 61 |
  | Previous Dynamic | +71.8 % | +13.4 % | 24 of 61 | +4.9 % | 19 of 61 |
- **Best combo:** 59 of 61 tickers had something qualify. Before 2026 the rules together won 91.1 % vs 87.7 % for all
  five cards; in 2026 76.3 % vs 75.9 %.

In short: every goal looks better than the defaults on the years it trained on, and much less so - often not at all -
on a year it did not see. Treat a result as a description of the past on one symbol, not a forecast. All results are
without trading costs.
