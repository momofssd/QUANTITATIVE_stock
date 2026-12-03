import numpy as np
import pytest

from backend.app.quant import brackets as qb
from backend.app.quant import portfolio


# ---------------------------------------------------------------- profit-take / stop-loss levels
def test_fixed_levels():
    lv = qb.fixed_levels(np.array([100.0]), np.array([2.0]), 1.5, 1.0)
    assert lv.at(0) == (103.0, 98.0)
    lv = qb.fixed_levels(np.array([100.0]), np.array([2.0]), 1.5, 1.0, sign=-1)
    assert lv.at(0) == (97.0, 102.0)


# ---------------------------------------------------------------- $100 simulation
def ev(i, price, exit_=None, setup="rebound"):
    return {"i": i, "time": i * 100, "date": f"d{i}", "price": price, "exit": exit_, "setup": setup}


def hit(i, price, reason):
    return {"i": i, "time": i * 100, "date": f"d{i}", "price": price, "reason": reason}


def test_short_lots_sell_at_their_own_profit_take_or_stop_loss_and_are_held_otherwise():
    buys = [ev(1, 100.0, hit(3, 102.0, "target")), ev(2, 100.0, hit(4, 97.0, "stop"), "trend"), ev(6, 50.0)]
    r = portfolio.run(portfolio.tag(buys, "short"), ev(9, 55.0))
    s = r["summary"]
    assert [t["reason"] for t in r["trades"]] == ["open", "stop", "target"]          # newest lot first
    assert [t["pnl"] for t in r["trades"]] == [10.0, -3.0, 2.0]
    assert s["lots"] == 3 and s["closed"] == 2 and s["open"] == 1 and s["win_rate"] == 0.5
    assert s["realized_pnl"] == -1.0 and s["open_pnl"] == 10.0 and s["total_pnl"] == 9.0 and s["open_up"] == 1
    assert s["max_lots"] == 2 and s["max_capital"] == 200                          # both sold before the d6 BUY
    assert r["by_setup"]["trend"]["realized_pnl"] == -3.0
    assert r["by_strategy"]["short"]["lots"] == 3 and r["by_strategy"]["long"]["lots"] == 0


def test_long_lots_are_held_and_marked_to_the_last_close():
    r = portfolio.run(portfolio.tag([ev(1, 100.0), ev(2, 50.0)], "long"), ev(9, 120.0))
    s = r["summary"]
    assert s["closed"] == 0 and s["open"] == 2 and s["win_rate"] is None and s["open_up"] == 2
    assert s["open_pnl"] == 160.0 and s["realized_pnl"] == 0 and s["max_lots"] == 2
    assert s["open_return_pct"] == 80.0
    assert all(t["status"] == "open" and t["reason"] == "open" and t["strategy"] == "long" for t in r["trades"])


def test_one_share_sizing():
    buys = [ev(1, 100.0, hit(5, 110.0, "target")), ev(3, 80.0, hit(5, 110.0, "target"), "trend")]
    r = portfolio.run(buys, ev(9, 45.0), sizing="share")
    assert [t["pnl"] for t in r["trades"]] == [30.0, 10.0] and [t["cost"] for t in r["trades"]] == [80.0, 100.0]
    s = r["summary"]
    assert s["invested"] == 180.0 and s["max_capital"] == 180.0 and s["return_pct"] == round(40 / 180 * 100, 2)
    assert r["by_setup"]["trend"]["realized_pnl"] == 30.0 and r["trades"][0]["pnl_pct"] == 37.5


def test_simulation_covers_each_strategy_and_both_together():
    long_buys = [ev(i, 100.0) for i in range(0, 80, 2)]
    short_buys = [ev(i, 100.0, hit(i + 1, 101.0, "target")) for i in range(1, 11, 2)]
    sim = portfolio.simulate_decisions(long_buys, short_buys, ev(90, 110.0))
    lo, sh, co = (sim["usd"][k] for k in ("long", "short", "combined"))
    assert lo["buys"] == portfolio.LISTED and lo["start_date"] == "d20"          # the 30 most recent long BUYs
    assert sh["buys"] == 5 and sh["start_date"] == "d1"
    assert co["buys"] == 35 and co["start_date"] == "d1"                         # both lists, earliest first
    assert co["summary"]["total_pnl"] == round(lo["summary"]["total_pnl"] + sh["summary"]["total_pnl"], 2)
    assert co["by_strategy"]["long"]["lots"] == 30 and co["by_strategy"]["short"]["lots"] == 5
    assert lo["summary"]["open"] == 30 and lo["summary"]["closed"] == 0           # long-term lots are held
    assert set(sim) >= {"usd", "share"} and portfolio.simulate_decisions([], [], ev(1, 1.0)) is None
