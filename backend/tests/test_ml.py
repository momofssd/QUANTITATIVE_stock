"""GET /api/ml/data/{symbol}: the bars + VIX the browser-side ML analysis trains on (fake Alpaca + fake VIX)."""
import pandas as pd

from backend.app.services import ml_service


def test_daily_bars_carry_their_own_days_vix(client):
    r = client.get("/api/ml/data/AAPL", params={"timeframe": "1Day"})
    assert r.status_code == 200
    d = r.json()
    n = len(d["time"])
    assert 0 < n <= ml_service.MAX_LOAD and d["horizon"] == ml_service.HORIZON
    assert all(len(d[k]) == n for k in ("date", "open", "high", "low", "close", "vix"))
    assert d["time"] == sorted(d["time"])
    for date, vix in zip(d["date"][-50:], d["vix"][-50:]):
        assert vix == 10.0 + pd.Timestamp(date).day          # fake VIX names its day: the bar's own day


def test_intraday_bars_use_the_previous_sessions_vix(client):
    d = client.get("/api/ml/data/AAPL", params={"timeframe": "5Min"}).json()
    assert len(d["time"]) == ml_service.MAX_LOAD
    assert d["vix_rule"].startswith("previous session")
    for date, vix in zip(d["date"][-400:], d["vix"][-400:]):
        day = pd.Timestamp(date[:10])
        prev = (day - pd.offsets.BDay(1))
        assert vix == 10.0 + prev.day                         # never the same session's (unknown) close


def test_unknown_interval_is_rejected(client):
    assert client.get("/api/ml/data/AAPL", params={"timeframe": "2Day"}).status_code == 400


# ------------------------------------------------------------------------------------------- Signal Analysis
ET = "America/New_York"


def test_signal_data_drops_the_forming_daily_bar(client, monkeypatch):
    day = pd.offsets.BDay().rollback(pd.Timestamp.now(tz=ET).normalize().tz_localize(None))
    fixed = pd.Timestamp(day).tz_localize(ET) + pd.Timedelta(hours=12)       # mid-session: today's bar is open
    monkeypatch.setattr(ml_service, "now_et", lambda: fixed)
    d = client.get("/api/ml/signal-data/AAPL", params={"timeframe": "1Day"}).json()
    n = len(d["time"])
    assert 0 < n <= ml_service.SIGNAL_LOAD and d["horizon"] == ml_service.SIGNAL_HORIZON == 10
    assert d["dropped_incomplete"] == 1
    assert d["date"][-1] == (day - pd.offsets.BDay(1)).strftime("%Y-%m-%d")
    assert all(len(d[k]) == n for k in ("open", "high", "low", "close", "volume", *ml_service.VIX_KEYS))
    assert d["scan_limit"] == ml_service.HISTORICAL_SCAN_LIMIT == 5000 and d["warmup"] == ml_service.SIGNAL_WARMUP
    for date, vix in zip(d["date"][-30:], d["vix"][-30:]):
        assert vix == 10.0 + pd.Timestamp(date).day                         # the bar's own (completed) day


def test_signal_data_intraday_uses_completed_bars_and_previous_session_vix(client, monkeypatch):
    fixed = pd.Timestamp.now(tz=ET).floor("min") - pd.Timedelta(minutes=37)
    monkeypatch.setattr(ml_service, "now_et", lambda: fixed)
    d = client.get("/api/ml/signal-data/AAPL", params={"timeframe": "5Min"}).json()
    assert len(d["time"]) == ml_service.SIGNAL_LOAD
    last = pd.Timestamp(d["date"][-1]).tz_localize(ET)
    assert last + pd.Timedelta(minutes=5) <= fixed
    for date, vix, chg in zip(d["date"][-300:], d["vix"][-300:], d["vix_chg"][-300:]):
        day = pd.Timestamp(date[:10])
        prev, prev2 = day - pd.offsets.BDay(1), day - pd.offsets.BDay(2)
        assert vix == 10.0 + prev.day                                        # never the same session's close
        assert abs(chg - ((10.0 + prev.day) / (10.0 + prev2.day) - 1) * 100) < 1e-9
    assert d["vix_available"] == 1.0


def test_signal_data_rejects_unknown_interval(client):
    assert client.get("/api/ml/signal-data/AAPL", params={"timeframe": "2Day"}).status_code == 400


def test_vix_features_are_causal_and_count_spikes():
    idx = pd.bdate_range("2024-01-01", periods=300)
    vals = [20.0] * 300
    vals[250] = 25.0                                        # +25 %: a spike
    vix = pd.Series(vals, index=idx)
    session = pd.Series(idx[260:270])
    f = ml_service.vix_features(vix, session, 1440)
    assert f["vix_spike_age"][0] == 10                      # bar on day 260: 10 closes after the spike
    assert f["vix_chg5"][0] == (20 / 20 - 1) * 100
    assert all(0 <= p <= 100 for p in f["vix_pct"])
    # intraday: the session's own close is never used
    fi = ml_service.vix_features(vix, pd.Series([idx[250]]), 5)
    assert fi["vix"][0] == 20.0 and fi["vix_spike_age"][0] == ml_service.VIX_SPIKE_CAP
