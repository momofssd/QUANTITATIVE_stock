/** Shapes of the backend's JSON responses and live WebSocket messages. */

export type Timeframe = "1Min" | "5Min" | "15Min" | "30Min" | "1Hour" | "4Hour" | "1Day" | "1Week" | "1Month";
export type RangeKey = "1D" | "5D" | "1M" | "3M" | "6M" | "YTD" | "1Y" | "3Y" | "5Y" | "10Y" | "MAX" | "CUSTOM";
export type FeedLabel = "iex" | "sip" | "sip+iex";

export interface Health {
  configured: boolean;
  account: "paper" | "live";
  trading_url: string;
  feed: FeedLabel;
}

export interface Clock {
  is_open: boolean;
  next_open: string;
  next_close: string;
  timestamp?: string;
}

export interface Asset {
  symbol: string;
  name: string;
  exchange: string;
}

export interface Quote {
  symbol: string;
  name: string | null;
  exchange: string | null;
  asset_class: string | null;
  tradable: boolean | null;
  shortable: boolean | null;
  marginable: boolean | null;
  fractionable: boolean | null;
  easy_to_borrow: boolean | null;
  price: number | null;
  trade_time: string | null;
  bid: number | null;
  bid_size: number | null;
  ask: number | null;
  ask_size: number | null;
  quote_time: string | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
  day_vwap: number | null;
  prev_close: number | null;
  change: number | null;
  change_pct: number | null;
  week52_high: number | null;
  week52_low: number | null;
  avg_volume_10d: number | null;
  avg_volume_3m: number | null;
  feed: FeedLabel;
}

/** Indicator lengths as echoed back by the server. */
export interface ServerIndicatorParams {
  sma: [number, number, number];
  ema: [number, number];
  bb_len: number;
  bb_mult: number;
  rsi: number;
  macd: [number, number, number];
}

/** Column-oriented bars. `time` = epoch seconds of New York wall-clock time. */
export interface BarColumns {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
  bar_vwap: (number | null)[];
  trades: (number | null)[];
  sma1: (number | null)[];
  sma2: (number | null)[];
  sma3: (number | null)[];
  ema1: (number | null)[];
  ema2: (number | null)[];
  bb_mid: (number | null)[];
  bb_upper: (number | null)[];
  bb_lower: (number | null)[];
  rsi: (number | null)[];
  macd: (number | null)[];
  macd_signal: (number | null)[];
  macd_hist: (number | null)[];
  vwap: (number | null)[];
  [col: string]: (number | null)[];
}

export interface BarsPayload {
  symbol: string;
  range: RangeKey;
  timeframe: Timeframe;
  intraday: boolean;
  extended: boolean;
  feed: FeedLabel;
  params: ServerIndicatorParams;
  count: number;
  truncated: boolean;
  has_more: boolean;
  view_start?: number;
  /** Last bar before the selected range: its close is the base of the range's gain / loss (null = none loaded). */
  range_base?: { time: number; close: number; daily?: boolean } | null;  // daily: an official (daily bar) close
  /** Intraday, regular hours: the session's official close - the end of the range's gain / loss until a live tick. */
  range_last?: { time: number; close: number; daily?: boolean } | null;
  load_from?: string;
  start?: string | null;
  end?: string | null;
  columns: BarColumns | Record<string, never>;
}

// ---------------------------------------------------------------- live stream messages

export type StreamState = "idle" | "connecting" | "live" | "reconnecting" | "offline" | "limit" | "error";

export interface StreamStatus {
  type: "status";
  state: StreamState;
  detail: string;
  feed?: string | null;
  symbols?: string[];
}

export interface TickMessage {
  type: "tick";
  S: string;
  p: number;
  hi: number;
  lo: number;
  v: number;
  t: string;
  n: number;
}

export interface QuoteMessage {
  type: "quote";
  S: string;
  bp: number;
  bs: number;
  ap: number;
  as: number;
  t: string;
}

export interface BarMessage {
  type: "bar";
  kind: "minute" | "minute_update" | "daily";
  S: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  t: string;
}

export type LiveMessage = StreamStatus | TickMessage | QuoteMessage | BarMessage;

// ---------------------------------------------------------------- BUY analysis (GET /api/analysis/{symbol})

