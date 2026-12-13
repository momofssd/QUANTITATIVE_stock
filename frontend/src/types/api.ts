/** Shapes of the backend's JSON responses and live WebSocket messages. */

export type Timeframe = "1Min" | "5Min" | "15Min" | "30Min" | "1Hour" | "4Hour" | "1Day" | "1Week" | "1Month";
export type RangeKey = "1D" | "5D" | "1M" | "3M" | "6M" | "YTD" | "1Y" | "2Y" | "3Y" | "5Y" | "10Y" | "MAX" | "CUSTOM";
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
  sma: [number, number, number] | [number, number, number, number];
  ema: [number, number] | [number, number, number];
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
  // sma4: when four SMA lengths were asked for (the index signature covers it)
  ema1: (number | null)[];
  ema2: (number | null)[];
  // ema3: only when three EMA lengths were asked for (the index signature covers it)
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
