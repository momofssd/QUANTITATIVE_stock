"""GET /api/ml/data/{symbol}, /api/ml/signal-data/{symbol}: bars + VIX for the browser-side ML (training runs in
the browser)."""
from __future__ import annotations

from fastapi import APIRouter, Query

from ...core.symbols import require_symbol
from ...services.ml_service import ml_data, signal_data

router = APIRouter(prefix="/api", tags=["ml"])


@router.get("/ml/data/{symbol}")
async def ml_inputs(
    symbol: str,
    timeframe: str = Query("1Day", description="1Min 5Min 15Min 30Min 1Hour 4Hour 1Day 1Week 1Month"),
    extended: bool = Query(False, description="intraday: include pre/post-market bars"),
):
    return await ml_data(require_symbol(symbol), timeframe, extended)


@router.get("/ml/signal-data/{symbol}")
async def signal_inputs(
    symbol: str,
    timeframe: str = Query("1Day", description="1Min 5Min 15Min 30Min 1Hour 4Hour 1Day 1Week 1Month"),
    extended: bool = Query(False, description="intraday: include pre/post-market bars"),
):
    """Up to 5,000 completed K lines (+ warm-up; the forming one is dropped), volume and per-bar VIX features for the
    Analysis / Backtest buttons (training runs in the browser)."""
    return await signal_data(require_symbol(symbol), timeframe, extended)