/** short = the short-term BUY model (profit-take / stop-loss). The long-term BUY is a rule: AnalysisResult.long. */
export type TargetKey = "short";
/** The two BUY strategies (markers, projection, simulation). */
export type StrategyKey = "short" | "long";
export type Outcome = "target" | "stop" | "expired" | "pending";
export type ExitReason = "target" | "trailing stop" | "take-profit signal" | "time limit" | "stop";

/** Rows (bars) one model learned from. */
export interface TrainSpan {
  start: string;
  end: string;
  rows: number;      // bars with a known outcome inside the rolling window
  sessions: number;  // trading days they cover
  days: number;      // calendar days from start to end
}

export interface TrainingInfo {
  trained_at: string;   // "YYYY-MM-DD HH:MM ET"
  train_bars: number;   // rolling window (bars)
  min_train: number;
  data: { start: string; end: string; bars: number };     // the interval's bars
  daily: { start: string; end: string; bars: number };    // the stock's daily bars
  factors: { start: string; end: string };                // Yahoo factors
  targets: Partial<Record<TargetKey, {
    folds: number;
    retrain_every: number;
    first: (TrainSpan & { predicts_from: string }) | null;  // the oldest walk-forward model
    current: TrainSpan | null;                              // today's model (current K decision, projection)
  }>>;
}

/** One projected scenario for the current K line. "now" = the K line already is that BUY. */
export interface ProjectedSide {
  now: boolean;
  price: number;         // projected entry (the close that would trigger it)
  move_atr: number;      // from the current close, x daily ATR
  move_pct: number;
  zone?: [number, number];   // closes in this range trigger it ...
  zone_open?: boolean;       // ... and it still holds at the end of the searched range
  setup?: SetupName;         // rebound / trend at that price
  // short-term: the model and the levels
  prob?: number | null;
  threshold?: number;
  target?: number | null;    // short: profit-take; long: the recent high (reward up to it)
  stop?: number | null;      // short: stop-loss; long: the recent low (risk down to it)
  tp_atr?: number; sl_atr?: number; target_basis?: string; stop_basis?: string;
  // long-term: points
  rr?: number | null; min_rr?: number; reward?: number | null; risk?: number | null;
}

export interface Projection {
  close: number;
  atr: number;
  range_atr: number;     // searched: close +/- this x ATR
  step_atr: number;
  sides: Partial<Record<StrategyKey, ProjectedSide | null>>;   // no "short" on day-trade intervals
  closer: StrategyKey | null;   // relative to the analysed close (the UI re-checks against the live price)
}

/** One lot of the simulation (every BUY buys one). */
export interface SimTrade {
  status: "closed" | "open";
  reason: "target" | "stop" | "open";
  strategy: StrategyKey | "";   // which strategy bought the lot
  setup: SetupName;  // setup of the BUY that bought the lot
  prob?: number | null; // short-term: the model's P on that BUY
  rr?: number | null;   // long-term: reward / risk on that BUY (backtests)
  qty: number;       // shares ($100 / price, or 1) x scale
  cost: number;      // dollars paid
  scale?: number;    // lot multiplier (long-term sizing by SMA on the Backtests page; 1 otherwise)
  sma?: number | null;                       // ... the SMA at that BUY
  sma_side?: "below" | "above" | null;       // ... the BUY's close vs it (null: sizing off / no SMA yet)
  buy_time: number; buy_date: string; buy_price: number;
  sell_time: number; sell_date: string; sell_price: number; // open: the last close
  bars: number;
  pnl: number;       // dollars
  pnl_pct: number;
}

/** Win rate and P&L over a set of lots (all, one setup or one strategy). */
export interface SimTally {
  lots: number; closed: number; open: number; wins: number; losses: number; win_rate: number | null;
  open_up: number;   // open lots now in profit
  realized_pnl: number; open_pnl: number; total_pnl: number;
  invested: number; return_on_invested_pct: number | null;
  // average cost per share: of every share bought, and of the shares still held
  shares: number; avg_cost: number | null; open_shares: number; open_cost: number; open_avg_cost: number | null;
  open_return_pct: number | null;   // unrealized P&L on the cost of the lots still held
  avg_pnl: number | null; best_pnl: number | null; worst_pnl: number | null; avg_bars: number | null;
  // per transaction (sold lots)
  avg_return_pct: number | null; avg_win_pct: number | null; avg_loss_pct: number | null;
  avg_win_pnl: number | null; avg_loss_pnl: number | null;
}

