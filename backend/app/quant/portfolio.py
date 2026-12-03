"""Simulation of the BUY decisions: every BUY buys a lot; each lot is sold by its own strategy's rule, or held.

Strategies (long only, before costs):
  long      long-term BUYs (quant/longterm.py): the lot is held - valued at the last close ("open", unrealized)
  short     short-term BUYs (the model): the lot is sold at its profit-take or stop-loss, whichever is hit first
            (intrabar; filled at the level, or at the open on a gap); no time limit - still held until one is hit
  combined  both of them together: every long-term and every short-term lot, each by its own rule
Sizing: "usd" = $100 worth per BUY (fractional shares), "share" = 1 share per BUY, times the BUY's "scale" (default 1;
the Backtests page's optional long-term sizing by SMA: more below the SMA, less above). Every BUY buys, also while
holding.
Win rate and realized P&L count the sold lots; open lots are marked to the last close. P&L splits exactly by the setup
of the BUY that bought the lot (rebound / trend / panic) and, in "combined", by strategy.
"""
from __future__ import annotations

STAKE = 100.0
LISTED = 30            # the analysis' own simulation covers each strategy's 30 most recent BUY decisions
SETUPS = ("rebound", "trend", "panic")   # panic: long-term BUYs into panic selling
SIZINGS = ("usd", "share")
STRATEGIES = ("long", "short")

TARGET, STOP, OPEN = "target", "stop", "open"


def _qty(price: float, sizing: str, scale: float = 1.0) -> float:
    return (STAKE / price if sizing == "usd" else 1.0) * scale


def _lot(b: dict, last: dict, sizing: str) -> dict:
    """One lot bought at BUY `b`: sold at its exit (b["exit"], short-term profit-take / stop-loss) or still held -
    also when that exit comes after `last` (the end of a backtest period)."""
    ex = b.get("exit")
    if ex is not None and ex["i"] <= last["i"]:
        at, reason, status = ex, ex["reason"], "closed"
    else:
        at, reason, status = last, OPEN, "open"
    qty = _qty(b["price"], sizing, b.get("scale", 1.0))
    cost = qty * b["price"]
    pnl = qty * at["price"] - cost
    return {
        "status": status, "reason": reason, "strategy": b.get("strategy", ""), "setup": b.get("setup", ""),
        "prob": b.get("prob"), "rr": b.get("rr"),
        "scale": b.get("scale", 1.0), "sma": b.get("sma"), "sma_side": b.get("sma_side"),
        "qty": round(qty, 6), "cost": round(cost, 2),
        "buy_time": b["time"], "buy_date": b["date"], "buy_price": round(b["price"], 2),
        "sell_time": at["time"], "sell_date": at["date"], "sell_price": round(at["price"], 2),
        "bars": at["i"] - b["i"], "pnl": round(pnl, 2), "pnl_pct": round(pnl / cost * 100, 2),
        "_buy_i": b["i"], "_exit_i": at["i"],
    }


def _tally(lots: list[dict]) -> dict:
    closed = [t for t in lots if t["status"] == "closed"]
    still = [t for t in lots if t["status"] == "open"]
    wins = sum(t["pnl"] > 0 for t in closed)
    realized = sum(t["pnl"] for t in closed)
    open_pnl = sum(t["pnl"] for t in still)
    invested = sum(t["cost"] for t in lots)
    won = [t for t in closed if t["pnl"] > 0]
    lost = [t for t in closed if t["pnl"] <= 0]
    shares = sum(t["qty"] for t in lots)
    open_shares, open_cost = sum(t["qty"] for t in still), sum(t["cost"] for t in still)

    def mean(v):
        return round(sum(v) / len(v), 2) if v else None
    return {
        "lots": len(lots), "closed": len(closed), "open": len(still), "wins": wins, "losses": len(closed) - wins,
        "win_rate": round(wins / len(closed), 3) if closed else None,
        # open lots now in profit (the long-term strategy's lots are all open)
        "open_up": sum(t["pnl"] > 0 for t in still),
        "realized_pnl": round(realized, 2), "open_pnl": round(open_pnl, 2), "total_pnl": round(realized + open_pnl, 2),
        "invested": round(invested, 2),
        # average cost per share: of every share bought, and of the shares still held
        "shares": round(shares, 6), "avg_cost": round(invested / shares, 2) if shares else None,
        "open_shares": round(open_shares, 6), "open_cost": round(open_cost, 2),
        "open_avg_cost": round(open_cost / open_shares, 2) if open_shares else None,
        "open_return_pct": round(open_pnl / open_cost * 100, 2) if open_cost else None,
        "return_on_invested_pct": round((realized + open_pnl) / invested * 100, 2) if invested else None,
        "avg_pnl": round(realized / len(closed), 2) if closed else None,
        "best_pnl": max((t["pnl"] for t in closed), default=None),
        "worst_pnl": min((t["pnl"] for t in closed), default=None),
        "avg_bars": round(sum(t["bars"] for t in closed) / len(closed), 1) if closed else None,
        # per transaction (sold lots): average return, average gain of winners, average loss of losers
        "avg_return_pct": mean([t["pnl_pct"] for t in closed]),
        "avg_win_pct": mean([t["pnl_pct"] for t in won]), "avg_loss_pct": mean([t["pnl_pct"] for t in lost]),
        "avg_win_pnl": mean([t["pnl"] for t in won]), "avg_loss_pnl": mean([t["pnl"] for t in lost]),
    }


