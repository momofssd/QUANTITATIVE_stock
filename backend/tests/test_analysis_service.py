"""Full analysis pipeline on synthetic data (no network). Retraining is made sparse to keep the test fast."""
import numpy as np
import pandas as pd
import pytest

from backend.app.quant.features import GROUPS, align, build_features
from backend.app.services import analysis_service as svc
from backend.app.services.frames import bars_frame
from backend.app.yahoo_api.client import FACTORS

from .conftest import synthetic_bars

ET = "America/New_York"


def factors_for(start, end):
    rng = np.random.default_rng(3)
    idx = pd.bdate_range(start - pd.Timedelta(days=400), end)
    f = pd.DataFrame({k: 50 + np.cumsum(rng.normal(0, 0.5, len(idx))) for k in FACTORS}, index=idx)
    f["rate"] = 2 + np.cumsum(rng.normal(0, 0.01, len(idx)))
    return f


def frame(tf, start):
    df = bars_frame(synthetic_bars(tf, start))
    session = pd.Series(df.index.tz_convert(ET).tz_localize(None).normalize(), index=df.index)
    return df, session


def daily_frame():
    d, s = frame("1Day", "2016-01-04T00:00:00Z")
    d.index = pd.DatetimeIndex(s.to_numpy())
    return d


def daily_close():
    return daily_frame()["close"]


def test_features_have_groups_and_no_lookahead():
    dc = daily_close()
    df = pd.DataFrame({"open": dc, "high": dc + 1, "low": dc - 1, "close": dc, "volume": 1000.0})
    factors = factors_for(dc.index[0], dc.index[-1])
    full = build_features(df, factors)
    cut = build_features(df.iloc[:-50], factors)
    assert set(full.columns) <= set(GROUPS)
    # Values on a past day must not change when later bars are added.
    pd.testing.assert_frame_equal(full.iloc[:-50], cut, check_exact=False, rtol=1e-9)


def test_align_modes():
    daily = pd.DataFrame({"x": [1.0, 2.0, 3.0]}, index=pd.to_datetime(["2026-11-16", "2026-11-17", "2026-11-20"]))
    bars = pd.to_datetime(["2026-11-17", "2026-11-18", "2026-11-20"])
    assert align(daily, pd.DatetimeIndex(bars), "same")["x"].tolist() == [2.0, 2.0, 3.0]
    assert align(daily, pd.DatetimeIndex(bars), "previous")["x"].tolist() == [1.0, 2.0, 2.0]  # never same day
    week = pd.DatetimeIndex(pd.to_datetime(["2026-11-16"]))  # weekly bar stamped Monday, closes Friday
    assert align(daily, week, "week_end")["x"].tolist() == [3.0]


@pytest.mark.parametrize("tf, rng, start", [("1Day", "5Y", "2016-01-04T00:00:00Z"),
                                             ("1Day", "1Y", "2016-01-04T00:00:00Z"),
                                             ("1Hour", "1M", "2025-06-01T00:00:00Z")])
