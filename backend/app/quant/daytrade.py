"""Intraday day-trading strategy ("BUY D" / "SHORT D"): long and short setups on the chart's intraday bars, each
filtered by its own walk-forward model, every trade closed by the end of the session (never held overnight).

Replaces the short-term BUY on intraday intervals (1-minute to 1-hour bars, regular hours 9:30-16:00 ET); daily and
weekly charts keep the short-term BUY. Everything at bar t uses only bars up to t's close and the PREVIOUS day's daily
data (no look-ahead).

Session context per bar
  minute    minutes from 9:30 to the bar's start; the bar closes at minute + interval
  VWAP      the session's volume-weighted average of the typical price (high + low + close) / 3, from the open
  OR        opening range: high / low of the first 30 minutes, known once they have closed
  day ATR   the previous day's daily ATR(14): sizes targets / stops and scales price distances
  bar ATR   ATR(14) of the interval's own bars: how far a "touch" may be on this interval

Setups (the first that holds names the bar; the short side mirrors the long side)
  orb         opening-range breakout: the first close above the OR high (below the OR low), before 12:00, on the
              VWAP's side of the move
  pullback    with-trend pullback: VWAP rising (falling) over the last 30 minutes, close above (below) VWAP, one of
              the last 2 bars dipped (rallied) to within 0.25 bar ATR of EMA(20) or VWAP, and the close takes out the
              previous bar's high (low)
  vwap        VWAP reclaim (loss): close back above (below) VWAP after closing below (above) it in the last 3 bars,
              on a green (red) bar
  reversal    oversold bounce (overbought fade): RSI(14) under 30 (over 70) within the last 3 bars and now turning,
              below (above) VWAP, on a green (red) bar
Entries only from 9:45 (the first 15 minutes are noise) to 15:00 (time to work); one per 30 minutes per side.

Trade: enter at the signal bar's close; profit-take TP_ATR x day ATR, stop-loss SL_ATR x day ATR (2 : 1.2 - a 37.5%
hit rate breaks even); whatever is open at the session's last bar is closed at its close ("close"). A bar touching
both counts as the stop (the order inside a bar is unknown - conservative). Returns are before costs; the summary also
shows them after COST_BPS per side.

Model (one per side): gradient-boosted trees on the intraday features below + the previous day's market features,
label = profit-take before stop-loss within the session; walk-forward, retrained every RETRAIN_SESSIONS sessions on the
TRAIN_SESSIONS before it whose outcomes were already known. Signal = setup AND P >= base rate + 10 pts.

Settings are textbook values fixed in advance, not tuned on any stock.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from . import features as qf
from .setups import rsi as rsi_fn
from .targets import atr as atr_fn

SIDES = ("long", "short")
SETUPS = ("orb", "pullback", "vwap", "reversal")
TP_ATR, SL_ATR = 0.5, 0.3          # x the previous day's daily ATR
OPEN_RANGE_MIN = 30
FIRST_ENTRY_MIN = 15               # the bar must close at 9:45 or later ...
LAST_ENTRY_MIN = 330               # ... and by 15:00
ORB_UNTIL_MIN = 150                # opening-range breakouts until 12:00
COOLDOWN_MIN = 30
TOUCH_ATR = 0.25                   # "dipped to EMA20 / VWAP": within this x bar ATR
RSI_LOW, RSI_HIGH = 30.0, 70.0
REL_VOL_SESSIONS = 20
COST_BPS = 2.0                     # per side, for the after-cost figures (commission-free broker: spread + slippage)
TRAIN_SESSIONS = 120               # rolling training window (about six months)
RETRAIN_SESSIONS = 5
MIN_EVAL_SESSIONS = 60             # evaluate over at least this many recent sessions
WARMUP_SESSIONS = 25               # before the first training row: relative volume, EMAs
MAX_TRAIN_ROWS = 12000             # 1-minute bars: every k-th row (neighbouring rows' labels are nearly the same)

TARGET, STOP, CLOSE, PENDING = "target", "stop", "close", "pending"


@dataclass
class Context:
    """Per bar: session bookkeeping and the indicators the setups and features use."""
    tf_min: int
    minute: np.ndarray          # minutes from 9:30 to the bar's start
    session: np.ndarray         # session ordinal
    last: np.ndarray            # index of the session's last bar
    vwap: np.ndarray
    or_high: np.ndarray         # NaN until the opening range has closed
    or_low: np.ndarray
    day_atr: np.ndarray         # previous day's daily ATR
    bar_atr: np.ndarray
    ema20: np.ndarray
    rsi: np.ndarray


def context(df: pd.DataFrame, session: pd.Series, day_atr: np.ndarray, tf_min: int) -> Context:
    """df: regular-hours intraday bars (UTC index), session: each bar's ET session date."""
    et = df.index.tz_convert("America/New_York")
    minute = ((et.hour * 60 + et.minute) - 570).to_numpy()
    sess = pd.factorize(session.to_numpy())[0]
    n = len(df)
    last = np.empty(n, dtype=np.int64)
    ends = np.r_[np.flatnonzero(np.diff(sess)), n - 1]
    starts = np.r_[0, ends[:-1] + 1]
    for a, b in zip(starts, ends):
        last[a:b + 1] = b
    h, l, c, v = (df[k].astype(float) for k in ("high", "low", "close", "volume"))
    g = pd.Series(sess, index=df.index)
    tp = (h + l + c) / 3
    vwap = ((tp * v).groupby(g).cumsum() / v.groupby(g).cumsum().replace(0, np.nan)).to_numpy()
    in_or = pd.Series(minute < OPEN_RANGE_MIN, index=df.index)
    or_h = h.where(in_or).groupby(g).cummax().groupby(g).ffill()
    or_l = l.where(in_or).groupby(g).cummin().groupby(g).ffill()
    known = minute + tf_min >= OPEN_RANGE_MIN          # the opening range has closed by this bar's close
    return Context(
        tf_min=tf_min, minute=minute, session=sess, last=last, vwap=vwap,
        or_high=np.where(known, or_h.to_numpy(), np.nan), or_low=np.where(known, or_l.to_numpy(), np.nan),
        day_atr=np.asarray(day_atr, dtype=float), bar_atr=atr_fn(h, l, c).to_numpy(),
        ema20=c.ewm(span=20, adjust=False).mean().to_numpy(), rsi=rsi_fn(c).to_numpy())


