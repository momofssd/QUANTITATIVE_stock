"""BUY analysis on the chart's own K-lines (any range, any interval except monthly): two strategies.

Pipeline (per request = symbol + range + interval + short-term profit-take / stop-loss):
  1. the interval's bars from Alpaca (same bars as the chart, regular hours unless extended), the stock's daily
     bars, and Yahoo factors (SPY, QQQ, VIX, oil, gasoline, T-bill rate)
  2. features: stock features on the interval's bars + daily market features aligned without look-ahead
     (quant.features). Short-term label (quant.targets): profit-take +tp x daily ATR before stop-loss -sl x daily ATR
     within 5 trading SESSIONS (defaults +1 / -1.5)
  3. short-term model, walk-forward: across the evaluation window (the chart's range, at least MIN_EVAL_BARS bars) a
     model is re-trained every few bars on the preceding TRAIN_BARS bars whose outcome was already known, and
     predicts the next block -> out-of-sample probabilities; clicking "Find entry points" retrains everything
  4. short-term BUY = rebound / trend setup AND P(success) >= threshold (base rate + 10 pts), thinned by a cooldown;
     traded with its profit-take / stop-loss and no time limit (held until one is hit) (quant.trades)
  5. long-term BUY = [rebound setup AND reward >= 2x risk in points] OR panic selling (daily RSI < 30 AND VIX >= 25)
     (quant.longterm, a rule - no model); held
  6. stats + verdict, today's decisions, projected entries, factor relations (daily, 5y), model drivers
CPU work runs in a worker thread; results are cached per request for a few minutes.
"""
from __future__ import annotations

import asyncio
import dataclasses
import math
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass

import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score
from threadpoolctl import threadpool_limits

from ..alpaca_api import feeds
from ..core.errors import ApiError
from ..core.timeutil import EARLIEST, ET, et_epoch, iso, now_et
from ..quant import backtest as qbt
from ..quant import brackets as qb
from ..quant import daytrade as qd
from ..quant import explain as qe
from ..quant import features as qf
from ..quant import longterm as ql
from ..quant import model as qm
from ..quant import portfolio
from ..quant import projection as qp
from ..quant.intraday import intraday_check
from ..quant.relations import factor_relations
from ..quant.setups import buy_setup_names, compute_setups, explain
from ..quant.targets import SHORT, TargetSpec, atr, bar_horizon, session_horizon, triple_barrier
from ..quant.trades import simulate, summarize
from ..yahoo_api import client as yahoo
from .bars_service import (SESSION_RANGES, TIMEFRAME_MINUTES, display_window, fetch_frame, resolve_range,
                           warmup_days)
from .frames import bars_frame

TRAIN_BARS = 1260        # rolling training window in bars (= 5 years of daily K-lines)
MIN_EVAL_BARS = 1260     # evaluate signals over at least this many recent bars (enough history for a verdict)
WARMUP_BARS = 260        # bars before the training window so 200-bar / 52-week features exist
MIN_RETRAIN_EVERY = 21   # bars between re-trainings ...
MAX_FOLDS = 60           # ... widened so no more than this many re-trainings per target
IMPORTANCE_BARS = 252    # last bars used to measure which factors matter
MOMENTUM_BARS = 10       # K lines before (and incl.) the current one scored by today's models (momentum panel)
RELATION_YEARS = 5
MIN_BARS = 400
CACHE_TTL = 600          # seconds
CHASE_ATR = 0.25         # BUY entry stays valid up to entry + this x daily ATR (don't chase further)
TP_RANGE = (0.5, 5.0)    # allowed short-term profit-take, in daily ATR
SL_RANGE = (0.25, 5.0)   # allowed short-term stop-loss, in daily ATR

DAYTRADE_TFS = ("1Min", "5Min", "15Min", "30Min", "1Hour")   # the day-trade strategy replaces the short-term BUY
ALIGN_MODE = {"1Day": "same", "1Week": "week_end"}  # intraday -> "previous"
BAR_WORD = {"1Day": "day", "1Week": "week"}  # intraday -> "bar"
BAR_UNIT = {
    "1Min": "1-minute bars", "5Min": "5-minute bars", "15Min": "15-minute bars", "30Min": "30-minute bars",
    "1Hour": "hourly bars", "4Hour": "4-hour bars", "1Day": "trading days", "1Week": "weeks",
}

_cache: dict[tuple, tuple[float, dict]] = {}
# Training runs kept for the Backtests page (run_id -> candidates, SELL decisions, ...); the most recent MAX_RUNS.
_runs: OrderedDict[str, dict] = OrderedDict()
MAX_RUNS = 30


@dataclass(frozen=True)
class AnalysisRequest:
    symbol: str
    range: str = "5Y"
    timeframe: str | None = "1Day"
    start: str | None = None
    end: str | None = None
    extended: bool = False
    tp_atr: float = SHORT.target_atr   # short-term profit-take, x daily ATR
    sl_atr: float = SHORT.stop_atr     # short-term stop-loss, x daily ATR


