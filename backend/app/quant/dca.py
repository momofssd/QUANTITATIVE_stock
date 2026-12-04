"""Weekly dollar-cost averaging (DCA) of a portfolio mix, for the Portfolio Strategy page.

Every week, on the chosen weekday's session (a holiday buys on the next session of that week, or the week's last
session if none follows), `amount` dollars are split by the weights and buy fractional shares at that session's close.
Nothing is sold - unless `rebalance` (rebalance_days()): then on the first session of every calendar year after the
first, at its close (after that day's buy), the holdings are traded back to the target weights - the winners' surplus
sold, the laggards bought - with no cost or tax. Or `band` (drift rebalancing): at any session's close (after its
buy) where some holding's share of the value is more than `band` (a fraction: 0.05 = 5 percentage points) away from its
weight, all holdings are traded back to the weights. Prices should be total-return (split + dividend adjusted), so
dividends count.

Per series, on every session of the window:
  invested  dollars put in so far
  value     shares held x close
  nav       time-weighted index of the holdings (1 at the first buy): the day's return excludes the new money, so it
            measures the mix itself, not the timing of contributions - its drawdown is the mix's drawdown
Summary: invested, value, profit, return on invested, average annual return (the plain average of the calendar
years' returns - full years only; the partial first year and the year to date only when there is no full year), the
best and the worst of those years, money-weighted annual return (XIRR of the weekly buys and the final value),
time-weighted annual return, max drawdown (of nav) and when it got back to its peak, the longest time spent below a
peak (however shallow the fall), the largest paper loss (value - invested < 0).
"""
from __future__ import annotations

from datetime import date, timedelta

import numpy as np

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")


def weekly_buy_days(dates: list[str], weekday: str = "Monday") -> np.ndarray:
    """Boolean mask over `dates` (ascending YYYY-MM-DD sessions): one buy per calendar week, on `weekday`'s session,
    else the next session that week, else the week's last session."""
    wd = WEEKDAYS.index(weekday)
    mask = np.zeros(len(dates), dtype=bool)
    weeks: dict[date, list[tuple[int, int]]] = {}
    for k, s in enumerate(dates):
        d = date.fromisoformat(s)
        weeks.setdefault(d - timedelta(days=d.weekday()), []).append((d.weekday(), k))
    for days in weeks.values():
        mask[next((k for w, k in days if w >= wd), days[-1][1])] = True
    return mask


def rebalance_days(dates: list[str]) -> np.ndarray:
    """Boolean mask: the first session of every calendar year after the window's first year."""
    mask = np.zeros(len(dates), dtype=bool)
    for k in range(1, len(dates)):
        mask[k] = dates[k][:4] != dates[k - 1][:4]
    return mask


def xirr(flows: list[tuple[date, float]]) -> float | None:
    """Annual money-weighted return of dated cash flows (negative = money in), by bisection; None if undefined."""
    if not flows or not any(f < 0 for _, f in flows) or not any(f > 0 for _, f in flows):
        return None
    d0 = flows[0][0]
    t = np.array([(d - d0).days / 365.0 for d, _ in flows])
    f = np.array([x for _, x in flows])

    def npv(r: float) -> float:
        return float(np.sum(f / (1.0 + r) ** t))

    lo, hi = -0.99, 10.0
    if npv(lo) * npv(hi) > 0:
        return None
    for _ in range(200):
        mid = (lo + hi) / 2
        if npv(lo) * npv(mid) <= 0:
            hi = mid
        else:
            lo = mid
        if hi - lo < 1e-9:
            break
    return (lo + hi) / 2


