"""Weekly DCA simulation (quant/dca.py) and the Portfolio Strategy request parsing."""
from datetime import date

import numpy as np
import pandas as pd
import pytest

from backend.app.core.errors import ApiError
from backend.app.quant import dca
from backend.app.services.portfolio_service import parse_holdings


def _dates(n=30, start="2024-01-01"):
    return [d.strftime("%Y-%m-%d") for d in pd.bdate_range(start, periods=n)]


def test_one_buy_per_week_on_the_weekday_or_next_session():
    dates = _dates(15)                      # Mon 2024-01-01 .. Fri 2024-01-19
    dates.remove("2024-01-08")              # a Monday holiday -> Tuesday buys
    mask = dca.weekly_buy_days(dates, "Monday")
    bought = [d for d, m in zip(dates, mask) if m]
    assert bought == ["2024-01-01", "2024-01-09", "2024-01-15"]
    fri = [d for d, m in zip(dates, dca.weekly_buy_days(dates, "Friday")) if m]
    assert fri == ["2024-01-05", "2024-01-12", "2024-01-19"]


def test_flat_prices_value_equals_invested():
    dates = _dates(20)
    px = np.full((20, 2), 50.0)
    r = dca.simulate(dates, px, np.array([0.6, 0.4]), 100.0, dca.weekly_buy_days(dates))
    s = r["summary"]
    assert s["buys"] == 4 and s["invested"] == 400.0 and s["value"] == pytest.approx(400.0)
    assert s["max_drawdown_pct"] == 0 and s["worst_paper_loss"] == 0 and r["nav"][-1] == pytest.approx(1.0)


def test_nav_ignores_new_money_and_tracks_the_mix():
    dates = _dates(10)
    price = np.array([100.0] * 5 + [50.0] * 5)[:, None]     # halves on day 6
    r = dca.simulate(dates, price, np.array([1.0]), 100.0, dca.weekly_buy_days(dates))
    assert r["nav"][-1] == pytest.approx(0.5)                    # the asset fell 50%
    assert r["summary"]["max_drawdown_pct"] == pytest.approx(-50.0)
    # bought 1 share at 100, then 2 at 50 (the drop and the 2nd buy are the same day): value 150 on 200 invested
    assert r["summary"]["value"] == pytest.approx(150.0) and r["summary"]["worst_paper_loss"] == pytest.approx(-50.0)


def test_xirr_matches_a_known_rate():
    flows = [(date(2020, 1, 1), -100.0), (date(2021, 1, 1), 110.0)]
    assert dca.xirr(flows) == pytest.approx(0.10, abs=1e-3)
    assert dca.xirr([(date(2020, 1, 1), -100.0)]) is None


def test_annual_rows_cover_each_year():
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2023-12-20", "2024-01-12")]
    px = np.linspace(100, 110, len(dates))[:, None]
    rows = dca.simulate(dates, px, np.array([1.0]), 100.0, dca.weekly_buy_days(dates))["annual"]
    assert [r["year"] for r in rows] == [2023, 2024] and rows[0]["partial"] and rows[-1]["partial"]
    assert sum(r["added"] for r in rows) == rows[-1]["invested"]


def test_parse_holdings():
    assert parse_holdings("aapl:60, msft:40") == [("AAPL", 60.0), ("MSFT", 40.0)]
    for bad in ("AAPL:60,MSFT:30", "AAPL:0,MSFT:100", "AAPL:x", "AAPL:50,AAPL:50", ""):
        with pytest.raises(ApiError):
            parse_holdings(bad)