/** P&L earned since Jan 1 of the last bar's year (lots held over the year end count from the previous close). */
export interface SimYtd {
  since: string;
  lots_held: number;
  lots_sold: number;
  wins: number;
  win_rate: number | null;
  pnl: number;
  return_pct: number | null;
  avg_return_pct: number | null;
}

export type BacktestSetups = "rebound" | "trend" | "both";
export type BacktestStrategy = StrategyKey | "combined";

/** A period offered on the Backtests page (like the chart's ranges; all end on the last bar). */
export interface BacktestPeriod {
  key: Exclude<RangeKey, "CUSTOM">;
  start: string;       // its first bar (or the first out-of-sample bar for MAX)
  available: boolean;  // covered by this training's out-of-sample decisions
}

export interface BacktestScenario extends SimStrategy {
  decisions: number;
  end_date: string;
}

export interface BacktestResult {
  run_id: string;
  symbol: string;
  timeframe: string;
  range: string;
  bar_unit: string;
  cooldown: number;
  window: { start: string; end: string; bars: number };
  /** The period every strategy and baseline covers: its first bar -> its last close. clamped = a custom start
   *  before the first out-of-sample bar was moved to it. */
  period: { key: RangeKey; start: string; end: string; bars: number; clamped: boolean };
  periods: BacktestPeriod[];
  earliest: string;    // the first bar with an out-of-sample decision
  buy_hold_pct: number | null;   // the stock over the period: first bar -> last close
  /** min_prob null = the model's own threshold (training base rate + 10 pts, per retrain); min_rr null = 2. */
  params: { setups: BacktestSetups; min_prob: number | null; min_rr: number | null; sizing: SimSizing;
    long_sma: LongSmaSizing | null };
  strategies: Record<BacktestStrategy, BacktestScenario | null>;
  /** Short-term: BUY-setup bars in the period and how many qualify at the threshold, per setup choice. */
  short_pool: Record<BacktestSetups, { setup_bars: number; qualified: number; max_prob: number }>;
  /** Long-term: rebound bars in the period and how many qualify at the reward / risk bar. */
  long_pool: { setup_bars: number; qualified: number; max_rr: number; min_rr: number; panic_bars?: number };
  short_compare: { setups: BacktestSetups; decisions: number; summary: SimRun["summary"] | null }[];
  model_thresholds: [number, number] | null;   // the short-term model's own thresholds over the period
  long_rule: { min_rr: number; text: string };
  year_start: { i: number; date: string; prev_close: number | null } | null;
}

export interface SimRun {
  trades: SimTrade[]; // newest lot first
  summary: SimTally & {
    max_lots: number;          // most lots held at the same time
    max_capital: number;       // ... in dollars
    max_shares_held: number;   // most shares held at the same time
    return_pct: number | null; // total P&L on max_capital
    ytd?: SimYtd;              // backtests only
  };
  by_setup: { rebound: SimTally; trend: SimTally; panic?: SimTally };
  by_strategy: Record<StrategyKey, SimTally>;
  /** Long-term sizing by SMA: the lots bought below vs above it (null when it is off). */
  by_sma?: { below: SimTally; above: SimTally } | null;
}

/** Optional long-term sizing: a BUY L below the SMA(length) buys `below` x the usual lot, at or above it `above` x. */
export interface LongSmaSizing { length: number; below: number; above: number }

/** One strategy's simulation: the run + its own period, counts and baselines. */
export interface SimStrategy extends SimRun {
  start_time: number;
  start_date: string;
  buys: number;
  last_price: number;
  /** The same BUYs, never sold: P&L, shares on hand, their cost and their value at the last close. */
  hold_all: HeldPosition;
  /** The same money, all of it at the start's close and held (null when nothing was bought). Start = the
   *  backtest period's first bar (Backtests page) or the first BUY (the analysis' own simulation). */
  lump_sum: HeldPosition | null;
  /** Weekly DCA with the same money: equal amounts at one weekday's daily session close every week (a holiday buys on
   *  the next session), held to the last close - the best of Monday to Friday (Backtests page only; null in the
   *  analysis' own simulation). dca_days: every weekday's result. */
  dca: DcaResult | null;
  dca_days: DcaResult[];
  buy_hold: { pnl: number; pnl_pct: number }; // one lot bought at the start and held
}

