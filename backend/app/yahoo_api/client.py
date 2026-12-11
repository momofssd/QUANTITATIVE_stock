"""Yahoo Finance data: daily VIX (fetch_vix: the chart's VIX line, daily+ strategy backtests), intraday VIX
(fetch_vix_intraday: intraday strategy backtests), the VIX right now (fetch_vix_now) and total-return closes for the Portfolio Strategy page
(fetch_total_return).

yfinance is synchronous, so callers run these in a worker thread. Results are cached in memory.
"""
from __future__ import annotations

import threading
import time

import pandas as pd

from ..core.errors import ApiError

VIX_TICKER = "^VIX"


VIX_TTL = 15 * 60  # seconds: today's VIX close moves during the session
_vix_cache: dict = {"at": 0.0, "start": None, "series": None}
_vix_lock = threading.Lock()


def fetch_vix(start: str) -> pd.Series:
    """Daily ^VIX closes from `start` (YYYY-MM-DD), indexed by (naive) trading date - the chart's VIX line.

    Cached for VIX_TTL. Raises ApiError(502) if Yahoo is unreachable or returns nothing.
    """
    with _vix_lock:
        hit = _vix_cache["series"]
        if hit is not None and _vix_cache["start"] <= start and time.time() - _vix_cache["at"] < VIX_TTL:
            return hit.loc[start:].copy()
        try:
            import yfinance as yf

            raw = yf.download(VIX_TICKER, start=start, interval="1d", auto_adjust=False, progress=False,
                              threads=False)
        except Exception as exc:  # noqa: BLE001 - network / parsing issues inside yfinance
            raise ApiError(502, f"Yahoo Finance request failed: {exc}") from exc
        if raw is None or raw.empty or "Close" not in raw:
            raise ApiError(502, "Yahoo Finance returned no VIX data.")
        close = raw["Close"]
        if isinstance(close, pd.DataFrame):  # newer yfinance: one column per ticker even for one ticker
            close = close.iloc[:, 0]
        series = close.dropna().astype(float)
        series.index = pd.to_datetime(series.index).tz_localize(None).normalize().as_unit("ns")
        series = series.sort_index()
        _vix_cache.update(at=time.time(), start=start, series=series)
        return series.copy()


