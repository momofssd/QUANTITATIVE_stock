"""Inputs for the browser-side ML analysis (frontend/src/ml/): the last bars of one interval with the VIX per bar.

The server only loads data; features, labels, training and prediction run in the browser (a Web Worker), so the
analysis costs the server nothing but the bar download.

VIX per bar, never from the future of that bar:
  daily / weekly / monthly  the VIX close of the bar's own period (known by the bar's close)
  intraday                  the previous session's VIX close (today's close is not known during the session)
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from ..core.errors import ApiError
from ..core.timeutil import EARLIEST, et_epoch, now_et
from .bars_service import TIMEFRAME_MINUTES, _load_vix, fetch_frame, vix_column, warmup_days

TRAIN_BARS = 3000      # K lines the model learns from (fewer if the history is shorter)
HORIZON = 20           # y = close HORIZON K lines ahead
WARMUP = 220           # SMA 200 + its angle + ATR before the first training row
MAX_LOAD = TRAIN_BARS + HORIZON + WARMUP + 1   # + the current K line


async def ml_data(symbol: str, tf: str, extended: bool) -> dict:
    if tf not in TIMEFRAME_MINUTES:
        raise ApiError(400, f"Unknown interval '{tf}'.")
    tf_min = TIMEFRAME_MINUTES[tf]
    intraday = tf_min < 1440
    start = EARLIEST
    if intraday:
        start = max(now_et() - pd.Timedelta(days=warmup_days(tf_min, int(MAX_LOAD * 1.15), extended)), EARLIEST)
    df, session, _ = await fetch_frame(symbol, tf, start, None, extended and intraday)
    if df.empty:
        raise ApiError(404, f"No {tf} bars for {symbol}.")
    df, session = df.iloc[-MAX_LOAD:], session.iloc[-MAX_LOAD:]
    vix_daily = await _load_vix(pd.Timestamp(session.iloc[0]))     # session = naive ET dates; loads 10 days earlier
    if intraday:
        if vix_daily is None or vix_daily.empty:
            vix = [None] * len(df)
        else:
            days = pd.DatetimeIndex(session.to_numpy())
            pos = vix_daily.index.searchsorted(days, side="left") - 1          # last close BEFORE the session
            vals = vix_daily.to_numpy(dtype=float)
            vix = [float(vals[p]) if p >= 0 else None for p in pos]
    else:
        col = vix_column(vix_daily, session, tf_min)
        vix = [None if pd.isna(v) else float(v) for v in col]
    et = df.index.tz_convert("America/New_York")
    fmt = "%Y-%m-%d %H:%M" if intraday else "%Y-%m-%d"
    return {
        "symbol": symbol, "timeframe": tf, "extended": bool(extended and intraday),
        "horizon": HORIZON, "train_bars": TRAIN_BARS, "warmup": WARMUP,
        "time": [int(t) for t in et_epoch(df.index)],
        "date": list(et.strftime(fmt)),
        "open": [float(v) for v in df["open"]], "high": [float(v) for v in df["high"]],
        "low": [float(v) for v in df["low"]], "close": [float(v) for v in df["close"]],
        "vix": vix,
        "vix_rule": "previous session's VIX close" if intraday else "VIX close of the bar's own period",
    }


# ------------------------------------------------------------------------------------------- Analysis
# The "Analysis" button (frontend/src/ml/signal/): binary targets "the high reaches close + m x ATR within the next
# FORWARD_LOOKBACK K lines". Completed K lines only; VIX features from the daily VIX available at each bar.
# Training itself (sample caps, ATR targets, models) is configured in frontend/src/ml/signal/config.ts.

HISTORICAL_SCAN_LIMIT = 5000   # completed K lines scanned (warm-up K lines are extra and not counted)
FORWARD_LOOKBACK = 10          # outcome window, K lines
SIGNAL_WARMUP = 260            # SMA 200, its 10-K slope and slope change, 120-K percentiles, RSI / ATR seeds
SIGNAL_LOAD = SIGNAL_WARMUP + HISTORICAL_SCAN_LIMIT
VIX_HISTORY_DAYS = 420         # daily VIX before the first bar: SMA 60 and the 252-day percentile
VIX_SPIKE = 15.0               # a daily VIX jump of at least this % counts as a spike
VIX_SPIKE_CAP = 60
REGULAR_CLOSE = pd.Timedelta(hours=16)

# kept for older imports
SIGNAL_HORIZON = FORWARD_LOOKBACK
SIGNAL_TRAIN = 3000


def bar_end(index_utc: pd.DatetimeIndex, session: pd.Series, tf_min: int) -> pd.DatetimeIndex:
    """When each bar is complete (ET, tz-aware): intraday = start + interval; daily = 16:00 of its session;
    weekly = 16:00 of that week's Friday; monthly = 16:00 of the month's last weekday."""
    if tf_min < 1440:
        return index_utc.tz_convert("America/New_York") + pd.Timedelta(minutes=tf_min)
    days = pd.DatetimeIndex(session.to_numpy())
    if tf_min >= TIMEFRAME_MINUTES["1Month"]:
        days = days + pd.offsets.BMonthEnd(0)
    elif tf_min >= TIMEFRAME_MINUTES["1Week"]:
        days = days + pd.to_timedelta((4 - days.dayofweek).clip(min=0), unit="D")
    return (days + REGULAR_CLOSE).tz_localize("America/New_York")


VIX_KEYS = ("vix", "vix_chg", "vix_chg5", "vix_dist20", "vix_dist60", "vix_slope", "vix_slope20", "vix_pct",
            "vix_spike_age")


def vix_features(vix: pd.Series | None, session: pd.Series, tf_min: int) -> dict[str, list]:
    """Per bar, from the latest daily VIX close available at that bar (same rule as ml_data):
      vix            the close
      vix_chg        % change vs the previous close;   vix_chg5   % change over 5 closes
      vix_dist20/60  % distance from its daily SMA 20 / SMA 60
      vix_slope      points per day over 5 days;        vix_slope20  the SMA 20's change per day over 5 days
      vix_pct        percentile of the close within the last 252 closes (0-100)
      vix_spike_age  closes since the last daily jump >= VIX_SPIKE % (capped at VIX_SPIKE_CAP)
    None where unavailable."""
    n = len(session)
    if vix is None or vix.empty or n == 0:
        return {k: [None] * n for k in VIX_KEYS}
    days = pd.DatetimeIndex(session.to_numpy())
    if tf_min < 1440:
        pos = vix.index.searchsorted(days, side="left") - 1             # last close BEFORE the session
    else:
        ends = days
        if tf_min >= TIMEFRAME_MINUTES["1Month"]:
            ends = ends + pd.offsets.MonthEnd(0)
        elif tf_min >= TIMEFRAME_MINUTES["1Week"]:
            ends = ends + pd.to_timedelta(6 - ends.dayofweek, unit="D")
        pos = vix.index.searchsorted(ends, side="right") - 1
    v = vix.to_numpy(dtype=float)
    s20 = vix.rolling(20).mean().to_numpy(dtype=float)
    s60 = vix.rolling(60).mean().to_numpy(dtype=float)
    pctl = vix.rolling(252, min_periods=60).apply(lambda w: (w[:-1] < w[-1]).mean() * 100 if len(w) > 1 else np.nan,
                                                  raw=True).to_numpy(dtype=float)
    jump = np.r_[np.nan, (v[1:] / v[:-1] - 1) * 100]
    age = np.full(len(v), np.nan)
    last = -1
    for i, j in enumerate(jump):
        if not np.isnan(j) and j >= VIX_SPIKE:
            last = i
        age[i] = min(i - last, VIX_SPIKE_CAP) if last >= 0 else VIX_SPIKE_CAP

    def ok(x: float) -> float | None:
        return None if x is None or np.isnan(x) else float(x)

    out: dict[str, list] = {k: [] for k in VIX_KEYS}
    for p in pos:
        if p < 0:
            for k in VIX_KEYS:
                out[k].append(None)
            continue
        out["vix"].append(ok(v[p]))
        out["vix_chg"].append(ok((v[p] / v[p - 1] - 1) * 100) if p >= 1 else None)
        out["vix_chg5"].append(ok((v[p] / v[p - 5] - 1) * 100) if p >= 5 else None)
        out["vix_dist20"].append(ok((v[p] / s20[p] - 1) * 100))
        out["vix_dist60"].append(ok((v[p] / s60[p] - 1) * 100))
        out["vix_slope"].append(ok((v[p] - v[p - 5]) / 5) if p >= 5 else None)
        out["vix_slope20"].append(ok((s20[p] - s20[p - 5]) / 5) if p >= 5 else None)
        out["vix_pct"].append(ok(pctl[p]))
        out["vix_spike_age"].append(ok(age[p]))
    return out


async def signal_data(symbol: str, tf: str, extended: bool) -> dict:
    if tf not in TIMEFRAME_MINUTES:
        raise ApiError(400, f"Unknown interval '{tf}'.")
    tf_min = TIMEFRAME_MINUTES[tf]
    intraday = tf_min < 1440
    start = EARLIEST
    if intraday:
        start = max(now_et() - pd.Timedelta(days=warmup_days(tf_min, int((SIGNAL_LOAD + 1) * 1.15), extended)),
                    EARLIEST)
    df, session, _ = await fetch_frame(symbol, tf, start, None, extended and intraday)
    if df.empty:
        raise ApiError(404, f"No {tf} bars for {symbol}.")
    done = bar_end(df.index, session, tf_min) <= now_et()        # the forming K line is never used
    dropped = int((~done).sum())
    df, session = df[done], session[done]
    if df.empty:
        raise ApiError(404, f"No completed {tf} bars for {symbol} yet.")
    df, session = df.iloc[-SIGNAL_LOAD:], session.iloc[-SIGNAL_LOAD:]
    vix_daily = await _load_vix(pd.Timestamp(session.iloc[0]) - pd.Timedelta(days=VIX_HISTORY_DAYS))
    vf = vix_features(vix_daily, session, tf_min)
    et = df.index.tz_convert("America/New_York")
    fmt = "%Y-%m-%d %H:%M" if intraday else "%Y-%m-%d"
    n_vix = sum(v is not None for v in vf["vix"])
    vol = df["volume"].to_numpy(dtype=float) if "volume" in df else np.full(len(df), np.nan)
    return {
        "symbol": symbol, "timeframe": tf, "extended": bool(extended and intraday), "intraday": intraday,
        "horizon": FORWARD_LOOKBACK, "scan_limit": HISTORICAL_SCAN_LIMIT, "warmup": SIGNAL_WARMUP,
        "time": [int(t) for t in et_epoch(df.index)],
        "date": list(et.strftime(fmt)),
        "open": [float(v) for v in df["open"]], "high": [float(v) for v in df["high"]],
        "low": [float(v) for v in df["low"]], "close": [float(v) for v in df["close"]],
        "volume": [None if np.isnan(v) else float(v) for v in vol],
        **vf,
        "vix_rule": "previous session's VIX close" if intraday else "VIX close of the bar's own period",
        "vix_available": round(n_vix / len(df), 4),
        "dropped_incomplete": dropped,
    }
