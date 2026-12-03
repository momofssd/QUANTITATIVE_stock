"""Backtest scenarios on top of one training run (the Backtests page), over one period of bars [i0, i1).

The analysis keeps, from the first bar with an out-of-sample probability to the last bar:
  short_candidates  every bar in a BUY setup (rebound / trend) with the short-term model's out-of-sample probability,
                    that model's own threshold there, and the trade's profit-take / stop-loss exit (None = still held)
  long_candidates   every bar in the rebound setup with its reward / risk in points, and every panic-selling bar
                    (quant/longterm.py)
  bars              every bar's time, date and close, and whether it opens a week

Strategies, all over the same period:
  long      long-term BUYs: (rebound AND reward >= min_rr x risk) OR panic selling, one per cooldown; every lot held (judged by its
            unrealized gain / loss at the period's last close)
  short     short-term BUYs: setup in the chosen setups (rebound / trend / both) AND P >= threshold, one per cooldown;
            each lot sold at its profit-take or stop-loss, no time limit (an exit after the period's end = still held)
  combined  both lists of BUYs together, each lot by its own rule

threshold = the model's own (training base rate + 10 pts, per retrain) and min_rr = the analysis' 2.0 unless the user
sets a number - so over the analysis' model-check window the backtest uses exactly the decisions shown in the analysis.

Optional long-term sizing by SMA (long_sma = {length, below, above}): a BUY L whose close is below the SMA(length) of
the chart's bars buys `below` x the usual lot, at or above it `above` x (no SMA yet = 1x). Short-term lots are unchanged.

Baselines with the same money as the BUYs, over the same period (its first bar -> its last close): weekly DCA at the
daily session close of one weekday every week - tried for Monday to Friday, the best one shown (chosen with
hindsight, so a demanding benchmark) - all of it at the period's first bar (lump sum), and the same BUYs never sold.
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from datetime import date, timedelta

import numpy as np

from . import portfolio

SETUP_CHOICES = {"rebound": ("rebound",), "trend": ("trend",), "both": ("rebound", "trend")}
STRATEGIES = ("long", "short", "combined")
WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")
SMA_LENGTH = (5, 400)      # allowed SMA lengths (bars) for the long-term sizing ...
SMA_SCALE = (0.1, 10.0)    # ... and lot multipliers below / above it


def _passes(c: dict, min_prob: float | None) -> bool:
    return c["prob"] >= (c["threshold"] if min_prob is None else min_prob)


def select(candidates: list[dict], setups: tuple[str, ...], min_prob: float | None, cooldown: int) -> list[dict]:
    """Short-term BUY decisions under the rules (chronological). min_prob None = the model's threshold."""
    out, last = [], -10**9
    for c in candidates:
        if c["setup"] not in setups or not _passes(c, min_prob) or c["i"] - last <= cooldown:
            continue
        last = c["i"]
        out.append(c)
    return out


def select_long(candidates: list[dict], min_rr: float, cooldown: int) -> list[dict]:
    """Long-term BUY decisions (chronological): reward / risk >= min_rr or panic selling, one per cooldown."""
    out, last = [], -10**9
    for c in candidates:
        if (c["rr"] < min_rr and not c.get("panic")) or c["i"] - last <= cooldown:
            continue
        last = c["i"]
        out.append(c)
    return out


def bar(bars: dict, i: int) -> dict:
    return {"i": i, "time": bars["time"][i], "date": bars["date"][i], "price": bars["close"][i]}


def year_start(bars: dict, last: int) -> dict:
    """Jan 1 of the year of bar `last`: its first bar and the previous year's last close."""
    year = bars["date"][last][:4]
    ys = bisect_left(bars["date"], f"{year}-01-01", 0, last + 1)
    return {"i": ys, "date": f"{year}-01-01", "prev_close": bars["close"][ys - 1] if ys > 0 else None}


def dca_schedules(daily: dict, d0: str, d1: str) -> dict[str, list[dict]]:
    """Weekday -> one purchase per week at that weekday's daily session close, for the sessions dated d0..d1
    (YYYY-MM-DD). A holiday buys on the next session of that week, or the week's last session if none follows."""
    dates = daily["date"]
    weeks: dict[date, list[tuple[int, int]]] = {}
    for k in range(bisect_left(dates, d0), bisect_right(dates, d1)):
        d = date.fromisoformat(dates[k])
        weeks.setdefault(d - timedelta(days=d.weekday()), []).append((d.weekday(), k))
    out = {}
    for wd, name in enumerate(WEEKDAYS):
        plan = []
        for days in weeks.values():          # chronological
            k = next((k for w, k in days if w >= wd), days[-1][1])
            plan.append({"date": dates[k], "price": daily["close"][k]})
        out[name] = plan
    return out