def _prev(x: np.ndarray, k: int, sess: np.ndarray) -> np.ndarray:
    """x shifted k bars back within the same session (NaN across a session start)."""
    out = np.full(len(x), np.nan)
    if k < len(x):
        out[k:] = np.where(sess[k:] == sess[:-k], x[:-k], np.nan)
    return out


def setups(df: pd.DataFrame, cx: Context) -> dict[str, np.ndarray]:
    """Per side: the setup name per bar ("" = none), only inside the entry window."""
    o, h, l, c = (df[k].to_numpy(dtype=float) for k in ("open", "high", "low", "close"))
    s, vw, ba = cx.session, cx.vwap, cx.bar_atr
    close_min = cx.minute + cx.tf_min
    window = (close_min >= FIRST_ENTRY_MIN) & (close_min <= LAST_ENTRY_MIN)
    k30 = max(1, round(30 / cx.tf_min))
    vw_slope = vw - _prev(vw, k30, s)
    pc = _prev(c, 1, s)
    below3 = np.zeros(len(c), bool)
    above3 = np.zeros(len(c), bool)
    rsi_lo3 = np.full(len(c), np.inf)
    rsi_hi3 = np.full(len(c), -np.inf)
    for k in (1, 2, 3):
        ck, vk = _prev(c, k, s), _prev(vw, k, s)
        below3 |= ck < vk
        above3 |= ck > vk
    for k in (0, 1, 2):
        rk = cx.rsi if k == 0 else _prev(cx.rsi, k, s)
        rsi_lo3 = np.fmin(rsi_lo3, rk)
        rsi_hi3 = np.fmax(rsi_hi3, rk)
    r_prev = _prev(cx.rsi, 1, s)
    lo2 = np.fmin(l, _prev(l, 1, s))
    hi2 = np.fmax(h, _prev(h, 1, s))
    near = TOUCH_ATR * ba
    with np.errstate(invalid="ignore"):
        long_ = {
            "orb": (close_min - cx.tf_min < ORB_UNTIL_MIN) & (c > cx.or_high) & ~(pc > cx.or_high) & (c > vw),
            "pullback": (vw_slope > 0) & (c > vw) & ((lo2 <= cx.ema20 + near) | (lo2 <= vw + near))
                        & (c > _prev(h, 1, s)),
            "vwap": (c > vw) & below3 & (c > o),
            "reversal": (rsi_lo3 < RSI_LOW) & (cx.rsi > r_prev) & (c < vw) & (c > o),
        }
        short = {
            "orb": (close_min - cx.tf_min < ORB_UNTIL_MIN) & (c < cx.or_low) & ~(pc < cx.or_low) & (c < vw),
            "pullback": (vw_slope < 0) & (c < vw) & ((hi2 >= cx.ema20 - near) | (hi2 >= vw - near))
                        & (c < _prev(l, 1, s)),
            "vwap": (c < vw) & above3 & (c < o),
            "reversal": (rsi_hi3 > RSI_HIGH) & (cx.rsi < r_prev) & (c > vw) & (c < o),
        }
    out = {}
    for side, flags in (("long", long_), ("short", short)):
        name = np.full(len(c), "", dtype=object)
        for setup in reversed(SETUPS):              # the first listed wins
            name[flags[setup] & window] = setup
        out[side] = name
    return out


