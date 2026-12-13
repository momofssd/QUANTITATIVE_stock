"""K lines for the strategy backtest (frontend/src/strategy/): the last completed K lines of one interval.

The server only loads data; indicators, signals and trade simulation run in the browser, so a backtest costs the
server nothing but the bar download. The forming K line is never included: a signal needs its K line's close.

VIX per K line, never from its future (for the "VIX jumps" entry condition):
  daily / weekly / monthly  the VIX close of the K line's own period (known by the K line's close)
  intraday                  the close of the last Yahoo intraday VIX bar (same interval; hourly for 4-hour K lines)
                            that ended by the K line's close. Yahoo keeps 1m ~29 days, 5m-30m 60 days, 1h 730 days:
                            older K lines get no VIX (the condition never holds there; vix_from says where it starts)
  vix_chg{1,3,5}            % change of that value vs the value 1 / 3 / 5 K lines before
"""
from __future__ import annotations

import asyncio
import logging
import time

import numpy as np
import pandas as pd

from ..core.errors import ApiError
from ..core.timeutil import EARLIEST, et_epoch, now_et
from ..yahoo_api import client as yahoo
from .bars_service import TIMEFRAME_MINUTES, _load_vix, fetch_frame, warmup_days

log = logging.getLogger(__name__)

HISTORY_LIMIT = 5000           # completed K lines backtested by default (the warm-up K lines are extra)
MAX_LIMIT = 20000              # the most a caller may ask for (10 years of 1-hour K lines is ~17,600)
WARMUP = 60                    # Bollinger 20, SMA 21, RSI / ATR 14 seeds before the first backtested K line
LOAD = WARMUP + HISTORY_LIMIT  # K lines loaded by default
REGULAR_CLOSE = pd.Timedelta(hours=16)
VIX_LOOKBACKS = (1, 3, 5)      # K lines
VIX_YAHOO = {"1Min": "1m", "5Min": "5m", "15Min": "15m", "30Min": "30m", "1Hour": "1h", "4Hour": "1h"}
VIX_STALE = pd.Timedelta(days=4)   # an intraday VIX value older than this (a hole in Yahoo's data) is not used
# a load is reused until the next K line completes (at most CACHE_MAX_AGE): pressing Back Test again, the hover on the
# current K line and the Benchmark then cost Alpaca nothing (its free plan allows 200 requests a minute)
CACHE_MAX_AGE = 10 * 60        # seconds
CACHE_SIZE = 64                # loads kept (oldest dropped first)
_cache: dict[tuple, tuple[float, dict]] = {}          # key -> (fresh until, epoch seconds; the response)
_loading: dict[tuple, asyncio.Future] = {}            # key -> the load in progress (the same request waits for it)
VIX_LABEL = {"1m": "1-minute", "5m": "5-minute", "15m": "15-minute", "30m": "30-minute", "1h": "hourly"}


def vix_daily_levels(vix: pd.Series | None, session: pd.Series, tf_min: int) -> np.ndarray:
    """Daily+ K lines: the VIX close of the K line's own period (day / week / month). NaN where unavailable."""
    n = len(session)
    if vix is None or vix.empty or n == 0:
        return np.full(n, np.nan)
    ends = pd.DatetimeIndex(session.to_numpy())
    if tf_min >= TIMEFRAME_MINUTES["1Month"]:
        ends = ends + pd.offsets.MonthEnd(0)
    elif tf_min >= TIMEFRAME_MINUTES["1Week"]:
        ends = ends + pd.to_timedelta(6 - np.asarray(ends.dayofweek), unit="D")
    pos = vix.index.searchsorted(ends, side="right") - 1
    v = vix.to_numpy(dtype=float)
    return np.where(pos >= 0, v[np.clip(pos, 0, None)], np.nan)


def vix_intraday_levels(vix: pd.Series | None, step_min: int, index_utc: pd.DatetimeIndex, tf_min: int) -> np.ndarray:
    """Intraday K lines: the close of the last VIX bar (`step_min` long, indexed by start) that ended by the K line's
    close. NaN before Yahoo's data starts or after a hole longer than VIX_STALE."""
    n = len(index_utc)
    if vix is None or vix.empty or n == 0:
        return np.full(n, np.nan)
    vix_end = vix.index + pd.Timedelta(minutes=step_min)
    bar_end = index_utc.tz_convert("UTC") + pd.Timedelta(minutes=tf_min)
    pos = vix_end.searchsorted(bar_end, side="right") - 1
    ok = pos >= 0
    safe = np.clip(pos, 0, None)
    ok &= np.asarray(bar_end - vix_end[safe]) <= VIX_STALE.to_timedelta64()
    return np.where(ok, vix.to_numpy(dtype=float)[safe], np.nan)


def vix_inputs(levels: np.ndarray) -> dict[str, list]:
    """Per K line: its VIX level and the % change vs the level VIX_LOOKBACKS K lines earlier. None where unavailable."""
    out: dict[str, list] = {"vix": [round(float(x), 4) if np.isfinite(x) else None for x in levels]}
    for k in VIX_LOOKBACKS:
        before = np.full(len(levels), np.nan)
        before[k:] = levels[:-k] if k < len(levels) else before[k:]
        with np.errstate(divide="ignore", invalid="ignore"):
            chg = (levels / before - 1) * 100
        out[f"vix_chg{k}"] = [round(float(x), 4) if np.isfinite(x) else None for x in chg]
    return out


