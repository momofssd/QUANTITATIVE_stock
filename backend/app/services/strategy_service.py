"""K lines for the strategy backtest (frontend/src/strategy/): the last completed K lines of one interval.

The server only loads data; indicators, signals and trade simulation run in the browser, so a backtest costs the
server nothing but the bar download. The forming K line is never included: a signal needs its K line's close.

VIX per K line, never from its future (for the "VIX jumps" entry condition):
  daily / weekly / monthly  the VIX close of the K line's own period (known by the K line's close)
  intraday                  the previous session's VIX close (the session's own close is not known yet)
  vix_chg{1,3,5}            % change of that close vs the VIX close 1 / 3 / 5 sessions before it
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from ..core.errors import ApiError
from ..core.timeutil import EARLIEST, et_epoch, now_et
from .bars_service import TIMEFRAME_MINUTES, _load_vix, fetch_frame, warmup_days

HISTORY_LIMIT = 5000           # completed K lines backtested (the warm-up K lines are extra)
WARMUP = 60                    # Bollinger 20, SMA 21, RSI / ATR 14 seeds before the first backtested K line
LOAD = WARMUP + HISTORY_LIMIT
REGULAR_CLOSE = pd.Timedelta(hours=16)
VIX_LOOKBACKS = (1, 3, 5)      # sessions


def vix_inputs(vix: pd.Series | None, session: pd.Series, tf_min: int) -> dict[str, list]:
    """Per K line: the latest VIX close known at its close (see the module notes) and its % change over
    VIX_LOOKBACKS sessions. None where unavailable."""
    n = len(session)
    keys = ["vix", *(f"vix_chg{k}" for k in VIX_LOOKBACKS)]
    if vix is None or vix.empty or n == 0:
        return {k: [None] * n for k in keys}
    days = pd.DatetimeIndex(session.to_numpy())
    if tf_min < 1440:
        pos = vix.index.searchsorted(days, side="left") - 1                 # last close BEFORE the session
    else:
        ends = days
        if tf_min >= TIMEFRAME_MINUTES["1Month"]:
            ends = ends + pd.offsets.MonthEnd(0)
        elif tf_min >= TIMEFRAME_MINUTES["1Week"]:
            ends = ends + pd.to_timedelta(6 - ends.dayofweek, unit="D")
        pos = vix.index.searchsorted(ends, side="right") - 1                # the period's own last close
    v = vix.to_numpy(dtype=float)

    def at(p: int) -> float | None:
        return float(v[p]) if p >= 0 and np.isfinite(v[p]) else None

    out: dict[str, list] = {k: [] for k in keys}
    for p in pos:
        now = at(p)
        out["vix"].append(now)
        for k in VIX_LOOKBACKS:
            before = at(p - k) if p - k >= 0 else None
            out[f"vix_chg{k}"].append(round((now / before - 1) * 100, 4) if now is not None and before else None)
    return out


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


async def strategy_data(symbol: str, tf: str, extended: bool) -> dict:
    if tf not in TIMEFRAME_MINUTES:
        raise ApiError(400, f"Unknown interval '{tf}'.")
    tf_min = TIMEFRAME_MINUTES[tf]
    intraday = tf_min < 1440
    start = EARLIEST
    if intraday:
        start = max(now_et() - pd.Timedelta(days=warmup_days(tf_min, int((LOAD + 1) * 1.15), extended)), EARLIEST)
    df, session, _ = await fetch_frame(symbol, tf, start, None, extended and intraday)
    if df.empty:
        raise ApiError(404, f"No {tf} bars for {symbol}.")
    done = bar_end(df.index, session, tf_min) <= now_et()        # the forming K line is never used
    dropped = int((~done).sum())
    df, session = df[done], session[done]
    if df.empty:
        raise ApiError(404, f"No completed {tf} bars for {symbol} yet.")
    df, session = df.iloc[-LOAD:], session.iloc[-LOAD:]
    vix = vix_inputs(await _load_vix(pd.Timestamp(session.iloc[0]) - pd.Timedelta(days=15)), session, tf_min)
    et = df.index.tz_convert("America/New_York")
    fmt = "%Y-%m-%d %H:%M" if intraday else "%Y-%m-%d"
    return {
        "symbol": symbol, "timeframe": tf, "extended": bool(extended and intraday), "intraday": intraday,
        "limit": HISTORY_LIMIT,
        "time": [int(t) for t in et_epoch(df.index)],
        "date": list(et.strftime(fmt)),
        "open": [float(v) for v in df["open"]], "high": [float(v) for v in df["high"]],
        "low": [float(v) for v in df["low"]], "close": [float(v) for v in df["close"]],
        **vix,
        "vix_rule": "previous session's VIX close" if intraday else "VIX close of the K line's own period",
        "dropped_incomplete": dropped,
    }