export interface DcaResult extends HeldPosition {
  day: "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday";
  buys: number; per_buy: number; first_buy_date: string; last_buy_date: string;
}

/** A position bought for `cost` and held to the last close. */
export interface HeldPosition {
  cost: number; shares: number; avg_cost: number | null; value: number; pnl: number; pnl_pct: number | null;
}

/** long = long-term BUYs (held), short = short-term BUYs (profit-take / stop-loss), combined = both together. */
export type SimBook = Record<BacktestStrategy, SimStrategy | null>;

export type SimSizing = "usd" | "share";

export interface Simulation {
  stake: number;
  listed: number;       // each strategy covers this many most recent BUYs
  end_date: string;
  usd: SimBook;
  share: SimBook;
}

/** What supported a decision (expanded decision row). Long-term (rule) decisions have no base rate / factors. */
export interface DecisionWhy {
  base_rate: number | null;                      // training base rate of the model that decided
  factors: { group: string; delta: number }[];   // pts of P added by the group's real values vs typical values
  setups: Partial<Record<"rebound" | "trend" | "top" | "panic", SetupExplain>>;
  values: { label: string; value: number; unit: string; digits: number; signed: boolean }[];
}

export interface TargetSpec {
  key: TargetKey;
  label: string;
  kind: "entry";
  direction: "up";
  horizon: number;           // trading sessions the model looks ahead (the trade itself has no time limit)
  target_atr: number;        // profit-take, in daily ATR
  stop_atr: number;          // stop-loss, in daily ATR
  cooldown: number;
  model: string;
  trail_after_atr: number;
  trail_atr: number;
  horizon_mode: "bars" | "sessions"; // horizon counted in bars of the interval or in trading sessions
  atr_basis: "bar" | "daily";        // ATR of the interval's bars or daily ATR
}

/** How a short-term BUY's trade ended (or where it stands if still open). Returns are % before costs. */
export interface TradeView {
  status: "closed" | "open";
  price: number;
  return_pct: number;
  r: number;
  days: number;
  reason?: ExitReason;
  exit_date?: string;
  exit_time?: number;
  stop?: number;
  target?: number;
  trailing?: boolean;
  days_left?: number | null;
  left_unit?: "bars" | "sessions";
}

export interface EntrySignal {
  time: number;      // chart time (ET date at midnight)
  date: string;
  prob: number;
  threshold: number;
  entry: number;     // close on the signal day
  atr: number;
  target: number;
  stop: number;
  tp_atr: number;        // distance to the profit-take, x ATR
  sl_atr: number;        // distance to the stop-loss, x ATR
  target_basis: string;  // what set the profit-take ("1 ATR")
  stop_basis: string;    // what set the stop-loss ("1.5 ATR")
  outcome: Outcome;      // the label: profit-take before stop-loss within the horizon?
  resolved_date: string | null;
  days: number | null;
  trade?: TradeView;
  setup: SetupName;  // which rule-based setup the bar was in
  in_range: boolean; // inside the chart's own range (vs only in the longer model-check window)
  why?: DecisionWhy; // what supported the decision
}

export type SetupName = "rebound" | "trend" | "top" | "panic" | "";   // panic: long-term BUY into panic selling

export interface CurrentSignal {
  date: string;
  time: number;
  prob: number;
  threshold: number;
  base_rate: number;
  ml_signal: boolean;   // model alone (P >= threshold)
  setup: SetupName;     // setup on the current K line
  signal: boolean;      // BUY = model AND setup
  entry: number;
  atr: number;
  target: number;
  stop: number;
  tp_atr: number;        // distance to the profit-take, x ATR
  sl_atr: number;        // distance to the stop-loss, x ATR
  target_basis: string;
  stop_basis: string;
  chase_limit: number | null; // don't enter above this
  /** Today's model on the last K lines (oldest first, the current one last): momentum toward / away from a decision. */
  recent: { date: string; prob: number; setup: SetupName; signal: boolean }[];
  horizon_days: number;
}

