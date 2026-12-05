/**
 * Analysis / Backtest settings in one place (the server's HISTORICAL_SCAN_LIMIT, FORWARD_LOOKBACK and warm-up live in
 * backend/app/services/ml_service.py and arrive with the data).
 * Changing anything here changes the cache key (CONFIG_VERSION below), so stale results are never reused.
 */
export const ML_CONFIG = {
  /** completed K lines the server scans (warm-up K lines are extra); informational - the server enforces it */
  HISTORICAL_SCAN_LIMIT: 5000,
  /** training rows per model (the most recent ones before the period it is evaluated on) */
  MAX_TRAINING_SAMPLES: 3000,
  /** share of the eligible K lines used for training (capped at MAX_TRAINING_SAMPLES); the rest is split evenly
   *  between validation and test */
  TRAIN_SHARE: 0.7,
  ATR_PERIOD: 14,
  ATR_TARGETS: [1.5, 2, 2.5, 3] as const,
  /** windows of the rolling "historical percentile" inputs, K lines */
  PERCENTILE_WINDOW: 120,
  /** inputs kept per model after the in-fold filters (missing / low variance / mutual information / correlation) */
  MAX_FEATURES: 25,
  /** two inputs with |rank correlation| above this are redundant: the one with less mutual information is dropped */
  MAX_CORRELATION: 0.9,
  /** "high probability" = the top share of the out-of-fold validation predictions */
  TOP_SHARE: 0.2,
  /** fewer eligible K lines than this and the analysis refuses to run */
  MIN_ELIGIBLE: 600,
  /** inputs examined for optimal ranges / setups / ALE (the most important ones, per target) */
  DISCOVERY_FEATURES: 25,
  ALE_FEATURES: 8,
} as const;

export const CONFIG_VERSION = "cfg-1";