async def run_analysis(req: AnalysisRequest, refresh: bool = False) -> dict:
    rng, tf, tf_min = resolve_range(req.range, req.timeframe)
    if tf not in BAR_UNIT:
        raise ApiError(422, "Monthly bars are too few for this analysis (Alpaca history starts in 2016). "
                            "Switch the chart to Weekly or Daily and try again.")
    if not (TP_RANGE[0] <= req.tp_atr <= TP_RANGE[1]) or not (SL_RANGE[0] <= req.sl_atr <= SL_RANGE[1]):
        raise ApiError(400, f"Profit-take must be {TP_RANGE[0]}-{TP_RANGE[1]} ATR and stop-loss "
                            f"{SL_RANGE[0]}-{SL_RANGE[1]} ATR.")
    intraday = tf_min < 1440
    key = (req.symbol, rng, tf, req.start, req.end, req.extended and intraday, req.tp_atr, req.sl_atr)
    hit = _cache.get(key)
    if hit and not refresh and time.time() - hit[0] < CACHE_TTL:
        return hit[1]

    display_start, display_end = display_window(rng, req.start, req.end, now_et())
    if intraday:
        # + the short-term horizon: outcomes of the last few sessions are not known yet
        per_session = (960 if req.extended else 390) / tf_min
        need = TRAIN_BARS + WARMUP_BARS + MIN_EVAL_BARS + int(SHORT.horizon * per_session)
        fetch_start = max(display_start - pd.Timedelta(days=warmup_days(tf_min, need, req.extended)), EARLIEST)
    else:
        fetch_start = EARLIEST
    day_trade = tf in DAYTRADE_TFS
    load_from, max_bars = fetch_start, None
    if day_trade:
        # the day-trade models: WARMUP + TRAIN sessions before an evaluation window of at least MIN_EVAL sessions
        sess_days = lambda k: pd.Timedelta(days=math.ceil(k * 7 / 5) + 4)  # noqa: E731 - weekends + holidays
        eval_from = min(display_start, now_et() - sess_days(qd.MIN_EVAL_SESSIONS))
        dt_start = max(eval_from - sess_days(qd.WARMUP_SESSIONS + qd.TRAIN_SESSIONS), EARLIEST)
        load_from = min(fetch_start, dt_start)
        sessions = (now_et() - load_from).days * 5 / 7 + 5
        # the raw bars include pre- and after-market (4:00-20:00) even when the chart drops them
        max_bars = int(sessions * 960 / tf_min * 1.1) + 1000
    # Fetch through today even for a custom range that ends earlier: outcomes need the bars after it.
    df, session, _ = await fetch_frame(req.symbol, tf, load_from, None, req.extended, max_bars=max_bars)
    full_df, full_session = df, session
    if day_trade:   # the rest of the analysis keeps its own window
        keep = df.index >= fetch_start
        df, session = df[keep], session[keep]
    if len(df) < MIN_BARS:
        raise ApiError(422, f"{req.symbol} has only {len(df)} {BAR_UNIT[tf]} available here; the analysis needs "
                            f"at least {MIN_BARS}. Try a longer range or a shorter interval.")
    daily = df if tf == "1Day" else bars_frame(await feeds.get_bars(req.symbol, "1Day", iso(EARLIEST)))
    daily = daily.copy()
    daily.index = daily.index.tz_convert(ET).tz_localize(None).normalize()
    daily = daily[~daily.index.duplicated(keep="last")]
    factors = await asyncio.to_thread(
        yahoo.fetch_factors, (daily.index[0] - pd.Timedelta(days=400)).strftime("%Y-%m-%d"))

    result = await asyncio.to_thread(
        compute, req.symbol, df, session, daily, factors,
        rng=rng, tf=tf, intraday=intraday, display_start=display_start, display_end=display_end,
        tp_atr=req.tp_atr, sl_atr=req.sl_atr)
    result["extended"] = bool(req.extended and intraday)
    result["intraday_check"] = await intraday_snapshot(req.symbol)
    dt_run = None
    result["daytrade"] = None
    if day_trade:
        result["daytrade"] = await asyncio.to_thread(
            _daytrade, full_df, full_session, daily, factors, tf_min, display_start, display_end)
        dt_run = result["daytrade"].pop("_backtest", None)
    run = result.pop("_backtest")
    if dt_run:
        run["daytrade"] = dt_run
    run_id = uuid.uuid4().hex[:12]
    _runs[run_id] = {**run, "symbol": req.symbol, "timeframe": tf, "range": rng}
    while len(_runs) > MAX_RUNS:
        _runs.popitem(last=False)
    result["run_id"] = run_id
    # the Backtests page's periods this training covers (out-of-sample decisions from `earliest` on)
    result["backtest_periods"] = backtest_periods(_runs[run_id])
    result["backtest_earliest"] = run["bars"]["date"][min(run["first"], len(run["bars"]["date"]) - 1)]
    _cache[key] = (time.time(), result)
    return result


# Backtest periods, like the chart's ranges; all end on the last bar (CUSTOM: any start / end date). Session ranges
# only for intraday bars.
PERIODS_INTRADAY = ("1D", "5D", "1M", "3M", "6M", "YTD", "1Y", "3Y", "5Y", "10Y", "MAX")
PERIODS = PERIODS_INTRADAY[2:]


def _period_index(bars: dict, key: str, start: str | None = None, end: str | None = None) -> tuple[int, int]:
    """[i0, i1) = the bars of a period (before clamping to the first out-of-sample bar)."""
    utc, session = bars["utc"], bars["session"]
    n = len(utc)
    if key in SESSION_RANGES:
        keep_from = pd.unique(session)[-SESSION_RANGES[key]:][0]
        return int(np.argmax(session >= keep_from)), n
    now = pd.Timestamp(int(utc[-1]), tz="UTC").tz_convert(ET)
    d0, d1 = display_window(key, start, end, now)
    i0 = int(np.searchsorted(utc, d0.tz_convert("UTC").value))
    i1 = n if d1 is None else int(np.searchsorted(utc, d1.tz_convert("UTC").value))
    return i0, i1


def backtest_periods(run: dict) -> list[dict]:
    """Every period offered on the Backtests page: its start and whether this training covers it (out-of-sample
    decisions from run["first"] on, at least 2 bars)."""
    bars, first = run["bars"], run["first"]
    n = len(bars["date"])
    out = []
    for key in PERIODS_INTRADAY if run.get("intraday") else PERIODS:
        i0, i1 = _period_index(bars, key)
        s0 = max(i0, first)
        ok = (key == "MAX" or i0 >= first) and i1 - s0 >= 2
        out.append({"key": key, "start": bars["date"][min(s0, n - 1)], "available": bool(ok)})
    return out