export interface TargetStats {
  reliable: boolean;
  verdict: string;
  base_rate: number | null;
  auc: number | null;
  signals: number;
  resolved: number;
  hits: number;
  hit_rate: number | null;
  folds: number;
  setup_bars: number;            // bars in the setup within the window
  setup_rate: number | null;     // hit rate of ALL setup bars (rules only, no model)
  by_setup: Record<string, { resolved: number; hits: number; hit_rate: number | null }>;
}

/** Outcomes inside the chart's own range. */
export interface RangeStats {
  bars: number;
  signals: number;
  resolved: number;
  hits: number;
  hit_rate: number | null;
  base_rate: number | null;
  decided_bars: number;
  setup_bars: number;
  setup_rate: number | null;
}

export interface SetupExplain {
  active: boolean;
  rule: string;
  checks: { label: string; ok: boolean }[];
}

/** Today's 5-minute action vs the BUY decision. */
export interface IntradayCheck {
  available: boolean;
  reason?: string;
  session?: string;
  asof?: string;
  bars?: number;
  last?: number;
  vwap?: number;
  day_high?: number;
  day_low?: number;
  day_change_pct?: number | null;
  checks?: { id: string; label: string; detail: string; signal: -1 | 0 | 1 }[];
  buy?: { score: number; verdict: "supports" | "mixed" | "against" };
  sell?: { score: number; verdict: "supports" | "mixed" | "against" };
}

export interface TradeSummary {
  trades: number;
  open: number;
  win_rate?: number;
  avg_return_pct?: number;
  median_return_pct?: number;
  avg_r?: number;
  profit_factor?: number | null;
  avg_days?: number;
  reasons?: Record<ExitReason, number>;
}

export interface TradesBlock {
  signals: TradeSummary;    // trading the marked entries (model-check window)
  every_day: TradeSummary;  // same exits, entering on every bar (baseline)
  buy_hold_pct: number;
  range_signals: TradeSummary;    // the same, chart range only
  range_every_day: TradeSummary;
  range_buy_hold_pct: number;
  rules: {
    stop_atr: number; target_atr: number; horizon: number; horizon_mode: "bars" | "sessions";
    atr_basis: "bar" | "daily"; time_limit: boolean;
  };
}

export interface TargetResult {
  spec: TargetSpec;
  current: CurrentSignal | null;
  signals: EntrySignal[];
  stats: TargetStats;
  range_stats: RangeStats;
  trades: TradesBlock | null;
  open_trade: EntrySignal | null;
  importance: { group: string; weight: number }[];
}

/** Long-term BUY (a rule: [rebound AND reward >= min_rr x risk, in points] OR panic selling); the lot is held. */
export interface LongSpec {
  key: "long";
  label: string;
  setup: "rebound";
  min_rr: number;
  panic_rsi: number;       // panic selling: the stock's daily RSI(14) below this ...
  panic_vix: number;       // ... AND VIX at or above this
  reward_bars: number;     // reward = highest high of the last N bars - close
  risk_bars: number;       // risk = close - lowest low of the last N bars ...
  min_risk_atr: number;    // ... at least this x daily ATR
  cooldown: number;
  rule: string;
}

export interface LongSignal {
  time: number;
  date: string;
  setup: SetupName;
  in_range: boolean;
  entry: number;
  atr: number;
  reward: number;   // points up to the recent high
  risk: number;     // points down to the recent low
  rr: number;
  target: number;   // the recent high
  stop: number;     // the recent low
  panic: boolean;   // panic selling on this bar (daily RSI < panic_rsi AND VIX >= panic_vix)
  rsi: number | null;   // the daily RSI(14) the panic check used
  vix: number | null;   // the VIX close the panic check used
  /** The lot held to the last close (unrealized). */
  held: { price: number; return_pct: number; days: number };
  why?: DecisionWhy;
}

export interface LongCurrent extends LongSignal {
  rebound: boolean;   // the current K line is in the rebound setup
  signal: boolean;    // BUY L now
}

export interface LongSummaryPart {
  decisions: number;
  held: number;            // decisions with at least one bar since
  up: number;              // ... now above their entry
  up_rate: number | null;
  avg_return_pct: number | null;
  median_return_pct: number | null;
}

