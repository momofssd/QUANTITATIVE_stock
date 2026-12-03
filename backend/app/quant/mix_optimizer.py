"""Optimizer for the Portfolio Strategy page: the weights of the user's stocks that score best under weekly DCA.

Weekly DCA with fixed weights and no rebalancing is linear in the weights: with S_k = shares one week's full amount
buys of asset k, accumulated, the mix holds w_k x S_k. So every candidate's value and time-weighted index come from a
few matrix products - thousands of weight vectors are scored at once, exactly as quant/dca.simulate() would.

Candidates: every weight in 5% steps with each stock at least 5% (the user picked them: none is dropped) when that is
at most MAX_GRID vectors, else random vectors (Dirichlet, seeded) above the same floor, plus equal weights: SAMPLES,
fewer on long windows (at most WORK sessions x mixes, so a 30-year window with 10 stocks stays a few seconds).
Goals:
  sharpe    best risk-adjusted: the mix's daily time-weighted returns, mean / std x sqrt(252) (no risk-free rate)
  value     highest final value (tends to pile into the past winner - hindsight)
  drawdown  smallest max drawdown of the time-weighted index
  beat_spy  highest final value among the mixes whose drop stays within `max_dd` (%, positive; the service defaults
            it to SPY's own over the same window); none within it -> the smallest drop
"Drop" (drawdown / beat_spy / the trade-off) is measured one of two ways (`measure`):
  year      the worst calendar-year return (full years; partial ones only when there is no full year) - default
  peak      the max drawdown: the largest peak-to-trough fall of the time-weighted index
Every run also returns the trade-off ("frontier"): the mixes no other mix beats on both value and drawdown, thinned to a
few, from the smallest drawdown to the highest value.
"""
from __future__ import annotations

from math import comb

import numpy as np

GOALS = ("sharpe", "value", "drawdown", "beat_spy")
MEASURES = ("year", "peak")
FRONTIER_POINTS = 10
STEP, FLOOR = 5, 5            # percent
MAX_GRID = 20000
SAMPLES = 20000
MIN_SAMPLES = 4000
WORK = 40_000_000             # sessions x random mixes per optimization
CHUNK = 1000                  # candidates scored per matrix product (bounds memory on 30-year windows)
TRADING_DAYS = 252


def grid_size(k: int, step: int = STEP, floor: int = FLOOR) -> int:
    free = (100 - k * floor) // step
    return comb(free + k - 1, k - 1) if free >= 0 else 0


def candidates(k: int, seed: int = 0, samples: int = SAMPLES) -> tuple[np.ndarray, str]:
    """[n, k] weight fractions (rows sum to 1) and how they were made."""
    if k == 1:
        return np.ones((1, 1)), "one stock"
    if grid_size(k) <= MAX_GRID:
        free = (100 - k * FLOOR) // STEP
        rows: list[list[int]] = []

        def rec(prefix: list[int], left: int, slots: int) -> None:
            if slots == 1:
                rows.append(prefix + [left])
                return
            for x in range(left + 1):
                rec(prefix + [x], left - x, slots - 1)

        rec([], free, k)
        w = FLOOR + STEP * np.array(rows, dtype=float)
        return w / 100.0, f"every mix in {STEP}% steps (each stock at least {FLOOR}%)"
    rng = np.random.default_rng(seed)
    w = FLOOR + (100 - k * FLOOR) * rng.dirichlet(np.ones(k), size=samples)
    w = np.vstack([w, np.full(k, 100.0 / k)])
    return w / w.sum(axis=1, keepdims=True), f"{samples:,} random mixes (each stock at least {FLOOR}%)"


def year_bounds(dates: list[str]) -> list[tuple[int, int]]:
    """(base, end) session indices of each calendar year's return - base = the previous year's last session (the
    first session for the first year), end = the year's last session. Full years only (as dca.year_stats), or every
    year when none is full."""
    years = [d[:4] for d in dates]
    ends = [i for i in range(len(years)) if i == len(years) - 1 or years[i + 1] != years[i]]
    out = []
    for k, e in enumerate(ends):
        base = ends[k - 1] if k else 0
        out.append((base, e, k > 0 and e != len(years) - 1))
    full = [(a, b) for a, b, ok in out if ok]
    return full or [(a, b) for a, b, _ in out]