def run_backtest(run_id: str, period: str = "MAX", start: str | None = None, end: str | None = None,
                 setups: str = "both", min_prob: float | None = None, sizing: str = "usd",
                 min_rr: float | None = None, long_sma: dict | None = None) -> dict:
    """Backtest scenarios on a training run over one period (quant/backtest.py)."""
    run = _runs.get(run_id)
    if run is None:
        raise ApiError(404, "This training is no longer on the server (it was restarted or the training is old). "
                            "Run Find entry points again.")
    if setups not in qbt.SETUP_CHOICES:
        raise ApiError(422, "setups must be rebound, trend or both.")
    if min_prob is not None and not 0.0 <= min_prob <= 1.0:
        raise ApiError(422, "A probability threshold must be between 0 and 100%.")
    if min_rr is not None and not 0.0 <= min_rr <= 20.0:
        raise ApiError(422, "Reward / risk must be between 0 and 20.")
    if sizing not in portfolio.SIZINGS:
        raise ApiError(422, "sizing must be usd or share.")
    if long_sma is not None:
        lo, hi = qbt.SMA_LENGTH
        if not lo <= long_sma["length"] <= hi:
            raise ApiError(422, f"The SMA length must be {lo}-{hi} bars.")
        lo, hi = qbt.SMA_SCALE
        if not all(lo <= long_sma[k] <= hi for k in ("below", "above")):
            raise ApiError(422, f"Lot multipliers below / above the SMA must be {lo}-{hi}x.")
    key = period.upper()
    periods = backtest_periods(run)
    bars, first = run["bars"], run["first"]
    earliest = bars["date"][min(first, len(bars["date"]) - 1)]
    if key == "CUSTOM":
        i0, i1 = _period_index(bars, key, start, end)
    else:
        offered = next((p for p in periods if p["key"] == key), None)
        if offered is None:
            raise ApiError(422, f"Unknown period '{period}'.")
        if not offered["available"]:
            raise ApiError(422, f"This training's out-of-sample decisions start on {earliest}, after the start of the "
                                f"{key} period. Pick a shorter period, or retrain on a longer chart range.")
        i0, i1 = _period_index(bars, key)
    clamped = i0 < first
    i0 = max(i0, first)
    if i1 - i0 < 2:
        raise ApiError(422, f"No out-of-sample bars in this period (decisions start on {earliest}).")
    _runs.move_to_end(run_id)
    return {"run_id": run_id, "symbol": run["symbol"], "timeframe": run["timeframe"], "range": run["range"],
            "bar_unit": run["bar_unit"], "cooldown": run["cooldown"], "window": run["window"],
            "period": {"key": key, "start": bars["date"][i0], "end": bars["date"][i1 - 1], "bars": i1 - i0,
                       "clamped": clamped},
            "periods": periods, "earliest": earliest,
            **qbt.backtest(run, i0, i1, setups=setups, min_prob=min_prob, min_rr=min_rr, sizing=sizing,
                           long_sma=long_sma)}


async def intraday_snapshot(symbol: str) -> dict:
    """Today's (latest session's) 5-minute bars, regular hours -> does the day's action support BUY / SELL?"""
    try:
        start, _ = display_window("1D", None, None, now_et())
        df, session, _ = await fetch_frame(symbol, "5Min", start, None, False)
    except ApiError as exc:
        return {"available": False, "reason": exc.message}
    if df.empty:
        return {"available": False, "reason": "No 5-minute bars available."}
    last_session = session.iloc[-1]
    today = df[(session == last_session).to_numpy()]
    before = df[(session < last_session).to_numpy()]
    out = intraday_check(today, float(before["close"].iloc[-1]) if len(before) else None)
    et_last = today.index[-1].tz_convert(ET)
    return {**out, "session": last_session.strftime("%Y-%m-%d"), "asof": et_last.strftime("%Y-%m-%d %H:%M"),
            "interval": "5Min"}


def _num(v, nd: int = 4):
    return None if v is None or not np.isfinite(v) else round(float(v), nd)


def _daytrade(df: pd.DataFrame, session: pd.Series, daily: pd.DataFrame, factors: pd.DataFrame, tf_min: int,
              display_start, display_end) -> dict:
    """The day-trade strategy (quant/daytrade.py) on the regular-hours bars of `df`."""
    et_naive = df.index.tz_convert(ET).tz_localize(None)
    mins = et_naive.hour * 60 + et_naive.minute
    reg = (mins < 16 * 60) & (mins + tf_min > 9 * 60 + 30)
    df, session = df[reg], session[reg]
    have, need = session.nunique(), qd.WARMUP_SESSIONS + qd.TRAIN_SESSIONS + 5
    if have < need:
        return {"available": False,
                "reason": f"Only {have} trading sessions of intraday bars here; the day-trade models need at least "
                          f"{need} (Alpaca intraday history starts in 2016)."}
    et_naive = df.index.tz_convert(ET).tz_localize(None)
    out = qd.analyze(df, session, daily, factors, tf_min, display_start, display_end, et_epoch(df.index),
                     list(et_naive.strftime("%Y-%m-%d %H:%M")))
    return {"available": True, **out}


def _signals(spec: TargetSpec, cooldown: int, stamps, times, close, atr_v, wf, resolved, outcome,
             w0: int, w1: int, setup: np.ndarray, lv: qb.Levels) -> list[dict]:
    """Bars in [w0, w1) inside a setup (setup[i] != "") where P(success) >= threshold, one per cooldown period."""
    out, last = [], -10**9
    for i in range(w0, w1):
        p, thr = wf.prob[i], wf.threshold[i]
        if not setup[i] or not (np.isfinite(p) and np.isfinite(thr)) or p < thr or i - last <= cooldown:
            continue
        last = i
        r = int(resolved[i])
        out.append({
            "i": i, "time": int(times[i]), "date": stamps[i], "setup": str(setup[i]), "in_range": False,
            "prob": _num(p, 3), "threshold": _num(thr, 3),
            "entry": _num(close[i], 2), "atr": _num(atr_v[i], 2),
            **_level_view(lv, i, close, atr_v),
            "outcome": outcome[i], "resolved_date": stamps[r] if r < len(stamps) else None,
            "days": (r - i) if r < len(stamps) else None,
        })
    return out