GROUPS: dict[str, str] = {}


def _g(group: str, **cols) -> dict:
    for k in cols:
        GROUPS[k] = group
    return cols


def features(df: pd.DataFrame, cx: Context, prev_day: pd.DataFrame, market: pd.DataFrame,
             names: dict[str, np.ndarray]) -> pd.DataFrame:
    """Model inputs per bar. prev_day: the previous session's high / low / close per bar; market: the previous day's
    market features (quant.features.market_features aligned with mode "previous")."""
    o, h, l, c, v = (df[k].to_numpy(dtype=float) for k in ("open", "high", "low", "close", "volume"))
    s, da = cx.session, cx.day_atr
    g = pd.Series(s)
    day_open = pd.Series(o).groupby(g).transform("first").to_numpy()
    day_hi = pd.Series(h).groupby(g).cummax().to_numpy()
    day_lo = pd.Series(l).groupby(g).cummin().to_numpy()
    cs = pd.Series(c)
    macd = cs.ewm(span=12, adjust=False).mean() - cs.ewm(span=26, adjust=False).mean()
    hist = (macd - macd.ewm(span=9, adjust=False).mean()).to_numpy()
    k30 = max(1, round(30 / cx.tf_min))
    # relative volume: the session's volume so far vs the average at the same time of day over the last 20 sessions
    cumv = pd.Series(v).groupby(g).cumsum().to_numpy()
    tab = pd.DataFrame({"s": s, "m": cx.minute, "v": cumv}).pivot_table(index="s", columns="m", values="v")
    avg = tab.rolling(REL_VOL_SESSIONS, min_periods=5).mean().shift(1)
    rel_vol = cumv / avg.stack().reindex(pd.MultiIndex.from_arrays([s, cx.minute])).to_numpy()
    ret = lambda k: (c - pd.Series(c).shift(k).to_numpy()) / da  # noqa: E731
    pdc, pdh, pdl = (prev_day[k].to_numpy(dtype=float) for k in ("close", "high", "low"))
    rng = np.where(day_hi > day_lo, day_hi - day_lo, np.nan)
    cols: dict = {}
    cols |= _g("Session & time",
               minute=cx.minute.astype(float), gap=(day_open - pdc) / da, day_ret=(c - day_open) / da,
               day_range=(day_hi - day_lo) / da, pos_in_day=(c - day_lo) / rng, rel_volume=rel_vol)
    cols |= _g("VWAP & opening range",
               dist_vwap=(c - cx.vwap) / da, vwap_slope=(cx.vwap - _prev(cx.vwap, k30, s)) / da,
               dist_or_high=(c - cx.or_high) / da, dist_or_low=(c - cx.or_low) / da,
               dist_ema20=(c - cx.ema20) / da)
    cols |= _g("Previous day levels",
               dist_prev_close=(c - pdc) / da, dist_prev_high=(c - pdh) / da, dist_prev_low=(c - pdl) / da)
    cols |= _g("Intraday momentum",
               ret_1=ret(1), ret_3=ret(3), ret_6=ret(6), ret_12=ret(12), rsi=cx.rsi,
               rsi_chg_3=cx.rsi - pd.Series(cx.rsi).shift(3).to_numpy(), macd_hist=hist / cx.bar_atr,
               macd_hist_chg=(hist - pd.Series(hist).shift(1).to_numpy()) / cx.bar_atr,
               bar_vol=cx.bar_atr / da, body=(c - o) / np.where(h > l, h - l, np.nan))
    for side in SIDES:
        for st in SETUPS:
            cols |= _g("Setups", **{f"{side}_{st}": (names[side] == st).astype(float)})
    out = pd.DataFrame(cols)
    for k in market.columns:
        GROUPS.setdefault(k, qf.GROUPS.get(k, "Market (previous day)"))
    out = pd.concat([out, market.reset_index(drop=True)], axis=1)
    return out.replace([np.inf, -np.inf], np.nan)