export interface LongResult {
  spec: LongSpec;
  current: LongCurrent | null;
  signals: LongSignal[];
  /** The panic-selling checks on the current K line. */
  panic_now: SetupExplain;
  summary: LongSummaryPart & {
    range: LongSummaryPart;
    rebound_bars: number;          // rebound-setup bars in the window
    panic_bars: number;            // panic-selling bars in the window
    panic_decisions: number;       // BUY L decisions made by the panic path
    buy_hold_pct: number | null;   // from the window start to the last close
    range_buy_hold_pct: number | null;
  };
}

export interface FactorRelation {
  factor: string;
  ticker: string;
  description: string;
  corr_window: number | null;
  corr_60d: number | null;
  beta: number | null;
  lead_corr: number | null;
}

export interface AnalysisResult {
  symbol: string;
  range: RangeKey;
  timeframe: Timeframe;
  intraday: boolean;
  extended: boolean;
  bar_unit: string;   // "trading days", "hourly bars", ...
  asof: string;
  /** The chart's own range (what the markers, range stats and highlighted decisions cover). */
  range_window: { start: string; end: string; bars: number; start_time: number };
  /** The longer model-check window (>= 1,260 bars) used for the verdict and AUC. */
  window: { start: string; end: string; bars: number; start_time: number; train_bars: number; retrain_every: number;
    years: number };
  method: {
    model: string; training: string; signal_rule: string; features: number; atr: string; factor_alignment: string;
  };
  sources: { stock: string; factors: string; factor_tickers: Record<string, string> };
  params: { tp_atr: number; sl_atr: number; tp_range: [number, number]; sl_range: [number, number] };
  /** $100 per BUY over each strategy's most recent decisions (null when there is no BUY). */
  simulation: Simulation | null;
  /** The actual dates the short-term model of this run learned from. */
  training: TrainingInfo;
  /** Price momentum of the last K lines (oldest first). */
  k_momentum: { date: string; close: number; rsi: number | null; macd_hist_atr: number | null }[];
  /** Server-side handle of this training for the Backtests page (/api/backtest/{run_id}). */
  run_id: string;
  /** The Backtests page's periods this training covers; out-of-sample decisions from backtest_earliest on. */
  backtest_periods?: BacktestPeriod[];
  backtest_earliest?: string;
  /** At which close would the current K line become a short-term / long-term BUY (null when it cannot be computed)? */
  projection: Projection | null;
  /** short = the short-term BUY (daily / weekly / 4-hour); null on 1-minute to 1-hour bars, where `daytrade` replaces it. */
  targets: Record<TargetKey, TargetResult | null>;
  /** The intraday day-trade strategy (1-minute to 1-hour bars only; null otherwise). */
  daytrade: DayTrade | null;
  long: LongResult;
  setups_now: Record<"rebound" | "trend" | "top", SetupExplain>;
  chase_atr: number;
  intraday_check: IntradayCheck;
  relations: FactorRelation[];
}

// ---------------------------------------------------------------- Portfolio Strategy (weekly DCA)

export type DcaSeriesKey = "portfolio" | "spy" | "qqq";
export type InvestMode = "dca" | "once";

export interface DcaSummary {
  buys: number;
  invested: number;
  value: number;
  profit: number;
  return_pct: number | null;        // profit / invested
  avg_annual_pct: number | null;    // plain average of the calendar years' returns (full years only ...)
  best_year: { year: number; return_pct: number } | null;
  worst_year: { year: number; return_pct: number } | null;
  annual_years: number;             // years averaged
  annual_partial: boolean;          // ... unless there was no full year: then the partial ones
  irr_pct: number | null;           // money-weighted annual return (XIRR of the weekly buys + final value)
  twr_annual_pct: number;           // time-weighted annual return of the mix itself
  max_drawdown_pct: number;         // of the time-weighted index
  max_drawdown_from: string;
  max_drawdown_to: string;
  max_drawdown_recovery: DcaRecovery | null;
  longest_underwater: DcaUnderwater | null;   // the longest time below a previous peak, however shallow
  worst_paper_loss: number;        // most negative value - invested (0 if never under water)
  worst_paper_loss_date: string | null;
  rebalances: number;               // rebalances done (0 without, or for a single holding)
  rebalance_traded: number;         // dollars sold (= bought) by them in all
}