def _level_view(lv: qb.Levels, i: int, close, atr_v) -> dict:
    """Target / stop prices at bar i, their distance in ATR and what set them."""
    target, stop = lv.at(i)
    a = atr_v[i]
    return {"target": _num(target, 2), "stop": _num(stop, 2),
            "tp_atr": _num(abs(target - close[i]) / a, 2), "sl_atr": _num(abs(close[i] - stop) / a, 2),
            "target_basis": str(lv.target_basis[i]), "stop_basis": str(lv.stop_basis[i])}


def _trade_view(t: dict, stamps, times, left: int | None, left_unit: str) -> dict:
    """Simulator output -> JSON (dates instead of indices, percentages, rounded numbers)."""
    v = {"status": t["status"], "price": _num(t["price"], 2), "return_pct": _num(t["return_pct"] * 100, 2),
         "r": _num(t["r"], 2), "days": t["days"]}
    if t["status"] == "closed":
        j = t["exit_index"]
        v |= {"reason": t["reason"], "exit_date": stamps[j], "exit_time": int(times[j])}
    else:
        v |= {"stop": _num(t["stop"], 2), "target": _num(t["target"], 2), "trailing": t["trailing"],
              "days_left": left, "left_unit": left_unit}
    return v


def _stats(wf, label, signals, w0: int, w1: int, setup: np.ndarray) -> dict:
    y, p = label[w0:w1], wf.prob[w0:w1]
    in_setup = setup[w0:w1] != ""
    ys = y[in_setup & ~np.isnan(y)]
    known = ~np.isnan(y)
    scored = known & ~np.isnan(p)
    auc = None
    if scored.sum() > 50 and len(np.unique(y[scored])) == 2:
        auc = round(float(roc_auc_score(y[scored], p[scored])), 3)
    done = [s for s in signals if s["outcome"] != "pending"]
    hits = sum(s["outcome"] == "target" for s in done)
    base_rate = _num(np.nanmean(y), 3) if known.any() else None
    hit_rate = round(hits / len(done), 3) if done else None
    reliable, verdict = qm.reliability(auc, hit_rate, base_rate)
    return {
        "reliable": reliable, "verdict": verdict, "base_rate": base_rate, "auc": auc,
        "signals": len(signals), "resolved": len(done), "hits": hits, "hit_rate": hit_rate,
        "folds": wf.folds - wf.pre_folds,
        # Rule only (every bar in the setup, no model): does the model add anything on top of the setup?
        "setup_bars": int(in_setup.sum()), "setup_rate": _num(float(ys.mean()), 3) if len(ys) else None,
        "by_setup": {name: _by_setup([s for s in done if s["setup"] == name])
                     for name in sorted({s["setup"] for s in signals})},
    }


def _train_span(label, resolved, cutoff: int, stamps, session_ord: np.ndarray, days: np.ndarray) -> dict | None:
    """The rows a model trained for `cutoff` learned from (rolling window, outcomes known before cutoff)."""
    idx = np.flatnonzero(qm.train_mask(label, resolved, cutoff, TRAIN_BARS))
    if len(idx) == 0:
        return None
    return {"start": stamps[idx[0]], "end": stamps[idx[-1]], "rows": int(len(idx)),
            "sessions": int(len(np.unique(session_ord[idx]))),
            "days": int((days[idx[-1]] - days[idx[0]]) / np.timedelta64(1, "D"))}


def _range_stats(label, signals, r0: int, w1: int, setup: np.ndarray) -> dict:
    """Outcomes for the chart's own range only (what the user is looking at)."""
    y = label[r0:w1]
    known = ~np.isnan(y)
    in_setup = setup[r0:w1] != ""
    ys = y[in_setup & known]
    sig = [s for s in signals if s["in_range"]]
    done = [s for s in sig if s["outcome"] != "pending"]
    hits = sum(s["outcome"] == "target" for s in done)
    return {
        "bars": w1 - r0, "signals": len(sig), "resolved": len(done), "hits": hits,
        "hit_rate": round(hits / len(done), 3) if done else None,
        "base_rate": _num(float(np.nanmean(y)), 3) if known.any() else None, "decided_bars": int(known.sum()),
        "setup_bars": int(in_setup.sum()), "setup_rate": _num(float(ys.mean()), 3) if len(ys) else None,
    }


def _by_setup(done: list[dict]) -> dict:
    hits = sum(s["outcome"] == "target" for s in done)
    return {"resolved": len(done), "hits": hits, "hit_rate": round(hits / len(done), 3) if done else None}


def eval_window(index: pd.DatetimeIndex, session: pd.Series, rng: str, display_start,
                display_end) -> tuple[int, int, int]:
    """(r0, w0, w1): [r0, w1) = the chart's own range; [w0, w1) = that range widened to at least MIN_EVAL_BARS bars
    (enough history to judge the model)."""
    n = len(index)
    if rng in SESSION_RANGES:
        sessions = pd.unique(session.values)
        keep_from = sessions[-SESSION_RANGES[rng]:][0]
        w0 = int(np.argmax(session.values >= keep_from))
    else:
        w0 = int(np.searchsorted(index.values, display_start.tz_convert("UTC").to_datetime64()))
    w1 = n if display_end is None else int(np.searchsorted(index.values, display_end.tz_convert("UTC").to_datetime64()))
    w1 = max(w1, 1)
    r0 = min(max(0, w0), w1 - 1)
    w0 = max(0, min(r0, w1 - MIN_EVAL_BARS))
    return r0, w0, w1


