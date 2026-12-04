import pandas as pd
import pytest

from backend.app.quant import backtest as qbt
from backend.app.quant import portfolio


def cand(i, setup, prob, price=100.0, exit_=None, thr=0.55):
    return {"i": i, "time": i * 100, "date": f"d{i:02d}", "price": price, "setup": setup, "prob": prob, "exit": exit_,
            "threshold": thr}


def lcand(i, rr, price=100.0):
    return {"i": i, "time": i * 100, "date": f"d{i:02d}", "price": price, "setup": "rebound", "rr": rr,
            "reward": rr, "risk": 1.0, "exit": None}


def ev(i, price, reason=None):
    e = {"i": i, "time": i * 100, "date": f"d{i:02d}", "price": price}
    return {**e, "reason": reason} if reason else e


def make_bars(closes, dates=None):
    n = len(closes)
    return {"time": [i * 100 for i in range(n)], "date": dates or [f"d{i:02d}" for i in range(n)],
            "close": list(closes)}


def make_run(short, long_, closes, daily=None, **extra):
    """daily: the stock's session closes {date: [...], close: [...]} (weekly DCA); default = none in the period."""
    return {"short_candidates": short, "long_candidates": long_, "cooldown": 1, "bars": make_bars(closes),
            "long_rule": {"min_rr": 2.0, "text": "rule"}, "daily": daily or {"date": [], "close": []}, **extra}


def test_select_applies_setup_threshold_and_cooldown():
    cands = [cand(0, "rebound", 0.7), cand(2, "rebound", 0.8), cand(6, "trend", 0.65), cand(7, "trend", 0.5),
             cand(12, "rebound", 0.61), cand(20, "trend", 0.9)]
    assert [c["i"] for c in qbt.select(cands, ("rebound", "trend"), 0.6, cooldown=5)] == [0, 6, 12, 20]
    assert [c["i"] for c in qbt.select(cands, ("trend",), 0.6, 5)] == [6, 20]


def test_default_threshold_is_the_models_own_per_bar():
    cands = [cand(0, "rebound", 0.50, thr=0.45), cand(6, "trend", 0.50, thr=0.55), cand(12, "trend", 0.70, thr=0.60)]
    assert [c["i"] for c in qbt.select(cands, ("rebound", "trend"), None, 5)] == [0, 12]
    assert [c["i"] for c in qbt.select(cands, ("rebound", "trend"), 0.65, 5)] == [12]


def test_select_long_applies_reward_risk_and_cooldown():
    cands = [lcand(0, 2.5), lcand(1, 3.0), lcand(4, 1.5), lcand(8, 2.0), lcand(12, 4.0)]
    assert [c["i"] for c in qbt.select_long(cands, 2.0, cooldown=2)] == [0, 8, 12]   # 1 is in the cooldown
    assert [c["i"] for c in qbt.select_long(cands, 1.0, 2)] == [0, 4, 8, 12]


def test_ytd_counts_only_this_years_pnl():
    buys = [dict(cand(1, "rebound", 0.7), price=100.0, exit=ev(3, 110.0, "target")),
            dict(cand(4, "trend", 0.7), price=100.0, exit=ev(7, 130.0, "target")),
            dict(cand(6, "trend", 0.7), price=125.0, exit=ev(7, 130.0, "target"))]
    ys = {"i": 5, "date": "2026-01-01", "prev_close": 120.0}
    r = portfolio.run(buys, ev(9, 128.0), sizing="share", year_start=ys)
    y = r["summary"]["ytd"]
    # lot d01 sold d03 (before the year) -> nothing; lot d04 held over the year end: 120 -> 130 = +10;
    # lot d06 bought this year 125, sold d07 at 130 = +5
    assert y["pnl"] == 15.0 and y["lots_held"] == 2 and y["lots_sold"] == 2
    assert y["return_pct"] == round(15 / (120 + 125) * 100, 2)
    s = r["summary"]
    assert s["avg_return_pct"] == round((10 + 30 + 4) / 3, 2)    # per-lot returns 10%, 30%, 4%
    assert s["avg_win_pct"] == s["avg_return_pct"] and s["avg_loss_pct"] is None


def test_year_start_is_found_in_the_bar_dates():
    bars = make_bars([10, 11, 12, 13], dates=["2025-12-30", "2025-12-31", "2026-01-02", "2026-01-05"])
    assert qbt.year_start(bars, 3) == {"i": 2, "date": "2026-01-01", "prev_close": 11}
    assert qbt.year_start(bars, 1) == {"i": 0, "date": "2025-01-01", "prev_close": None}