export interface DcaYear {
  year: number;
  partial: boolean;                 // the window starts or ends inside this year
  added: number;                    // money put in during the year
  invested: number;                 // total by the year's last session
  value: number;                    // at the year's last session
  return_pct: number | null;        // the year's time-weighted return
  max_drawdown_pct: number;         // the year's worst pullback: largest fall from a peak inside the year
  max_drawdown_from: string | null; // its peak (the previous year's last close when the year started at the top)
  max_drawdown_to: string | null;   // its bottom; both null when the year never fell
  max_drawdown_recovery: DcaRecovery | null;
}

/** How a fall played out (calendar days). */
/** none = held as bought; yearly = back to the targets at the first close of every year; band = whenever a holding
 *  drifts more than `band` percentage points from its target (checked at every close). */
export type RebalanceMode = "none" | "yearly" | "band";

export interface DcaAllocation {
  date: string;                     // the window's last session
  value: number;                    // the whole mix
  rebalances: number;
  rebalance_traded: number;
  rows: {
    symbol: string;
    target_pct: number;             // the weight every buy used
    invested: number;               // dollars put into this holding
    shares: number;                 // held now, dividends reinvested (total-return prices)
    price: number;                  // last close
    value: number;
    now_pct: number;                // its share of the mix now
    drift_pct: number;              // now - target, in percentage points
    rebalanced: number;             // dollars rebalancing moved in (+) / took out (-)
    profit: number;                 // value - invested - rebalanced
    return_pct: number | null;
  }[];
}

export interface DcaRecovery {
  recovered: string | null;         // first session back at the peak's level; null = not yet
  fall_days: number;                // peak -> bottom
  recover_days: number | null;      // bottom -> back at the peak
  under_days: number;               // peak -> back (or -> the last session while still below)
}

export interface DcaUnderwater {
  from: string;                     // the peak
  bottom: string;                   // its deepest point
  recovered: string | null;         // back at the peak; null = still below
  days: number;                     // peak -> back (or -> the last session)
  depth_pct: number;
}

export interface DcaSeries { key: DcaSeriesKey; label: string; summary: DcaSummary; annual: DcaYear[] }

export interface DcaResult {
  /** dca = weekly buys (series) + a one-time comparison (lump); once = one purchase on the first day (series), no lump */
  mode: InvestMode;
  params: { holdings: { symbol: string; weight: number }[]; amount: number | null; years: number;
    weekday: string | null; lump: number | null; rebalance: RebalanceMode; band: number | null };
  /** Weekly plan only: the same total (or `lump`) bought once on the window's first session, held: mix / SPY / QQQ. */
  lump: null | {
    amount: number; same_as_dca: boolean; date: string;
    series: DcaSeries[];
    curve: { date: string[]; invested: number[] } & Record<DcaSeriesKey, number[]>;
    allocation: DcaAllocation;
  };
  /** The mix's holdings on the window's last session (no rebalancing, so the weights drift from the targets). */
  allocation: DcaAllocation;
  window: {
    start: string; end: string; sessions: number; years: number; requested_start: string; limited_by: string | null;
    /** baselines listed after the start, extended back with the index they track */
    extended: { symbol: string; proxy: string; name: string; until: string }[];
  };
  source: "alpaca" | "yahoo";   // Alpaca when the window starts in 2016 or later, Yahoo Finance for longer look-backs
  series: DcaSeries[];
  curve: { date: string[]; invested: number[] } & Record<DcaSeriesKey, number[]>;
  prices: string;
}

// ---------------------------------------------------------------- Portfolio Strategy: weights optimizer

export type OptGoal = "sharpe" | "value" | "drawdown" | "beat_spy";
/** How a drop is measured: the worst calendar-year loss, or the max peak-to-trough drawdown. */
export type DropMeasure = "year" | "peak";
export interface OptWeight { symbol: string; weight: number }

/** One weekly-DCA run, briefly. sharpe = annualized mean / std of the mix's daily time-weighted returns. */
export interface OptBrief {
  invested: number; value: number; profit: number; return_pct: number | null; avg_annual_pct: number | null;
  max_drawdown_pct: number; best_year: { year: number; return_pct: number } | null;
  worst_year: { year: number; return_pct: number } | null; sharpe: number;
}

