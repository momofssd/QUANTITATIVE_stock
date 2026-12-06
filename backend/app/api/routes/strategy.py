"""GET /api/strategy/data/{symbol}: completed K lines for the strategy backtest (it runs in the browser)."""
from __future__ import annotations

from fastapi import APIRouter, Query

from ...core.symbols import require_symbol
from ...services.strategy_service import strategy_data

router = APIRouter(prefix="/api", tags=["strategy"])


@router.get("/strategy/data/{symbol}")
async def strategy_inputs(
    symbol: str,
    timeframe: str = Query("1Day", description="1Min 5Min 15Min 30Min 1Hour 4Hour 1Day 1Week 1Month"),
    extended: bool = Query(False, description="intraday: include pre/post-market bars"),
    limit: int = Query(5000, ge=100, le=20000, description="completed K lines to backtest (the Benchmark asks for 10 years)"),
):
    """Up to `limit` completed K lines (+ indicator warm-up; the forming one is dropped)."""
    return await strategy_data(require_symbol(symbol), timeframe, extended, limit)