@dataclass
class Horizons:
    """Per-bar horizon (end index, complete flag) and signal cooldown for one target on this interval."""
    end: np.ndarray
    complete: np.ndarray
    cooldown: int
    unit: str            # "bars" or "sessions" (for 'N left' on open trades)
    session_ord: np.ndarray


def _horizons(spec: TargetSpec, tf: str, session: pd.Series, et_naive: pd.DatetimeIndex) -> Horizons:
    n = len(session)
    ordinal = pd.factorize(session.to_numpy())[0]
    if spec.horizon_mode != "sessions":
        end, complete = bar_horizon(n, spec.horizon)
        return Horizons(end, complete, spec.cooldown, "bars", np.arange(n))
    if tf == "1Day":
        end, complete = bar_horizon(n, spec.horizon)
        return Horizons(end, complete, spec.cooldown, "sessions", np.arange(n))
    if tf == "1Week":  # 5 sessions = one weekly bar (20 sessions = 4)
        end, complete = bar_horizon(n, max(1, round(spec.horizon / 5)))
        return Horizons(end, complete, 1, "bars", np.arange(n))
    minute = (et_naive.hour * 60 + et_naive.minute).to_numpy()
    end, complete = session_horizon(ordinal, minute, spec.horizon)
    per_hour = max(1, round(60 / TIMEFRAME_MINUTES[tf]))
    return Horizons(end, complete, per_hour, "sessions", ordinal)  # at most one decision per hour


def compute(*args, **kwargs) -> dict:
    """The analysis. Single-threaded in this process: its many small fits / predictions only lose time to thread
    start-up and to fighting for cores; the walk-forward folds run in parallel worker processes (quant/model.py)."""
    with threadpool_limits(limits=1):
        return _compute(*args, **kwargs)