def test_long_lookbacks_use_yahoo_and_extend_qqq(monkeypatch):
    """> 10 years: every series from Yahoo; QQQ before its listing follows ^NDX, joined at QQQ's first close."""
    import asyncio
    from backend.app.services import portfolio_service as ps

    days = pd.bdate_range("1996-01-01", "2026-11-30")
    def fake(symbol, start, source):
        assert source == "yahoo"
        first = {"QQQ": "1999-03-10"}.get(symbol, "1996-01-02")
        d = days[days >= first]
        level = {"^NDX": 2.0}.get(symbol, 1.0)
        return pd.Series(np.linspace(10, 100, len(d)) * level, index=d)

    async def closes(symbol, start, source):
        return fake(symbol, start, source)

    monkeypatch.setattr(ps, "_closes", closes)
    r = asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("AAPL", 100.0)], years=30)))
    assert r["source"] == "yahoo" and r["window"]["limited_by"] is None
    assert r["window"]["start"] < "1997-01-01"
    assert r["window"]["extended"] == [{"symbol": "QQQ", "proxy": "^NDX", "name": "Nasdaq-100 index", "until": "1999-03-10"}]
    q = r["curve"]["qqq"]
    assert all(v > 0 for v in q)                     # QQQ is bought from the first week, via the index
    # QQQ held in the mix is not extended: it shortens the window instead
    r2 = asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("QQQ", 100.0)], years=30)))
    assert r2["window"]["limited_by"] == "QQQ" and r2["window"]["start"] == "1999-03-10"


def test_year_stats_average_best_worst_of_full_years():
    rows = [{"year": 2016, "partial": True, "return_pct": 50.0}, {"year": 2017, "partial": False, "return_pct": 10.0},
            {"year": 2018, "partial": False, "return_pct": -20.0}, {"year": 2019, "partial": False, "return_pct": 40.0},
            {"year": 2020, "partial": True, "return_pct": -60.0}]
    st = dca.year_stats(rows)
    assert st["avg_annual_pct"] == 10.0 and st["annual_years"] == 3 and not st["annual_partial"]
    assert st["best_year"] == {"year": 2019, "return_pct": 40.0}
    assert st["worst_year"] == {"year": 2018, "return_pct": -20.0}
    # no full calendar year: the partial ones are used, and flagged
    st = dca.year_stats([rows[0], rows[-1]])
    assert st["annual_partial"] and st["annual_years"] == 2 and st["avg_annual_pct"] == -5.0


def test_optimizer_scores_match_the_simulation_and_pick_by_goal():
    from backend.app.quant import mix_optimizer as mo
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2020-01-01", periods=300)]
    t = np.arange(300)
    steady = 100 * 1.0004 ** t                                   # smooth riser
    wild = 100 * (1.0012 ** t) * (1 + 0.15 * np.sin(t / 9))      # faster but swinging
    px = np.column_stack([steady, wild])
    buy = dca.weekly_buy_days(dates)
    w, how = mo.candidates(2)
    assert np.allclose(w.sum(axis=1), 1) and w.min() >= 0.05 - 1e-12 and "5% steps" in how
    sc = mo.score(px, 100.0, buy, w)
    for j in (0, len(w) // 2, len(w) - 1):                       # identical to the exact simulation
        sim = dca.simulate(dates, px, w[j], 100.0, buy)
        assert sc["value"][j] == pytest.approx(float(sim["value"][-1]), rel=1e-9)
        assert sc["drawdown"][j] == pytest.approx(sim["summary"]["max_drawdown_pct"], abs=0.01)
        assert sc["sharpe"][j] == pytest.approx(mo.sharpe_of(sim["nav"]), rel=1e-6)
    assert mo.best(px, 100.0, buy, "drawdown")["weights"][0] == pytest.approx(0.95)   # most in the smooth one
    big = mo.candidates(10, samples=500)
    assert big[0].shape == (501, 10) and "random" in big[1]


def test_one_time_purchase_alongside_the_weekly_plan(monkeypatch):
    """The DCA response carries a one-time purchase on the first session: the weekly total by default, or `lump`."""
    import asyncio
    from backend.app.services import portfolio_service as ps

    days = pd.bdate_range("2020-01-01", "2022-12-30")

    async def closes(symbol, start, source):
        growth = {"SPY": 1.0003, "QQQ": 1.0005}.get(symbol, 1.0008)
        return pd.Series(100 * growth ** np.arange(len(days)), index=days)

    monkeypatch.setattr(ps, "_closes", closes)
    monkeypatch.setattr(ps, "now_et", lambda: pd.Timestamp("2022-12-31", tz="America/New_York"))
    r = asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("AAPL", 100.0)], years=2)))
    L = r["lump"]
    dca_mix = r["series"][0]["summary"]
    assert L["same_as_dca"] and L["amount"] == dca_mix["invested"] and L["date"] == r["window"]["start"]
    mix = L["series"][0]["summary"]
    assert mix["buys"] == 1 and mix["invested"] == L["amount"]
    first, last = 100.0, 100 * 1.0008 ** (len(days) - 1)
    start_px = 100 * 1.0008 ** list(days.strftime("%Y-%m-%d")).index(L["date"])
    assert mix["value"] == pytest.approx(L["amount"] * last / start_px, rel=1e-6)
    assert mix["value"] > dca_mix["value"]          # a steady riser: all at the start beats spreading it out
    assert L["curve"]["invested"][0] == L["curve"]["invested"][-1] == L["amount"]
    r2 = asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("AAPL", 100.0)], years=2, lump=5000.0)))
    assert not r2["lump"]["same_as_dca"] and r2["lump"]["series"][1]["summary"]["invested"] == 5000.0
    with pytest.raises(ApiError):
        asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("AAPL", 100.0)], years=2, lump=0.0)))


