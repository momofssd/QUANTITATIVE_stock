"""Long-term BUY ("BUY L"): buy a rebound when the reward is high against the risk, or buy into panic selling, then
hold.

A rule on past prices only, not a model: there is no success label. A long-term lot has no sell rule yet, so the
backtest judges these BUYs by the lots' unrealized gain / loss at the last close (quant/portfolio.py).

At bar t, in price points:
  reward_t = highest high of the last REWARD_BARS bars - close_t       (the way back up to the recent high)
  risk_t   = close_t - lowest low of the last RISK_BARS bars           (the way down to the rebound's low),
             at least MIN_RISK_ATR x daily ATR (a close right on the low still risks something)
  panic_t  = the stock's daily RSI(14) < 30 AND VIX >= 25 (oversold while the market is afraid: panic selling)
  BUY L    = [rebound setup (quant/setups.py) AND reward_t >= min_rr x risk_t] OR panic_t, at most one per cooldown

The panic path exists because the rebound path cannot fire at a sharp V-bottom: its easing signs appear only after
the turn, and by then the bounce has moved the close far off the low, so reward / risk drops under 2. Panic is judged
on DAILY data on every interval (5-minute RSI dips are not panic selling): on daily bars the same day, on weekly bars
any panic day in the week, intraday the first bar of the session after a panic day (the panic close is only known at
the close).

Settings are fixed in advance, not tuned on any stock: 60 bars (about three months of daily bars) for the recent high,
20 bars (a month) for the rebound's low, 2 : 1 reward : risk; RSI 30 and VIX 25 are the textbook oversold / elevated-
fear levels. Checked on 68 stocks / ETFs, 2016-2026: the panic BUYs' 60-day return beat buying on any day at the same
VIX level in both 2016-2020 and 2021-2026; the cost is depth - about 1 in 6 fell another 20% before recovering.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from . import features as qf
from .setups import rsi

REWARD_BARS = 60
RISK_BARS = 20
MIN_RISK_ATR = 0.5
MIN_RR = 2.0
SETUP = "rebound"
PANIC = "panic"
PANIC_RSI = 30.0
PANIC_VIX = 25.0


@dataclass
class Levels:
    """Per bar: the recent high and low, reward and risk (price points) and reward / risk (NaN until known)."""
    top: np.ndarray
    bottom: np.ndarray
    reward: np.ndarray
    risk: np.ndarray
    rr: np.ndarray


def levels(high: np.ndarray, low: np.ndarray, close: np.ndarray, atr_v: np.ndarray) -> Levels:
    top = pd.Series(high).rolling(REWARD_BARS, min_periods=REWARD_BARS).max().to_numpy(dtype=float)
    bottom = pd.Series(low).rolling(RISK_BARS, min_periods=RISK_BARS).min().to_numpy(dtype=float)
    reward = np.maximum(top - close, 0.0)
    with np.errstate(invalid="ignore"):
        risk = np.maximum(close - bottom, MIN_RISK_ATR * atr_v)
        rr = np.where(risk > 0, reward / risk, np.nan)
    return Levels(top, bottom, reward, risk, rr)


def panic_daily(daily_close: pd.Series, vix: pd.Series) -> pd.DataFrame:
    """Per trading day (daily_close's naive-date index): daily RSI(14), the VIX close (latest known on that date)
    and the panic flag."""
    r = rsi(daily_close)
    v = qf.align(vix.rename("vix").to_frame(), pd.DatetimeIndex(daily_close.index), "same")["vix"].to_numpy()
    out = pd.DataFrame({"rsi": r.to_numpy(dtype=float), "vix": v.astype(float)}, index=daily_close.index)
    out["panic"] = (out["rsi"] < PANIC_RSI) & (out["vix"] >= PANIC_VIX)
    return out


def panic_bars(days: pd.DataFrame, bar_dates: pd.DatetimeIndex, mode: str) -> pd.DataFrame:
    """panic_daily() mapped onto the analysed bars (bar_dates = each bar's ET date): rsi / vix / panic per bar.
      same      daily bars: that day
      week_end  weekly bars: the week's last day for rsi / vix; panic if ANY day of the week was a panic day
      previous  intraday: the previous day's values; panic only on the session's first bar (one BUY per panic day)"""
    out = qf.align(days, bar_dates, mode)
    if mode == "week_end":
        cs = days["panic"].astype(int).cumsum()
        idx = pd.DatetimeIndex(days.index)
        bd = pd.DatetimeIndex(bar_dates)
        hi = idx.searchsorted(bd + pd.Timedelta(days=6), side="right")
        lo = idx.searchsorted(bd, side="left")
        csv = np.concatenate([[0], cs.to_numpy()])
        out["panic"] = (csv[hi] - csv[lo]) > 0
    elif mode == "previous":
        d = np.asarray(bar_dates, dtype="datetime64[ns]")
        first = np.r_[True, d[1:] != d[:-1]]   # the session's first bar
        out["panic"] = (out["panic"] == True).to_numpy() & first   # noqa: E712 - NaN (no earlier day) -> False
    out["panic"] = (out["panic"] == True).astype(bool)   # noqa: E712
    return out


def qualifies(in_setup: bool, rr: float, panic: bool, min_rr: float = MIN_RR) -> bool:
    return bool(panic or (in_setup and np.isfinite(rr) and rr >= min_rr))


def decisions(in_setup: np.ndarray, rr: np.ndarray, min_rr: float, start: int, end: int, cooldown: int,
              panic: np.ndarray | None = None) -> list[int]:
    """BUY L bars in [start, end): (in the rebound setup AND reward / risk >= min_rr) OR panic selling, at most one
    per cooldown."""
    out, last = [], -10**9
    for i in range(start, end):
        if i - last <= cooldown or not qualifies(in_setup[i], rr[i], panic is not None and panic[i], min_rr):
            continue
        last = i
        out.append(i)
    return out


def rule_text(min_rr: float = MIN_RR) -> str:
    return (f"[Rebound setup AND reward >= {min_rr:g}x risk (reward = {REWARD_BARS}-bar high - close; "
            f"risk = close - {RISK_BARS}-bar low, at least {MIN_RISK_ATR:g} daily ATR)] OR panic selling (daily "
            f"RSI(14) < {PANIC_RSI:g} AND VIX >= {PANIC_VIX:g}); held, no sell rule")