def simulate(dates: list[str], prices: np.ndarray, weights: np.ndarray, amount: float, buy: np.ndarray,
             rebalance: np.ndarray | None = None, band: float | None = None) -> dict:
    """prices: [sessions, assets] closes (no NaN); weights sum to 1; buy: mask of buy sessions.
    Returns the per-session arrays (invested, value, nav), the summary / annual tables and each asset's end
    position (shares, dollars put in, last close, value, dollars moved in (+) / out (-) by rebalancing: arrays over
    the assets). `rebalance`: mask of the sessions whose close trades the holdings back to `weights`; `band`: also
    (or instead) at any close where a holding's share is more than `band` (fraction) away from its weight."""
    n = len(dates)
    spend = np.where(buy, amount, 0.0)
    bought = spend[:, None] * weights[None, :] / prices      # shares each buy adds
    traded = np.zeros(len(weights))                          # dollars moved into each asset by rebalancing (- = sold)
    rebalances, turnover = 0, 0.0
    yearly = rebalance is not None and rebalance.any()
    if len(weights) < 2 or (not yearly and band is None):
        shares = np.cumsum(bought, axis=0)
    else:
        shares = np.empty_like(bought)
        h = np.zeros(len(weights))
        for d in range(n):
            h = h + bought[d]
            v = h * prices[d]
            total = v.sum()
            due = yearly and rebalance[d]
            if not due and band is not None and total > 0:
                due = bool(np.abs(v / total - weights).max() > band + 1e-12)
            if due:
                if total > 0:
                    delta = total * weights - v
                    traded += delta
                    turnover += float(delta[delta > 0].sum())
                    h = total * weights / prices[d]
                    rebalances += 1
            shares[d] = h
    value = (shares * prices).sum(axis=1)
    invested = np.cumsum(spend)
    # time-weighted: day d's return on the shares held at the end of day d-1
    nav = np.ones(n)
    for d in range(1, n):
        before = value[d - 1]
        r = (shares[d - 1] * prices[d]).sum() / before - 1.0 if before > 0 else 0.0
        nav[d] = nav[d - 1] * (1.0 + r)
    first = int(np.argmax(buy)) if buy.any() else 0
    nav[:first] = 1.0

    peak = np.maximum.accumulate(nav)
    dd = nav / peak - 1.0
    j = int(np.argmin(dd))
    i_peak = int(np.argmax(nav[: j + 1])) if j > 0 else 0
    gap = value - invested
    k = int(np.argmin(gap))

    d_first, d_last = date.fromisoformat(dates[first]), date.fromisoformat(dates[-1])
    yrs = max((d_last - d_first).days / 365.25, 1e-9)
    flows = [(date.fromisoformat(dates[d]), -amount) for d in np.flatnonzero(buy)] + [(d_last, float(value[-1]))]
    irr = xirr(flows)
    summary = {
        "buys": int(buy.sum()),
        "invested": round(float(invested[-1]), 2),
        "value": round(float(value[-1]), 2),
        "profit": round(float(value[-1] - invested[-1]), 2),
        "return_pct": round(float(value[-1] / invested[-1] - 1) * 100, 2) if invested[-1] else None,
        "irr_pct": round(irr * 100, 2) if irr is not None else None,
        "twr_annual_pct": round(float(nav[-1] ** (1 / yrs) - 1) * 100, 2),
        "max_drawdown_pct": round(float(dd[j]) * 100, 2),
        "max_drawdown_from": dates[i_peak], "max_drawdown_to": dates[j],
        "max_drawdown_recovery": recovery_info(dates, nav, i_peak, j) if dd[j] < 0 else None,
        "longest_underwater": longest_underwater(dates, nav, first),
        "worst_paper_loss": round(float(min(gap[k], 0.0)), 2),
        "worst_paper_loss_date": dates[k] if gap[k] < 0 else None,
        "rebalances": rebalances, "rebalance_traded": round(turnover, 2),   # dollars sold (= bought) in all
    }
    years = annual(dates, invested, value, nav)
    summary |= year_stats(years)
    # end position of each asset: never rebalanced, so its share of the value drifts from its weight
    positions = {"shares": shares[-1], "invested": spend.sum() * weights, "price": prices[-1],
                 "value": shares[-1] * prices[-1], "rebalanced": traded}
    return {"invested": invested, "value": value, "nav": nav, "summary": summary, "annual": years,
            "positions": positions}


TOL = 1e-12   # "back at the peak": float noise must not hide a recovery


def _days(dates: list[str], a: int, b: int) -> int:
    return (date.fromisoformat(dates[b]) - date.fromisoformat(dates[a])).days


