"""GET /api/backtest/{run_id} : backtest scenarios on a training run (the Backtests page)."""
from __future__ import annotations

from fastapi import APIRouter, Query

from ...services import analysis_service

router = APIRouter(prefix="/api", tags=["backtest"])


@router.get("/backtest/{run_id}")
async def backtest(
    run_id: str,
    period: str = Query("MAX", description="1D | 5D (intraday) | 1M | 3M | 6M | YTD | 1Y | 3Y | 5Y | 10Y | MAX (all "
                                           "out-of-sample bars) | CUSTOM; every strategy and baseline uses it"),
    start: str | None = Query(None, description="CUSTOM: first date, YYYY-MM-DD"),
    end: str | None = Query(None, description="CUSTOM: last date (inclusive), YYYY-MM-DD; omitted = the last bar"),
    setups: str = Query("both", description="short-term BUYs: rebound | trend | both"),
    min_prob: float | None = Query(None, description="short-term BUY when P >= this (0-1); omitted = the model's "
                                                     "own threshold"),
    min_rr: float | None = Query(None, description="long-term BUY when reward >= this x risk; omitted = 2"),
    sizing: str = Query("usd", description="usd ($100 per BUY) | share (1 share per BUY)"),
    sma_len: int | None = Query(None, description="long-term sizing by SMA (off when omitted): SMA length in bars "
                                                  "(5-400)"),
    sma_below: float = Query(2.0, description="... lot multiplier when the BUY L closes below the SMA (0.1-10)"),
    sma_above: float = Query(0.5, description="... lot multiplier when it closes at or above the SMA (0.1-10)"),
):
    """run_id comes from /api/analysis (the current training)."""
    return analysis_service.run_backtest(run_id, period=period, start=start, end=end, setups=setups,
                                         min_prob=min_prob, sizing=sizing, min_rr=min_rr,
                                         long_sma=None if sma_len is None else
                                         {"length": sma_len, "below": sma_below, "above": sma_above})
