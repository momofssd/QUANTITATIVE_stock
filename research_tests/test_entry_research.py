"""Offline invariants for the standalone research runner."""

import numpy as np
import pandas as pd
import pytest
from threadpoolctl import threadpool_limits

import test_unsupervised_ml as ml


def history(seed=1, n=1300):
    rng = np.random.default_rng(seed)
    c = 100 + np.cumsum(rng.normal(0, 0.3, n))
    return pd.DataFrame(
        dict(open=c + 0.1, high=c + 0.5, low=c - 0.5, close=c, volume=rng.integers(1000, 2500, n)),
        index=pd.bdate_range("2018-01-01", periods=n, tz="UTC"),
    )


def test_feature_causality_and_training_schema():
    b, spy = history(), history(2)
    before = ml.features(b, spy)
    b.iloc[700:] *= 4
    spy.iloc[700:] *= 2
    pd.testing.assert_frame_equal(before.iloc[:700], ml.features(b, spy).iloc[:700])
    early = before.iloc[:700].dropna()
    cols = list(early)
    assert len(cols) == 42
    train = early.assign(net=np.arange(len(early)), exit=100, forward_10=99)
    prep = ml.fit_transformer(train, cols, ml.arguments(["--pca", ".95"]))
    assert 20 <= len(prep["schema"]) <= 30
    assert set(prep["schema"]) <= set(cols)
    assert (train[prep["schema"]].corr().abs() - np.eye(len(prep["schema"]))).max().max() < 0.90
    np.testing.assert_allclose(
        ml.transform(prep, train), ml.transform(prep, train.assign(net=-99, exit=-99, forward_10=-1))
    )


@pytest.mark.parametrize("hold", [3, 10, 17])
def test_calendar_and_purge(hold):
    a = ml.arguments(["--hold", str(hold)])
    data = {"SPY": history(), "QQQ": history(2)}
    a.tickers = list(data)
    times, frames = ml.prepare(data, data["SPY"].index, a)
    a.periods = len(times)
    folds, lo = ml.schedule(times, a)
    assert len(folds) == 5 and folds[-1][-1] == lo
    assert times[lo - 1] < times[0] + 0.8 * (times[-1] - times[0]) <= times[lo]
    for j, (v, t, e) in enumerate(folds):
        assert 0 < v < t < e <= lo
        if j:
            assert folds[j - 1][-1] == v
        for start, end in ((0, v), (v, t), (t, e)):
            part = ml.partition(data, frames, a.tickers, start, end, a)
            assert set(part.ticker) == set(a.tickers)
            assert part.signal.min() >= start and part.signal.max() + max(10, hold) < end
            assert (part.exit_bar < end).all()
            assert (part.entry_bar == part.signal + 1).all()


@pytest.mark.parametrize(
    "op,high,low,kind,price",
    [
        (100, 105, 97, "stop", 98),
        (95, 105, 94, "gap_stop", 95),
        (106, 107, 95, "gap_target", 106),
        (100, 105, 99, "target", 104),
        (100, 101, 99, "time", 100),
    ],
)
def test_execution(op, high, low, kind, price):
    b = pd.DataFrame([[100.0, 101.0, 99.0, 100.0, 1000.0]] * 50, columns=ml.OHLCV)
    b.loc[22, ["open", "high", "low"]] = [op, high, low]
    a = ml.arguments(["--slippage-bps", "0", "--cost-bps", "0"])
    row = ml.label_trades(b, pd.DataFrame(index=[20]), a).iloc[0]
    assert row.reason == kind and row.exit == price and row.entry == 100 and row.atr == 2
    assert row.holding == (10 if kind == "time" else 2)
    assert row.net == pytest.approx(price / 100 - 1)


def test_next_open_and_round_trip_costs():
    b = pd.DataFrame([[100.0, 101.0, 99.0, 100.0, 1000.0]] * 50, columns=ml.OHLCV)
    b.loc[21:, "open":"close"] += 10
    row = ml.label_trades(b, pd.DataFrame(index=[20]), ml.arguments([])).iloc[0]
    assert row.entry == pytest.approx(110 * 1.0002)
    assert row.net == pytest.approx(0.9998 * 0.9999 / (1.0002 * 1.0001) - 1)
    assert row.atr == 2 and row.reason == "time"