def test_once_mode_needs_no_weekly_amount(monkeypatch):
    """mode once: the series ARE the one-time purchases (one buy on the first session); no weekly plan, no lump block."""
    import asyncio
    from backend.app.services import portfolio_service as ps

    days = pd.bdate_range("2020-01-01", "2022-12-30")

    async def closes(symbol, start, source):
        return pd.Series(100 * 1.0005 ** np.arange(len(days)), index=days)

    monkeypatch.setattr(ps, "_closes", closes)
    monkeypatch.setattr(ps, "now_et", lambda: pd.Timestamp("2022-12-31", tz="America/New_York"))
    r = asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("AAPL", 100.0)], years=2, mode="once", lump=100.0, amount=None)))
    assert r["mode"] == "once" and r["lump"] is None and r["params"]["amount"] is None and r["params"]["weekday"] is None
    for srs in r["series"]:
        assert srs["summary"]["buys"] == 1 and srs["summary"]["invested"] == 100.0
    assert r["curve"]["invested"][0] == r["curve"]["invested"][-1] == 100.0
    with pytest.raises(ApiError):     # the one-time amount is required in this mode
        asyncio.run(ps.run_dca(ps.DcaRequest(holdings=[("AAPL", 100.0)], years=2, mode="once")))
    o = asyncio.run(ps.run_optimize(["AAPL", "MSFT"], 100.0, 2, "Monday", "sharpe", "once"))
    assert o["params"]["mode"] == "once" and o["best"]["invested"] == 100.0


def test_frontier_and_beat_spy_goal():
    from backend.app.quant import mix_optimizer as mo
    value = np.array([10.0, 20.0, 15.0, 30.0, 25.0, 40.0])
    dd = np.array([-5.0, -10.0, -12.0, -20.0, -25.0, -30.0])
    assert mo.frontier(value, dd) == [0, 1, 3, 5]                  # 2 and 4 are beaten on both
    assert mo.frontier(value, dd, points=2) == [0, 5]
    assert mo.frontier(value, dd, points=2, keep=3) == [0, 3, 5]  # the suggestion stays in the table
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2020-01-01", periods=300)]
    t = np.arange(300)
    calm = 100 * 1.0003 ** t
    wild = 100 * (1.002 ** t) * (1 + 0.25 * np.sin(t / 15))
    px = np.column_stack([calm, wild])
    buy = dca.weekly_buy_days(dates)
    loose = mo.best(px, 100.0, buy, "beat_spy", max_dd=99.0)
    tight = mo.best(px, 100.0, buy, "beat_spy", max_dd=abs(loose["drawdown"]) / 2)
    assert loose["limit_met"] and loose["value"] >= tight["value"]
    assert (not tight["limit_met"]) or tight["drawdown"] >= -abs(loose["drawdown"]) / 2 - 1e-9
    assert any(np.allclose(f["weights"], tight["weights"]) for f in tight["frontier"]) or not tight["limit_met"]