def _ytd(lots: list[dict], year_start: dict) -> dict:
    """P&L earned since Jan 1 of the last bar's year. A lot held over the year end counts from the last close of
    the previous year; lots sold before the year count nothing. year_start = {i, date, prev_close | None}."""
    ys, prev = year_start["i"], year_start.get("prev_close")
    pnl = basis = 0.0
    held = 0
    sold = []
    for t in lots:
        if t["status"] == "closed" and t["_exit_i"] < ys:
            continue
        held += 1
        start = t["buy_price"] if t["_buy_i"] >= ys or prev is None else prev
        pnl += t["qty"] * (t["sell_price"] - start)
        basis += t["qty"] * start
        if t["status"] == "closed":
            sold.append(t)
    wins = sum(t["pnl"] > 0 for t in sold)
    return {
        "since": year_start["date"], "lots_held": held, "lots_sold": len(sold), "wins": wins,
        "win_rate": round(wins / len(sold), 3) if sold else None,
        "pnl": round(pnl, 2), "return_pct": round(pnl / basis * 100, 2) if basis else None,
        "avg_return_pct": round(sum(t["pnl_pct"] for t in sold) / len(sold), 2) if sold else None,
    }


def _peak(lots: list[dict]) -> tuple[int, float, float]:
    """Most lots / money / shares held at once (exits on a bar happen before a BUY at that bar's close)."""
    events = [(t["_buy_i"], 1, 1, t["cost"], t["qty"]) for t in lots]
    events += [(t["_exit_i"], 0, -1, -t["cost"], -t["qty"]) for t in lots if t["status"] == "closed"]
    held = peak = 0
    money = peak_money = shares = peak_shares = 0.0
    for _, _, d, c, q in sorted(events):
        held += d
        money += c
        shares += q
        peak = max(peak, held)
        peak_money = max(peak_money, money)
        peak_shares = max(peak_shares, shares)
    return peak, round(peak_money, 2), round(peak_shares, 6)


def run(buys: list[dict], last: dict, sizing: str = "usd", year_start: dict | None = None) -> dict:
    """buys: {i, time, date, price, setup, strategy, exit: {i, time, date, price, reason} | None} (chronological;
             exit = the short-term profit-take / stop-loss hit, None = held)
    last: {i, time, date, price} = the last bar"""
    lots = [_lot(b, last, sizing) for b in buys]
    peak, peak_money, peak_shares = _peak(lots)
    summary = _tally(lots)
    summary |= {
        "max_lots": peak, "max_capital": peak_money, "max_shares_held": peak_shares,
        # return on the most money that was ever at work at the same time
        "return_pct": round(summary["total_pnl"] / peak_money * 100, 2) if peak_money else None,
    }
    if year_start is not None:
        summary["ytd"] = _ytd(lots, year_start)
    by_setup = {name: _tally([t for t in lots if t["setup"] == name]) for name in SETUPS}
    by_strategy = {name: _tally([t for t in lots if t["strategy"] == name]) for name in STRATEGIES}
    # sizing by SMA: the lots bought below vs above it (None when it is off)
    sided = [t for t in lots if t["sma_side"]]
    by_sma = {side: _tally([t for t in sided if t["sma_side"] == side]) for side in ("below", "above")} if sided else None
    for t in lots:
        del t["_buy_i"], t["_exit_i"]
    # newest first
    return {"trades": lots[::-1], "summary": summary, "by_setup": by_setup, "by_strategy": by_strategy,
            "by_sma": by_sma}