export interface OptimizeResult {
  params: { symbols: string[]; amount: number; years: number; weekday: string; goal: OptGoal; mode: InvestMode;
    max_dd: number | null; measure: DropMeasure; rebalance: RebalanceMode; band: number | null };
  measure: DropMeasure;
  window: DcaResult["window"];
  tried: number;          // weight mixes scored
  how: string;            // "every mix in 5% steps ..." / "N random mixes ..."
  best: OptBrief & { weights: OptWeight[] };    // best over the whole window (the suggestion)
  equal: OptBrief & { weights: OptWeight[] };
  spy: OptBrief;                                // 100% SPY over the same window, bought the same way
  /** beat_spy: the max-drawdown limit (%, positive), whether it is SPY's own, whether any mix stayed within it */
  limit: { max_dd: number; from_spy: boolean; met: boolean } | null;
  /** The value / drawdown trade-off: mixes no other mix beats on both, smallest drawdown first. */
  frontier: { weights: OptWeight[]; value: number; vs_spy: number; max_drawdown_pct: number; worst_year_pct: number | null;
    sharpe: number }[];
  /** Weights picked on the first 70% of the window, then a fresh weekly DCA over the last 30% (null: window too short). */
  holdout: {
    train: { start: string; end: string }; test: { start: string; end: string };
    picked: OptWeight[];
    results: (OptBrief & { key: "picked" | "equal" | "spy" | "qqq"; label: string })[];
    metric: "sharpe" | "value" | "max_drawdown_pct";
    beat_equal: boolean;
    beat_spy_value: boolean;      // the picked weights made more than SPY in the test years
    beat_spy_drawdown: boolean;   // ... and fell no more than SPY
    limit: number | null;         // beat_spy: the drawdown limit used when picking (from the training part)
  } | null;
  source: "alpaca" | "yahoo";
  prices: string;
}

// ---------------------------------------------------------------- Day-trade strategy (intraday, flat by the close)

export type DaySide = "long" | "short";
export type DaySetup = "orb" | "pullback" | "vwap" | "reversal";
export type DayOutcome = "target" | "stop" | "close" | "pending";

export interface DaySignal {
  time: number; date: string; setup: DaySetup; in_range: boolean;
  prob: number | null; threshold: number | null;
  entry: number; target: number; stop: number;
  outcome: DayOutcome;
  status: "closed" | "open";
  return_pct: number | null;          // short: gains when the price falls; before costs
  exit?: { time: number; date: string; price: number; reason: DayOutcome };
}

export interface DayTradeSummary {
  trades: number; open: number; win_rate?: number; avg_return_pct?: number; avg_net_pct?: number;
  total_net_pct?: number; profit_factor?: number | null; reasons?: Record<"target" | "stop" | "close", number>;
  cost_bps?: number;
}

export interface DayCurrent {
  date: string; time: number; prob: number | null; threshold: number | null; base_rate: number | null;
  setup: DaySetup | ""; ml_signal: boolean; entry_window: boolean; signal: boolean;
  entry: number; target: number; stop: number; atr: number;
}

export interface DayTradeSide {
  key: DaySide; label: string;
  signals: DaySignal[];
  stats: {
    reliable: boolean; verdict: string; base_rate: number | null; auc: number | null; signals: number;
    resolved: number; hits: number; hit_rate: number | null; folds: number; setup_bars: number;
    by_setup: Record<DaySetup, { resolved: number; hits: number; avg_return_pct: number | null }>;
  };
  trades: { signals: DayTradeSummary; setup_only: DayTradeSummary; range_signals: DayTradeSummary };
  current: DayCurrent | null;
  importance: { group: string; weight: number }[];
  open: DaySignal | null;
}

export interface DaySpan { start: string; end: string; rows: number; sessions: number; predicts_from: string }

export type DayTrade =
  | { available: false; reason: string }
  | {
      available: true;
      spec: { tp_atr: number; sl_atr: number; first_entry: string; last_entry: string; close_by: string;
        cooldown_min: number; cost_bps: number; train_sessions: number; retrain_sessions: number;
        setups: Record<DaySetup, string>; labels: Record<DaySide, string> };
      sides: Record<DaySide, DayTradeSide>;
      window: { start: string; end: string; bars: number; sessions: number };
      range_window: { start: string; end: string; bars: number };
      training: Record<DaySide, { first: DaySpan | null; current: DaySpan | null; folds: number }>;
      features: number;
    };
