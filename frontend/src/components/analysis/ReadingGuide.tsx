/** Plain-language guide to the analysis panel (collapsible). */
/** horizon = the short-term model's look-ahead in trading sessions (null on intraday intervals, where the day trade
 * replaces it); minRr = the long-term reward / risk bar. */
export function ReadingGuide({ horizon, minRr }: { horizon: number | null; minRr: number }) {
  const within = horizon === null ? "by the session's close" : `within ${horizon} trading sessions`;
  return (
    <details className="ta-method ta-guide">
      <summary>How to read this</summary>
      <dl>
        {horizon === null && (
          <>
            <dt>BUY D / SHORT D (day trade)</dt>
            <dd>
              Intraday intervals (1 minute to 1 hour) replace the short-term BUY with a day trade that is always{" "}
              <b>closed by the 16:00 close</b>. BUY D buys, SHORT D sells short. Each needs an intraday setup
              (opening-range breakout, trend pullback to EMA20 / VWAP, VWAP reclaim, or an RSI reversal) <b>and</b> its own
              model saying the profit-take (+0.5 × the previous day's daily ATR) is likely to come before the stop-loss
              (−0.3 ×) and before the close. Entries 9:45–15:00 ET only. Results are shown before and after trading costs;
              on intraday trades the costs matter.
            </dd>
          </>
        )}
        {horizon !== null && <dt>BUY (short-term)</dt>}
        {horizon !== null && <dd>
          Two things must agree: the bar is in a <b>Rebound</b> setup (price has been falling and the selling momentum is
          easing - MACD histogram rising below zero, RSI turning up from a low, a higher low or long lower wick) or a{" "}
          <b>Trend</b> setup (close &gt; SMA20 &gt; SMA50, both rising, ADX ≥ 20), <b>and</b> the machine-learning model
          expects the price to reach the profit-take (default +1 daily ATR) before the stop-loss (default −1.5 ATR) within
          the next {horizon} trading sessions. The trade has no time limit: if the profit-take does not come within{" "}
          {horizon} sessions the BUY is still held, until it reaches the profit-take or the stop-loss.
        </dd>}
        <dt>BUY L (long-term)</dt>
        <dd>
          Buy into <b>panic selling</b>, or buy a rebound when the reward is high against the risk, then hold. A rule, not
          a model: either the stock's daily RSI(14) is below 30 while VIX is at least 25 (oversold while the market is
          afraid - bought without waiting for a turn), or the bar is in a <b>Rebound</b> setup and the points up to the
          recent high (reward) are at least {minRr}× the points down to the recent low (risk). There is no success label and no sell rule yet: the Backtests page shows how the held lots did
          (their unrealized gain or loss).
        </dd>
        <dt>Current K line</dt>
        <dd>
          The decisions for the newest candle. When it is a short-term BUY you get the <b>entry</b> (the price when the model
          decided), <b>profit-take</b>, <b>stop-loss</b> and a <b>chase limit</b> (entry + 0.25 ATR); the live price is
          compared with the plan. The BUY L box shows the reward and risk in points and whether they pass the {minRr}× bar.
        </dd>
        <dt>Today's 5-minute check</dt>
        <dd>
          Confirms a BUY with today's intraday action: price vs VWAP, the last hour's direction, 5-minute RSI direction,
          rising or falling lows, and position in the day's range. Each scores +1 (supports BUY), −1 (against) or 0; a total
          of +2 or more <b>supports</b>, −2 or less is <b>against</b>, anything else is <b>mixed</b>. It is a sanity check,
          not part of the backtested model.
        </dd>
        <dt>Verdict (green / amber box)</dt>
        <dd>
          <b>Edge found</b> means the short-term model's past signals, made without seeing the future, beat a random bar for
          this stock. <b>No reliable edge</b> means they did not - treat its signals with caution.
        </dd>
        <dt>Justified / Setup only / Any bar</dt>
        <dd>
          <b>Justified</b> = past BUYs that reached the profit-take before the stop-loss {within}
          (the model's label). <b>Setup only</b> = the same for every bar in the setup without the model; <b>Any bar</b> =
          for every bar. If Justified beats Setup only, the model adds something on top of the rules.
        </dd>
        <dt>P, threshold, AUC</dt>
        <dd>
          P is the model's probability. A signal needs P at least 10 points above the base rate. AUC measures how well the
          model ranks bars: 0.50 is a coin flip, 0.55–0.60 a modest edge.
        </dd>
        <dt>Trade exit</dt>
        <dd>
          What happened if you had bought at the BUY and sold at the profit-take or the stop-loss, whichever came first
          (trades that hit neither are still held). <b>Any-bar entry</b> applies the same exits to every bar.
        </dd>
        <dt>Momentum vs previous K lines</dt>
        <dd>
          The short-term model's probability on each of the last 10 K lines (all scored by today's model, so the change
          comes from the price action, not from a retrain) against its threshold - rising toward the threshold means the K
          lines are moving toward a BUY.
        </dd>
        <dt>Projection (current K line)</dt>
        <dd>
          A decision depends on where the K line closes. The app re-runs both decisions for closes from −3 to +3 daily ATR
          around the current close and shows the price nearest to now at which the K line would become a <b>BUY</b> (with
          its profit-take and stop-loss) and a <b>BUY L</b>. Both are drawn on the chart as dashed "Proj. BUY" / "Proj. BUY
          L" lines. It is a what-if on today's close, not a price forecast.
        </dd>
        <dt>Backtests</dt>
        <dd>
          On the Backtests page: the long-term strategy (every BUY L buys a lot, held), the short-term strategy (every BUY
          buys a lot, sold at its profit-take or stop-loss) and both together - $100 or 1 share per BUY, over a period you
          pick (1M … 10Y, All, or custom dates), compared with the same money over the same period in a weekly DCA (at the session close of the best weekday) or all
          at the period's start. Lots still held are valued at the period's last close. Before commissions and slippage.
        </dd>
        <dt>Training dates</dt>
        <dd>
          The box at the top lists, for this run, the dates today's short-term model learned from, the dates of the first
          model in the walk-forward check, how often it was retrained, and the data used.
        </dd>
        <dt>Decision details (click a row)</dt>
        <dd>
          On the Backtests page, clicking a BUY row shows the model's probability vs its threshold, the setup conditions on
          that bar, how much each factor group pushed the probability, and key indicator values; a BUY L row shows its reward
          and risk in points, the panic-selling and rebound conditions and key values.
        </dd>
        <dt>Chart range vs model check</dt>
        <dd>
          <b>This chart range</b> covers exactly the bars on the chart: the markers and their counts and outcomes. A short
          range has too few decisions to judge a model, so the <b>Model check</b> (verdict, AUC) uses at least the last
          1,260 bars of the same interval.
        </dd>
        <dt>Interval &amp; retraining</dt>
        <dd>
          Everything is computed on the chart's own candles; the {horizon === null ? "day-trade" : `${horizon}-session`} window and the daily ATR are the same on
          every interval. Each click of <b>Find entry points</b> retrains on the current range and interval.
        </dd>
        <dt>What drives this model</dt>
        <dd>Which factor groups carried the short-term model's predictive power over the last year - importance, not direction.</dd>
      </dl>
    </details>
  );
}