def outcomes(df: pd.DataFrame, cx: Context, side: str, tp_atr: float = TP_ATR, sl_atr: float = SL_ATR):
    """Every bar as an entry on `side`: label (1 profit-take first, 0 stop or closed at the session end, NaN while
    the session is still running), the bar its outcome became known, outcome, exit index and exit price."""
    o, h, l, c = (df[k].to_numpy(dtype=float) for k in ("open", "high", "low", "close"))
    n = len(c)
    up = side == "long"
    label = np.full(n, np.nan)
    resolved = np.full(n, n, dtype=np.int64)
    outcome = np.full(n, PENDING, dtype=object)
    exit_i = np.full(n, -1, dtype=np.int64)
    exit_px = np.full(n, np.nan)
    complete = np.zeros(n, bool)
    complete[:] = True
    # the latest session is still running when it has not reached its last regular bar (15:55 on 5-minute bars)
    complete[cx.session == cx.session[-1]] = cx.minute[-1] + cx.tf_min >= 390
    for t in range(n):
        a = cx.day_atr[t]
        if not np.isfinite(a) or a <= 0:
            continue
        e = c[t]
        tgt = e + (tp_atr * a if up else -tp_atr * a)
        stp = e - (sl_atr * a if up else -sl_atr * a)
        end = cx.last[t]
        if end <= t:                 # the session's last bar: nothing left to trade
            continue
        hi, lo = h[t + 1:end + 1], l[t + 1:end + 1]
        stopped = lo <= stp if up else hi >= stp
        reached = hi >= tgt if up else lo <= tgt
        ks = int(stopped.argmax()) if stopped.any() else 1 << 30
        kr = int(reached.argmax()) if reached.any() else 1 << 30
        if ks <= kr and ks != 1 << 30:
            j = t + 1 + ks
            label[t], outcome[t], exit_i[t] = 0.0, STOP, j
            exit_px[t] = min(o[j], stp) if up else max(o[j], stp)
        elif kr != 1 << 30:
            j = t + 1 + kr
            label[t], outcome[t], exit_i[t] = 1.0, TARGET, j
            exit_px[t] = max(o[j], tgt) if up else min(o[j], tgt)
        elif complete[t]:
            j = end
            label[t], outcome[t], exit_i[t], exit_px[t] = 0.0, CLOSE, j, c[j]
        else:
            continue
        resolved[t] = exit_i[t]
    return label, resolved, outcome, exit_i, exit_px


def trade_return(side: str, entry: float, exit_px: float) -> float:
    """Return of one trade (fraction, before costs): a short gains when the price falls."""
    return exit_px / entry - 1 if side == "long" else entry / exit_px - 1


def decisions(name: np.ndarray, prob: np.ndarray, thr: np.ndarray, start: int, end: int, cooldown: int,
              session: np.ndarray) -> list[int]:
    """Bars in [start, end) in a setup with P >= threshold, at most one per cooldown on this side (the cooldown
    restarts every session)."""
    out, last, last_s = [], -10**9, -1
    for i in range(start, end):
        if not name[i] or not (np.isfinite(prob[i]) and np.isfinite(thr[i])) or prob[i] < thr[i]:
            continue
        if session[i] == last_s and i - last <= cooldown:
            continue
        out.append(i)
        last, last_s = i, session[i]
    return out


def cooldown_bars(tf_min: int) -> int:
    return max(1, round(COOLDOWN_MIN / tf_min))