def recovery_info(dates: list[str], nav: np.ndarray, peak: int, low: int) -> dict:
    """How a fall from session `peak` to its bottom `low` played out: the first session the time-weighted index was
    back at the peak's level (None while it has not recovered) and the calendar days peak -> bottom, bottom -> back,
    and peak -> back (or peak -> the last session, while still below)."""
    hit = np.flatnonzero(nav[low:] >= nav[peak] * (1 - TOL))
    back = int(low + hit[0]) if hit.size else None
    return {
        "recovered": dates[back] if back is not None else None,
        "fall_days": _days(dates, peak, low),
        "recover_days": _days(dates, low, back) if back is not None else None,
        "under_days": _days(dates, peak, back if back is not None else len(dates) - 1),
    }


def longest_underwater(dates: list[str], nav: np.ndarray, first: int = 0) -> dict | None:
    """The longest stretch the time-weighted index spent below a previous peak - however shallow - from that peak to
    the first session back at it (or to the last session, if it is still below): its dates, calendar days, and its
    deepest point. None when the index never fell."""
    best: dict | None = None
    peak = low = first

    def close(end: int, back: int | None) -> None:
        nonlocal best
        if low == peak:
            return
        days = _days(dates, peak, end)
        if best is None or days > best["days"]:
            best = {"from": dates[peak], "bottom": dates[low], "recovered": dates[back] if back is not None else None,
                    "days": days, "depth_pct": round(float(nav[low] / nav[peak] - 1) * 100, 2)}

    for i in range(first + 1, len(nav)):
        if nav[i] >= nav[peak] * (1 - TOL):
            close(i, i)
            peak = low = i
        elif nav[i] < nav[low]:
            low = i
    close(len(nav) - 1, None)
    return best


def year_stats(years: list[dict]) -> dict:
    """Average, best and worst calendar-year return. Full years only; partial years only when there is no full one."""
    full = [y for y in years if not y["partial"] and y["return_pct"] is not None]
    used = full or [y for y in years if y["return_pct"] is not None]
    if not used:
        return {"avg_annual_pct": None, "best_year": None, "worst_year": None, "annual_years": 0,
                "annual_partial": False}
    best = max(used, key=lambda y: y["return_pct"])
    worst = min(used, key=lambda y: y["return_pct"])
    return {
        "avg_annual_pct": round(float(np.mean([y["return_pct"] for y in used])), 2),
        "best_year": {"year": best["year"], "return_pct": best["return_pct"]},
        "worst_year": {"year": worst["year"], "return_pct": worst["return_pct"]},
        "annual_years": len(used), "annual_partial": not full,
    }


def annual(dates: list[str], invested: np.ndarray, value: np.ndarray, nav: np.ndarray) -> list[dict]:
    """Per calendar year: money put in that year, value at the year's last session, the year's time-weighted
    return (from the previous year's last session; the first year from the first session), and the year's worst
    pullback: the largest fall of the time-weighted index from a peak inside that year (the previous year's last
    close counts as the starting peak), with the dates of its peak and its bottom (None when it never fell)."""
    years = np.array([s[:4] for s in dates])
    out, prev_end = [], None
    for y in dict.fromkeys(years):
        idx = np.flatnonzero(years == y)
        a, b = idx[0], idx[-1]
        base_nav = nav[prev_end] if prev_end is not None else nav[a]
        s0 = prev_end if prev_end is not None else a
        seg = nav[s0: b + 1]
        dd = seg / np.maximum.accumulate(seg) - 1
        low = int(np.argmin(dd))
        pullback = float(dd[low]) * 100
        peak = int(np.argmax(seg[: low + 1]))
        fell = pullback < 0
        out.append({
            "year": int(y), "partial": bool(prev_end is None or b == len(dates) - 1),
            "added": round(float(invested[b] - (invested[prev_end] if prev_end is not None else 0.0)), 2),
            "invested": round(float(invested[b]), 2), "value": round(float(value[b]), 2),
            "return_pct": round(float(nav[b] / base_nav - 1) * 100, 2) if base_nav > 0 else None,
            "max_drawdown_pct": round(pullback, 2),
            "max_drawdown_from": dates[s0 + peak] if fell else None,
            "max_drawdown_to": dates[s0 + low] if fell else None,
            "max_drawdown_recovery": recovery_info(dates, nav, s0 + peak, s0 + low) if fell else None,
        })
        prev_end = b
    return out