def score(prices: np.ndarray, amount: float, buy: np.ndarray, weights: np.ndarray,
          bounds: list[tuple[int, int]] | None = None) -> dict[str, np.ndarray]:
    """Per candidate (rows of `weights`): final value, Sharpe of the daily time-weighted returns, max drawdown (%), and
    with `bounds` (year_bounds()) the worst calendar-year return (%)."""
    spend = np.where(buy, amount, 0.0)
    S = np.cumsum(spend[:, None] / prices, axis=0)          # shares of each asset if every buy went fully into it
    V = S * prices                                          # its value
    held = S[:-1] * prices[1:]                              # yesterday's shares at today's close
    first = int(np.argmax(buy)) if buy.any() else 0
    out = {"value": [], "sharpe": [], "drawdown": [], "worst_year": []}
    for a in range(0, len(weights), CHUNK):
        W = weights[a:a + CHUNK].T                          # [k, c]
        value = V @ W                                       # [days, c]
        prev = value[:-1]
        with np.errstate(invalid="ignore", divide="ignore"):
            r = np.where(prev > 0, (held @ W) / prev - 1.0, 0.0)
        r = r[first:]                                       # from the first buy on
        nav = np.vstack([np.ones((1, r.shape[1])), np.cumprod(1.0 + r, axis=0)])
        dd = (nav / np.maximum.accumulate(nav, axis=0) - 1.0).min(axis=0)
        sd = r.std(axis=0)
        with np.errstate(invalid="ignore", divide="ignore"):
            sh = np.where(sd > 0, r.mean(axis=0) / sd * np.sqrt(TRADING_DAYS), 0.0)
        out["value"].append(value[-1])
        out["sharpe"].append(sh)
        out["drawdown"].append(dd * 100)
        if bounds:
            at = lambda i: nav[i - first] if i >= first else np.ones(nav.shape[1])  # noqa: E731
            yr = np.vstack([at(b) / at(a) - 1.0 for a, b in bounds])
            out["worst_year"].append(yr.min(axis=0) * 100)
    if not bounds:
        out.pop("worst_year")
    return {k: np.concatenate(v) for k, v in out.items()}


def frontier(value: np.ndarray, drawdown: np.ndarray, points: int = FRONTIER_POINTS, keep: int | None = None) -> list[int]:
    """Indices of the Pareto front (no other mix has both more value and a smaller drawdown), from the smallest
    drawdown to the highest value, thinned to at most `points` (both ends kept, and `keep` - the suggestion - when it
    is on the front)."""
    order = np.lexsort((-value, -drawdown))       # drawdown closest to 0 first; ties: more value first
    front, best_v = [], -np.inf
    for j in order:
        if value[j] > best_v + 1e-9:
            front.append(int(j))
            best_v = value[j]
    if len(front) <= points:
        return front
    pos = set(np.unique(np.round(np.linspace(0, len(front) - 1, points)).astype(int)).tolist())
    if keep is not None and keep in front:
        pos.add(front.index(keep))
    return [front[k] for k in sorted(pos)]


def best(prices: np.ndarray, amount: float, buy: np.ndarray, goal: str, seed: int = 0,
         max_dd: float | None = None, dates: list[str] | None = None, measure: str = "peak") -> dict:
    """The best candidate for `goal`: its weights (fractions), its scores, how many mixes were tried and how, and the
    value / drop trade-off. beat_spy needs `max_dd` (the limit on the drop, positive %); measure "year" needs `dates`."""
    if goal not in GOALS:
        raise ValueError(goal)
    if measure not in MEASURES:
        raise ValueError(measure)
    samples = int(min(SAMPLES, max(MIN_SAMPLES, WORK // max(len(prices), 1))))
    w, how = candidates(prices.shape[1], seed, samples)
    s = score(prices, amount, buy, w, year_bounds(dates) if dates else None)
    risk = s["worst_year"] if measure == "year" else s["drawdown"]   # negative: closer to 0 = smaller drop
    met = True
    if goal == "beat_spy":
        if max_dd is None:
            raise ValueError("beat_spy needs max_dd")
        ok = risk >= -max_dd - 1e-9
        met = bool(ok.any())
        j = int(np.argmax(np.where(ok, s["value"], -np.inf))) if met else int(np.argmax(risk))
    elif goal == "drawdown":
        j = int(np.argmax(risk))
    else:
        j = int(np.argmax(s[goal]))
    front = frontier(s["value"], risk, keep=j)
    wy = s.get("worst_year")

    def row(k: int) -> dict:
        return {"weights": w[k], "value": float(s["value"][k]), "sharpe": float(s["sharpe"][k]),
                "drawdown": float(s["drawdown"][k]), "worst_year": float(wy[k]) if wy is not None else None}

    return {**row(j), "tried": len(w), "how": how, "limit_met": met, "frontier": [row(k) for k in front]}


def sharpe_of(nav: np.ndarray, first: int = 0) -> float:
    """Annualized Sharpe of a time-weighted index's daily returns (as score() computes it)."""
    r = nav[first + 1:] / nav[first:-1] - 1.0
    sd = r.std()
    return float(r.mean() / sd * np.sqrt(TRADING_DAYS)) if sd > 0 else 0.0