VIX_INTRADAY_TTL = 5 * 60  # seconds
VIX_INTRADAY = {"1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60}   # Yahoo interval -> minutes
_VIX_PERIOD = {"5m": "60d", "15m": "60d", "30m": "60d", "1h": "730d"}  # all Yahoo serves of each
_vix_intraday_cache: dict[str, tuple[float, pd.Series]] = {}


def _vix_download(**kw) -> pd.Series:
    import yfinance as yf

    raw = yf.download(VIX_TICKER, auto_adjust=False, progress=False, threads=False, **kw)
    if raw is None or raw.empty or "Close" not in raw:
        return pd.Series(dtype=float)
    close = raw["Close"]
    if isinstance(close, pd.DataFrame):
        close = close.iloc[:, 0]
    return close.dropna().astype(float)


def fetch_vix_intraday(interval: str) -> pd.Series:
    """Intraday ^VIX closes at one of VIX_INTRADAY's intervals, indexed by bar START (tz-aware UTC), as far back as
    Yahoo serves them: 1m ~29 days (fetched 7 days at a time), 5m / 15m / 30m 60 days, 1h 730 days. Includes Cboe's
    early session (from ~3:15 ET).

    Cached per interval for VIX_INTRADAY_TTL. Raises ApiError(502) if Yahoo is unreachable or returns nothing.
    """
    with _vix_lock:
        hit = _vix_intraday_cache.get(interval)
        if hit is not None and time.time() - hit[0] < VIX_INTRADAY_TTL:
            return hit[1].copy()
        try:
            if interval == "1m":
                today = pd.Timestamp.now("UTC").normalize()
                parts = [_vix_download(interval="1m", start=(today - pd.Timedelta(days=d)).strftime("%Y-%m-%d"),
                                       end=(today - pd.Timedelta(days=d - 7 - (d == 7))).strftime("%Y-%m-%d"))
                         for d in (28, 21, 14, 7)]               # the last chunk ends tomorrow: includes today
                series = pd.concat(parts) if parts else pd.Series(dtype=float)
            else:
                series = _vix_download(interval=interval, period=_VIX_PERIOD[interval])
        except Exception as exc:  # noqa: BLE001 - network / parsing issues inside yfinance
            raise ApiError(502, f"Yahoo Finance request failed: {exc}") from exc
        if series.empty:
            raise ApiError(502, f"Yahoo Finance returned no {interval} VIX data.")
        idx = pd.DatetimeIndex(series.index)
        series.index = (idx.tz_localize("UTC") if idx.tz is None else idx.tz_convert("UTC")).as_unit("ns")
        series = series[~series.index.duplicated(keep="last")].sort_index()
        _vix_intraday_cache[interval] = (time.time(), series)
        return series.copy()


VIX_NOW_TTL = 60  # seconds
_vix_now_cache: dict = {"at": 0.0, "hit": None}
_vix_now_lock = threading.Lock()


def fetch_vix_now() -> tuple[float, pd.Timestamp]:
    """The latest ^VIX value (Yahoo's last 1-minute bar) and that bar's start (tz-aware UTC).

    Cached for VIX_NOW_TTL. Raises ApiError(502) if Yahoo is unreachable or returns nothing.
    """
    with _vix_now_lock:
        if _vix_now_cache["hit"] is not None and time.time() - _vix_now_cache["at"] < VIX_NOW_TTL:
            return _vix_now_cache["hit"]
        try:
            series = _vix_download(interval="1m", period="1d")
        except Exception as exc:  # noqa: BLE001 - network / parsing issues inside yfinance
            raise ApiError(502, f"Yahoo Finance request failed: {exc}") from exc
        if series.empty:
            raise ApiError(502, "Yahoo Finance returned no VIX data.")
        at = pd.Timestamp(series.index[-1])
        at = at.tz_localize("UTC") if at.tzinfo is None else at.tz_convert("UTC")
        _vix_now_cache.update(at=time.time(), hit=(float(series.iloc[-1]), at))
        return _vix_now_cache["hit"]


TR_TTL = 4 * 3600  # seconds
_tr_cache: dict[str, tuple[float, str, pd.Series]] = {}
_tr_lock = threading.Lock()


def yahoo_symbol(symbol: str) -> str:
    """Alpaca / exchange ticker -> Yahoo's spelling (share classes use a dash: BRK.B -> BRK-B)."""
    return symbol.replace(".", "-")


def fetch_total_return(symbol: str, start: str) -> pd.Series:
    """Daily closes adjusted for splits AND dividends (auto_adjust=True: total return) from `start` (YYYY-MM-DD),
    indexed by (naive) trading date - long look-backs on the Portfolio Strategy page (Alpaca starts in 2016).

    Cached per symbol for TR_TTL. Raises ApiError(404) when Yahoo has no prices for the symbol, 502 if unreachable.
    """
    with _tr_lock:
        hit = _tr_cache.get(symbol)
        if hit is not None and hit[1] <= start and time.time() - hit[0] < TR_TTL:
            return hit[2].loc[start:].copy()
        try:
            import yfinance as yf

            raw = yf.download(yahoo_symbol(symbol), start=start, interval="1d", auto_adjust=True, progress=False,
                              threads=False)
        except Exception as exc:  # noqa: BLE001 - network / parsing issues inside yfinance
            raise ApiError(502, f"Yahoo Finance request failed: {exc}") from exc
        if raw is None or raw.empty or "Close" not in raw:
            raise ApiError(404, f"No daily prices for {symbol} on Yahoo Finance.")
        close = raw["Close"]
        if isinstance(close, pd.DataFrame):  # newer yfinance: one column per ticker even for one ticker
            close = close.iloc[:, 0]
        series = close.dropna().astype(float)
        if series.empty:
            raise ApiError(404, f"No daily prices for {symbol} on Yahoo Finance.")
        series.index = pd.to_datetime(series.index).tz_localize(None).normalize().as_unit("ns")
        series = series.sort_index()
        _tr_cache[symbol] = (time.time(), start, series)
        return series.copy()