async def _load_vix_intraday(interval: str) -> pd.Series | None:
    """Intraday VIX from Yahoo, or None if unavailable (the backtest still runs; the VIX condition never holds)."""
    try:
        return await asyncio.to_thread(yahoo.fetch_vix_intraday, interval)
    except Exception as exc:  # noqa: BLE001 - VIX is optional
        log.warning("intraday VIX unavailable: %s", exc)
        return None


def bar_end(index_utc: pd.DatetimeIndex, session: pd.Series, tf_min: int) -> pd.DatetimeIndex:
    """When each bar is complete (ET, tz-aware): intraday = start + interval; daily = 16:00 of its session;
    weekly = 16:00 of that week's Friday; monthly = 16:00 of the month's last weekday."""
    if tf_min < 1440:
        return index_utc.tz_convert("America/New_York") + pd.Timedelta(minutes=tf_min)
    days = pd.DatetimeIndex(session.to_numpy())
    if tf_min >= TIMEFRAME_MINUTES["1Month"]:
        days = days + pd.offsets.BMonthEnd(0)
    elif tf_min >= TIMEFRAME_MINUTES["1Week"]:
        days = days + pd.to_timedelta(np.clip(4 - np.asarray(days.dayofweek), 0, None), unit="D")
    return (days + REGULAR_CLOSE).tz_localize("America/New_York")


async def strategy_data(symbol: str, tf: str, extended: bool, limit: int = HISTORY_LIMIT) -> dict:
    """The completed K lines (cached: the same request is answered from memory until the next K line completes)."""
    if tf not in TIMEFRAME_MINUTES:
        raise ApiError(400, f"Unknown interval '{tf}'.")
    if not 100 <= limit <= MAX_LIMIT:
        raise ApiError(400, f"limit must be 100-{MAX_LIMIT}.")
    key = (symbol, tf, bool(extended), limit)
    hit = _cache.get(key)
    if hit is not None and time.time() < hit[0]:
        return hit[1]
    pending = _loading.get(key)
    if pending is not None:                     # the same load is already running: share it
        return await asyncio.shield(pending)
    fut: asyncio.Future = asyncio.get_running_loop().create_future()
    _loading[key] = fut
    try:
        out, fresh_until = await _strategy_data(symbol, tf, extended, limit)
    except BaseException as exc:
        fut.set_exception(exc)
        fut.exception()                         # retrieved: no "never retrieved" warning when nobody waited
        raise
    finally:
        _loading.pop(key, None)
    _cache[key] = (fresh_until, out)
    while len(_cache) > CACHE_SIZE:
        _cache.pop(next(iter(_cache)))
    fut.set_result(out)
    return out


async def _strategy_data(symbol: str, tf: str, extended: bool, limit: int) -> tuple[dict, float]:
    """The response, and until when (epoch seconds) it stays current: the end of the K line still forming."""
    load = WARMUP + limit
    tf_min = TIMEFRAME_MINUTES[tf]
    intraday = tf_min < 1440
    start = EARLIEST
    if intraday:
        start = max(now_et() - pd.Timedelta(days=warmup_days(tf_min, int((load + 1) * 1.15), extended)), EARLIEST)
    df, session, _ = await fetch_frame(symbol, tf, start, None, extended and intraday)
    if df.empty:
        raise ApiError(404, f"No {tf} bars for {symbol}.")
    ends = bar_end(df.index, session, tf_min)
    now = now_et()
    done = ends <= now        # the forming K line is never used
    dropped = int((~done).sum())
    # current until the forming K line completes (none forming: until a new one may have started)
    fresh_until = time.time() + CACHE_MAX_AGE
    if dropped:
        fresh_until = min(fresh_until, time.time() + max(1.0, (ends[~done].min() - now).total_seconds()))
    df, session = df[done], session[done]
    if df.empty:
        raise ApiError(404, f"No completed {tf} bars for {symbol} yet.")
    df, session = df.iloc[-load:], session.iloc[-load:]
    et = df.index.tz_convert("America/New_York")
    fmt = "%Y-%m-%d %H:%M" if intraday else "%Y-%m-%d"
    if intraday:
        yi = VIX_YAHOO[tf]
        levels = vix_intraday_levels(await _load_vix_intraday(yi), yahoo.VIX_INTRADAY[yi], df.index, tf_min)
        vix_source = f"Yahoo {VIX_LABEL[yi]} VIX"
    else:
        levels = vix_daily_levels(await _load_vix(pd.Timestamp(session.iloc[0]) - pd.Timedelta(days=15)), session, tf_min)
        vix_source = "Yahoo daily VIX"
    have = np.flatnonzero(np.isfinite(levels))
    vix = vix_inputs(levels)
    return {
        "symbol": symbol, "timeframe": tf, "extended": bool(extended and intraday), "intraday": intraday,
        "limit": limit,
        "time": [int(t) for t in et_epoch(df.index)],
        "date": list(et.strftime(fmt)),
        "open": [float(v) for v in df["open"]], "high": [float(v) for v in df["high"]],
        "low": [float(v) for v in df["low"]], "close": [float(v) for v in df["close"]],
        "volume": [float(v) for v in df["volume"]],
        **vix,
        "vix_rule": "last VIX close by the K line's close" if intraday else "VIX close of the K line's own period",
        "vix_source": vix_source,
        "vix_from": et[have[0]].strftime(fmt) if len(have) else None,
        "dropped_incomplete": dropped,
    }, fresh_until
