import numpy as np
import pandas as pd
import pytest

from backend.app.quant import features as qf
from backend.app.quant import projection as qp
from backend.app.yahoo_api.client import FACTORS


def market():
    idx = pd.bdate_range("2022-01-03", periods=700)
    rng = np.random.default_rng(5)
    c = pd.Series(100 + np.cumsum(rng.normal(0, 0.5, len(idx))), index=idx)
    c.iloc[-1] = 100.0
    c.iloc[-2] = 100.0                          # current close = previous close -> 1-bar return 0
    df = pd.DataFrame({"open": c.shift(1).fillna(c.iloc[0]), "high": c + 1, "low": c - 1, "close": c,
                       "volume": 1000.0})
    f = pd.DataFrame({k: 50 + np.cumsum(rng.normal(0, 0.5, len(idx) + 300)) for k in FACTORS},
                     index=pd.bdate_range(idx[0] - pd.Timedelta(days=420), periods=len(idx) + 300))
    return df, f[f.index <= idx[-1]]


class Stub:
    """P = 1 when the 1-bar log return is at or below a level."""
    def __init__(self, col: int, level: float):
        self.col, self.level = col, level

    def predict_proba(self, x):
        p = float(x[0, self.col] <= self.level)
        return np.array([[1 - p, p]])


def run(monkeypatch, now=None):
    df, f = market()
    names = list(qf.build_features(df.iloc[-qp.TAIL:], f, daily_close=df["close"].iloc[-qp.TAIL:],
                                   bar_dates=df.index[-qp.TAIL:], mode="same").columns)
    col = names.index("ret_1")
    # every bar is in a rebound setup: only the decision rules decide
    monkeypatch.setattr(qp, "compute_setups", lambda b: pd.DataFrame(
        {"rebound": True, "trend": False, "top": False}, index=b.index))

    def far_up(b, x, s):            # a second rule: a close at least 3% above 100
        return {"hit": float(b["close"].iloc[-1]) >= 103.0, "setup": "rebound", "rr": 2.5}

    rules = {
        "short": qp.Rule(qp.model_rule(qp.Side(Stub(col, -0.02), 0.5), lambda s: "rebound"),
                         lambda b, setup: {"target": 110.0, "stop": 90.0}),
        "long": qp.Rule(far_up, lambda b, setup: {}),
    }
    return qp.project(df, df["close"], f, df.index, "same", 2.0, rules, now or {"short": False, "long": False})


def test_projected_prices_are_the_nearest_trigger(monkeypatch):
    pj = run(monkeypatch)
    buy_at = 100 * np.exp(-0.02)                                         # 98.02
    s, lo = pj["sides"]["short"], pj["sides"]["long"]
    assert s["price"] <= buy_at < s["price"] + qp.FINE_ATR * 2.0 + 1e-9  # within one fine step (0.1)
    assert s["move_atr"] < 0 and s["setup"] == "rebound" and s["prob"] >= s["threshold"]
    assert s["zone_open"] and s["zone"][0] < s["price"]                  # still a BUY further down
    assert s["target"] == 110.0 and s["stop"] == 90.0
    assert lo["price"] == pytest.approx(103.0, abs=qp.FINE_ATR * 2.0) and lo["move_atr"] > 0 and lo["rr"] == 2.5
    assert pj["closer"] == "short"                                       # -2% is nearer than +3%


def test_current_signal_is_reported_as_now(monkeypatch):
    pj = run(monkeypatch, now={"short": False, "long": True})
    assert pj["sides"]["long"]["now"] and pj["sides"]["long"]["price"] == 100.0 and pj["closer"] == "long"
    assert not pj["sides"]["short"]["now"]
