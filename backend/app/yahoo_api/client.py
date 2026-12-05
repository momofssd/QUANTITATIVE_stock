"""Yahoo Finance daily data: the VIX line on the chart (fetch_vix) and total-return closes for the Portfolio
Strategy page (fetch_total_return).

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