def test_compute_payload(monkeypatch, tf, rng, start):
    monkeypatch.setattr(svc, "MIN_RETRAIN_EVERY", 126)
    df, session = frame(tf, start)
    if tf != "1Day":  # regular-hours bars only, like the chart
        et = df.index.tz_convert(ET)
        keep = ((et.hour * 60 + et.minute) < 960) & ((et.hour * 60 + et.minute + 60) > 570)
        df, session = df[keep], session[keep]
    daily = daily_frame()
    factors = factors_for(daily.index[0], daily.index[-1])
    now = pd.Timestamp.now(tz=ET)
    start_view, end_view = svc.display_window(rng, None, None, now)
    r = svc.compute("TEST", df, session, daily, factors, rng=rng, tf=tf, intraday=tf != "1Day",
                    display_start=start_view, display_end=end_view, tp_atr=2.0, sl_atr=0.8)
    assert set(r["targets"]) == {"short"}
    t = r["targets"]["short"]
    buys = []
    if tf in svc.DAYTRADE_TFS:      # 1-minute to 1-hour: the day-trade strategy replaces the short-term BUY
        assert t is None and r["_backtest"]["short_candidates"] == []
    else:
        assert r["params"]["tp_atr"] == 2.0 and t["spec"]["target_atr"] == 2.0 and t["spec"]["stop_atr"] == 0.8
        assert t["spec"]["horizon"] == 5 and t["trades"]["rules"]["time_limit"] is False
        buys = t["signals"]
        for s in buys:
            assert s["tp_atr"] == pytest.approx(2.0, abs=0.02) and s["sl_atr"] == pytest.approx(0.8, abs=0.02)
            assert s["target"] > s["entry"] > s["stop"]
            tr = s["trade"]
            assert tr["status"] in ("closed", "open")
            if tr["status"] == "closed":                    # no time limit: only the profit-take or the stop-loss
                assert tr["reason"] in ("target", "stop")
            w = s["why"]                                    # every decision explains itself
            assert set(w["setups"]) == {"rebound", "trend"} and w["setups"][s["setup"]]["active"]
            assert w["factors"] and {f["group"] for f in w["factors"]} <= set(GROUPS.values())
            assert any(v["label"] == "RSI(14)" for v in w["values"])
        assert {"reliable", "verdict", "base_rate", "auc", "signals", "hit_rate"} <= set(t["stats"])
        assert t["current"] is not None and 0 <= t["current"]["prob"] <= 1
        rec = t["current"]["recent"]          # momentum: today's model on the last K lines, ending at the current one
        assert len(rec) == svc.MOMENTUM_BARS and rec[-1]["date"] == t["current"]["date"]
        assert rec[-1]["prob"] == t["current"]["prob"]
    bar_times = set(svc.et_epoch(df.index).tolist())
    times = [s["time"] for s in buys]
    assert times == sorted(times) and set(times) <= bar_times   # markers land on the chart's bars

    # long-term BUY: (rebound AND reward >= 2x risk) OR panic selling (daily RSI < 30 AND VIX >= 25), held
    lg = r["long"]
    assert lg["spec"]["min_rr"] == 2.0 and lg["spec"]["panic_rsi"] == 30 and lg["spec"]["panic_vix"] == 25
    ltimes = [s["time"] for s in lg["signals"]]
    assert ltimes == sorted(ltimes) and set(ltimes) <= bar_times
    for s in lg["signals"]:
        if s["setup"] == "panic":
            assert s["panic"] and s["why"]["setups"]["panic"]["active"]
            assert all(c["ok"] for c in s["why"]["setups"]["panic"]["checks"])
            if tf == "1Day":    # weekly: any panic day in the week; intraday: the previous day's values
                assert s["rsi"] < 30 and s["vix"] >= 25
        else:
            assert s["setup"] == "rebound" and s["rr"] >= 2.0 and s["why"]["setups"]["rebound"]["active"]
            assert s["reward"] == pytest.approx(s["rr"] * s["risk"], rel=0.02, abs=0.02)
        assert s["stop"] <= s["entry"] <= s["target"] and s["held"]["days"] >= 0
    assert lg["summary"]["decisions"] == len(lg["signals"])
    assert lg["current"] is not None and "i" not in lg["current"]

    # backtests: over the model-check window, the default settings reproduce the analysis' decisions exactly
    from backend.app.quant import backtest as qbt
    run = r["_backtest"]
    bars = run["bars"]
    assert len(bars["date"]) == len(df) and bars["date"][-1] == r["asof"]
    assert all(c["setup"] in ("rebound", "trend") and 0 <= c["prob"] <= 1 for c in run["short_candidates"])
    w0 = bars["date"].index(r["window"]["start"])
    w1 = bars["date"].index(r["window"]["end"]) + 1
    assert run["first"] <= w0                                   # out-of-sample history reaches before the window
    st = qbt.backtest(run, w0, w1)["strategies"]
    if st["short"]:
        assert [x["buy_date"] for x in st["short"]["trades"]][::-1] == [s["date"] for s in buys]
    if st["long"]:
        assert [x["buy_date"] for x in st["long"]["trades"]][::-1] == [s["date"] for s in lg["signals"]]
        assert st["long"]["summary"]["closed"] == 0
    if st["combined"]:
        assert st["combined"]["summary"]["lots"] == sum(st[k]["summary"]["lots"] for k in ("long", "short") if st[k])
        sm = st["combined"]["summary"]
        dc = st["combined"]["dca"]
        assert dc["cost"] == sm["invested"] and dc["buys"] >= 1 and dc["day"] in qbt.WEEKDAYS
        assert dc["first_buy_date"] >= r["window"]["start"][:10] and dc["last_buy_date"] <= r["asof"][:10]
        assert dc["pnl"] == max(d["pnl"] for d in st["combined"]["dca_days"])
        assert all(st[k]["start_date"] == r["window"]["start"] for k in qbt.STRATEGIES if st[k])   # one period
    # the analysis' own numbers count only the model check's folds
    if t is not None:
        assert t["stats"]["folds"] == r["training"]["targets"]["short"]["folds"]
        assert r["training"]["targets"]["short"]["first"]["predicts_from"] >= r["window"]["start"]
    else:
        assert r["training"]["targets"] == {} and "short" not in (r["projection"] or {}).get("sides", {})
    full = qbt.backtest(run, run["first"], len(bars["date"]))["strategies"]
    if st["short"] and full["short"]:
        assert full["short"]["decisions"] >= st["short"]["decisions"]

    assert len(r["k_momentum"]) == svc.MOMENTUM_BARS and r["k_momentum"][-1]["rsi"] is not None
    tr = r["training"]
    assert tr["data"]["bars"] == len(df) and tr["train_bars"] == svc.TRAIN_BARS
    assert set(tr["targets"]) == (set() if t is None else {"short"})
    cur = tr["targets"]["short"]["current"] if t is not None else None
    assert cur is None or (cur["rows"] <= svc.TRAIN_BARS and cur["start"] <= cur["end"] <= tr["data"]["end"])
    first = tr["targets"]["short"]["first"] if t is not None else None
    if first:
        assert first["end"] < first["predicts_from"] and first["predicts_from"] >= r["window"]["start"]  # no look-ahead
        assert first["rows"] >= tr["min_train"]
    pj = r["projection"]
    if pj:
        assert pj["closer"] in ("short", "long", None)
        assert set(pj["sides"]) == ({"long"} if t is None else {"short", "long"})
        for v in pj["sides"].values():
            if v and not v["now"]:
                assert abs(v["move_atr"]) <= 3.0 + 1e-9 and v["zone"][0] <= v["price"] <= v["zone"][1]
        v = pj["sides"].get("short")
        if v and not v["now"]:
            assert v["prob"] >= v["threshold"] and v["target"] > v["price"] > v["stop"]
        v = pj["sides"]["long"]
        if v and not v["now"]:
            assert v["setup"] == "panic" or (v["rr"] >= 2.0 and v["setup"] == "rebound")
    sim = r["simulation"]
    if sim:
        for sz in ("usd", "share"):
            for k in ("long", "short", "combined"):
                v = sim[sz][k]
                if v is None:
                    continue
                sm = v["summary"]
                assert sm["lots"] == v["buys"] and sm["closed"] + sm["open"] == sm["lots"]
                assert sum(x["lots"] for x in v["by_setup"].values()) == sm["lots"]  # every BUY has a setup
                assert sm["total_pnl"] == pytest.approx(sum(x["pnl"] for x in v["trades"]), abs=0.05)
            if sim[sz]["long"]:
                assert sim[sz]["long"]["summary"]["closed"] == 0
    assert r["timeframe"] == tf and r["window"]["bars"] >= min(svc.MIN_EVAL_BARS, len(df) - 1)
    assert {f["factor"] for f in r["relations"]} == set(FACTORS)
    assert r["window"]["start_time"] <= r["range_window"]["start_time"]   # the trained window covers the range
    rw = r["range_window"]
    assert 0 < rw["bars"] <= r["window"]["bars"]
    for rows in (buys, lg["signals"]):
        in_range = [s for s in rows if s["in_range"]]
        assert all(s["time"] >= rw["start_time"] for s in in_range)
        assert all(s["time"] < rw["start_time"] for s in rows if not s["in_range"])
    if t is not None:
        assert t["range_stats"]["signals"] == len([s for s in buys if s["in_range"]])
        assert {"signals", "every_day", "buy_hold_pct", "rules"} <= set(t["trades"])
