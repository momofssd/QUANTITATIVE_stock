"""Offline, long-only entry research. Run from the project root with --help.

Only Alpaca historical market data is requested. No broker or order client.
The clock is the XNYS schedule. Bar timestamps denote session dates or bar starts.
"""

from __future__ import annotations

import argparse
import asyncio
import html
import json
import math
import re
from functools import lru_cache
from itertools import combinations
from pathlib import Path

import exchange_calendars as xc
import joblib
import numpy as np
import pandas as pd
import plotly.graph_objects as go
from alpaca.data.enums import Adjustment, DataFeed
from scipy.optimize import linear_sum_assignment
from sklearn.cluster import KMeans
from sklearn.decomposition import PCA
from sklearn.metrics import adjusted_rand_score
from sklearn.mixture import GaussianMixture
from sklearn.preprocessing import RobustScaler
from threadpoolctl import threadpool_limits

from backend.app.alpaca_api import http, market_data
from backend.app.core.config import PROJECT_ROOT, get_settings
from backend.app.services.frames import bars_frame

UNIVERSE = "SPY QQQ DIA IWM VTI XLK SMH SOXX VGT XLF XLI XLV XLP XLY XLU".split()
WARMUP = 300
OHLCV = ["open", "high", "low", "close", "volume"]
NO_MODEL = "NO QUALIFIED MODEL"