def test_nonoverlap_and_dependent_etfs():
    a = ml.arguments([])
    b = history()
    rows = ml.label_trades(b, pd.DataFrame(index=range(220, 1200)), a)
    rows["ticker"] = "SPY"
    trades = ml.independent(rows)
    assert np.all(trades.entry_bar.to_numpy()[1:] > trades.exit_bar.to_numpy()[:-1])
    twice = ml.combine([rows, rows.assign(ticker="QQQ")])
    assert ml.stats(twice)["events"] == ml.stats(rows)["events"]
    assert ml.bootstrap(ml.independent(twice), [(220, 1205)], a) == ml.bootstrap(trades, [(220, 1205)], a)
    random = ml.random_matched(twice, ml.independent(twice).iloc[::3], a.seed)
    assert len(random) == len(ml.independent(random)) == len(ml.independent(twice).iloc[::3])
    assert not ml.diversified(trades.assign(fold=np.arange(len(trades)) % 5))


@pytest.mark.parametrize("kind", ["kmeans", "gmm"])
def test_reproducibility(kind):
    a = ml.arguments([])
    z = np.random.default_rng(99).normal(size=(400, 8))
    with threadpool_limits(limits=1):
        model, ari = ml.fit_model(z, kind, 6, a)
        other, ari2 = ml.fit_model(z, kind, 6, a)
    assert ari == ari2
    ids = model.predict(z)
    np.testing.assert_array_equal(ids, other.predict(z))
    mapping, overlap = ml.alignment(ids, (ids + 1) % 6, 6)
    np.testing.assert_array_equal(mapping[(ids + 1) % 6], ids)
    assert np.all(overlap == 1)


def test_secondary_capital_and_lot_limit():
    a = ml.arguments(["--capital", "220", "--max-entries", "2"])
    b = history()
    rows = ml.label_trades(b, pd.DataFrame(index=range(220, 225)), a).assign(
        ticker="SPY", exit_bar=235, exit=100.0
    )
    equity, trades = ml.simulate(rows, {"SPY": b}, b.index, 200, "ML accumulated", ["SPY"], a)
    assert len(trades) == 2
    assert (trades.quantity == 1).all()
    assert equity.iloc[-1, 0] == pytest.approx(a.capital + trades.pnl.sum())
    a.exposure = 0.5
    _, trades = ml.simulate(rows, {"SPY": b}, b.index, 200, "ML accumulated", ["SPY"], a)
    assert len(trades) == 1


def test_empty_resamples_cannot_turn_into_losses_or_pass():
    t = pd.DataFrame({"entry_bar": [1, 2, 3], "net": [0.01, 0.01, 0.01]})
    result = ml.bootstrap(t, [(0, 600)], ml.arguments([]), family=300)
    assert result["lower"] == pytest.approx(0.01)
    assert np.isnan(result["adjusted_lower"])


def test_no_final_or_reserved_rows_enter_development(monkeypatch):
    a = ml.arguments(
        [
            "--tickers",
            "SPY",
            "AAA",
            "BBB",
            "CCC",
            "DDD",
            "--held-out",
            "DDD",
            "--clusters",
            "2",
            "3",
            "--model",
            "kmeans",
            "--starts",
            "2",
            "--bootstrap",
            "1000",
        ]
    )
    data = {s: history(i, n=900) for i, s in enumerate(a.tickers)}
    times, frames = ml.prepare(data, data["SPY"].index, a)
    a.periods = len(times)
    folds, lo = ml.schedule(times, a)
    original = ml.partition
    seen = []

    def checked_partition(data, frames, symbols, left, right, a):
        assert "DDD" not in symbols and right <= lo
        seen.append((set(symbols), left, right))
        return original(data, frames, symbols, left, right, a)

    monkeypatch.setattr(ml, "partition", checked_partition)
    with threadpool_limits(limits=1):
        _, bundle, _, results = ml.development(data, frames, times, a)
    assert bundle is None
    assert not results["parameter_sensitivity"].qualified.any()
    for v, t, e in folds:
        (train,) = [s for s, left, right in seen if left == 0 and right == v and len(s) == 3]
        (valid,) = [s for s, left, right in seen if left == v and right == t]
        (holdout,) = [s for s, left, right in seen if left == t and right == e and len(s) == 1]
        assert train == valid and not (holdout & train)


def test_intraday_grid_respects_early_close():
    a = ml.arguments(["--timeframe", "30Min", "--end", "2025-11-28"])
    dates = ml.session_grid(a).tz_convert("America/New_York")
    assert dates[-1].strftime("%Y-%m-%d %H:%M") == "2025-11-28 12:30"
    assert len(dates[dates.normalize() == dates[-1].normalize()]) == 7
