"""Day-trade strategy (quant/daytrade.py) on synthetic 5-minute bars (no network)."""
import numpy as np
import pandas as pd
import pytest

from backend.app.quant import daytrade as dt
from backend.app.quant import features as qf
from backend.app.quant.targets import atr
from backend.app.services.frames import bars_frame

from .conftest import synthetic_bars
from .test_analysis_service import daily_frame, factors_for

ET = "America/New_York"


def regular(start="2026-01-05T00:00:00Z", tf="5Min", tf_min=5):
    df = bars_frame(synthetic_bars(tf, start, max_bars=200000))
    et = df.index.tz_convert(ET)
    m = et.hour * 60 + et.minute
    df = df[(m >= 570) & (m < 960)]
    rng = np.random.default_rng(11)                    # rougher intraday path so the setups fire
    c = df["close"].to_numpy() + np.cumsum(rng.normal(0, 0.15, len(df)))
    df = df.assign(close=c, open=c - rng.normal(0, 0.1, len(df)), high=c + 0.3, low=c - 0.3,
                   volume=1000 + rng.integers(0, 500, len(df)))
    session = pd.Series(df.index.tz_convert(ET).tz_localize(None).normalize(), index=df.index)
    return df, session


def inputs(df, session):
    daily = daily_frame()
    dates = pd.DatetimeIndex(session.to_numpy())
    a = qf.align(atr(daily["high"], daily["low"], daily["close"]).rename("a").to_frame(), dates, "previous")["a"].to_numpy()
    return daily, dates, a


def test_setups_and_features_use_no_future_bars():
    df, session = regular("2026-09-01T00:00:00Z")
    daily, dates, a = inputs(df, session)
    factors = factors_for(daily.index[0], daily.index[-1])

    def build(k):
        d, s = df.iloc[:k], session.iloc[:k]
        cx = dt.context(d, s, a[:k], 5)
        names = dt.setups(d, cx)
        prev = qf.align(daily[["high", "low", "close"]], dates[:k], "previous")
        mk = qf.align(qf.market_features(daily["close"], factors), dates[:k], "previous")
        return names, dt.features(d, cx, prev, mk, names)

    names_full, f_full = build(len(df))
    for k in (900, 1333, 1700):                       # cut in the middle of sessions too
        names_cut, f_cut = build(k)
        for side in dt.SIDES:
            assert (names_cut[side] == names_full[side][:k]).all()
        pd.testing.assert_frame_equal(f_cut, f_full.iloc[:k], check_exact=False, rtol=1e-9)
    assert sum((names_full[s] != "").sum() for s in dt.SIDES) > 50     # the setups do fire


def test_every_trade_is_closed_by_the_session_end():
    df, session = regular("2026-09-01T00:00:00Z")
    _, _, a = inputs(df, session)
    cx = dt.context(df, session, a, 5)
    c = df["close"].to_numpy()
    for side in dt.SIDES:
        label, resolved, outcome, exit_i, exit_px = dt.outcomes(df, cx, side)
        done = exit_i >= 0
        assert (cx.session[exit_i[done]] == cx.session[done]).all()          # never held overnight
        assert (exit_i[done] > np.flatnonzero(done)).all()
        closed = outcome == dt.CLOSE
        assert (exit_i[closed] == cx.last[closed]).all()                      # "close" = the session's last bar
        assert np.allclose(exit_px[closed], c[exit_i[closed]])
        tgt = outcome == dt.TARGET
        r = np.array([dt.trade_return(side, c[i], exit_px[i]) for i in np.flatnonzero(tgt)])
        assert (r > 0).all()                                                 # profit-takes gain on both sides
        assert np.isnan(label[cx.session == cx.session[-1]]).all() or cx.minute[-1] + 5 >= 390


@pytest.mark.parametrize("tf, tf_min", [("5Min", 5), ("1Hour", 60)])
def test_analyze_payload(monkeypatch, tf, tf_min):
    monkeypatch.setattr(dt, "TRAIN_SESSIONS", 30)
    monkeypatch.setattr(dt, "WARMUP_SESSIONS", 10)
    monkeypatch.setattr(dt, "MIN_EVAL_SESSIONS", 15)
    df, session = regular("2026-05-01T00:00:00Z", tf, tf_min)
    daily, _, _ = inputs(df, session)
    factors = factors_for(daily.index[0], daily.index[-1])
    et = df.index.tz_convert(ET).tz_localize(None)
    times = (df.index.asi8 // 10**9).astype(np.int64)
    stamps = list(et.strftime("%Y-%m-%d %H:%M"))
    start = df.index[-1] - pd.Timedelta(days=7)
    r = dt.analyze(df, session, daily, factors, tf_min, start, None, times, stamps, retrain_sessions=10)
    assert set(r["sides"]) == {"long", "short"} and r["window"]["sessions"] >= 15
    for side, s in r["sides"].items():
        sign = 1 if side == "long" else -1
        for sg in s["signals"]:
            assert sg["setup"] in dt.SETUPS and sg["prob"] >= sg["threshold"]
            hhmm = sg["date"][11:]
            close_min = int(hhmm[:2]) * 60 + int(hhmm[3:]) - 570 + tf_min
            assert dt.FIRST_ENTRY_MIN <= close_min <= dt.LAST_ENTRY_MIN       # inside the entry window
            assert sign * (sg["target"] - sg["entry"]) > 0 and sign * (sg["entry"] - sg["stop"]) > 0
            if sg["status"] == "closed":
                assert sg["exit"]["date"][:10] == sg["date"][:10]            # flat by the close
                assert sg["outcome"] in (dt.TARGET, dt.STOP, dt.CLOSE)
        times_s = [x["time"] for x in s["signals"]]
        assert times_s == sorted(times_s)
        st = s["stats"]
        assert st["signals"] == len(s["signals"]) and {"auc", "base_rate", "verdict"} <= set(st)
        assert s["current"] is None or 0 <= s["current"]["prob"] <= 1
        for c in r["_backtest"]["candidates"][side]:
            assert c["setup"] in dt.SETUPS and 0 <= c["prob"] <= 1
    tr = r["training"]["long"]["first"]
    assert tr is None or tr["end"] < tr["predicts_from"]                    # trained only on known outcomes
    cur = r["training"]["long"]["current"]
    assert cur is None or cur["predicts_from"] == "now"
