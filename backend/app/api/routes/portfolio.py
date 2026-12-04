"""GET /api/portfolio/dca and /api/portfolio/optimize : weekly DCA of a mix vs 100% SPY / QQQ, and the best weights
of a set of stocks (the Portfolio Strategy page)."""
from __future__ import annotations

from fastapi import APIRouter, Query

from ...services.portfolio_service import DcaRequest, parse_holdings, parse_symbols, run_dca, run_optimize

router = APIRouter(prefix="/api", tags=["portfolio"])


@router.get("/portfolio/dca")
async def portfolio_dca(
    holdings: str = Query(..., description="symbol:weight%, comma-separated, weights summing to 100 - e.g. "
                                           "AAPL:60,MSFT:40"),
    amount: float = Query(100.0, description="mode dca: dollars invested every week, split by the weights"),
    years: int = Query(10, description="look-back in years (1-30)"),
    weekday: str = Query("Monday", description="buy day: Monday-Friday (a holiday buys on the next session)"),
    lump: float | None = Query(None, description="one-time purchase on the window's first session: mode once = "
                                                 "the amount bought; mode dca = the comparison's amount (omitted = "
                                                 "the weekly plan's total)"),
    mode: str = Query("dca", description="dca (weekly buys + a one-time comparison) | once (one purchase of lump, held)"),
    rebalance: str = Query("none", description="none (held as bought) | yearly (back to the target weights at the first "
                                               "close of every year) | band (whenever a holding drifts more than `band` "
                                               "points from its target)"),
    band: float = Query(5.0, description="rebalance=band: the drift that triggers it, in percentage points (1-50)"),
):
    return await run_dca(DcaRequest(holdings=parse_holdings(holdings), amount=amount, years=years, weekday=weekday,
                                    lump=lump, mode=mode, rebalance=rebalance, band=band))


@router.get("/portfolio/optimize")
async def portfolio_optimize(
    symbols: str = Query(..., description="2-10 symbols, comma-separated - e.g. AAPL,MSFT,PLTR"),
    amount: float = Query(100.0, description="mode dca: dollars every week; mode once: the one-time amount"),
    years: int = Query(10, description="look-back in years (1-30)"),
    weekday: str = Query("Monday", description="buy day: Monday-Friday"),
    goal: str = Query("sharpe", description="sharpe (best risk-adjusted) | value (highest final value) | drawdown "
                                            "(smallest max drawdown) | beat_spy (highest value with the max drawdown "
                                            "within max_dd)"),
    mode: str = Query("dca", description="dca (weekly buys) | once (one purchase on the first session)"),
    max_dd: float | None = Query(None, description="beat_spy: the drop limit in % (e.g. 20); omitted = SPY's own drop "
                                                   "over the same window"),
    measure: str = Query("year", description="how a drop is measured: year (worst calendar-year loss) | peak (max "
                                             "peak-to-trough drawdown)"),
    rebalance: str = Query("none", description="score every mix with this rebalancing: none | yearly | band"),
    band: float = Query(5.0, description="rebalance=band: the drift that triggers it, in percentage points (1-50)"),
):
    return await run_optimize(parse_symbols(symbols), amount, years, weekday, goal, mode, max_dd, measure, rebalance,
                              band)