def test_backtest_long_short_and_combined():
    short = [cand(i, "rebound" if i % 2 else "trend", 0.55 + (i % 5) * 0.05, price=100 + i,
                  exit_=ev(i + 2, 101 + i, "target")) for i in range(0, 57, 3)]
    long_ = [lcand(i, 1.0 + (i % 4), price=90.0 + i) for i in range(0, 60, 2)]
    run = make_run(short, long_, [90.0 + i for i in range(60)])
    out = qbt.backtest(run, 0, 60, setups="both", min_prob=0.6, sizing="usd")
    st = out["strategies"]
    sh, lo, co = st["short"], st["long"], st["combined"]
    assert sh["decisions"] == len(qbt.select(short, ("rebound", "trend"), 0.6, 1)) and sh["decisions"] > 0
    assert all(t["prob"] >= 0.6 and t["reason"] == "target" for t in sh["trades"])   # sold at the profit-take
    assert lo["decisions"] > 0 and all(t["rr"] >= 2.0 for t in lo["trades"])            # the analysis' 2x by default
    assert lo["summary"]["open"] == lo["decisions"] and lo["summary"]["closed"] == 0     # long-term lots are held
    assert co["decisions"] == sh["decisions"] + lo["decisions"]
    assert co["summary"]["total_pnl"] == pytest.approx(sh["summary"]["total_pnl"] + lo["summary"]["total_pnl"], abs=0.02)
    assert co["by_strategy"]["long"]["lots"] == lo["decisions"]
    # every strategy and baseline covers the same period: its first bar -> its last close
    for sc in (sh, lo, co):
        assert sc["start_date"] == "d00" and sc["end_date"] == "d59" and sc["last_price"] == 149.0
        assert sc["lump_sum"]["shares"] == pytest.approx(sc["summary"]["invested"] / 90.0, abs=1e-5)
        assert sc["dca"] is None and sc["dca_days"] == []          # "dNN" bars: no daily closes in the period
    assert out["buy_hold_pct"] == round((149 / 90 - 1) * 100, 2)
    assert {c["setups"] for c in out["short_compare"]} == {"rebound", "trend", "both"}
    both = next(c for c in out["short_compare"] if c["setups"] == "both")
    assert both["summary"]["total_pnl"] == sh["summary"]["total_pnl"] and out["short_pool"]["both"]["qualified"] == sh["decisions"]
    assert out["long_pool"]["min_rr"] == 2.0 and out["long_pool"]["qualified"] == lo["decisions"]
    # a custom long-term bar and an impossible short-term threshold
    hi = qbt.backtest(run, 0, 60, min_rr=2.5)
    assert hi["strategies"]["long"]["trades"] and all(t["rr"] >= 2.5 for t in hi["strategies"]["long"]["trades"])
    none = qbt.backtest(run, 0, 60, setups="trend", min_prob=0.99)["strategies"]
    assert none["short"] is None and none["combined"]["by_strategy"]["short"]["lots"] == 0
    assert out["model_thresholds"] == [0.55, 0.55]


def test_a_period_limits_decisions_and_ends_trades_at_its_last_bar():
    # BUY at 10 with its profit-take on bar 25; a period ending on bar 19 still holds it at bar 19's close
    short = [cand(10, "trend", 0.9, price=100.0, exit_=ev(25, 120.0, "target")), cand(30, "trend", 0.9, price=100.0)]
    long_ = [lcand(5, 3.0, price=100.0), lcand(32, 3.0, price=100.0)]
    run = make_run(short, long_, [100.0 + i for i in range(40)])
    out = qbt.backtest(run, 8, 20, sizing="share")
    sh, lo = out["strategies"]["short"], out["strategies"]["long"]
    assert sh["decisions"] == 1 and lo is None                     # the BUY at 30 and both BUY Ls are outside
    t = sh["trades"][0]
    assert t["status"] == "open" and t["sell_date"] == "d19" and t["sell_price"] == 119.0
    assert sh["start_date"] == "d08" and sh["lump_sum"]["avg_cost"] == 108.0       # all at the period's first bar
    # the whole history: the profit-take on bar 25 is reached
    full = qbt.backtest(run, 0, 40, sizing="share")["strategies"]["short"]
    assert full["decisions"] == 2 and full["trades"][-1]["status"] == "closed"


def svc_run(n=300, first=50):
    """A stored training run with n daily bars from 2025-01-02, first P on bar `first`, for the service tests."""
    idx = pd.bdate_range("2025-01-02", periods=n, tz="America/New_York")
    utc = idx.tz_convert("UTC")
    run = make_run([cand(i, "trend", 0.9, exit_=None) for i in range(first, n, 10)], [], [100.0] * n)
    run["bars"] |= {"date": list(idx.strftime("%Y-%m-%d")), "utc": utc.as_unit("ns").asi8.copy(),
                    "session": idx.tz_localize(None).to_numpy().astype("datetime64[ns]")}
    for c in run["short_candidates"]:
        c["date"] = run["bars"]["date"][c["i"]]
    return {**run, "first": first, "symbol": "X", "timeframe": "1Day", "range": "1Y", "bar_unit": "trading days",
            "window": {}, "intraday": False}