def sma(close: list[float], length: int) -> np.ndarray:
    """Simple moving average of the last `length` closes at every bar (NaN before `length` bars)."""
    c = np.asarray(close, dtype=float)
    out = np.full(len(c), np.nan)
    if len(c) >= length:
        cs = np.concatenate(([0.0], np.cumsum(c)))
        out[length - 1:] = (cs[length:] - cs[:-length]) / length
    return out


def size_by_sma(buys: list[dict], close: list[float], rule: dict) -> list[dict]:
    """Long-term BUYs with their lot multiplier: rule["below"] when the close is below the SMA(rule["length"]),
    rule["above"] at or above it, 1 while the SMA does not exist yet."""
    s = sma(close, rule["length"])
    out = []
    for b in buys:
        v = s[b["i"]]
        if not np.isfinite(v):
            out.append({**b, "scale": 1.0, "sma": None, "sma_side": None})
            continue
        side = "below" if b["price"] < v else "above"
        out.append({**b, "scale": float(rule[side]), "sma": round(float(v), 2), "sma_side": side})
    return out


def _range(values: list[float]) -> list[float] | None:
    return [round(min(values), 3), round(max(values), 3)] if values else None


def backtest(run: dict, i0: int, i1: int, setups: str = "both", min_prob: float | None = None,
             min_rr: float | None = None, sizing: str = "usd", long_sma: dict | None = None) -> dict:
    """Long-term, short-term and combined scenarios over bars [i0, i1) + a rebound / trend / both comparison of the
    short-term one."""
    bars = run["bars"]
    start, last = bar(bars, i0), bar(bars, i1 - 1)
    ys = year_start(bars, i1 - 1)
    weekly = dca_schedules(run["daily"], start["date"][:10], last["date"][:10])
    cool = run["cooldown"]
    chosen = SETUP_CHOICES[setups]
    rr = run["long_rule"]["min_rr"] if min_rr is None else min_rr
    sc_cands = [c for c in run["short_candidates"] if i0 <= c["i"] < i1]
    lc_cands = [c for c in run["long_candidates"] if i0 <= c["i"] < i1]

    def scenario(buys: list[dict]) -> dict | None:
        sc = portfolio._variant(buys, last, sizing, ys, limit=None, weekly=weekly, start=start)
        return {**sc, "decisions": len(buys), "end_date": last["date"]} if sc else None

    def short_buys(sel: tuple[str, ...]) -> list[dict]:
        return portfolio.tag(select(sc_cands, sel, min_prob, cool), "short")

    short = short_buys(chosen)
    long_ = portfolio.tag(select_long(lc_cands, rr, cool), "long")
    if long_sma:
        long_ = size_by_sma(long_, bars["close"], long_sma)
    results = {"long": scenario(long_), "short": scenario(short), "combined": scenario(long_ + short)}
    compare, pool = [], {}
    for name, sel in SETUP_CHOICES.items():
        buys = short if name == setups else short_buys(sel)
        sc = results["short"] if name == setups else scenario(buys)
        compare.append({"setups": name, "decisions": len(buys), "summary": sc["summary"] if sc else None})
        pool[name] = {"setup_bars": sum(c["setup"] in sel for c in sc_cands), "qualified": len(buys),
                      "max_prob": round(max((c["prob"] for c in sc_cands if c["setup"] in sel), default=0.0), 3)}
    return {
        "params": {"setups": setups, "min_prob": min_prob, "min_rr": min_rr, "sizing": sizing, "long_sma": long_sma},
        "strategies": results,
        "short_pool": pool,
        "long_pool": {"setup_bars": len(lc_cands), "qualified": len(long_),
                      "panic_bars": sum(bool(c.get("panic")) for c in lc_cands),
                      "max_rr": round(max((c["rr"] for c in lc_cands), default=0.0), 2), "min_rr": rr},
        "short_compare": compare,
        "model_thresholds": _range([c["threshold"] for c in sc_cands if c["setup"] in chosen]),
        "long_rule": run["long_rule"],
        "year_start": ys,
        # the stock itself over the period: bought at its first bar, held to its last close
        "buy_hold_pct": round((last["price"] / start["price"] - 1) * 100, 2) if start["price"] else None,
    }