def test_yearly_pullback_and_worst_year_scoring():
    from backend.app.quant import mix_optimizer as mo
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2021-01-01", "2023-12-29")]
    years = np.array([d[:4] for d in dates])
    px = np.empty(len(dates))
    px[years == "2021"] = np.linspace(100, 120, (years == "2021").sum())           # +20%, no pullback
    m = (years == "2022").sum()
    px[years == "2022"] = np.r_[np.linspace(120, 90, m // 2), np.linspace(90, 108, m - m // 2)]   # -25% dip, -10% year
    px[years == "2023"] = np.linspace(108, 140, (years == "2023").sum())
    once = np.zeros(len(dates), bool)
    once[0] = True
    r = dca.simulate(dates, px[:, None], np.array([1.0]), 100.0, once)
    by = {a["year"]: a for a in r["annual"]}
    assert by[2021]["max_drawdown_pct"] == pytest.approx(0.0, abs=1e-6)
    assert by[2022]["max_drawdown_pct"] == pytest.approx(-25.0, abs=0.01)     # 120 -> 90 inside 2022
    assert by[2022]["return_pct"] == pytest.approx(-10.0, abs=0.01)
    assert by[2021]["max_drawdown_from"] is None and by[2021]["max_drawdown_to"] is None
    assert by[2022]["max_drawdown_from"] == dates[int(np.flatnonzero(years == "2021")[-1])]   # last 2021 close = 120
    assert by[2022]["max_drawdown_to"] == dates[int(np.flatnonzero(years == "2022")[0]) + m // 2 - 1]   # the 90 low
    # full years only: 2022 (2021 is the first, 2023 the last = partial)
    assert mo.year_bounds(dates) == [(int(np.flatnonzero(years == "2021")[-1]), int(np.flatnonzero(years == "2022")[-1]))]
    w = np.array([[1.0]])
    sc = mo.score(px[:, None], 100.0, once, w, mo.year_bounds(dates))
    assert sc["worst_year"][0] == pytest.approx(-10.0, abs=0.01) and sc["drawdown"][0] == pytest.approx(-25.0, abs=0.01)


def test_pullback_recovery_and_longest_time_below_a_peak():
    dates = _dates(12, "2024-01-01")
    # sharp dip (100 -> 80, back at 100 on day 4), then a shallow but long slide (110 -> 105 ... back at 110 on day 11)
    px = np.array([100, 90, 80, 95, 100, 110, 108, 106, 105, 107, 109, 110], float)
    once = np.zeros(len(dates), bool)
    once[0] = True
    s = dca.simulate(dates, px[:, None], np.array([1.0]), 100.0, once)["summary"]
    assert s["max_drawdown_pct"] == pytest.approx(-20.0)
    rec = s["max_drawdown_recovery"]
    assert rec["recovered"] == dates[4]
    assert rec["fall_days"] == dca._days(dates, 0, 2) and rec["recover_days"] == dca._days(dates, 2, 4)
    lu = s["longest_underwater"]                     # the shallow -4.5% slide lasted longer than the -20% dip
    assert (lu["from"], lu["bottom"], lu["recovered"]) == (dates[5], dates[8], dates[11])
    assert lu["days"] == dca._days(dates, 5, 11) and lu["depth_pct"] == pytest.approx(-4.55, abs=0.01)
    # still below at the end: not recovered, counted to the last session
    s2 = dca.simulate(dates[:11], px[:11, None], np.array([1.0]), 100.0, once[:11])["summary"]
    assert s2["longest_underwater"]["recovered"] is None and s2["longest_underwater"]["days"] == dca._days(dates, 5, 10)
    assert dca.longest_underwater(dates[:3], np.array([1.0, 1.1, 1.2])) is None


def test_allocation_drifts_from_the_target_without_rebalancing():
    from backend.app.services.portfolio_service import allocation
    dates = _dates(5)
    px = np.array([[10.0, 50.0], [12.0, 50.0], [15.0, 50.0], [18.0, 50.0], [20.0, 50.0]])   # A doubles, B flat
    once = np.zeros(5, bool)
    once[0] = True
    r = dca.simulate(dates, px, np.array([0.5, 0.5]), 1000.0, once)
    a = allocation([("A", 50.0), ("B", 50.0)], r, dates[-1])
    A, B = a["rows"]
    assert a["date"] == dates[-1] and a["value"] == pytest.approx(1500.0)
    assert (A["invested"], A["shares"], A["price"], A["value"]) == (500.0, 50.0, 20.0, 1000.0)
    assert A["now_pct"] == pytest.approx(66.67) and A["drift_pct"] == pytest.approx(16.67) and A["return_pct"] == 100.0
    assert B["now_pct"] == pytest.approx(33.33) and B["profit"] == 0.0
    # weekly buys: every week's money is split by the target weights
    weekly = dca.simulate(dates, px, np.array([0.5, 0.5]), 100.0, np.ones(5, bool))
    w = allocation([("A", 50.0), ("B", 50.0)], weekly, dates[-1])
    assert [x["invested"] for x in w["rows"]] == [250.0, 250.0]
    assert sum(x["value"] for x in w["rows"]) == pytest.approx(weekly["summary"]["value"], abs=0.02)


def test_yearly_rebalance_trades_back_to_the_targets():
    from backend.app.services.portfolio_service import allocation
    dates = ["2023-12-28", "2023-12-29", "2024-01-02", "2024-01-03"]
    assert dca.rebalance_days(dates).tolist() == [False, False, True, False]
    px = np.array([[10.0, 10.0], [20.0, 10.0], [20.0, 10.0], [40.0, 10.0]])   # A doubles, rebalance, A doubles again
    once = np.array([True, False, False, False])
    w = np.array([0.5, 0.5])
    held = dca.simulate(dates, px, w, 1000.0, once)
    reb = dca.simulate(dates, px, w, 1000.0, once, dca.rebalance_days(dates))
    assert held["summary"]["value"] == pytest.approx(2500.0)       # 50 A x 40 + 50 B x 10
    # at the 2024-01-02 close: 1500 total -> 750 / 750 (sell 250 of A, buy 250 of B); then A doubles: 1500 + 750
    assert reb["summary"]["value"] == pytest.approx(2250.0)
    assert reb["summary"]["rebalances"] == 1 and reb["summary"]["rebalance_traded"] == pytest.approx(250.0)
    a = allocation([("A", 50.0), ("B", 50.0)], reb, dates[-1])
    A, B = a["rows"]
    assert (A["rebalanced"], B["rebalanced"]) == (-250.0, 250.0)
    assert A["value"] == pytest.approx(1500.0) and A["profit"] == pytest.approx(1250.0)   # 1500 - 500 in + 250 taken out
    assert B["value"] == pytest.approx(750.0) and B["profit"] == pytest.approx(0.0)
    assert sum(x["profit"] for x in a["rows"]) == pytest.approx(reb["summary"]["profit"])
    # a single holding has nothing to rebalance
    one = dca.simulate(dates, px[:, :1], np.array([1.0]), 1000.0, once, dca.rebalance_days(dates))
    assert one["summary"]["rebalances"] == 0


def test_optimizer_scores_match_the_simulation_with_rebalancing():
    from backend.app.quant import mix_optimizer as mo
    rng = np.random.default_rng(3)
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2019-06-03", "2023-08-31")]
    px = 50 * np.exp(np.cumsum(rng.normal([0.0008, 0.0002, 0.0005], 0.015, (len(dates), 3)), axis=0))
    rb = dca.rebalance_days(dates)
    for buy in (dca.weekly_buy_days(dates, "Wednesday"), np.r_[True, np.zeros(len(dates) - 1, bool)]):
        w = np.array([[0.6, 0.3, 0.1], [0.2, 0.2, 0.6]])
        sc = mo.score(px, 100.0, buy, w, mo.year_bounds(dates), rb)
        for j in range(2):
            r = dca.simulate(dates, px, w[j], 100.0, buy, rb)
            assert sc["value"][j] == pytest.approx(r["value"][-1], rel=1e-9)
            nav = r["nav"]
            assert sc["drawdown"][j] == pytest.approx((nav / np.maximum.accumulate(nav) - 1).min() * 100, abs=1e-7)
            assert sc["sharpe"][j] == pytest.approx(mo.sharpe_of(nav, int(np.argmax(buy))), rel=1e-7)
        plain = mo.score(px, 100.0, buy, w)
        assert not np.allclose(plain["value"], sc["value"])           # rebalancing changes the outcome


def test_drift_band_rebalances_only_when_a_holding_strays_past_the_band():
    dates = _dates(4)
    px = np.array([[10.0, 10.0], [12.0, 10.0], [15.0, 10.0], [30.0, 10.0]])
    once = np.r_[True, np.zeros(3, bool)]
    w = np.array([0.5, 0.5])
    r = dca.simulate(dates, px, w, 1000.0, once, band=0.05)
    # day 1: A 54.5% (inside 5 pts) - no; day 2: A 60% -> 1250 split 625 / 625; day 3: A doubles, 66.7% -> again
    assert r["summary"]["rebalances"] == 2
    assert r["summary"]["value"] == pytest.approx(625 * 2 + 625)
    assert r["summary"]["rebalance_traded"] == pytest.approx(125 + 312.5)
    wide = dca.simulate(dates, px, w, 1000.0, once, band=0.30)   # A reaches 75% at most: never 30 points off
    plain = dca.simulate(dates, px, w, 1000.0, once)
    assert wide["summary"]["rebalances"] == 0 and wide["summary"]["value"] == pytest.approx(plain["summary"]["value"])


def test_optimizer_scores_match_the_simulation_with_a_drift_band():
    from backend.app.quant import mix_optimizer as mo
    rng = np.random.default_rng(5)
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2018-01-02", "2021-12-31")]
    px = 50 * np.exp(np.cumsum(rng.normal([0.0010, 0.0001, 0.0004], 0.02, (len(dates), 3)), axis=0))
    w = np.array([[0.6, 0.3, 0.1], [0.2, 0.2, 0.6], [1 / 3, 1 / 3, 1 / 3]])
    for buy in (dca.weekly_buy_days(dates, "Monday"), np.r_[True, np.zeros(len(dates) - 1, bool)]):
        sc = mo.score(px, 100.0, buy, w, mo.year_bounds(dates), band=0.05)
        for j in range(len(w)):
            r = dca.simulate(dates, px, w[j], 100.0, buy, band=0.05)
            assert r["summary"]["rebalances"] > 0
            assert sc["value"][j] == pytest.approx(r["value"][-1], rel=1e-9)
            nav = r["nav"]
            assert sc["drawdown"][j] == pytest.approx((nav / np.maximum.accumulate(nav) - 1).min() * 100, abs=1e-7)
            assert sc["sharpe"][j] == pytest.approx(mo.sharpe_of(nav, int(np.argmax(buy))), rel=1e-7)
    best = mo.best(px, 100.0, dca.weekly_buy_days(dates, "Monday"), "sharpe", dates=dates, band=0.05)
    assert best["tried"] > 100