def thin_labels(label: np.ndarray, rows_per_session: float, train_sessions: int = TRAIN_SESSIONS) -> np.ndarray:
    """Training labels with every k-th row kept so a training window holds at most MAX_TRAIN_ROWS rows."""
    k = max(1, int(np.ceil(rows_per_session * train_sessions / MAX_TRAIN_ROWS)))
    if k == 1:
        return label
    y = label.copy()
    y[np.arange(len(y)) % k != 0] = np.nan
    return y


def summarize(trades: list[dict]) -> dict:
    """Closed trades: count, win rate, average return before / after costs, profit factor, exit reasons."""
    done = [t for t in trades if t["status"] == "closed"]
    if not done:
        return {"trades": 0, "open": len(trades)}
    r = np.array([t["return_pct"] for t in done]) / 100
    net = r - 2 * COST_BPS / 10_000
    gains, losses = r[r > 0].sum(), -r[r < 0].sum()
    return {
        "trades": len(done), "open": len(trades) - len(done),
        "win_rate": round(float((r > 0).mean()), 3),
        "avg_return_pct": round(float(r.mean()) * 100, 3),
        "avg_net_pct": round(float(net.mean()) * 100, 3),
        "total_net_pct": round(float(net.sum()) * 100, 2),
        "profit_factor": round(float(gains / losses), 2) if losses > 0 else None,
        "reasons": {k: sum(t["reason"] == k for t in done) for k in (TARGET, STOP, CLOSE)},
        "cost_bps": COST_BPS,
    }


# ------------------------------------------------------------------------------------------------ full analysis

SIDE_LABEL = {"long": "BUY D", "short": "SHORT D"}
SETUP_TEXT = {
    "orb": "Opening-range breakout: first close beyond the first 30 minutes' high (low), before 12:00, on the VWAP's "
           "side",
    "pullback": "With-trend pullback: VWAP rising (falling), a dip (rally) to EMA(20) / VWAP, then the close takes out "
                "the previous bar's high (low)",
    "vwap": "VWAP reclaim (loss): back above (below) VWAP after closing on the other side in the last 3 bars",
    "reversal": "Oversold bounce (overbought fade): RSI(14) under 30 (over 70) in the last 3 bars and turning, away "
                "from VWAP",
}


def _num(v, nd: int = 4):
    return None if v is None or not np.isfinite(v) else round(float(v), nd)