def _held(cost: float, shares: float, last: dict, **extra) -> dict:
    """A position bought for `cost` and held to the last close: average cost, value, P&L."""
    value = shares * last["price"]
    return {**extra, "cost": round(cost, 2), "shares": round(shares, 6),
            "avg_cost": round(cost / shares, 2) if shares else None, "value": round(value, 2),
            "pnl": round(value - cost, 2), "pnl_pct": round((value / cost - 1) * 100, 2) if cost else None}


def dca(plan: list[dict], last: dict, total: float) -> dict | None:
    """Dollar-cost averaging with the same money: `total` in equal amounts, one at every purchase of `plan`
    ({date, price}: e.g. every Tuesday's session close), held to the last close."""
    if total <= 0 or not plan:
        return None
    per = total / len(plan)
    shares = sum(per / b["price"] for b in plan)
    return _held(total, shares, last, buys=len(plan), per_buy=round(per, 2), first_buy_date=plan[0]["date"],
                 last_buy_date=plan[-1]["date"])


def best_dca(weekly: dict[str, list[dict]], last: dict, total: float) -> tuple[dict | None, list[dict]]:
    """Weekly DCA on each weekday's schedule (weekday -> purchases): (the best one by P&L + its "day", all of them)."""
    days = [{"day": day, **d} for day, plan in weekly.items() if (d := dca(plan, last, total))]
    return (max(days, key=lambda d: d["pnl"]) if days else None), days


def _variant(buys: list[dict], last: dict, sizing: str, year_start: dict | None = None,
             limit: int | None = LISTED, weekly: dict[str, list[dict]] | None = None,
             start: dict | None = None) -> dict | None:
    """One strategy over the `limit` most recent BUYs (None = all given): the run + its period, counts, baselines.
    weekly (weekday -> that weekday's session closes in the period) adds the weekly DCA baseline: the best weekday. start = the period's first bar {i, time, date,
    price} (Backtests page: every baseline starts there, like the period); None = the first BUY."""
    buys = sorted(buys, key=lambda b: b["i"])
    if limit is not None:
        buys = buys[-limit:]
    if not buys:
        return None
    start = start or buys[0]
    q0 = _qty(start["price"], sizing)
    cost_all = sum(_qty(b["price"], sizing, b.get("scale", 1.0)) * b["price"] for b in buys)
    best, by_day = best_dca(weekly, last, cost_all) if weekly is not None else (None, [])
    shares_all = sum(_qty(b["price"], sizing, b.get("scale", 1.0)) for b in buys)
    return {
        **run(buys, last, sizing, year_start),
        "start_time": start["time"], "start_date": start["date"], "buys": len(buys),
        "last_price": round(last["price"], 2),
        # baselines with the same money (what the BUYs bought), from `start` to the last close: the same BUYs never
        # sold - every lot kept, shares on hand, what they cost, what they are worth; all of it at `start`; weekly DCA
        "hold_all": _held(cost_all, shares_all, last),
        "lump_sum": _held(cost_all, cost_all / start["price"], last) if cost_all else None,
        "dca": best, "dca_days": by_day,
        # one lot bought at `start` and held
        "buy_hold": {"pnl": round(q0 * (last["price"] - start["price"]), 2),
                     "pnl_pct": round((last["price"] / start["price"] - 1) * 100, 2)},
    }


def tag(buys: list[dict], strategy: str) -> list[dict]:
    return [{**b, "strategy": strategy} for b in buys]


def simulate_decisions(long_buys: list[dict], short_buys: list[dict], last: dict) -> dict | None:
    """The analysis' own simulation: each strategy's LISTED most recent BUYs, and both of them together, x both
    sizings. long_buys / short_buys: the decisions (chronological), short ones with their profit-take / stop-loss
    exit."""
    if not long_buys and not short_buys:
        return None
    lb, sb = tag(long_buys, "long")[-LISTED:], tag(short_buys, "short")[-LISTED:]
    return {
        "stake": STAKE, "listed": LISTED, "end_date": last["date"],
        **{sz: {"long": _variant(lb, last, sz), "short": _variant(sb, last, sz),
                "combined": _variant(lb + sb, last, sz, limit=None)} for sz in SIZINGS},
    }
