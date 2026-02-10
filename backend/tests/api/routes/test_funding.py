from __future__ import annotations

from fastapi.testclient import TestClient

from app.core.config import settings


def test_funding_latest_proxies(client: TestClient, monkeypatch) -> None:
    called: dict[str, object] = {}

    async def fake_get(path: str, params=None):  # type: ignore[no-untyped-def]
        called["path"] = path
        called["params"] = params
        return {"data": []}

    monkeypatch.setattr("app.api.routes.funding._funding_get", fake_get)

    response = client.get(f"{settings.API_V1_STR}/funding/rates/latest")

    assert response.status_code == 200
    assert response.json() == {"data": []}
    assert called["path"] == "/api/v1/rates/latest"
    assert called["params"] is None


def test_funding_history_forwards_query_params(
    client: TestClient, monkeypatch
) -> None:
    called: dict[str, object] = {}

    async def fake_get(path: str, params=None):  # type: ignore[no-untyped-def]
        called["path"] = path
        called["params"] = params
        return {"exchange": "extended", "symbol": "BTC-USD", "data": []}

    monkeypatch.setattr("app.api.routes.funding._funding_get", fake_get)

    response = client.get(
        f"{settings.API_V1_STR}/funding/rates/history",
        params={
            "exchange": "extended",
            "symbol": "BTC-USD",
            "from": "2026-01-01T00:00:00Z",
            "to": "2026-01-01T01:00:00Z",
        },
    )

    assert response.status_code == 200
    assert response.json() == {"exchange": "extended", "symbol": "BTC-USD", "data": []}
    assert called["path"] == "/api/v1/rates/history"
    forwarded = called["params"]
    assert isinstance(forwarded, dict)
    assert forwarded["exchange"] == "extended"
    assert forwarded["symbol"] == "BTC-USD"
    assert str(forwarded["from"]).startswith("2026-01-01T00:00:00")
    assert str(forwarded["to"]).startswith("2026-01-01T01:00:00")