def _compute(symbol: str, df: pd.DataFrame, session: pd.Series, daily: pd.DataFrame, factors: pd.DataFrame, *,
             rng: str, tf: str, intraday: bool, display_start, display_end,
             tp_atr: float = SHORT.target_atr, sl_atr: float = SHORT.stop_atr) -> dict:
    n = len(df)
    mode = ALIGN_MODE.get(tf, "previous")
    bar_dates = pd.DatetimeIndex(session.to_numpy())
    feats = qf.build_features(df, factors, daily_close=daily["close"], bar_dates=bar_dates, mode=mode)
    names = list(feats.columns)
    X = feats.to_numpy(dtype=float)
    open_, high, low, close = (df[k].to_numpy(dtype=float) for k in ("open", "high", "low", "close"))
    daily_atr = atr(daily["high"], daily["low"], daily["close"]).rename("a").to_frame()
    a = qf.align(daily_atr, bar_dates, mode)["a"].to_numpy()  # daily ATR known at each bar
    times = et_epoch(df.index)  # same time encoding as the chart's bars
    et_naive = df.index.tz_convert(ET).tz_localize(None)
    stamps = list(et_naive.strftime("%Y-%m-%d %H:%M" if intraday else "%Y-%m-%d"))
    bar_word = BAR_WORD.get(tf, "bar")

    setups = compute_setups(df)
    buy_names = buy_setup_names(setups)
    rebound = setups["rebound"].to_numpy(dtype=bool)
    # panic selling (long-term BUY), judged on daily data and mapped onto these bars
    pan = ql.panic_bars(ql.panic_daily(daily["close"], factors["vix"]), bar_dates, mode)
    panic = pan["panic"].to_numpy(dtype=bool)
    pan_rsi, pan_vix = pan["rsi"].to_numpy(dtype=float), pan["vix"].to_numpy(dtype=float)

    r0, w0, w1 = eval_window(df.index, session, rng, display_start, display_end)
    step = max(MIN_RETRAIN_EVERY, math.ceil((w1 - w0) / MAX_FOLDS))
    spec = dataclasses.replace(SHORT, target_atr=tp_atr, stop_atr=sl_atr)
    hz = _horizons(spec, tf, session, et_naive)

    # On intraday bars the day-trade strategy (quant/daytrade.py, run_analysis) replaces the short-term BUY.
    use_short = tf not in DAYTRADE_TFS
    signals: list[dict] = []
    short = current = wf = label = resolved = None
    side_now = qp.Side(None, float("nan"))
    k_m = min(MOMENTUM_BARS, n)
    if use_short:
        # ---- short-term BUY: label (profit-take before stop-loss within 5 sessions) + walk-forward probabilities
        lv = qb.fixed_levels(close, a, spec.target_atr, spec.stop_atr, spec.sign)
        label, resolved, outcome = triple_barrier(high, low, close, a, spec, hz.end, hz.complete,
                                                  levels=(lv.target, lv.stop))
        # + extra folds before the model-check window, so the Backtests page can test periods further back (all
        # out-of-sample: every fold still learns only from outcomes known before it); the folds from w0 on are unchanged
        pre0 = min(WARMUP_BARS, w0)
        pre_step = max(step, math.ceil((w0 - pre0) / MAX_FOLDS)) if w0 > pre0 else None
        wf = qm.walk_forward(X, label, resolved, start=w0, window=TRAIN_BARS, step=step, kind=spec.model, keep=True,
                             pre_start=pre0 if pre_step else None, pre_step=pre_step)

        def trade(i: int) -> dict:
            """The short-term trade from bar i: profit-take / stop-loss, no time limit (open until one is hit)."""
            return simulate(i, open_, high, low, close, a[i], spec, None, n - 1, False, lv.at(i))

        def exit_of(t: dict) -> dict | None:
            j = t.get("exit_index")
            return ({"i": j, "time": int(times[j]), "date": stamps[j], "price": t["price"], "reason": t["reason"]}
                    if t["status"] == "closed" else None)

        signals = _signals(spec, hz.cooldown, stamps, times, close, a, wf, resolved, outcome, w0, w1, buy_names, lv)
        sims = []
        for sgl in signals:
            i = sgl["i"]
            sgl["in_range"] = i >= r0
            sgl["why"] = qe.explain_decision(wf, i, X, names, qf.GROUPS, setups, ("rebound", "trend"), bar_word)
            t = trade(i)
            sgl["trade"] = _trade_view(t, stamps, times, None, hz.unit)
            sgl["_exit"] = exit_of(t)
            sims.append(t)
        # Baseline: the same exits for an entry on EVERY bar of the window.
        every_idx = [i for i in range(w0, min(w1, n - 1)) if np.isfinite(a[i]) and a[i] > 0]
        every = [trade(i) for i in every_idx]
        trades = {
            "signals": summarize(sims),
            "every_day": summarize(every),
            "buy_hold_pct": _num((close[w1 - 1] / close[w0] - 1) * 100, 2),
            # The chart's own range
            "range_signals": summarize([t for t, sg in zip(sims, signals) if sg["in_range"]]),
            "range_every_day": summarize([t for t, i in zip(every, every_idx) if i >= r0]),
            "range_buy_hold_pct": _num((close[w1 - 1] / close[r0] - 1) * 100, 2),
            "rules": {"stop_atr": spec.stop_atr, "target_atr": spec.target_atr, "horizon": spec.horizon,
                      "horizon_mode": spec.horizon_mode, "atr_basis": spec.atr_basis, "time_limit": False},
        }

        # today's short-term model
        latest, base_now = qm.fit_latest(X, label, resolved, TRAIN_BARS, kind=spec.model)
        current = None
        if latest is not None and np.isfinite(a[-1]):
            p_now = float(latest.predict_proba(X[-1:])[0, 1])
            thr_now = qm.threshold_for(base_now)
            side_now = qp.Side(latest, thr_now)
            setup_now = str(buy_names[-1])
            ml = bool(p_now >= thr_now)
            current = {
                "date": stamps[-1], "time": int(times[-1]),
                "prob": _num(p_now, 3), "threshold": _num(thr_now, 3), "base_rate": _num(base_now, 3),
                "ml_signal": ml,                       # model alone
                "setup": setup_now,                    # "rebound" / "trend" / ""
                "signal": bool(ml and setup_now),      # BUY = model AND setup
                "entry": _num(close[-1], 2), "atr": _num(a[-1], 2),
                **_level_view(lv, n - 1, close, a),
                "chase_limit": _num(close[-1] + CHASE_ATR * a[-1], 2),
                "horizon_days": spec.horizon,
                # momentum: today's model on the last K lines (same model, so the change is the K lines', not a
                # retrain's) - is P moving toward or away from the threshold?
                "recent": [{"date": stamps[i], "prob": _num(float(pr), 3), "setup": str(buy_names[i]),
                            "signal": bool(buy_names[i]) and bool(pr >= thr_now)}
                           for i, pr in zip(range(n - k_m, n), latest.predict_proba(X[n - k_m:])[:, 1])],
            }
        open_trade = next((s for s in reversed(signals) if s.get("trade", {}).get("status") == "open"), None)
        short = {
            "spec": spec.to_dict(),
            "current": current,
            "signals": signals,
            "stats": _stats(wf, label, signals, w0, w1, buy_names),
            "range_stats": _range_stats(label, signals, r0, w1, buy_names),
            "trades": trades,
            "open_trade": open_trade,
            "importance": qm.group_importance(X, label, resolved, TRAIN_BARS, min(IMPORTANCE_BARS, w1 - w0),
                                              names, qf.GROUPS, kind=spec.model),
        }

    # ---- long-term BUY: [rebound AND reward >= 2x risk (points)] OR panic selling, held - a rule, no model
    lt = ql.levels(high, low, close, a)

    def long_view(i: int) -> dict:
        return _long_view(i, lt, stamps, times, close, a, n, r0, bool(panic[i]), pan_rsi[i], pan_vix[i],
                          "panic" if panic[i] else "rebound")

    long_signals = [long_view(i) for i in ql.decisions(rebound, lt.rr, ql.MIN_RR, w0, w1, hz.cooldown, panic)]
    for sgl in long_signals:
        i = sgl["i"]
        sgl["why"] = qe.explain_rule(i, X, names, setups, ("rebound",), bar_word)
        sgl["why"]["setups"] = {"panic": _panic_check(bool(panic[i]), pan_rsi[i], pan_vix[i], intraday),
                                **sgl["why"]["setups"]}
    long_ = {
        "spec": _long_spec(hz.cooldown),
        "current": ({**long_view(n - 1), "rebound": bool(rebound[-1]),
                     "signal": ql.qualifies(rebound[-1], lt.rr[-1], panic[-1])}
                    if np.isfinite(a[-1]) else None),
        "signals": long_signals,
        "summary": _long_summary(long_signals, close, w0, r0, int(rebound[w0:w1].sum()), int(panic[w0:w1].sum())),
        "panic_now": _panic_check(bool(panic[-1]), pan_rsi[-1], pan_vix[-1], intraday),
    }
    if long_["current"]:
        long_["current"].pop("i")
        long_["current"]["setup"] = "panic" if panic[-1] else "rebound" if rebound[-1] else ""

    # $100 per BUY over each strategy's 30 most recent BUYs, and both together - quant/portfolio.py
    def event(s: dict, exit_: dict | None) -> dict:
        return {"i": s["i"], "time": s["time"], "date": s["date"], "price": s["entry"], "setup": s["setup"],
                "exit": exit_}
    last = {"i": n - 1, "time": int(times[-1]), "date": stamps[-1], "price": float(close[-1])}
    simulation = portfolio.simulate_decisions([event(s, None) for s in long_signals],
                                              [event(s, s.get("_exit")) for s in signals], last)

    # Backtests page: from the first bar with an out-of-sample P (bt0) to the last bar - every BUY-setup bar with
    # its P, the model's own threshold there and its profit-take / stop-loss exit; every rebound bar with its reward /
    # risk; every bar's close (periods, held lots' value); the stock's daily session closes (weekly DCA).
    scored = np.flatnonzero(np.isfinite(wf.prob)) if wf is not None else np.array([], dtype=int)
    bt0 = int(scored[0]) if len(scored) else w0
    short_candidates = []
    for i in range(bt0, n) if use_short else ():
        p_i = wf.prob[i]
        if not buy_names[i] or not np.isfinite(p_i) or not np.isfinite(a[i]) or a[i] <= 0:
            continue
        short_candidates.append({
            "i": i, "time": int(times[i]), "date": stamps[i], "price": float(close[i]), "setup": str(buy_names[i]),
            "prob": float(p_i), "threshold": float(wf.threshold[i]), "exit": exit_of(trade(i)),
        })
    long_candidates = [
        {"i": i, "time": int(times[i]), "date": stamps[i], "price": float(close[i]),
         "setup": "panic" if panic[i] else "rebound", "panic": bool(panic[i]),
         "rr": float(lt.rr[i]) if rebound[i] and np.isfinite(lt.rr[i]) else 0.0,
         "reward": float(lt.reward[i]), "risk": float(lt.risk[i]), "exit": None}
        for i in range(bt0, n) if panic[i] or (rebound[i] and np.isfinite(lt.rr[i]))
    ]
    backtest_run = {
        "short_candidates": short_candidates, "long_candidates": long_candidates, "cooldown": int(hz.cooldown),
        "long_rule": {"min_rr": ql.MIN_RR, "text": ql.rule_text()},
        "first": bt0,
        "bars": {"time": [int(t) for t in times], "date": stamps, "close": [float(c) for c in close],
                 "utc": df.index.asi8.copy(), "session": session.to_numpy().astype("datetime64[ns]")},
        "daily": {"date": list(daily.index.strftime("%Y-%m-%d")), "close": [float(c) for c in daily["close"]]},
        "bar_unit": BAR_UNIT[tf], "intraday": intraday,
        "window": {"start": stamps[w0], "end": stamps[w1 - 1], "bars": w1 - w0},
    }
    for sgl in signals + long_signals:
        sgl.pop("i")
        sgl.pop("_exit", None)

    # Projected BUY entries: at which close would the current K line become a short-term / long-term BUY?
    def short_levels(b: pd.DataFrame, setup: str) -> dict:
        m = len(b)
        c_ = b["close"].to_numpy(dtype=float)
        return _level_view(qb.fixed_levels(c_, a[-m:], tp_atr, sl_atr), m - 1, c_, a[-m:])

    i_rsi = names.index("rsi_14") if "rsi_14" in names and "vix" in names else -1
    i_vix = names.index("vix") if "vix" in names else -1

    def long_decide(b: pd.DataFrame, x: np.ndarray, s: pd.DataFrame) -> dict:
        m = len(b)
        lv_b = ql.levels(b["high"].to_numpy(dtype=float), b["low"].to_numpy(dtype=float),
                         b["close"].to_numpy(dtype=float), a[-m:])
        rr = float(lv_b.rr[-1])
        reb = bool(s["rebound"].iloc[-1])
        # panic at this close: only on daily bars, where the bar is the day (weekly / intraday use other days' data)
        pnc = bool(tf == "1Day" and x[0, i_rsi] < ql.PANIC_RSI and x[0, i_vix] >= ql.PANIC_VIX) if i_rsi >= 0 else False
        return {"hit": ql.qualifies(reb, rr, pnc), "setup": "panic" if pnc else "rebound" if reb else "",
                "rr": _num(rr, 2), "min_rr": ql.MIN_RR, "reward": _num(lv_b.reward[-1], 2),
                "risk": _num(lv_b.risk[-1], 2), "target": _num(lv_b.top[-1], 2), "stop": _num(lv_b.bottom[-1], 2)}

    rules = {"long": qp.Rule(long_decide, lambda b, setup: {})}
    if use_short:
        rules = {"short": qp.Rule(qp.model_rule(side_now, lambda s: str(buy_setup_names(s.iloc[-1:])[0])), short_levels),
                 **rules}
    proj = qp.project(df, daily["close"], factors, bar_dates, mode, float(a[-1]), rules,
                      {"short": bool((current or {}).get("signal")), "long": bool((long_["current"] or {}).get("signal"))})

    rel_start = daily.index[-1] - pd.DateOffset(years=RELATION_YEARS)
    session_ord = pd.factorize(session.to_numpy())[0]
    first = next((f[0] for f in wf.models if f[0] >= w0), None) if wf is not None else None   # model check's 1st fold
    span = _train_span(label, resolved, first, stamps, session_ord, bar_dates.to_numpy()) if first is not None else None
    training = {
        "trained_at": now_et().strftime("%Y-%m-%d %H:%M ET"),
        "train_bars": TRAIN_BARS, "min_train": qm.MIN_TRAIN,
        "data": {"start": stamps[0], "end": stamps[-1], "bars": n},
        "daily": {"start": daily.index[0].strftime("%Y-%m-%d"), "end": daily.index[-1].strftime("%Y-%m-%d"),
                  "bars": len(daily)},
        "factors": {"start": factors.index[0].strftime("%Y-%m-%d"), "end": factors.index[-1].strftime("%Y-%m-%d")},
        "targets": {"short": {
            "folds": wf.folds - wf.pre_folds, "retrain_every": step,
            "first": {**span, "predicts_from": stamps[first]} if span else None,
            "current": _train_span(label, resolved, n, stamps, session_ord, bar_dates.to_numpy()),
        }} if use_short else {},
    }
    return {
        "_backtest": backtest_run,   # kept on the server for the Backtests page (run_analysis stores it)
        "training": training,
        "symbol": symbol,
        "range": rng,
        "timeframe": tf,
        "intraday": intraday,
        "bar_unit": BAR_UNIT[tf],
        "asof": stamps[-1],
        "params": {"tp_atr": tp_atr, "sl_atr": sl_atr, "tp_range": TP_RANGE, "sl_range": SL_RANGE},
        "simulation": simulation,
        "projection": proj,
        "range_window": {"start": stamps[r0], "end": stamps[w1 - 1], "bars": w1 - r0, "start_time": int(times[r0])},
        "window": {"start": stamps[w0], "end": stamps[w1 - 1], "bars": w1 - w0, "start_time": int(times[w0]),
                   "train_bars": TRAIN_BARS, "retrain_every": step, "years": RELATION_YEARS},
        "method": {
            "model": "Gradient-boosted trees (scikit-learn HistGradientBoostingClassifier)",
            "training": f"Rolling window of the {TRAIN_BARS:,} {BAR_UNIT[tf]} before each prediction, retrained "
                        f"every {step} bars on outcomes already known at that time (walk-forward, out-of-sample).",
            "signal_rule": f"Short-term BUY: the bar is in a rebound or trend setup AND P(profit-take first within "
                           f"{spec.horizon} sessions) >= training base rate + {int(qm.SIGNAL_EDGE * 100)} pts (bounded "
                           f"{qm.THRESHOLD_BOUNDS[0]:.2f}-{qm.THRESHOLD_BOUNDS[1]:.2f}); long-term BUY: "
                           f"{ql.rule_text()}. One per cooldown period (5 bars on Daily, one hour intraday).",
            "features": len(names),
            "atr": "daily ATR(14) known at each bar (previous day's on intraday bars)",
            "factor_alignment": {"same": "same-day factor values (known at the daily close)",
                                 "week_end": "factor values at the end of each week",
                                 "previous": "previous day's factor values (today's are not known intraday)"}[mode],
        },
        "sources": {"stock": "Alpaca bars", "factors": "Yahoo Finance",
                    "factor_tickers": {k: t for k, (t, _) in yahoo.FACTORS.items()}},
        "targets": {"short": short},
        "long": long_,
        "setups_now": explain(setups, n - 1),
        # price momentum of the last K lines (RSI, MACD histogram in ATR) for the momentum panel
        "k_momentum": [{"date": stamps[i], "close": _num(close[i], 2),
                        "rsi": _num(X[i, names.index("rsi_14")], 1) if "rsi_14" in names else None,
                        "macd_hist_atr": _num(X[i, names.index("macd_hist_atr")], 3) if "macd_hist_atr" in names else None}
                       for i in range(n - k_m, n)],
        "chase_atr": CHASE_ATR,
        "relations": factor_relations(daily["close"], factors, rel_start),
    }