def test_service_periods_validation_and_missing_runs():
    from backend.app.core.errors import ApiError
    from backend.app.services import analysis_service as svc
    with pytest.raises(ApiError) as e:
        svc.run_backtest("nope")
    assert e.value.status == 404
    svc._runs["t1"] = svc_run()
    try:
        periods = {p["key"]: p for p in svc.backtest_periods(svc._runs["t1"])}
        assert "1D" not in periods and "5D" not in periods                 # session ranges: intraday only
        assert periods["3M"]["available"] and periods["6M"]["available"] and periods["MAX"]["available"]
        assert not periods["1Y"]["available"] and not periods["3Y"]["available"]   # before the first P (bar 50)
        out = svc.run_backtest("t1", "3M")
        p, dates = out["period"], svc._runs["t1"]["bars"]["date"]
        three_m = (pd.Timestamp(dates[-1]) - pd.DateOffset(months=3)).strftime("%Y-%m-%d")
        assert p["end"] == dates[-1] and p["start"] == min(d for d in dates if d >= three_m) and not p["clamped"]
        assert all(p["start"] <= t["buy_date"] <= p["end"] for t in out["strategies"]["short"]["trades"])
        mx = svc.run_backtest("t1", "max")
        assert mx["period"]["start"] == mx["earliest"] == svc._runs["t1"]["bars"]["date"][50]
        assert mx["strategies"]["short"]["decisions"] == 25
        cu = svc.run_backtest("t1", "CUSTOM", start="2025-01-01", end="2025-06-30")
        assert cu["period"]["clamped"] and cu["period"]["start"] == mx["earliest"] and cu["period"]["end"] == "2025-06-30"
        with pytest.raises(ApiError):
            svc.run_backtest("t1", "1Y")                                  # not covered by this training
        with pytest.raises(ApiError):
            svc.run_backtest("t1", "2W")
        with pytest.raises(ApiError):
            svc.run_backtest("t1", "CUSTOM")                              # needs a start date
        with pytest.raises(ApiError):
            svc.run_backtest("t1", "MAX", min_rr=-1)
        assert svc.run_backtest("t1", "MAX", min_prob=None)["params"]["min_prob"] is None
    finally:
        svc._runs.pop("t1", None)


def test_dca_schedules_buy_each_weekday_at_the_session_close():
    # Mon 2026-11-23 .. Fri 2026-12-04, Thanksgiving (Thu 11-26) closed
    dates = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27",
             "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]
    daily = {"date": dates, "close": [float(i) for i in range(1, 10)]}
    s = qbt.dca_schedules(daily, "2026-11-23", "2026-12-04")
    assert [b["date"] for b in s["Monday"]] == ["2026-11-23", "2026-11-30"]
    assert [b["date"] for b in s["Thursday"]] == ["2026-11-27", "2026-12-03"]     # holiday -> the next session
    assert [b["price"] for b in s["Friday"]] == [4.0, 9.0]
    # a period starting mid-week: that week only has the sessions from its start
    late = qbt.dca_schedules(daily, "2026-11-25", "2026-12-01")
    assert [b["date"] for b in late["Monday"]] == ["2026-11-25", "2026-11-30"]
    assert [b["date"] for b in late["Friday"]] == ["2026-11-27", "2026-12-01"]    # no Friday yet -> last session


def test_backtest_dca_uses_the_best_weekday():
    dates = list(pd.bdate_range("2026-01-05", periods=20).strftime("%Y-%m-%d"))
    closes = [100.0 - 5 * (i % 5) for i in range(20)]               # every Friday is the cheapest close
    long_ = [lcand(i, 3.0, price=closes[i]) for i in (0, 7, 14)]
    run = make_run([], long_, closes, daily={"date": dates, "close": closes})
    run["bars"]["date"] = dates
    sc = qbt.backtest(run, 0, 20)["strategies"]["long"]
    assert sc["dca"]["day"] == "Friday" and sc["dca"]["buys"] == 4 and sc["dca"]["avg_cost"] == 80.0
    assert [d["day"] for d in sc["dca_days"]] == list(qbt.WEEKDAYS)
    assert sc["dca"]["pnl"] == max(d["pnl"] for d in sc["dca_days"]) and sc["dca"]["cost"] == sc["summary"]["invested"]


