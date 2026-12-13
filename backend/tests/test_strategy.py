"""GET /api/strategy/data/{symbol}: completed K lines for the browser-side strategy backtest (fake Alpaca)."""
import pandas as pd

from backend.app.api.routes import strategy as strategy_route
from backend.app.services import strategy_service

ET = "America/New_York"


def test_drops_the_forming_daily_bar(client, monkeypatch):
    day = pd.offsets.BDay().rollback(pd.Timestamp.now(tz=ET).normalize().tz_localize(None))
    fixed = pd.Timestamp(day).tz_localize(ET) + pd.Timedelta(hours=12)       # mid-session: today's bar is open
    monkeypatch.setattr(strategy_service, "now_et", lambda: fixed)
    r = client.get("/api/strategy/data/AAPL", params={"timeframe": "1Day"})
    assert r.status_code == 200
    d = r.json()
    n = len(d["time"])
    assert 0 < n <= strategy_service.LOAD and d["limit"] == strategy_service.HISTORY_LIMIT == 5000
    assert d["dropped_incomplete"] == 1
    assert d["date"][-1] == (day - pd.offsets.BDay(1)).strftime("%Y-%m-%d")
    assert all(len(d[k]) == n for k in ("date", "open", "high", "low", "close", "volume"))
    assert d["time"] == sorted(d["time"])


def test_intraday_uses_completed_bars_only(client, monkeypatch):
    fixed = pd.Timestamp.now(tz=ET).floor("min") - pd.Timedelta(minutes=37)
    monkeypatch.setattr(strategy_service, "now_et", lambda: fixed)
    d = client.get("/api/strategy/data/AAPL", params={"timeframe": "5Min"}).json()
    assert len(d["time"]) == strategy_service.LOAD and d["intraday"]
    last = pd.Timestamp(d["date"][-1]).tz_localize(ET)
    assert last + pd.Timedelta(minutes=5) <= fixed


def test_daily_vix_is_the_bars_own_close_and_changes_are_causal(client):
    d = client.get("/api/strategy/data/AAPL", params={"timeframe": "1Day"}).json()
    for date, vix in zip(d["date"][-40:], d["vix"][-40:]):
        assert vix == 10.0 + pd.Timestamp(date).day                         # fake VIX names its day
    assert all(len(d[f"vix_chg{k}"]) == len(d["time"]) for k in strategy_service.VIX_LOOKBACKS)


def test_intraday_vix_is_the_previous_sessions_close(client):
    d = client.get("/api/strategy/data/AAPL", params={"timeframe": "5Min"}).json()
    assert d["vix_rule"].startswith("previous session")
    for date, vix, chg in zip(d["date"][-300:], d["vix"][-300:], d["vix_chg1"][-300:]):
        day = pd.Timestamp(date[:10])
        prev, prev2 = day - pd.offsets.BDay(1), day - pd.offsets.BDay(2)
        assert vix == 10.0 + prev.day                                        # never the same session's close
        assert abs(chg - ((10.0 + prev.day) / (10.0 + prev2.day) - 1) * 100) < 1e-3


def test_vix_inputs_handle_missing_vix():
    s = pd.Series(pd.bdate_range("2024-01-01", periods=5))
    out = strategy_service.vix_inputs(None, s, 1440)
    assert out["vix"] == [None] * 5 and out["vix_chg3"] == [None] * 5


def test_rejects_unknown_interval(client):
    assert client.get("/api/strategy/data/AAPL", params={"timeframe": "2Day"}).status_code == 400


def test_limit_sets_how_many_k_lines_are_loaded(client):
    d = client.get("/api/strategy/data/AAPL", params={"timeframe": "5Min", "limit": 300}).json()
    assert d["limit"] == 300 and len(d["time"]) == strategy_service.WARMUP + 300
    for bad in (50, 20001):
        assert client.get("/api/strategy/data/AAPL", params={"timeframe": "1Day", "limit": bad}).status_code == 422


def test_vix_now(client, monkeypatch):
    monkeypatch.setattr(strategy_route.yahoo, "fetch_vix_now",
                        lambda: (24.123456, pd.Timestamp("2026-12-11 15:38", tz="UTC")))
    assert client.get("/api/vix/now").json() == {"value": 24.1235, "time": "2026-12-11 10:38"}


def test_a_load_is_reused_until_the_next_k_line(client, fake_alpaca):
    q = {"timeframe": "1Day"}
    a = client.get("/api/strategy/data/AAPL", params=q).json()
    b = client.get("/api/strategy/data/AAPL", params=q).json()
    assert a == b and len(fake_alpaca) == 1                                  # the second Back Test: no download
    client.get("/api/strategy/data/AAPL", params={**q, "limit": 1000})
    assert len(fake_alpaca) == 2                                             # another request is its own load
    for k, (_, out) in list(strategy_service._cache.items()):
        strategy_service._cache[k] = (0.0, out)                              # a K line has completed since
    client.get("/api/strategy/data/AAPL", params=q)
    assert len(fake_alpaca) == 3


def test_alpaca_429_waits_and_retries(monkeypatch):
    import asyncio

    import httpx

    from backend.app.alpaca_api import http
    replies = [httpx.Response(429, headers={"X-RateLimit-Reset": "0"}), httpx.Response(429), httpx.Response(200, json={"ok": 1})]
    waits = []

    class Fake:
        async def get(self, url, params=None, headers=None):
            return replies.pop(0)

    async def sleep(s):
        waits.append(s)

    monkeypatch.setattr(http, "client", lambda: Fake())
    monkeypatch.setattr(http.asyncio, "sleep", sleep)
    monkeypatch.setattr(http, "get_settings", lambda: type("S", (), {"configured": True, "api_key": "k", "secret_key": "s"})())
    assert asyncio.run(http.get("https://x/y")) == {"ok": 1}
    assert len(waits) == 2 and all(0.5 <= w <= http.RATE_WAIT_MAX for w in waits)
    replies[:] = [httpx.Response(429)] * (http.RATE_RETRIES + 1)
    try:
        asyncio.run(http.get("https://x/y"))
        raise AssertionError("no error")
    except http.AlpacaError as e:
        assert e.status == 429