def _long_spec(cooldown: int) -> dict:
    return {"key": "long", "label": "BUY - long-term", "setup": ql.SETUP, "min_rr": ql.MIN_RR,
            "panic_rsi": ql.PANIC_RSI, "panic_vix": ql.PANIC_VIX,
            "reward_bars": ql.REWARD_BARS, "risk_bars": ql.RISK_BARS, "min_risk_atr": ql.MIN_RISK_ATR,
            "cooldown": cooldown, "rule": ql.rule_text()}


def _panic_check(on: bool, rsi_v: float, vix_v: float, intraday: bool) -> dict:
    """The panic-selling conditions on a bar, in the setup-checklist shape the UI shows."""
    day = "the previous day's" if intraday else "daily"
    return {"active": on, "rule": "Both: oversold while the market is afraid",
            "checks": [{"label": f"Stock's {day} RSI(14) < {ql.PANIC_RSI:g}: {_num(rsi_v, 1)}",
                        "ok": bool(np.isfinite(rsi_v) and rsi_v < ql.PANIC_RSI)},
                       {"label": f"VIX >= {ql.PANIC_VIX:g}: {_num(vix_v, 1)}",
                        "ok": bool(np.isfinite(vix_v) and vix_v >= ql.PANIC_VIX)}]}


def _long_view(i: int, lt: ql.Levels, stamps, times, close, a, n: int, r0: int, panic: bool = False,
               rsi_v: float = float("nan"), vix_v: float = float("nan"), setup: str = "rebound") -> dict:
    """A long-term BUY at bar i (or the current bar): points of reward / risk, and the lot held to the last close."""
    return {"i": i, "time": int(times[i]), "date": stamps[i], "setup": setup, "in_range": i >= r0,
            "panic": panic, "rsi": _num(rsi_v, 1), "vix": _num(vix_v, 1),
            "entry": _num(close[i], 2), "atr": _num(a[i], 2),
            "reward": _num(lt.reward[i], 2), "risk": _num(lt.risk[i], 2), "rr": _num(lt.rr[i], 2),
            "target": _num(lt.top[i], 2), "stop": _num(lt.bottom[i], 2),
            "held": {"price": _num(close[-1], 2), "return_pct": _num((close[-1] / close[i] - 1) * 100, 2),
                     "days": n - 1 - i}}


def _long_summary(sig: list[dict], close, w0: int, r0: int, rebound_bars: int, panic_bars: int = 0) -> dict:
    """Unrealized results of the long-term BUYs (each held to the last close), window and chart range."""
    def part(rows: list[dict]) -> dict:
        r = [s["held"]["return_pct"] for s in rows if s["held"]["days"] > 0]
        return {"decisions": len(rows), "held": len(r), "up": sum(x > 0 for x in r),
                "up_rate": round(sum(x > 0 for x in r) / len(r), 3) if r else None,
                "avg_return_pct": round(float(np.mean(r)), 2) if r else None,
                "median_return_pct": round(float(np.median(r)), 2) if r else None}
    return {**part(sig), "range": part([s for s in sig if s["in_range"]]), "rebound_bars": rebound_bars,
            "panic_bars": panic_bars, "panic_decisions": sum(s["setup"] == "panic" for s in sig),
            "buy_hold_pct": _num((close[-1] / close[w0] - 1) * 100, 2),
            "range_buy_hold_pct": _num((close[-1] / close[r0] - 1) * 100, 2)}