def arguments(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("--tickers", nargs="+", default=UNIVERSE)
    p.add_argument(
        "--held-out",
        "--held-out-tickers",
        nargs="+",
        help="Final reserved symbols, default XLP XLY XLU or last fifth",
    )
    p.add_argument("--timeframe", choices=["1Day", "1Min", "5Min", "15Min", "30Min"], default="1Day")
    p.add_argument("--candles", type=int, default=5000)
    p.add_argument("--clusters", "--cluster-counts", nargs="+", default=["6", "8", "10", "12", "14"])
    p.add_argument("--model", choices=["both", "kmeans", "gmm"], default="both")
    p.add_argument("--pca", type=float, default=None, help="Fraction of scaled variance retained, e.g. 0.95")
    p.add_argument("--tp-atr", type=float, default=2)
    p.add_argument("--sl-atr", type=float, default=1)
    p.add_argument("--hold", "--max-holding-period", type=int, default=10)
    p.add_argument("--cost-bps", type=float, default=1, help="Transaction fee per side")
    p.add_argument("--slippage-bps", type=float, default=2, help="Adverse fill per side")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--starts", type=int, default=3)
    p.add_argument("--folds", type=int, default=5)
    p.add_argument("--min-train", type=int, default=200)
    p.add_argument("--min-dev", type=int, default=100)
    p.add_argument("--min-oos", type=int, default=50)
    p.add_argument("--min-pf", type=float, default=1.3)
    p.add_argument("--min-consistency", type=float, default=0.7)
    p.add_argument("--min-ari", type=float, default=0.4)
    p.add_argument("--alpha", type=float, default=0.05)
    p.add_argument("--bootstrap", type=int, default=60000)
    p.add_argument("--capital", type=float, default=100000)
    p.add_argument("--max-entries", type=int, default=10)
    p.add_argument(
        "--exposure", type=float, default=1.0, help="Fraction of initial capital available to each strategy"
    )
    p.add_argument("--end", help="Inclusive completed session through YYYY-MM-DD, default yesterday ET")
    p.add_argument("--refresh", action="store_true")
    p.add_argument("--output", type=Path, default=PROJECT_ROOT / "unsupervised_results")
    a = p.parse_args(argv)

    def symbols(x):
        return list(dict.fromkeys(" ".join(x).replace(",", " ").upper().split()))

    a.tickers = symbols(a.tickers)
    a.held_out = symbols(a.held_out) if a.held_out else a.tickers[-max(1, len(a.tickers) // 5) :]
    a.clusters = sorted(set(map(int, symbols(a.clusters))))
    if (
        not a.held_out
        or not set(a.held_out) <= set(a.tickers)
        or any(not re.fullmatch("[A-Z][A-Z.-]{0,11}", s) for s in a.tickers)
    ):
        p.error("Check ticker names and include the reserved group in --tickers.")
    if "SPY" in a.held_out:
        p.error("SPY is required as an external market feature and cannot be reserved.")
    if len(set(a.tickers) - set(a.held_out)) < 4:
        p.error(
            "Need at least four development symbols plus the final reserved group for rotation and alignment."
        )
    if (
        not a.clusters
        or min(a.clusters) < 2
        or a.folds < 5
        or a.starts < 2
        or min(a.min_train, a.min_dev, a.min_oos, a.hold, a.capital, a.candles, a.min_pf) <= 0
    ):
        p.error("Require positive limits, k >= 2, >= 5 folds and >= 2 starts.")
    if not (
        0 < a.alpha < 1
        and 0 < a.min_consistency <= 1
        and 0 < a.exposure <= 1
        and 1 <= a.max_entries <= 10
        and 0 <= a.min_ari <= 1
        and a.bootstrap >= 1000
        and a.seed >= 0
    ):
        p.error("Invalid statistical or capital controls.")
    if (
        min(a.tp_atr, a.sl_atr) <= 0
        or min(a.cost_bps, a.slippage_bps) < 0
        or max(a.cost_bps, a.slippage_bps) >= 10000
        or (a.pca is not None and not 0 < a.pca < 1)
    ):
        p.error("Invalid barrier, friction or PCA setting.")
    yesterday = pd.Timestamp.now(tz="America/New_York").tz_localize(None).normalize() - pd.Timedelta(days=1)
    a.end = min(pd.Timestamp(a.end), yesterday).date().isoformat() if a.end else str(yesterday.date())
    a.gap = max(10, a.hold)
    return a


def session_grid(a):
    minutes = 390 if a.timeframe == "1Day" else int(a.timeframe[:-3])
    total = a.candles + WARMUP
    start = pd.Timestamp(a.end) - pd.Timedelta(days=math.ceil(total * minutes / 390 * 1.65) + 40)
    schedule = xc.get_calendar("XNYS", start=start, end=a.end).schedule
    if minutes == 390:
        grid = schedule.index.tz_localize("America/New_York").tz_convert("UTC")
    else:
        grid = pd.DatetimeIndex(
            np.concatenate(
                [
                    pd.date_range(o, c, freq=f"{minutes}min", inclusive="left").asi8
                    for o, c in zip(schedule.open, schedule.close)
                ]
            ),
            tz="UTC",
        )
    return grid.as_unit("ns")[-total:]


async def download(a, grid):
    cache = PROJECT_ROOT / ".unsupervised_cache"
    cache.mkdir(exist_ok=True)
    feed = DataFeed.IEX if get_settings().feed == "iex" else DataFeed.SIP
    end = (
        pd.Timestamp(a.end, tz="America/New_York") + pd.DateOffset(days=1) - pd.Timedelta(seconds=1)
    ).isoformat()
    data, coverage = {}, {}
    try:
        for s in dict.fromkeys(["SPY", *a.tickers]):
            path = cache / f"{s}_{feed.value}_all_{a.timeframe}_{a.candles}_{a.end}.csv.gz"
            try:
                if path.exists() and not a.refresh:
                    b = pd.read_csv(path, index_col=0)
                    b.index = pd.to_datetime(b.index, utc=True)
                else:
                    for attempt in range(3):
                        try:
                            raw = await market_data.fetch_bars(
                                s,
                                a.timeframe,
                                grid[0].isoformat(),
                                end,
                                feed=feed.value,
                                adjustment=Adjustment.ALL.value,
                                sip_fallback=False,
                                max_bars=10 * len(grid),
                            )
                            break
                        except http.AlpacaError as exc:
                            if exc.status < 500 or attempt == 2:
                                raise
                            await asyncio.sleep(2**attempt)
                    if not raw:
                        raise ValueError("No bars returned")
                    b = bars_frame(raw)[OHLCV]
                    b.to_csv(path, compression="gzip")
                b = b[~b.index.duplicated()].sort_index().reindex(grid)
                ok = (
                    (b.low > 0)
                    & (b.volume > 0)
                    & (b.high >= b[["open", "close"]].max(axis=1))
                    & (b.low <= b[["open", "close"]].min(axis=1))
                    & np.isfinite(b).all(axis=1)
                )
                b.loc[~ok, :] = np.nan
                good = b.dropna()
                if len(good) <= 210:
                    raise ValueError(f"Only {len(good)} usable bars")
                data[s] = b
                coverage[s] = dict(
                    bars=len(good),
                    first=str(good.index[0]),
                    last=str(good.index[-1]),
                    missing_or_invalid=int(b.loc[good.index[0] :].close.isna().sum()),
                    shortfall=len(grid) - len(good),
                    feed=feed.value,
                )
                print(s, coverage[s], flush=True)
            except (http.AlpacaError, ValueError, OSError) as exc:
                coverage[s] = {
                    "error": f"HTTP {exc.status}" if isinstance(exc, http.AlpacaError) else str(exc)
                }
                print(s, coverage[s], flush=True)
    finally:
        await http.close()
    return data, coverage


def atr14(b):
    prev = b.close.shift()
    tr = pd.concat([b.high - b.low, (b.high - prev).abs(), (b.low - prev).abs()], axis=1).max(axis=1)
    return tr.ewm(alpha=1 / 14, adjust=False, min_periods=14).mean()


def features(b, spy):
    """All trailing calculations include at most the current close."""
    c, h, low, v = b.close, b.high, b.low, b.volume
    atr = atr14(b)
    ma = {n: c.rolling(n).mean() for n in (5, 10, 20, 60, 200)}
    d = {}
    for n in (20, 60, 200):
        d[f"distance{n}"] = (c - ma[n]) / atr
        d[f"slope{n}"] = ma[n].diff(5) / (5 * atr)
    for group in ((5, 10, 20), (20, 60, 200)):
        m = pd.concat([ma[n] for n in group], axis=1)
        d[f"compression{group[0]}"] = (m.max(axis=1) - m.min(axis=1)) / atr
    diff = c.diff()
    up = diff.clip(lower=0).ewm(alpha=1 / 14, adjust=False, min_periods=14).mean()
    down = (-diff.clip(upper=0)).ewm(alpha=1 / 14, adjust=False, min_periods=14).mean()
    rsi = 100 * up / (up + down)
    d.update(rsi=rsi, rsi_slope=rsi.diff(), rsi_accel=rsi.diff().diff())
    for fast, slow, sig in [(5, 13, 4), (8, 21, 5), (12, 26, 9)]:
        line = c.ewm(span=fast, adjust=False).mean() - c.ewm(span=slow, adjust=False).mean()
        gap = line - line.ewm(span=sig, adjust=False).mean()
        # Histogram and line-to-signal gap are algebraically identical.
        d[f"macd{fast}"] = line / atr
        d[f"hist{fast}"] = gap / atr
        d[f"hist_slope{fast}"] = gap.diff() / atr
        d[f"hist_accel{fast}"] = gap.diff().diff() / atr
    width = 4 * c.rolling(20).std(ddof=0)
    bw = width / ma[20]
    d.update(
        percent_b=0.5 + (c - ma[20]) / width,
        bandwidth=bw,
        band_rank=bw.rolling(126).rank(pct=True),
        atr_pct=atr / c,
        atr_rank=(atr / c).rolling(126).rank(pct=True),
    )
    span = (h - low).replace(0, np.nan)
    support = low.shift().rolling(20).min()
    resistance = h.shift().rolling(20).max()
    # Pullback and distance below previous 20-bar resistance coincide.
    d.update(
        body=(c - b.open) / span,
        upper_wick=(h - np.maximum(c, b.open)) / span,
        lower_wick=(np.minimum(c, b.open) - low) / span,
        pullback_resistance=(resistance - c) / atr,
        support=(c - support) / atr,
        divergence=(-c.diff(10) / atr).clip(lower=0) * rsi.diff(10).clip(lower=0) / 100,
        failed_breakdown=((low < support) & (c > support)).astype(float),
        higher_low=(low.rolling(5).min() > low.shift(5).rolling(5).min()).astype(float),
    )
    avg = v.shift().rolling(20).mean()
    d.update(
        relative_volume=v / avg,
        volume_z=(v - avg) / v.shift().rolling(20).std(),
        volume_trend=v.rolling(5).mean().diff(5) / avg,
    )
    market = spy.close
    d.update(
        relative_strength=c.pct_change(20, fill_method=None) - market.pct_change(20, fill_method=None),
        market_trend=market / market.rolling(200).mean() - 1,
        market_vol=(atr14(spy) / market).rolling(126).rank(pct=True),
    )
    return pd.DataFrame(d, index=b.index).replace([np.inf, -np.inf], np.nan)


def label_trades(b, signals, a):
    """Hypothetical outcomes for a partition. No label columns enter features()."""
    o, h, low, c = b[OHLCV[:4]].to_numpy().T
    i = signals.index.to_numpy(dtype=int)
    risk = atr14(b).to_numpy()[i]
    fee, slip = a.cost_bps / 1e4, a.slippage_bps / 1e4
    entry = o[i + 1] * (1 + slip)
    upper, lower = entry + a.tp_atr * risk, entry - a.sl_atr * risk
    price = c[i + a.hold].copy()
    reason = np.full(len(i), "time", dtype="U12")
    bars = np.full(len(i), a.hold)
    active = np.ones(len(i), dtype=bool)
    mfe, mae, peak = np.zeros((3, len(i)))
    for step in range(1, a.hold + 1):
        op, hi, lo = o[i + step], h[i + step], low[i + step]
        peak = np.maximum(peak, (hi - entry) / risk)
        gap_stop = (step > 1) & (op <= lower)
        gap_target = (step > 1) & (op >= upper)
        stop = (lo <= lower) & ~gap_target
        target = (hi >= upper) & ~stop
        done = active & (stop | target)
        fill = np.select([gap_stop, gap_target, stop], [op, op, lower], default=upper)
        price[done] = fill[done]
        bars[done] = step
        reason[done] = np.select(
            [gap_stop, gap_target, stop], ["gap_stop", "gap_target", "stop"], default="target"
        )[done]
        # Conservative excursions on ambiguous exit bars, ignoring post-exit extremes.
        mfe = np.maximum(
            mfe,
            np.where(
                active, (np.where(done, np.where(stop, np.minimum(op, entry), fill), hi) - entry) / risk, 0
            ),
        )
        mae = np.minimum(
            mae,
            np.where(
                active, (np.where(done, np.where(stop, fill, np.minimum(op, entry)), lo) - entry) / risk, 0
            ),
        )
        active &= ~done
    exit_fill = price * (1 - slip)
    pnl = exit_fill * (1 - fee) - entry * (1 + fee)
    out = signals.copy()
    out["signal"] = i
    out["entry_bar"] = i + 1
    out["exit_bar"] = i + bars
    out["entry"] = entry
    out["exit"] = exit_fill
    out["atr"] = risk
    out["reason"] = reason
    out["net"] = pnl / (entry * (1 + fee))
    out["atr_return"] = pnl / risk
    out["mfe_atr"] = mfe
    out["mae_atr"] = mae
    out["holding"] = bars
    for n in (1, 3, 5, 10):
        out[f"forward_{n}"] = c[i + n] / o[i + 1] - 1
    for mult in (1.5, 2, 3):
        out[f"reach_{mult}"] = peak >= mult
    return out.reset_index(drop=True)


def prepare(data, grid, a):
    """Use a single market clock even if a ticker has missing observations."""
    spy = data["SPY"]
    start = max(grid.get_loc(spy.first_valid_index()) + 205, len(grid) - a.candles)
    times = grid[start:]
    frames = {}
    for s in a.tickers:
        b = data[s]
        f = features(b, spy)
        # Require contiguous recent history. Never interpolate a missing price.
        f.loc[b.close.rolling(205).count().lt(205) | spy.close.rolling(205).count().lt(205), :] = np.nan
        f = f.iloc[start:].copy()
        f.index = pd.RangeIndex(len(times))
        frames[s] = f.dropna()
    return times, frames


def partition(data, frames, symbols, left, right, a):
    parts = []
    for s in symbols:
        f = frames[s]
        b = data[s]
        offset = len(b) - a.periods
        bars = b.reset_index(drop=True)
        bars.index -= offset
        # Forward completeness is a data-quality mask, never an outcome filter.
        complete = bars.close.rolling(a.gap).count().shift(-a.gap).eq(a.gap)
        x = f.loc[(f.index >= left) & (f.index < right - a.gap)]
        x = x.loc[complete.loc[x.index].to_numpy()].copy()
        x["ticker"] = s
        x["regime"] = np.where(x.market_trend > 0, "Up", "Down") + np.where(
            x.market_vol >= 0.5, " / high vol", " / low vol"
        )
        x.index += offset
        t = label_trades(b, x, a)
        t[["signal", "entry_bar", "exit_bar"]] -= offset
        parts.append(t)
    return pd.concat(parts, ignore_index=True).sort_values(["signal", "ticker"], ignore_index=True)


def schedule(times, a):
    # Boundaries in elapsed calendar time, synchronized on the next market bar.
    def cut(fraction):
        return int(times.searchsorted(times[0] + (times[-1] - times[0]) * fraction))

    dev_end = cut(0.8)
    folds = []
    for j in range(a.folds):
        first = 0.30 + 0.70 * j / a.folds
        v = cut(0.8 * first)
        test = cut(0.8 * (first + 0.70 / a.folds * 4 / 7))
        end = cut(0.8 * (0.30 + 0.70 * (j + 1) / a.folds)) if j + 1 < a.folds else dev_end
        folds.append((v, test, end))
    if min([len(times) - dev_end, *(min(v, t - v, e - t) for v, t, e in folds)]) <= a.gap + 2:
        raise ValueError("History too short for purged development and final windows.")
    return folds, dev_end


def fit_transformer(train, columns, a):
    # Prefer one representative per family before filling remaining slots.
    priority = "rsi hist12 atr_pct market_trend market_vol relative_strength body upper_wick relative_volume support slope200 compression5 compression20 divergence higher_low failed_breakdown band_rank distance20 slope60 rsi_accel hist_slope5 volume_trend pullback_resistance bandwidth macd12 atr_rank distance200".split()
    corr = train[columns].corr().abs()
    schema = []
    for col in dict.fromkeys(priority + list(columns)):
        if (
            col in columns
            and np.isfinite(corr.at[col, col])
            and all(corr.at[col, other] < 0.90 for other in schema)
        ):
            schema.append(col)
        if len(schema) == 30:
            break
    scaler = RobustScaler().fit(train[schema])
    z = scaler.transform(train[schema]).clip(-6, 6)
    pca = PCA(n_components=a.pca, svd_solver="full").fit(z) if a.pca else None
    return dict(schema=schema, scaler=scaler, pca=pca, clip=6)


def transform(bundle, frame):
    z = bundle["scaler"].transform(frame[bundle["schema"]]).clip(-bundle["clip"], bundle["clip"])
    return bundle["pca"].transform(z) if bundle["pca"] is not None else z


def fit_model(z, kind, k, a):
    runs = []
    for r in range(a.starts):
        seed = a.seed + r
        if kind == "kmeans":
            model = KMeans(n_clusters=k, n_init=1, random_state=seed).fit(z)
            score = -model.inertia_
        else:
            model = GaussianMixture(
                n_components=k,
                covariance_type="diag",
                reg_covar=0.01,
                n_init=1,
                max_iter=150,
                random_state=seed,
            ).fit(z)
            score = model.lower_bound_ if model.converged_ else -np.inf
        runs.append((score, model, model.predict(z)))
    ari = np.mean([adjusted_rand_score(x[2], y[2]) for x, y in combinations(runs, 2)])
    best = max(runs, key=lambda r: r[0])
    return best[1], float(ari) if np.isfinite(best[0]) else -1.0


def alignment(reference, current, k):
    # One-to-one matching on fixed, early, in-training core observations.
    overlap = np.zeros((k, k), dtype=int)
    np.add.at(overlap, (reference, current), 1)
    rows, cols = linear_sum_assignment(-overlap)
    mapping = np.empty(k, dtype=int)
    mapping[cols] = rows
    union = overlap.sum(axis=1) + overlap.sum(axis=0)[cols] - overlap[rows, cols]
    return mapping, overlap[rows, cols] / np.maximum(1, union)


def independent(rows):
    """One open position per ticker. Closing on signal day frees next open."""
    keep = []
    busy = {}
    for j, (s, start, end) in enumerate(zip(rows.ticker, rows.entry_bar, rows.exit_bar)):
        if start > busy.get(s, -1):
            busy[s] = end
            keep.append(j)
    return rows.iloc[keep]


def drawdown(values):
    x = np.asarray(values)
    return x / np.maximum.accumulate(x) - 1


def stats(rows, trades=None):
    t = independent(rows) if trades is None else trades
    result = dict(samples=len(rows), trades=len(t), events=t.entry_bar.nunique())
    if t.empty:
        return result
    # Simultaneous ETF entries constitute one equal-weight event.
    event = t.groupby("entry_bar", sort=True).net.mean().to_numpy()
    losses = -event[event < 0].sum()
    result.update(
        expectancy=event.mean(),
        profit_factor=event[event > 0].sum() / losses if losses else (np.inf if event.max() > 0 else 0),
        win_rate=(t.net > 0).mean(),
        target_first=t.reason.isin(["target", "gap_target"]).mean(),
        mean_net=t.net.mean(),
        median_net=t.net.median(),
        max_drawdown=drawdown(np.r_[1.0, np.cumprod(1 + event)]).min(),
        positive_tickers=int((t.groupby("ticker").net.mean() > 0).sum()),
    )
    for field in (
        "atr_return",
        "mfe_atr",
        "mae_atr",
        "holding",
        "forward_1",
        "forward_3",
        "forward_5",
        "forward_10",
        "reach_1.5",
        "reach_2",
        "reach_3",
    ):
        result[field] = t[field].mean()
    return result


@lru_cache(maxsize=8)
def resample_weights(n, draws, seed):
    return np.random.default_rng(seed).multinomial(n, np.full(n, 1 / n), size=draws).astype(float)


def bootstrap(t, windows, a, family=1):
    """Resample contiguous exchange-time blocks, including blocks without signals."""
    if t.empty:
        return dict(lower=np.nan, upper=np.nan, adjusted_lower=np.nan)
    event = t.groupby("entry_bar").net.mean()
    totals = []
    length = 2 * a.gap
    for lo, hi in windows:
        idx = np.arange(lo, hi)
        x = event.reindex(idx).to_numpy()
        for j in range(0, len(x), length):
            block = x[j : j + length]
            totals.append((np.nansum(block), np.isfinite(block).sum()))
    totals = np.array(totals)
    draws = a.bootstrap if family > 1 else min(a.bootstrap, 2000)
    sums = resample_weights(len(totals), draws, a.seed) @ totals
    usable = sums[:, 1] > 0
    # Expectancy is undefined for an empty draw. Never report a fictitious loss.
    estimates = sums[usable, 0] / sums[usable, 1]
    if len(estimates) == 0:
        return dict(lower=np.nan, upper=np.nan, adjusted_lower=np.nan)
    low, high, adjusted = np.quantile(estimates, [a.alpha / 2, 1 - a.alpha / 2, a.alpha / family])
    enough = (
        len(totals) >= 5
        and (totals[:, 1] > 0).sum() >= 5
        and draws * a.alpha / family >= 5
        and (~usable).mean() < a.alpha / family
    )
    return dict(lower=low, upper=high, adjusted_lower=adjusted if enough else np.nan)


def diversified(t):
    """Require broad contribution and profitability without any one driver."""
    if len(t) < 3:
        return False
    weights = t.net / t.groupby("entry_bar").net.transform("size")

    def broad(group):
        gains = weights.clip(lower=0).groupby(group).sum()
        return gains.max() <= 0.5 * gains.sum() and weights.sum() > weights.groupby(group).sum().max()

    return bool(
        broad(t.ticker)
        and broad(t.fold)
        and weights.max() < 0.2 * weights.clip(lower=0).sum()
        and weights.sum() > weights.max()
    )


def screen(train, valid, a):
    return (
        train["samples"] >= a.min_train
        and train.get("expectancy", 0) > 0
        and train.get("profit_factor", 0) >= a.min_pf
        and valid.get("expectancy", 0) > 0
        and valid.get("profit_factor", 0) >= a.min_pf
    )


def signals(frame, name):
    if name == "RSI":
        return frame[frame.rsi < 30]
    # Histogram slope is the change in the unscaled gap divided by current ATR.
    return frame[(frame.hist12 > 0) & (frame.hist12 <= frame.hist_slope12)]


def single_ticker_reference(train, valid, columns, a):
    """Predeclared diagnostic comparator. Never a candidate for shared selection."""
    models = {}
    k = min(a.clusters, key=lambda n: abs(n - 8))
    for s, local in train.groupby("ticker"):
        val = valid[valid.ticker == s]
        if len(local) < k or val.empty:
            continue
        prep = fit_transformer(local, columns, a)
        kind = "gmm" if a.model == "gmm" else "kmeans"
        model, ari = fit_model(transform(prep, local), kind, k, a)
        ids = model.predict(transform(prep, local))
        check = model.predict(transform(prep, val))
        accepted = [
            i
            for i in range(k)
            if ari >= a.min_ari and screen(stats(local[ids == i]), stats(val[check == i]), a)
        ]
        models[s] = dict(**prep, model=model, accepted=accepted)
    return models


def predict_single(models, frame):
    selected = []
    for s, b in frame.groupby("ticker"):
        if s in models:
            model = models[s]
            ids = model["model"].predict(transform(model, b))
            selected.extend(b.index[np.isin(ids, model["accepted"])])
    return frame.loc[sorted(selected)]


def config_grid(a):
    kinds = ["kmeans", "gmm"] if a.model == "both" else [a.model]
    return [(kind, k) for kind in kinds for k in a.clusters]


def combine(parts):
    return pd.concat(parts, ignore_index=True).sort_values(["signal", "ticker"], ignore_index=True)


def development(data, frames, times, a):
    folds, dev_end = schedule(times, a)
    dev = [s for s in a.tickers if s not in a.held_out]
    # The core provides permanent in-sample reference rows for permutation matching.
    core = dev[: max(2, len(dev) // 3)]
    if "SPY" in dev and "SPY" not in core:
        core[0] = "SPY"
    rotating = [s for s in dev if s not in core]
    groups = [list(x) for x in np.array_split(rotating, min(a.folds, len(rotating)))]
    columns = list(frames[dev[0]].columns)
    grid = config_grid(a)
    family = 3 * sum(k for _, k in grid)
    refs = {}
    anchors = partition(data, frames, core, 0, folds[0][0], a)
    if len(anchors) < max(a.clusters):
        raise ValueError("Insufficient core training observations.")
    prep = fit_transformer(anchors, columns, a)
    z = transform(prep, anchors)
    for key in grid:
        refs[key] = fit_model(z, *key, a)[0].predict(z)
    perf, profiles, walk, cross = [], [], [], []
    pool = {
        (kind, k, i): {p: [] for p in ("validation", "test", "unseen")} for kind, k in grid for i in range(k)
    }
    windows = {"validation": [], "test": [], "unseen": []}
    for fold, (v, t, e) in enumerate(folds, 1):
        held = groups[(fold - 1) % len(groups)]
        seen = [s for s in dev if s not in held]
        train = partition(data, frames, seen, 0, v, a)
        valid = partition(data, frames, seen, v, t, a)
        if len(train) < max(a.clusters) or valid.empty:
            raise ValueError("Empty training or validation window.")
        prep = fit_transformer(train, columns, a)
        z, check, base = [transform(prep, x) for x in (train, valid, anchors)]
        windows["validation"].append((v, t))
        for part in ("test", "unseen"):
            windows[part].append((t, e))
        meta = dict(
            fold=fold,
            train_end=str(times[v - 1]),
            validation_start=str(times[v]),
            test_start=str(times[t]),
            test_end=str(times[e - 1]),
            held_out=" ".join(held),
        )
        print(f"Fold {fold}/{a.folds} | {len(train)} training rows | withheld {meta['held_out']}", flush=True)
        frozen = {}
        ranks = {}
        fold_evidence = {}
        for kind, k in grid:
            model, ari = fit_model(z, kind, k, a)
            mapping, matching = alignment(refs[kind, k], model.predict(base), k)
            ids = mapping[model.predict(z)]
            vid = mapping[model.predict(check)]
            accepted = []
            for i in range(k):
                key = (kind, k, i)
                tag = dict(fold=fold, model=kind, k=k, cluster=i, ari=ari, alignment=matching[i])
                local = train[ids == i]
                vr = valid[vid == i]
                vt = independent(vr).assign(fold=fold)
                tr = stats(local)
                val = stats(vr, vt)
                ok = screen(tr, val, a) and ari >= a.min_ari and matching[i] >= 0.15
                if ok:
                    accepted.append(i)
                profiles.append({**tag, "samples": len(local), **local[prep["schema"]].mean().to_dict()})
                perf.append({**tag, "partition": "train", "screened": ok, **tr})
                perf.append(
                    {**tag, "partition": "validation", "screened": ok, **val, **bootstrap(vt, [(v, t)], a)}
                )
                pool[key]["validation"].append(vt)
            frozen[kind, k] = (model, mapping, accepted, ari)
            candidate = independent(valid[np.isin(vid, accepted)])
            interval = bootstrap(candidate, [(v, t)], a)
            eligible = np.isfinite(interval["adjusted_lower"])
            fold_evidence[kind, k] = dict(
                validation_events=candidate.entry_bar.nunique(),
                validation_lower=interval["lower"],
                sufficient_blocks=eligible,
            )
            if eligible:
                ranks[kind, k] = (interval["lower"], ari, len(candidate))
        winner = max(ranks, key=ranks.get) if ranks else None
        local_models = single_ticker_reference(train, valid, columns, a)
        # Only now read forward labels for the two subsequent test slices.
        seen_test = partition(data, frames, seen, t, e, a)
        unseen_test = partition(data, frames, held, t, e, a)
        for part, test, dest in (("test", seen_test, walk), ("unseen", unseen_test, cross)):
            if test.empty:
                raise ValueError("Empty fold test partition.")
            tx = transform(prep, test)
            for (kind, k), (model, mapping, accepted, ari) in frozen.items():
                tid = mapping[model.predict(tx)]
                for i in range(k):
                    rows = test[tid == i]
                    trades = independent(rows).assign(fold=fold)
                    perf.append(
                        dict(
                            fold=fold,
                            model=kind,
                            k=k,
                            cluster=i,
                            partition=part,
                            ari=ari,
                            screened=i in accepted,
                            **stats(rows, trades),
                        )
                    )
                    pool[kind, k, i][part].append(trades if i in accepted else trades.iloc[:0])
                selected = test[np.isin(tid, accepted)]
                dest.append(
                    dict(
                        **meta,
                        model=kind,
                        k=k,
                        ari=ari,
                        clusters=" ".join(map(str, accepted)),
                        validation_pick=winner == (kind, k),
                        **fold_evidence[kind, k],
                        **stats(selected),
                    )
                )
            for name in ("RSI", "MACD"):
                dest.append(dict(**meta, model=name, **stats(signals(test, name))))
            if part == "test":
                dest.append(
                    dict(**meta, model="Ticker-specific", **stats(predict_single(local_models, test)))
                )
    print("Estimating time-block intervals and configuration sensitivity", flush=True)
    perf_df = pd.DataFrame(perf)
    candidates = []
    for (kind, k, i), parts in pool.items():
        by_fold = perf_df[(perf_df.model == kind) & (perf_df.k == k) & (perf_df.cluster == i)]
        val = by_fold[by_fold.partition == "validation"]
        test = by_fold[by_fold.partition == "test"]
        row = dict(
            model=kind,
            k=k,
            cluster=i,
            ari=val.ari.mean(),
            alignment=val.alignment.mean(),
            consistency=(test.screened & (test.expectancy > 0)).mean(),
            screened_folds=int(val.screened.sum()),
            min_training=int(by_fold.loc[by_fold.partition == "train", "samples"].min()),
        )
        checks = {}
        for part, entries in parts.items():
            all_trades = combine(entries)
            metrics = stats(all_trades, all_trades)
            ci = bootstrap(all_trades, windows[part], a, family)
            for field in (
                "events",
                "trades",
                "profit_factor",
                "expectancy",
                "positive_tickers",
                "max_drawdown",
            ):
                row[f"{part}_{field}"] = metrics.get(field, np.nan)
            row.update({f"{part}_{field}": value for field, value in ci.items()})
            checks[part + "_evidence"] = ci["adjusted_lower"] > 0
            checks[part + "_count"] = metrics["events"] >= (a.min_dev if part == "validation" else a.min_oos)
            checks[part + "_pf"] = metrics.get("profit_factor", 0) >= a.min_pf
            checks[part + "_breadth"] = metrics.get("positive_tickers", 0) >= 2 and diversified(all_trades)
        checks.update(
            training=row["min_training"] >= a.min_train,
            consistency=row["consistency"] >= a.min_consistency,
            initialization=row["ari"] >= a.min_ari,
        )
        row["failed"] = [name for name, ok in checks.items() if not ok]
        candidates.append(row)
    # Compare neighboring partitions by overlap, never by arbitrary cluster number.
    lookup = {(r["model"], r["k"], r["cluster"]): r for r in candidates}
    for r in candidates:
        kind, k, i = r["model"], r["k"], r["cluster"]
        pos = a.clusters.index(k)
        near = [n for j, n in enumerate(a.clusters) if abs(j - pos) == 1]
        stable = []
        for n in near:
            ix = refs[kind, k] == i
            other = refs[kind, n]
            intersection = np.bincount(other[ix], minlength=n)
            jaccard = intersection / np.maximum(ix.sum() + np.bincount(other, minlength=n) - intersection, 1)
            neighbor = lookup[kind, n, int(jaccard.argmax())]
            stable.append(
                jaccard.max() >= 0.15
                and neighbor["validation_expectancy"] > 0
                and neighbor["test_expectancy"] > 0
            )
        r["nearby_positive"] = float(np.mean(stable)) if stable else np.nan
        if not stable or r["nearby_positive"] < 0.5:
            r["failed"].append("nearby_k")
        r["qualified"] = not r["failed"]
        r["failed"] = " ".join(r["failed"])
    ranking = sorted(
        [r for r in candidates if r["qualified"]],
        key=lambda r: (
            min(r["validation_adjusted_lower"], r["test_adjusted_lower"]),
            r["consistency"],
            r["unseen_adjusted_lower"],
            r["nearby_positive"],
            r["ari"],
            r["test_max_drawdown"],
            r["test_events"],
        ),
        reverse=True,
    )
    # Refit on development symbols alone. The last development slice screens the
    # refit. No final times or reserved symbols participate in the choice.
    v = int(times.searchsorted(times[0] + (times[-1] - times[0]) * 0.72))
    train = partition(data, frames, dev, 0, v, a)
    valid = partition(data, frames, dev, v, dev_end, a)
    singles = single_ticker_reference(train, valid, columns, a)
    bundle = None
    for r in ranking:
        prep = fit_transformer(train, columns, a)
        kind, k, i = r["model"], r["k"], r["cluster"]
        z = transform(prep, train)
        model, ari = fit_model(z, kind, k, a)
        mapping, match = alignment(refs[kind, k], model.predict(transform(prep, anchors)), k)
        raw = int(np.flatnonzero(mapping == i)[0])
        tr = stats(train[model.predict(z) == raw])
        va = stats(valid[model.predict(transform(prep, valid)) == raw])
        if ari >= a.min_ari and match[i] >= 0.15 and screen(tr, va, a):
            bundle = dict(
                **prep,
                model=model,
                accepted=[raw],
                configuration=vars(a).copy(),
                qualification=r,
                refit_ari=ari,
                refit_overlap=match[i],
                training=tr,
                validation=va,
            )
            break
    tables = {
        "cluster_profiles": pd.DataFrame(profiles),
        "cluster_performance": perf_df,
        "walk_forward_results": pd.DataFrame(walk),
        "cross_ticker_results": pd.DataFrame(cross),
        "parameter_sensitivity": pd.DataFrame(candidates),
    }
    return dev_end, bundle, singles, tables


def random_matched(test, target, seed):
    """Offline matched sample, conditional on realized frequency and feasible exits."""
    rng = np.random.default_rng(seed)
    chosen = []
    for s, n in target.ticker.value_counts().items():
        rows = test[test.ticker == s]
        starts = rows.entry_bar.to_numpy()
        nxt = np.searchsorted(starts, rows.exit_bar, side="right")
        capacity = np.zeros(len(rows) + 1, dtype=int)
        for j in range(len(rows) - 1, -1, -1):
            capacity[j] = max(capacity[j + 1], 1 + capacity[nxt[j]])
        j = 0
        while n:
            if 1 + capacity[nxt[j]] >= n and (capacity[j + 1] < n or rng.random() < n / capacity[j]):
                chosen.append(rows.index[j])
                n -= 1
                j = nxt[j]
            else:
                j += 1
    return test.loc[sorted(chosen)]


def benchmark_orders(b, lo, times, s, name, a):
    local = b.tail(len(times)).iloc[lo:]
    weeks = times[lo:].tz_convert("America/New_York").tz_localize(None).to_period("W")
    indexes = np.flatnonzero(~weeks.duplicated()) if name == "Weekly DCA" else np.array([0])
    orders = []
    for j in indexes:
        if pd.isna(local.open.iloc[j]):
            continue
        entry = local.open.iloc[j] * (1 + a.slippage_bps / 1e4)
        exit_fill = local.close.iloc[-1] * (1 - a.slippage_bps / 1e4)
        net = exit_fill * (1 - a.cost_bps / 1e4) / (entry * (1 + a.cost_bps / 1e4)) - 1
        orders.append(
            dict(
                ticker=s,
                entry_bar=lo + j,
                exit_bar=len(times) - 1,
                entry=entry,
                exit=exit_fill,
                reason="liquidation",
                net=net,
                holding=len(local) - j,
                regime="Scheduled",
            )
        )
    return pd.DataFrame(orders)


def simulate(orders, data, times, lo, name, symbols, a):
    """Close-marked account. Equal cash sleeves. Accumulation uses one adjusted share."""
    size = len(times) - lo
    fee = a.cost_bps / 1e4
    # Keep the same cash per symbol for the seen-only local comparator.
    initial = a.capital / (len(a.tickers) if name == "Ticker-specific" else len(symbols))
    secondary = name == "ML accumulated"
    passive = name in ("Weekly DCA", "Buy and hold")
    balance = {s: initial for s in symbols}
    marks = {s: np.full(size, initial) for s in symbols}
    closes = {s: data[s].close.tail(size).ffill().to_numpy() for s in symbols}
    quantities = []
    open_lots = []
    # Orders are sorted by entry and symbol. Cash from today's close/stop
    # cannot finance a different order at today's open.
    for trade in orders.itertuples():
        s = trade.ticker
        start, end = trade.entry_bar - lo, trade.exit_bar - lo
        price = trade.entry * (1 + fee)
        if secondary:
            open_lots = [lot for lot in open_lots if lot[0] >= start]
            spent = sum(lot[1] for lot in open_lots)
            allowed = (
                len(open_lots) < a.max_entries
                and spent + price <= a.capital * a.exposure
                and spent + price <= sum(balance.values()) - sum(lot[2] for lot in open_lots)
            )
            qty = float(allowed)
        elif passive:
            qty = initial * a.exposure / (price * int((orders.ticker == s).sum()))
        else:
            qty = max(0.0, min(balance[s], initial * a.exposure)) / price
        quantities.append(qty)
        if not qty:
            continue
        pnl = qty * (trade.exit * (1 - fee) - price)
        balance[s] += pnl
        if secondary:
            open_lots.append((end, price, pnl))
        marks[s][start:end] += qty * (closes[s][start:end] - price)
        marks[s][end:] += pnl
    executed = orders.assign(strategy=name, quantity=quantities)
    executed = executed[executed.quantity > 0].copy()
    executed["pnl"] = executed.quantity * (executed.exit * (1 - fee) - executed.entry * (1 + fee))
    return pd.DataFrame(marks, index=times[lo:]), executed


def final_test(data, frames, times, lo, bundle, singles, a):
    test = partition(data, frames, a.tickers, lo, len(times), a)
    if test.empty:
        raise ValueError("No eligible final observations.")
    shared = test.iloc[:0]
    if bundle:
        labels = bundle["model"].predict(transform(bundle, test))
        shared = test[np.isin(labels, bundle["accepted"])]
    primary = independent(shared)
    seen = [s for s in a.tickers if s not in a.held_out]
    orders = {
        "Shared ML": primary,
        "ML accumulated": shared,
        "Random matched": random_matched(test, primary, a.seed),
        "RSI": independent(signals(test, "RSI")),
        "MACD": independent(signals(test, "MACD")),
        "Ticker-specific": independent(predict_single(singles, test)),
    }
    for name in ("Buy and hold", "Weekly DCA"):
        orders[name] = pd.concat(
            [benchmark_orders(data[s], lo, times, s, name, a) for s in a.tickers], ignore_index=True
        )
    curves, comparison, log = {}, [], []
    for name, rows in orders.items():
        symbols = seen if name == "Ticker-specific" else a.tickers
        equity, trades = simulate(rows, data, times, lo, name, symbols, a)
        if len(trades):
            log.append(trades)
        groups = {"Development tickers": seen, **{s: [s] for s in symbols}}
        if name != "Ticker-specific":
            groups.update({"All": symbols, "Reserved tickers": a.held_out})
            curves[name] = equity.sum(axis=1)
        for group, assets in groups.items():
            initial = a.capital * len(assets) / len(a.tickers)
            line = equity[assets].sum(axis=1)
            t = trades[trades.ticker.isin(assets)]
            result = dict(
                strategy=name,
                universe=group,
                capital=initial,
                end_equity=line.iloc[-1],
                total_return=round(line.iloc[-1] / initial - 1, 14),
                drawdown=drawdown(np.r_[initial, line.to_numpy()]).min(),
                trades=len(t),
                events=t.entry_bar.nunique(),
                mean_net=t.net.mean(),
            )
            if name not in ("Buy and hold", "Weekly DCA", "ML accumulated") and len(t):
                result.update(
                    expectancy=t.groupby("entry_bar").net.mean().mean(), **bootstrap(t, [(lo, len(times))], a)
                )
            comparison.append(result)
    trades = pd.concat(log, ignore_index=True)
    for field in ("signal", "entry_bar", "exit_bar"):
        if field in trades:
            trades[field + "_time"] = trades[field].map(dict(enumerate(times)))
    return pd.DataFrame(curves), trades, pd.DataFrame(comparison)


def table(frame):
    return (
        '<div class="scroll">'
        + frame.to_html(index=False, border=0, na_rep="—", float_format=lambda x: f"{x:,.5f}")
        + "</div>"
    )


def plot(fig, title, first=False, height=440):
    fig.update_layout(
        title=title,
        template="plotly_white",
        height=height,
        margin=dict(l=55, r=30, t=65, b=65),
        font=dict(family="Segoe UI, Arial", color="#17374b"),
        legend=dict(orientation="h", y=-0.2),
        colorway=["#007572", "#d4862c", "#965c99", "#235db6", "#cc4956", "#4d7931", "#595873"],
    )
    return fig.to_html(
        full_html=False,
        include_plotlyjs=True if first else False,
        config=dict(displaylogo=False, responsive=True),
    )


def markers(data, trades, times, lo, a):
    fig = go.Figure()
    dates = (
        times[lo:]
        .tz_convert("America/New_York")
        .strftime("%Y-%m-%d" if a.timeframe == "1Day" else "%Y-%m-%d %H:%M")
    )
    buttons = []
    for i, s in enumerate(a.tickers):
        b = data[s].tail(len(dates))
        fig.add_trace(
            go.Candlestick(
                x=dates, open=b.open, high=b.high, low=b.low, close=b.close, name=s, visible=i == 0
            )
        )
        t = trades[
            (trades.ticker == s) & ~trades.strategy.isin(["Buy and hold", "Weekly DCA", "ML accumulated"])
        ]
        for field, color, shape in [
            ("entry", "#1554c1", "triangle-up"),
            ("exit", "#ca5816", "triangle-down"),
        ]:
            fig.add_trace(
                go.Scatter(
                    x=dates[t[field + "_bar"].astype(int) - lo],
                    y=t[field],
                    mode="markers",
                    name=field,
                    marker=dict(color=color, symbol=shape, size=10),
                    visible=i == 0,
                    text=t.strategy + " · " + t.reason,
                )
            )
        buttons.append(
            dict(
                label=s,
                method="update",
                args=[dict(visible=[j // 3 == i for j in range(3 * len(a.tickers))])],
            )
        )
    fig.update_layout(updatemenus=[dict(buttons=buttons, x=1, y=1.18)], xaxis_rangeslider_visible=False)
    return plot(fig, "Signal strategies · hover for strategy and exit reason", height=540)


def report(a, summary, tables, curves, data, times, lo):
    comp = tables["model_comparison"]
    sensitivity = tables["parameter_sensitivity"].copy()
    perf = tables["cluster_performance"]
    walk = tables["walk_forward_results"]
    log = tables["final_oos_trades"]
    charts = []
    for is_dd in (False, True):
        fig = go.Figure()
        for name, series in curves.items():
            y = drawdown(np.r_[a.capital, series.values])[1:] if is_dd else series / a.capital - 1
            fig.add_trace(
                go.Scatter(
                    x=curves.index, y=y, name=name, visible="legendonly" if name == "ML accumulated" else True
                )
            )
        fig.update_yaxes(tickformat=".0%")
        charts.append(
            plot(
                fig, "Drawdown from peak" if is_dd else "Cumulative return on starting cash", first=not is_dd
            )
        )
    sensitivity["configuration"] = sensitivity.model + " · " + sensitivity.k.astype(str)
    heat = sensitivity.pivot(index="configuration", columns="cluster", values="validation_adjusted_lower")
    heatmap = plot(
        go.Figure(
            go.Heatmap(
                z=heat.values * 100,
                x=list(heat.columns),
                y=list(heat.index),
                colorscale="RdBu",
                zmid=0,
                colorbar=dict(title="%"),
            )
        ),
        "Adjusted validation lower bound by configuration and cluster",
    )
    by_partition = perf.groupby(["model", "k", "cluster", "partition"]).expectancy.mean().unstack()
    scatter = go.Figure()
    for name, part in by_partition.groupby(level=0):
        scatter.add_trace(
            go.Scatter(
                x=part.train,
                y=part.test,
                name=name,
                mode="markers",
                text=[f"k={k}, cluster {i}" for _, k, i in part.index],
            )
        )
    scatter.update_xaxes(title="Mean training expectancy", tickformat=".1%")
    scatter.update_yaxes(title="Mean test expectancy", tickformat=".1%")
    scatter.add_hline(y=0, line_dash="dot")
    scatter.add_vline(x=0, line_dash="dot")
    regimes = (
        log[log.regime != "Scheduled"]
        .groupby(["strategy", "regime"])
        .agg(trades=("net", "size"), mean_net=("net", "mean"), pnl=("pnl", "sum"))
        .reset_index()
    )
    by_fold = walk[walk.validation_pick.eq(True) | walk.model.isin(["RSI", "MACD", "Ticker-specific"])]
    failures = (
        sensitivity.failed.str.split()
        .explode()
        .value_counts()
        .rename_axis("Failed check")
        .reset_index(name="Candidates")
    )
    coverage = pd.DataFrame.from_dict(summary["coverage"], orient="index").rename_axis("Ticker").reset_index()
    note = (
        "The primary and matched-random strategies stayed in cash. Their zero returns reflect zero trades. "
        "There is no evidence here that the shared model adds value over the benchmarks."
        if summary["status"] == NO_MODEL
        else "The candidate was frozen before this period. Inspect its reserved-ticker results separately."
    )
    body = f"""<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Entry signal research | Alpaca</title><style>
    body{{background:#f2f5f6;color:#183649;margin:auto;max-width:1260px;font:16px/1.55 'Segoe UI',sans-serif;padding:22px}}
    header,section{{background:white;border-radius:12px;padding:24px 32px;margin:18px 0;box-shadow:0 2px 5px #1437540a}}
    header{{background:#0d3246;color:white}}h1{{font-size:clamp(24px,4vw,41px);margin:12px 0}}h2{{letter-spacing:-.5px}}
    .label{{color:#7ed6c7;letter-spacing:2px;font-size:13px;font-weight:bold}}p{{max-width:92ch}}
    .scroll{{overflow:auto;max-height:490px}}table{{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}}
    td,th{{text-align:right;white-space:nowrap;padding:8px 11px;border-bottom:1px solid #e2ebed}}th{{position:sticky;top:0;background:#e6f0f2}}
    th:first-child,td:first-child{{text-align:left}}tr:hover{{background:#f2fafa}}summary{{font-weight:600;color:#056d68;cursor:pointer;padding:12px 0}}
    </style><header><div class="label">ETF RESEARCH &nbsp; / &nbsp; {a.timeframe} &nbsp; / &nbsp; ALPACA</div>
    <h1>{summary["status"]}</h1><p>{summary["configurations"]} configurations · {len(sensitivity)} candidate clusters · {a.folds} folds · {int(sensitivity.qualified.sum())} passed development</p>
    <p>{note}</p><p>{summary["positive_validation_bounds"]} candidates had a positive adjusted validation lower bound.
    The largest screened sample on rotating unseen symbols was {summary["max_unseen_events"]} events. The minimum was {a.min_oos}.</p></header>
    <section><h2>Final period · {times[lo].date()} to {times[-1].date()}</h2>
    <p>Starting cash USD {a.capital:,.0f} per strategy. Held-out symbols were {", ".join(a.held_out)}. Returns in the tables are decimal fractions.
    Flat curves can overlap. Select a legend item to toggle its visibility.</p>
    {table(comp[comp.universe == "All"])}{"".join(charts)}
    <details open><summary>Development and reserved tickers</summary>
    <p>The ticker-specific benchmark can only trade symbols with training history. Compare it within the development universe.</p>
    {table(comp[comp.universe.isin(["Development tickers", "Reserved tickers"])])}</details>
    <details><summary>Individual ticker results</summary>{table(comp[comp.universe.isin(a.tickers)])}</details>
    <details><summary>Performance by signal regime</summary>{table(regimes)}</details>
    {markers(data, log, times, lo, a)}</section>
    <section><h2>Evidence across development folds</h2>
    <p>Each point represents one aligned cluster. The scatter shows all cluster outcomes before screening.
    The table includes the validation pick for each fold with eligible entries and the fixed comparison rules.</p>
    {plot(scatter, "Training and subsequent test windows")}{table(by_fold)}
    <details><summary>All fold configurations</summary>{table(walk)}</details>
    <details><summary>Rotating unseen symbols</summary>{table(tables["cross_ticker_results"])}</details></section>
    <section><h2>Qualification and sensitivity</h2>
    <p>Blank cells indicate an unavailable cluster or insufficient block evidence. Empty bootstrap draws have no expectancy.
    A corrected bound is withheld if empty draws reach the tail probability or fewer than five blocks contain trades. IDs are local to each configuration.
    Cross-fold IDs use maximum overlap on the same early training rows. Fold test and unseen counts include only signals cleared before that test.</p>
    {heatmap}<details open><summary>Rejection counts · checks can overlap</summary>{table(failures)}</details>
    <details><summary>Event counts, confidence intervals and rejected checks</summary>{table(sensitivity)}</details>
    <details><summary>Raw training feature means by cluster</summary>{table(tables["cluster_profiles"])}</details>
    <details><summary>All sample counts and trade statistics</summary>{table(perf)}</details></section>
    <section><h2>Data coverage and leakage risks</h2>{table(coverage)}
    <p>{" ".join(html.escape(w) for w in summary["warnings"])}</p>
    <p>All-adjusted bars use a consistent feed. XNYS dates exclude the current session. Missing prices are never filled for signal creation.
    Only the first 80% of the usable calendar span participates in selection. A {a.gap}-bar purge precedes boundaries.
    SPY is the market reference. Scalers, feature selection, optional PCA and clusters use training rows only.</p>
    <p>Each entry timestamp contributes one equally weighted return across signals. Fixed {2 * a.gap}-bar blocks include idle dates.
    The one-sided lower bound uses {a.bootstrap:,} draws and Bonferroni correction across {summary["hypotheses"]} pooled tests.
    Other intervals are descriptive. Short histories, changing dependence, ETF overlap, cluster alignment and survivorship can distort estimated confidence.
    Repeated selection using this final period would contaminate it.</p>
    <p>Signals enter at the next open. A stop wins an ambiguous candle after checking the open for gaps.
    Costs are {a.cost_bps:g} bp and slippage {a.slippage_bps:g} bp per side. Excursions use conservative exit-bar estimates.
    Forward and reach diagnostics ignore early exits. Cluster drawdown compounds entry-event returns. Portfolio drawdown uses close marks.</p>
    <p>RSI buys below 30. MACD uses a bullish 12/26/9 crossover. The ticker-specific comparator uses the cluster count closest to 8 and the same fold screen.
    Matched random entries are an offline diagnostic conditioned on realized counts and feasible non-overlap.
    Buy and hold invests at the first open. DCA spreads cash across first opens of calendar weeks. Both liquidate at the last close.
    Primary simulations use fractional equal cash sleeves. Accumulation buys one adjusted share with at most {a.max_entries} open lots and a {a.exposure:.0%} capital limit at entry.</p>
    <details><summary>Run configuration and decision</summary><pre>{html.escape(json.dumps(summary["configuration"], indent=2, default=str))}</pre></details></section></html>"""
    (a.output / "backtest_report.html").write_text(body, encoding="utf-8")


def main(argv=None):
    a = arguments(argv)
    a.output.mkdir(exist_ok=True, parents=True)
    grid = session_grid(a)
    data, coverage = asyncio.run(download(a, grid))
    warnings = []
    if any(x.get("shortfall") for x in coverage.values()):
        warnings.append(
            f"Alpaca supplied less than the requested {a.candles} bars plus {WARMUP} warm-up bars for some symbols."
        )
    if any(x.get("missing_or_invalid") for x in coverage.values()):
        warnings.append(
            "Some sessions were missing or invalid. Windows with incomplete prices were excluded."
        )
    summary = dict(
        status=NO_MODEL,
        configuration=vars(a),
        coverage=coverage,
        warnings=warnings,
        configurations=len(config_grid(a)),
        hypotheses=3 * sum(k for _, k in config_grid(a)),
    )
    try:
        if set(coverage) != set(data) or any(b.close.isna().iloc[-1] for b in data.values()):
            raise ValueError("Missing required ticker data or last session. Check coverage and --end.")
        times, frames = prepare(data, grid, a)
        a.periods = len(times)
        with threadpool_limits(limits=1):
            lo, bundle, singles, tables = development(data, frames, times, a)
            print("Development frozen. Running final benchmarks.", flush=True)
            curves, trades, comparison = final_test(data, frames, times, lo, bundle, singles, a)
    except ValueError as exc:
        warnings.append(str(exc))
        (a.output / "backtest_summary.json").write_text(
            json.dumps(summary, indent=2, default=str), encoding="utf-8"
        )
        raise
    if bundle:
        summary["status"] = "DEVELOPMENT QUALIFIED"
        summary["selected"] = {field: bundle["qualification"][field] for field in ("model", "k", "cluster")}
        joblib.dump(bundle, a.output / "qualified_model.joblib")
    else:
        (a.output / "qualified_model.joblib").unlink(missing_ok=True)
        warnings.append(
            "No model passed all development and refit requirements. No model artifact was saved."
        )
    tables.update(final_oos_trades=trades, model_comparison=comparison)
    sensitivity = tables["parameter_sensitivity"]
    summary.update(
        start=str(times[0]),
        final_start=str(times[lo]),
        final_end=str(times[-1]),
        positive_validation_bounds=int((sensitivity.validation_adjusted_lower > 0).sum()),
        max_unseen_events=int(sensitivity.unseen_events.max()),
        final_bars=len(times) - lo,
        development_passes=int(tables["parameter_sensitivity"].qualified.sum()),
        benchmarks=json.loads(
            comparison[comparison.universe.isin(["All", "Reserved tickers", "Development tickers"])].to_json(
                orient="records"
            )
        ),
    )
    for name, table_data in tables.items():
        table_data.to_csv(a.output / f"{name}.csv", index=False)
    (a.output / "backtest_summary.json").write_text(
        json.dumps(summary, indent=2, default=str, allow_nan=False), encoding="utf-8"
    )
    report(a, summary, tables, curves, data, times, lo)
    print(summary["status"], a.output / "backtest_report.html")


if __name__ == "__main__":
    main()