def test_average_cost_and_same_money_baselines():
    # 1 share at 100 (sold at its profit-take, 120) and 1 share at 50 (still held); last close 80
    buys = [dict(cand(1, "rebound", 0.9), price=100.0, exit=ev(2, 120.0, "target")), dict(cand(4, "trend", 0.9), price=50.0)]
    weekly = {"Monday": [ev(0, 100.0), ev(3, 40.0), ev(5, 60.0), ev(8, 80.0)],   # one session close per week
              "Friday": [ev(2, 200.0), ev(4, 200.0)]}
    v = portfolio._variant(buys, ev(8, 80.0), "share", limit=None, weekly=weekly)
    s = v["summary"]
    assert s["shares"] == 2 and s["avg_cost"] == 75.0                       # $150 for 2 shares
    assert s["open_shares"] == 1 and s["open_cost"] == 50.0 and s["open_avg_cost"] == 50.0
    assert v["hold_all"]["avg_cost"] == 75.0 and v["hold_all"]["value"] == 160.0 and v["last_price"] == 80.0
    # all $150 at the first BUY's close (100): 1.5 shares
    ls = v["lump_sum"]
    assert ls["shares"] == 1.5 and ls["avg_cost"] == 100.0 and ls["pnl"] == -30.0 and ls["pnl_pct"] == -20.0
    # weekly DCA, the same $150: Monday (100, 40, 60, 80) beats Friday (200, 200)
    d = v["dca"]
    assert d["day"] == "Monday" and [x["day"] for x in v["dca_days"]] == ["Monday", "Friday"]
    assert d["buys"] == 4 and d["per_buy"] == 37.5 and d["cost"] == 150.0 and d["last_buy_date"] == "d08"
    shares = 37.5 * (1 / 100 + 1 / 40 + 1 / 60 + 1 / 80)
    assert d["shares"] == round(shares, 6) and d["avg_cost"] == round(150 / shares, 2)
    assert d["pnl"] == round(shares * 80 - 150, 2)
    # without the weekly bars (the analysis' own simulation) there is no DCA
    assert portfolio._variant(buys, ev(8, 80.0), "share", limit=None)["dca"] is None
    # from a period's first bar instead: all $150 at 90 there
    p = portfolio._variant(buys, ev(8, 80.0), "share", limit=None, weekly=weekly, start=ev(0, 90.0))
    assert p["start_date"] == "d00" and p["lump_sum"]["avg_cost"] == 90.0 and p["dca"] == d
    assert p["buy_hold"]["pnl_pct"] == round((80 / 90 - 1) * 100, 2)


def test_long_term_lots_sized_by_sma():
    # closes fall 100 -> 81 then rise to 100: SMA(5) is above the close while falling, below it while rising
    closes = [100.0 - i for i in range(20)] + [81.0 + i for i in range(20)]
    long_ = [lcand(i, 3.0, price=closes[i]) for i in (2, 10, 30)]
    run = make_run([cand(30, "trend", 0.9, price=closes[30])], long_, closes)
    rule = {"length": 5, "below": 2.0, "above": 0.5}
    out = qbt.backtest(run, 0, 40, sizing="usd", long_sma=rule)
    lo = out["strategies"]["long"]
    t = {x["buy_date"]: x for x in lo["trades"]}
    assert t["d02"]["scale"] == 1.0 and t["d02"]["sma_side"] is None          # fewer than 5 bars: no SMA yet
    assert t["d10"]["sma_side"] == "below" and t["d10"]["cost"] == 200.0 and t["d10"]["sma"] == 92.0
    assert t["d30"]["sma_side"] == "above" and t["d30"]["cost"] == 50.0
    assert lo["summary"]["invested"] == 350.0 and lo["dca_days"] == [] and lo["lump_sum"]["cost"] == 350.0
    assert lo["by_sma"]["below"]["lots"] == 1 and lo["by_sma"]["above"]["lots"] == 1
    # short-term lots keep the usual size; "1 share" sizing scales the shares
    assert out["strategies"]["short"]["trades"][0]["cost"] == 100.0
    sh = qbt.backtest(run, 0, 40, sizing="share", long_sma=rule)["strategies"]["long"]["trades"]
    assert sorted(x["qty"] for x in sh) == [0.5, 1.0, 2.0]
    off = qbt.backtest(run, 0, 40)["strategies"]["long"]
    assert off["summary"]["invested"] == 300.0 and off["by_sma"] is None and out["params"]["long_sma"] == rule


def test_service_validates_sma_sizing():
    from backend.app.core.errors import ApiError
    from backend.app.services import analysis_service as svc
    svc._runs["t2"] = svc_run()
    try:
        for bad in ({"length": 2, "below": 2.0, "above": 0.5}, {"length": 200, "below": 0.0, "above": 0.5}):
            with pytest.raises(ApiError):
                svc.run_backtest("t2", "MAX", long_sma=bad)
        ok = svc.run_backtest("t2", "MAX", long_sma={"length": 20, "below": 3.0, "above": 1.0})
        assert ok["params"]["long_sma"]["below"] == 3.0
    finally:
        svc._runs.pop("t2", None)
