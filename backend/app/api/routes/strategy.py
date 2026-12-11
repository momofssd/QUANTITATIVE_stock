"""GET /api/strategy/data/{symbol}: completed K lines for the strategy backtest (it runs in the browser);
GET /api/vix/now: the latest VIX, for the entry conditions on the K line still forming."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Query

from ...core.symbols import require_symbol
from ...services.strategy_service import strategy_data
from ...yahoo_api import client as yahoo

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


@router.get("/vix/now")
async def vix_now():
    """The latest VIX value and when (ET), from Yahoo's 1-minute bars."""
    value, at = await asyncio.to_thread(yahoo.fetch_vix_now)
    return {"value": round(value, 4), "time": at.tz_convert("America/New_York").strftime("%Y-%m-%d %H:%M")}
