"""Long-term BUY L: the panic-selling path (daily RSI < 30 AND VIX >= 25) and how it maps onto each interval."""
import numpy as np
import pandas as pd

from backend.app.quant import longterm as ql


def _days(n=60, crash_at=40):
    """Daily closes rising slowly, then a 6-day crash from crash_at; VIX 15, then 35 during the crash."""
    idx = pd.bdate_range("2025-01-01", periods=n)
    close = np.linspace(100, 110, n)
    close[crash_at:crash_at + 6] = 110 * np.cumprod(np.full(6, 0.93))
    close[crash_at + 6:] = close[crash_at + 5]
    vix = pd.Series(np.where((np.arange(n) >= crash_at) & (np.arange(n) < crash_at + 6), 35.0, 15.0), index=idx)
    return pd.Series(close, index=idx), vix


def test_panic_daily_needs_both_oversold_and_fear():
    close, vix = _days()
    d = ql.panic_daily(close, vix)
    assert d["panic"].any()
    assert (d.loc[d["panic"], "rsi"] < ql.PANIC_RSI).all() and (d.loc[d["panic"], "vix"] >= ql.PANIC_VIX).all()
    # same crash without the VIX spike: oversold alone is not panic
    assert not ql.panic_daily(close, pd.Series(15.0, index=close.index))["panic"].any()


def test_panic_bars_daily_weekly_intraday():
    close, vix = _days()
    d = ql.panic_daily(close, vix)
    days = pd.DatetimeIndex(close.index)
    # daily bars: the same day
    same = ql.panic_bars(d, days, "same")["panic"].to_numpy()
    assert (same == d["panic"].to_numpy()).all()
    # weekly bars (dated Monday): panic if any day of that week was a panic day
    weeks = pd.DatetimeIndex(sorted({x - pd.Timedelta(days=x.dayofweek) for x in days}))
    wk = ql.panic_bars(d, weeks, "week_end")["panic"].to_numpy()
    expect = [bool(d["panic"][(days >= w) & (days <= w + pd.Timedelta(days=6))].any()) for w in weeks]
    assert list(wk) == expect and any(expect)
    # intraday (4 bars per session): the previous day's panic, on the session's first bar only
    bar_dates = pd.DatetimeIndex(np.repeat(days, 4))
    intr = ql.panic_bars(d, bar_dates, "previous")["panic"].to_numpy()
    prev_panic = d["panic"].shift(1, fill_value=False).to_numpy()
    assert list(intr[::4]) == list(prev_panic)
    assert not intr[1::4].any() and not intr[2::4].any() and not intr[3::4].any()


def test_decisions_take_panic_bars_without_rebound_or_rr():
    n = 30
    in_setup = np.zeros(n, bool)
    rr = np.full(n, 0.5)
    panic = np.zeros(n, bool)
    panic[[10, 12, 20]] = True
    in_setup[25], rr[25] = True, 3.0          # a regular rebound BUY L still fires
    assert ql.decisions(in_setup, rr, 2.0, 0, n, 5, panic) == [10, 20]       # cooldown 5: 12 and 25 too close
    assert ql.decisions(in_setup, rr, 2.0, 0, n, 3, panic) == [10, 20, 25]   # cooldown 3: 12 is inside 10's
    assert ql.decisions(in_setup, rr, 2.0, 0, n, 3) == [25]                  # without the panic path