def analyze(df: pd.DataFrame, session: pd.Series, daily: pd.DataFrame, factors: pd.DataFrame, tf_min: int,
            range_start: pd.Timestamp, range_end: pd.Timestamp | None, times: np.ndarray, stamps: list[str],
            retrain_sessions: int = RETRAIN_SESSIONS) -> dict:
    """The day-trade strategy on regular-hours intraday bars `df` (UTC index; WARMUP_SESSIONS + TRAIN_SESSIONS
    sessions before the evaluation window), the stock's daily bars (naive ET date index) and the Yahoo factors.
    range_start / range_end (UTC; end None = now) = the chart's range. times / stamps = each bar's chart time / label.
    Returns the JSON-ready result plus "_backtest" (candidates for the Backtests page)."""
    from sklearn.metrics import roc_auc_score
    from . import model as qm

    n = len(df)
    bar_dates = pd.DatetimeIndex(session.to_numpy())
    a = qf.align(atr_fn(daily["high"], daily["low"], daily["close"]).rename("a").to_frame(), bar_dates,
                 "previous")["a"].to_numpy()
    prev_day = qf.align(daily[["high", "low", "close"]], bar_dates, "previous")
    market = qf.align(qf.market_features(daily["close"], factors), bar_dates, "previous")
    cx = context(df, session, a, tf_min)
    names = setups(df, cx)
    feats = features(df, cx, prev_day, market, names)
    X = feats.to_numpy(dtype=float)
    cols = list(feats.columns)
    o, c = df["open"].to_numpy(float), df["close"].to_numpy(float)
    sessions = int(cx.session[-1]) + 1
    bps = n / max(sessions, 1)                                   # bars per session
    s_start = np.r_[0, np.flatnonzero(np.diff(cx.session)) + 1]
    ready = int(s_start[min(WARMUP_SESSIONS + TRAIN_SESSIONS, sessions - 1)])   # first bar a model can predict

    utc = df.index.asi8
    r0 = int(np.searchsorted(utc, range_start.tz_convert("UTC").value))
    w1 = n if range_end is None else int(np.searchsorted(utc, range_end.tz_convert("UTC").value))
    w1 = max(w1, 1)
    r0 = min(r0, w1 - 1)
    eval_from = int(s_start[max(0, cx.session[w1 - 1] - MIN_EVAL_SESSIONS + 1)])
    w0 = max(ready, min(r0, eval_from))
    step = max(1, int(round(retrain_sessions * bps)))
    window = int(round(TRAIN_SESSIONS * bps))
    cd = cooldown_bars(tf_min)
    complete_now = cx.minute[-1] + tf_min >= 390                 # the latest session has closed

    sides, candidates, spans = {}, {}, {}
    for side in SIDES:
        label, resolved, outcome, exit_i, exit_px = outcomes(df, cx, side)
        y = thin_labels(label, bps)
        wf = qm.walk_forward(X, y, resolved, start=w0, window=window, step=step, kind="hgb", keep=True)
        name = names[side]

        def trade(i: int) -> dict:
            if exit_i[i] < 0:
                last = n - 1
                return {"status": "open", "price": float(c[last]),
                        "return_pct": trade_return(side, c[i], c[last]) * 100}
            j = int(exit_i[i])
            return {"status": "closed", "exit_index": j, "price": float(exit_px[i]), "reason": outcome[i],
                    "return_pct": trade_return(side, c[i], exit_px[i]) * 100}

        def view(i: int) -> dict:
            t = trade(i)
            tgt = c[i] + (1 if side == "long" else -1) * TP_ATR * a[i]
            stp = c[i] - (1 if side == "long" else -1) * SL_ATR * a[i]
            v = {"time": int(times[i]), "date": stamps[i], "setup": str(name[i]), "in_range": i >= r0,
                 "prob": _num(wf.prob[i], 3), "threshold": _num(wf.threshold[i], 3),
                 "entry": _num(c[i], 2), "target": _num(tgt, 2), "stop": _num(stp, 2), "outcome": outcome[i],
                 "status": t["status"], "return_pct": _num(t["return_pct"], 3)}
            if t["status"] == "closed":
                j = t["exit_index"]
                v |= {"exit": {"time": int(times[j]), "date": stamps[j], "price": _num(t["price"], 2),
                               "reason": t["reason"]}}
            return v

        sig_i = decisions(name, wf.prob, wf.threshold, w0, w1, cd, cx.session)
        setup_i = decisions(name, np.ones(n), np.zeros(n), w0, w1, cd, cx.session)
        signals = [view(i) for i in sig_i]
        sims = [trade(i) for i in sig_i]
        # stats over the evaluation window
        yv, pv = label[w0:w1], wf.prob[w0:w1]
        scored = ~np.isnan(yv) & ~np.isnan(pv)
        auc = None
        if scored.sum() > 50 and len(np.unique(yv[scored])) == 2:
            auc = round(float(roc_auc_score(yv[scored], pv[scored])), 3)
        known = ~np.isnan(yv)
        base_rate = _num(float(np.nanmean(yv)), 3) if known.any() else None
        done = [s for s in signals if s["status"] == "closed"]
        hits = sum(s["outcome"] == TARGET for s in done)
        hit_rate = round(hits / len(done), 3) if done else None
        trades = {"signals": summarize(sims),
                  "setup_only": summarize([trade(i) for i in setup_i]),
                  "range_signals": summarize([t for t, i in zip(sims, sig_i) if i >= r0])}
        reliable, verdict = qm.reliability(auc, hit_rate, base_rate)
        net = trades["signals"].get("avg_net_pct")
        if reliable and (net is None or net <= 0):
            # the AUC is flattered by the time of day (late bars cannot reach the profit-take): judge the trades too
            reliable = False
            verdict = (f"No reliable edge: out-of-sample AUC {auc:.2f}, but "
                       + (f"the trades lost {net:+.3f}% per trade after costs." if net is not None
                          else "no trade has closed yet to show a profit after costs."))
        by_setup = {}
        for st in SETUPS:
            d = [s for s in done if s["setup"] == st]
            by_setup[st] = {"resolved": len(d), "hits": sum(s["outcome"] == TARGET for s in d),
                            "avg_return_pct": _num(float(np.mean([s["return_pct"] for s in d])), 3) if d else None}
        stats = {"reliable": reliable, "verdict": verdict, "base_rate": base_rate, "auc": auc,
                 "signals": len(signals), "resolved": len(done), "hits": hits, "hit_rate": hit_rate,
                 "folds": wf.folds, "setup_bars": int((name[w0:w1] != "").sum()), "by_setup": by_setup}
        # today's model: everything known now
        latest, base_now = qm.fit_latest(X, y, resolved, window, kind="hgb")
        current = None
        if latest is not None and np.isfinite(a[-1]):
            p_now = float(latest.predict_proba(X[-1:])[0, 1])
            thr_now = qm.threshold_for(base_now)
            cm = cx.minute[-1] + tf_min
            open_window = FIRST_ENTRY_MIN <= cm <= LAST_ENTRY_MIN and not complete_now
            current = {"date": stamps[-1], "time": int(times[-1]), "prob": _num(p_now, 3),
                       "threshold": _num(thr_now, 3), "base_rate": _num(base_now, 3), "setup": str(name[-1]),
                       "ml_signal": bool(p_now >= thr_now), "entry_window": bool(open_window),
                       "signal": bool(p_now >= thr_now and name[-1] and open_window),
                       "entry": _num(c[-1], 2),
                       "target": _num(c[-1] + (1 if side == "long" else -1) * TP_ATR * a[-1], 2),
                       "stop": _num(c[-1] - (1 if side == "long" else -1) * SL_ATR * a[-1], 2),
                       "atr": _num(a[-1], 2)}
        imp = qm.group_importance(X, y, resolved, window, min(int(20 * bps), max(0, w1 - w0)), cols, GROUPS)
        sides[side] = {"key": side, "label": SIDE_LABEL[side], "signals": signals, "stats": stats, "trades": trades,
                       "current": current, "importance": imp,
                       "open": next((s for s in reversed(signals) if s["status"] == "open"), None)}
        scored_i = np.flatnonzero(np.isfinite(wf.prob))
        first = int(scored_i[0]) if len(scored_i) else w0
        candidates[side] = [
            {"utc": int(utc[i]), "time": int(times[i]), "date": stamps[i], "session": int(cx.session[i]),
             "setup": str(name[i]), "prob": float(wf.prob[i]), "threshold": float(wf.threshold[i]),
             "outcome": outcome[i], "price": float(c[i]),
             "return_pct": trade(i)["return_pct"], "closed": bool(exit_i[i] >= 0)}
            for i in range(first, n) if name[i] and np.isfinite(wf.prob[i]) and np.isfinite(a[i])]
        def span(cut: int) -> dict | None:
            idx = np.flatnonzero(qm.train_mask(y, resolved, cut, window))
            if not len(idx):
                return None
            return {"start": stamps[idx[0]], "end": stamps[idx[-1]], "rows": int(len(idx)),
                    "sessions": int(len(np.unique(cx.session[idx]))),
                    "predicts_from": stamps[cut] if cut < n else "now"}

        f0 = next((f for f in wf.models if f[0] >= w0), None)
        spans[side] = {"first": span(f0[0]) if f0 is not None else None,
                       "current": span(n) if latest is not None else None, "folds": wf.folds}
    return {
        "spec": {"tp_atr": TP_ATR, "sl_atr": SL_ATR, "first_entry": "09:45", "last_entry": "15:00",
                 "close_by": "16:00", "cooldown_min": COOLDOWN_MIN, "cost_bps": COST_BPS,
                 "train_sessions": TRAIN_SESSIONS, "retrain_sessions": retrain_sessions,
                 "setups": SETUP_TEXT, "labels": SIDE_LABEL},
        "sides": sides,
        "window": {"start": stamps[w0], "end": stamps[w1 - 1], "bars": w1 - w0,
                   "sessions": int(cx.session[w1 - 1] - cx.session[w0] + 1)},
        "range_window": {"start": stamps[r0], "end": stamps[w1 - 1], "bars": w1 - r0},
        "training": spans,
        "features": len(cols),
        "_backtest": {"candidates": candidates, "cooldown": cd, "first_utc": int(utc[min(w0, n - 1)])},
    }
