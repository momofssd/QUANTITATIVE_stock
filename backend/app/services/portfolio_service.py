"""Portfolio Strategy page: weekly DCA of the user's mix vs weekly DCA of 100% SPY and of 100% QQQ (quant/dca.py).

All three series buy on the same sessions over the same window, from total-return daily closes (splits + dividends):
Alpaca (adjustment=all) when the window starts in 2016 or later, Yahoo Finance (auto_adjust) for longer look-backs -
Alpaca's history begins in 2016. One source per run, so the three series always share it.

The window is the last `years` years (up to 30), but never before the latest first trading day among the user's
symbols (a younger stock shortens the window for every series, so they stay comparable). The baselines do not shorten
it: QQQ (listed 1999-03-10) is extended back with the Nasdaq-100 index it tracks (^NDX, price only, scaled to join
QQQ's first close); the response lists every such extension.

`rebalance`: "none" (held as bought), "yearly" (traded back to the target weights at the first close of every calendar
year) or "band" (whenever a holding drifts more than `band` percentage points from its target, at that close) - see
dca.py; in the weekly plan, the one-time comparison and the optimizer alike. SPY / QQQ are single holdings: nothing to
rebalance.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass

import numpy as np
import pandas as pd

from ..alpaca_api import feeds
from ..core.errors import ApiError
from ..core.symbols import require_symbol
from ..core.timeutil import EARLIEST, ET, iso, now_et
from ..quant import dca
from ..quant import mix_optimizer as mo
from ..yahoo_api import client as yahoo
from .frames import bars_frame

BASELINES = {"spy": "SPY", "qqq": "QQQ"}
MAX_HOLDINGS = 10
YEARS_RANGE = (1, 30)
# a baseline listed after the window's start -> (index it tracks, description), joined at the baseline's first close
BASELINE_PROXY = {"QQQ": ("^NDX", "Nasdaq-100 index")}
AMOUNT_RANGE = (1.0, 1_000_000.0)
LUMP_MAX = 100_000_000.0


@dataclass
class DcaRequest:
    holdings: list[tuple[str, float]]   # (symbol, weight in %), weights summing to 100
    amount: float = 100.0
    years: int = 10
    weekday: str = "Monday"
    lump: float | None = None           # one-time purchase on the first session; None = the weekly plan's total
    mode: str = "dca"                   # "dca" = weekly buys (+ a one-time comparison) | "once" = one purchase of `lump`
    rebalance: str = "none"             # "none" | "yearly" (first close of every year) | "band" (on drift)
    band: float = 5.0                   # "band": rebalance when a holding is more than this many points off its target


def parse_holdings(text: str) -> list[tuple[str, float]]:
    """'AAPL:60,MSFT:40' -> [('AAPL', 60.0), ('MSFT', 40.0)]; weights must be > 0 and sum to 100 (±0.5)."""
    out: dict[str, float] = {}
    for part in (p for p in text.split(",") if p.strip()):
        sym, _, w = part.partition(":")
        sym = require_symbol(sym)
        try:
            weight = float(w)
        except ValueError:
            raise ApiError(400, f"Weight for {sym} must be a number (e.g. {sym}:50).") from None
        if not np.isfinite(weight) or weight <= 0:
            raise ApiError(400, f"Weight for {sym} must be above 0%.")
        if sym in out:
            raise ApiError(400, f"{sym} is listed twice.")
        out[sym] = weight
    if not out:
        raise ApiError(400, "Add at least one stock.")
    if len(out) > MAX_HOLDINGS:
        raise ApiError(400, f"At most {MAX_HOLDINGS} stocks.")
    total = sum(out.values())
    if abs(total - 100.0) > 0.5:
        raise ApiError(400, f"Weights must add up to 100% (now {total:g}%).")
    return list(out.items())


async def _closes(symbol: str, start: pd.Timestamp, source: str) -> pd.Series:
    """Total-return daily closes indexed by session date (naive)."""
    if source == "yahoo":
        return await asyncio.to_thread(yahoo.fetch_total_return, symbol, start.strftime("%Y-%m-%d"))
    raw = await feeds.get_bars(symbol, "1Day", iso(start), None, adjustment="all")
    if not raw:
        raise ApiError(404, f"No daily prices for {symbol}.")
    df = bars_frame(raw)
    days = df.index.tz_convert(ET).tz_localize(None).normalize()
    return pd.Series(df["close"].to_numpy(dtype=float), index=days).groupby(level=0).last()


MODES = ("dca", "once")


REBALANCE = ("none", "yearly", "band")
BAND_RANGE = (1.0, 50.0)   # percentage points


def rebalance_mode(value: str | bool | None) -> str:
    """The rebalance setting; "true" / "false" (the old on / off switch) mean yearly / none."""
    v = str(value).strip().lower() if value is not None else "none"
    v = {"true": "yearly", "1": "yearly", "false": "none", "0": "none", "": "none"}.get(v, v)
    if v not in REBALANCE:
        raise ApiError(400, "Rebalance must be none, yearly or band (when a holding drifts from its target).")
    return v


def _check_band(rebalance: str, band: float) -> None:
    if rebalance == "band" and not BAND_RANGE[0] <= band <= BAND_RANGE[1]:
        raise ApiError(400, f"Drift band must be {BAND_RANGE[0]:g}-{BAND_RANGE[1]:g} percentage points.")


def _rebal(dates: list[str], rebalance: str, band: float) -> tuple[np.ndarray | None, float | None]:
    """(yearly rebalance mask, drift band as a fraction) for dca.simulate() / mix_optimizer.best()."""
    return (dca.rebalance_days(dates) if rebalance == "yearly" else None,
            band / 100.0 if rebalance == "band" else None)


def _check(amount: float | None, years: int, weekday: str, mode: str = "dca") -> None:
    if mode not in MODES:
        raise ApiError(400, "Mode must be dca (weekly buys) or once (one purchase).")
    if not YEARS_RANGE[0] <= years <= YEARS_RANGE[1]:
        raise ApiError(400, f"Years must be {YEARS_RANGE[0]}-{YEARS_RANGE[1]}.")
    if mode == "once":
        if amount is None or not AMOUNT_RANGE[0] <= amount <= LUMP_MAX:
            raise ApiError(400, f"One-time amount must be between $1 and ${LUMP_MAX:,.0f}.")
        return
    if amount is None or not AMOUNT_RANGE[0] <= amount <= AMOUNT_RANGE[1]:
        raise ApiError(400, "Weekly amount must be between $1 and $1,000,000.")
    if weekday not in dca.WEEKDAYS:
        raise ApiError(400, f"Buy day must be one of {', '.join(dca.WEEKDAYS)}.")


def buy_days(dates: list[str], mode: str, weekday: str) -> np.ndarray:
    """Weekly buys on `weekday` ("dca"), or a single buy on the first session ("once")."""
    if mode == "once":
        once = np.zeros(len(dates), dtype=bool)
        once[0] = True
        return once
    return dca.weekly_buy_days(dates, weekday)


@dataclass
class Prices:
    dates: list[str]
    px: pd.DataFrame       # total-return closes per symbol (the mix's and the baselines') on every session
    window: dict
    source: str


async def load_prices(mine: list[str], years: int) -> Prices:
    """Closes of the user's symbols + the baselines on SPY's sessions over the last `years` years (see module doc)."""
    now = now_et()
    wanted = (now - pd.DateOffset(years=years)).normalize()
    source = "alpaca" if wanted >= EARLIEST else "yahoo"
    symbols = list(dict.fromkeys(mine + list(BASELINES.values())))
    series = await asyncio.gather(*(_closes(s, wanted, source) for s in symbols))
    closes = dict(zip(symbols, series))

    # market calendar = SPY's sessions; the window starts once every symbol of the mix trades
    first_session = closes["SPY"].index[0]
    start = max([first_session] + [closes[s].index[0] for s in mine])
    limited_by = next((s for s in mine if closes[s].index[0] == start), None) if start > first_session else None
    extended = []
    for sym, (proxy, name) in BASELINE_PROXY.items():
        c = closes[sym]
        if c.index[0] > start and sym not in mine:
            idx = (await _closes(proxy, wanted, "yahoo"))
            before = idx[idx.index < c.index[0]]
            if len(before) and c.index[0] in idx.index:
                closes[sym] = pd.concat([before * (c.iloc[0] / idx.loc[c.index[0]]), c])
                extended.append({"symbol": sym, "proxy": proxy, "name": name, "until": c.index[0].strftime("%Y-%m-%d")})
            else:   # no index history to join: the baseline shortens the window after all
                start, limited_by = c.index[0], sym
    cal = closes["SPY"].index[closes["SPY"].index >= start]
    if len(cal) < 5:
        raise ApiError(422, "Not enough common price history for these symbols.")
    dates = [d.strftime("%Y-%m-%d") for d in cal]
    px = pd.DataFrame({s: c.reindex(cal).ffill() for s, c in closes.items()})
    if px.isna().any().any():   # a symbol without a close on the first session: start at its first close
        px = px.bfill()
    window = {"start": dates[0], "end": dates[-1], "sessions": len(dates),
              "years": round((cal[-1] - cal[0]).days / 365.25, 2),
              "requested_start": wanted.strftime("%Y-%m-%d"), "limited_by": limited_by, "extended": extended}
    return Prices(dates, px, window, source)


def _prices_note(source: str) -> str:
    return (f"{'Alpaca' if source == 'alpaca' else 'Yahoo Finance'} daily closes adjusted for splits and dividends "
            "(total return); fractional shares; no fees or taxes.")


def _sim(p: Prices, dates: list[str], rows: slice, assets: list[str], weights, amount: float, weekday: str,
         mode: str = "dca", rebalance: str = "none", band: float = 5.0) -> dict:
    w = np.asarray(weights, dtype=float)
    return dca.simulate(dates, p.px[assets].to_numpy(dtype=float)[rows], w / w.sum(), amount,
                        buy_days(dates, mode, weekday), *_rebal(dates, rebalance, band))


def allocation(holdings: list[tuple[str, float]], r: dict, date: str) -> dict:
    """Each holding on the window's last session: the target weight it was bought at, the dollars put in, the shares
    held (dividends reinvested - prices are total-return), the last close, the value and its share of the portfolio
    now (without rebalancing winners grow past their target), the dollars yearly rebalancing moved into (+) or out of
    (-) it, and its profit (value - put in - moved in)."""
    pos = r["positions"]
    total = float(pos["value"].sum())
    rows = []
    for k, (sym, w) in enumerate(holdings):
        inv, val, moved = float(pos["invested"][k]), float(pos["value"][k]), float(pos["rebalanced"][k])
        now = val / total * 100 if total > 0 else 0.0
        rows.append({"symbol": sym, "target_pct": round(w, 2), "invested": round(inv, 2),
                     "shares": round(float(pos["shares"][k]), 4), "price": round(float(pos["price"][k]), 2),
                     "value": round(val, 2), "now_pct": round(now, 2), "drift_pct": round(now - w, 2),
                     "rebalanced": round(moved, 2), "profit": round(val - inv - moved, 2),
                     "return_pct": round((val - moved) / inv * 100 - 100, 2) if inv > 0 else None})
    sm = r["summary"]
    return {"date": date, "value": round(total, 2), "rows": rows,
            "rebalances": sm["rebalances"], "rebalance_traded": sm["rebalance_traded"]}


async def run_dca(req: DcaRequest) -> dict:
    """mode "dca": weekly buys of the mix / SPY / QQQ, plus the same total (or `lump`) bought once for comparison.
    mode "once": `lump` bought once on the first session and held - the series ARE the one-time purchases."""
    once_mode = req.mode == "once"
    _check(req.lump if once_mode else req.amount, req.years, req.weekday, req.mode)
    req.rebalance = rebalance_mode(req.rebalance)
    _check_band(req.rebalance, req.band)
    p = await load_prices([s for s, _ in req.holdings], req.years)
    dates, all_rows = p.dates, slice(None)
    amount = req.lump if once_mode else req.amount

    def run(assets: list[str], weights: list[float]) -> dict:
        return _sim(p, dates, all_rows, assets, weights, amount, req.weekday, req.mode, req.rebalance, req.band)

    mix = run([s for s, _ in req.holdings], [w for _, w in req.holdings])
    base = {k: run([sym], [1.0]) for k, sym in BASELINES.items()}
    label = " + ".join(f"{s} {w:g}%" for s, w in req.holdings) if len(req.holdings) > 1 else req.holdings[0][0]

    def view(key: str, name: str, r: dict) -> dict:
        return {"key": key, "label": name, "summary": r["summary"], "annual": r["annual"]}

    # weekly plan: also the one-time purchase of the same total (or `lump`) on the first session, held
    lump = None if once_mode else _lump(p, dates, req, float(mix["invested"][-1]) if req.lump is None else req.lump,
                                        label, view)

    return {
        "mode": req.mode,
        "params": {"holdings": [{"symbol": s, "weight": w} for s, w in req.holdings],
                   "amount": None if once_mode else req.amount, "years": req.years,
                   "weekday": None if once_mode else req.weekday, "lump": req.lump, "rebalance": req.rebalance,
                   "band": req.band if req.rebalance == "band" else None},
        "window": p.window,
        "allocation": allocation(req.holdings, mix, dates[-1]),
        "lump": lump,
        "series": [view("portfolio", label, mix), view("spy", "100% SPY", base["spy"]),
                   view("qqq", "100% QQQ", base["qqq"])],
        "curve": {"date": dates,
                  "invested": [round(float(v), 2) for v in mix["invested"]],
                  "portfolio": [round(float(v), 2) for v in mix["value"]],
                  "spy": [round(float(v), 2) for v in base["spy"]["value"]],
                  "qqq": [round(float(v), 2) for v in base["qqq"]["value"]]},
        "source": p.source,
        "prices": _prices_note(p.source),
    }


def _lump(p: Prices, dates: list[str], req: DcaRequest, lump_amount: float, label: str, view) -> dict:
    """The one-time comparison of the weekly plan: the whole amount on the first session, then held."""
    if not AMOUNT_RANGE[0] <= lump_amount <= LUMP_MAX:
        raise ApiError(400, f"One-time amount must be between $1 and ${LUMP_MAX:,.0f}.")
    once = buy_days(dates, "once", "")

    def run_once(assets: list[str], weights: list[float]) -> dict:
        w = np.asarray(weights, dtype=float)
        return dca.simulate(dates, p.px[assets].to_numpy(dtype=float), w / w.sum(), lump_amount, once,
                            *_rebal(dates, req.rebalance, req.band))

    l_mix = run_once([s for s, _ in req.holdings], [w for _, w in req.holdings])
    l_base = {k: run_once([sym], [1.0]) for k, sym in BASELINES.items()}
    return {
        "amount": round(lump_amount, 2), "same_as_dca": req.lump is None, "date": dates[0],
        "allocation": allocation(req.holdings, l_mix, dates[-1]),
        "series": [view("portfolio", label, l_mix), view("spy", "100% SPY", l_base["spy"]),
                   view("qqq", "100% QQQ", l_base["qqq"])],
        "curve": {"date": dates,
                  "invested": [round(float(v), 2) for v in l_mix["invested"]],
                  "portfolio": [round(float(v), 2) for v in l_mix["value"]],
                  "spy": [round(float(v), 2) for v in l_base["spy"]["value"]],
                  "qqq": [round(float(v), 2) for v in l_base["qqq"]["value"]]},
    }


# ---------------------------------------------------------------------------------------------------- optimizer

HOLDOUT = 0.3          # the last 30% of the window tests weights picked on the first 70%
MIN_TEST_SESSIONS = 120


def parse_symbols(text: str) -> list[str]:
    syms = list(dict.fromkeys(require_symbol(x) for x in text.split(",") if x.strip()))
    if len(syms) < 2:
        raise ApiError(400, "Pick at least two stocks to optimize their weights.")
    if len(syms) > MAX_HOLDINGS:
        raise ApiError(400, f"At most {MAX_HOLDINGS} stocks.")
    return syms


def _pct_weights(syms: list[str], w: np.ndarray) -> list[dict]:
    """Fractions -> whole percents summing to exactly 100 (largest remainders)."""
    raw = w / w.sum() * 100
    out = np.floor(raw).astype(int)
    for j in np.argsort(-(raw - out))[: 100 - int(out.sum())]:
        out[j] += 1
    return [{"symbol": s, "weight": int(x)} for s, x in zip(syms, out)]


def _brief(r: dict, first: int = 0) -> dict:
    s = r["summary"]
    return {**{k: s[k] for k in ("invested", "value", "profit", "return_pct", "avg_annual_pct", "max_drawdown_pct",
                                  "best_year", "worst_year")},
            "sharpe": round(mo.sharpe_of(r["nav"], first), 2)}


async def run_optimize(symbols: list[str], amount: float, years: int, weekday: str, goal: str,
                       mode: str = "dca", max_dd: float | None = None, measure: str = "year",
                       rebalance: str = "none", band: float = 5.0) -> dict:
    """The best weights of `symbols` for `goal` over the window, and a holdout check: weights picked on the first 70%
    of the window, then a fresh start over the last 30% - picked vs equal weights vs SPY vs QQQ. mode "dca" = weekly
    buys of `amount`; "once" = `amount` bought once on the first session (of the window / of the test period).
    beat_spy: the most value with a drop within `max_dd` % (None = SPY's own drop over the same window - in the
    holdout, over the training part). measure: the drop is the worst calendar-year loss ("year") or the max
    peak-to-trough drawdown ("peak"); the trade-off table and the smallest-drawdown goal use it too. `rebalance`: every
    mix is scored and tested with that rebalancing (none / yearly / band: on drift beyond `band` points)."""
    _check(amount, years, weekday, mode)
    rebalance = rebalance_mode(rebalance)
    _check_band(rebalance, band)
    if goal not in mo.GOALS:
        raise ApiError(400, f"Goal must be one of {', '.join(mo.GOALS)}.")
    if max_dd is not None and not 1 <= max_dd <= 95:
        raise ApiError(400, "Max drawdown limit must be 1-95%.")
    if measure not in mo.MEASURES:
        raise ApiError(400, "Measure must be year (worst calendar-year loss) or peak (peak-to-trough drawdown).")

    def drop(run: dict) -> float:
        """The run's drop as a positive % under `measure` (0 when it never lost a year)."""
        sm = run["summary"]
        if measure == "peak":
            return -sm["max_drawdown_pct"]
        return max(0.0, -sm["worst_year"]["return_pct"]) if sm["worst_year"] else 0.0
    p = await load_prices(symbols, years)
    n = len(p.dates)
    prices = p.px[symbols].to_numpy(dtype=float)
    equal = [1.0] * len(symbols)

    whole = slice(None)
    def sim(dates: list[str], rows: slice, assets: list[str], weights) -> dict:
        return _sim(p, dates, rows, assets, weights, amount, weekday, mode, rebalance, band)

    spy_run = sim(p.dates, whole, ["SPY"], [1.0])
    limit = (max_dd if max_dd is not None else drop(spy_run)) if goal == "beat_spy" else None

    # whole window: the suggestion
    full = await asyncio.to_thread(mo.best, prices, amount, buy_days(p.dates, mode, weekday), goal, 0, limit,
                                   p.dates, measure, *_rebal(p.dates, rebalance, band))
    picked_full = _pct_weights(symbols, full["weights"])
    best_run = sim(p.dates, whole, symbols, [x["weight"] for x in picked_full])
    eq_run = sim(p.dates, whole, symbols, equal)
    spy_value = spy_run["summary"]["value"]
    front = [{"weights": _pct_weights(symbols, f["weights"]), "value": round(f["value"], 2),
              "vs_spy": round(f["value"] - spy_value, 2), "max_drawdown_pct": round(f["drawdown"], 2),
              "worst_year_pct": round(f["worst_year"], 2) if f["worst_year"] is not None else None,
              "sharpe": round(f["sharpe"], 2)} for f in full["frontier"]]

    # holdout: pick on the first 70%, test on the last 30% (a fresh DCA from the split)
    holdout = None
    cut = int(round(n * (1 - HOLDOUT)))
    if n - cut >= MIN_TEST_SESSIONS:
        train_d, test_d = p.dates[:cut], p.dates[cut:]
        t_limit = None
        if goal == "beat_spy":
            t_spy = sim(train_d, slice(None, cut), ["SPY"], [1.0])
            t_limit = max_dd if max_dd is not None else drop(t_spy)
        train = await asyncio.to_thread(mo.best, prices[:cut], amount, buy_days(train_d, mode, weekday), goal, 0,
                                        t_limit, train_d, measure, *_rebal(train_d, rebalance, band))
        picked = _pct_weights(symbols, train["weights"])
        rows = slice(cut, None)
        tests = [
            ("picked", "Picked on the first 70%", symbols, [x["weight"] for x in picked]),
            ("equal", "Equal weights", symbols, equal),
            ("spy", "100% SPY", ["SPY"], [1.0]),
            ("qqq", "100% QQQ", ["QQQ"], [1.0]),
        ]
        runs = [(k, lab, sim(test_d, rows, a, w)) for k, lab, a, w in tests]
        results = [{"key": k, "label": lab, **_brief(r)} for k, lab, r in runs]
        drops = [drop(r) for _, _, r in runs]
        pk, eq, sp = results[0], results[1], results[2]
        metric = {"sharpe": "sharpe", "value": "value", "drawdown": "max_drawdown_pct", "beat_spy": "value"}[goal]
        holdout = {"train": {"start": train_d[0], "end": train_d[-1]}, "test": {"start": test_d[0], "end": test_d[-1]},
                   "picked": picked, "results": results, "metric": metric,
                   "beat_equal": bool(pk[metric] > eq[metric]),
                   # vs SPY in the unseen years: more money / a smaller worst drop
                   "beat_spy_value": bool(pk["value"] > sp["value"]),
                   "beat_spy_drawdown": bool(drops[0] <= drops[2] + 1e-9),
                   "limit": round(t_limit, 2) if t_limit is not None else None}

    return {
        "params": {"symbols": symbols, "amount": amount, "years": years, "weekday": weekday, "goal": goal,
                   "mode": mode, "max_dd": max_dd, "measure": measure, "rebalance": rebalance,
                   "band": band if rebalance == "band" else None},
        "window": p.window,
        "tried": full["tried"], "how": full["how"],
        "best": {"weights": picked_full, **_brief(best_run)},
        "equal": {"weights": _pct_weights(symbols, np.asarray(equal)), **_brief(eq_run)},
        "spy": _brief(spy_run),
        # beat_spy: the drawdown limit used, whether it came from SPY, and whether any mix stayed within it
        "limit": None if limit is None else {"max_dd": round(limit, 2), "from_spy": max_dd is None,
                                             "met": full["limit_met"]},
        "measure": measure,
        "frontier": front,
        "holdout": holdout,
        "source": p.source,
        "prices": _prices_note(p.source),
    }
