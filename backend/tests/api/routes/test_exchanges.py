from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi.testclient import TestClient

from app.core.config import settings
from app.exchanges.types import Market


def test_exchange_markets(client: TestClient, monkeypatch) -> None:
    class DummyConnector:
        async def list_markets(self) -> list[Market]:
            return [
                Market(
                    symbol="BTC-USD",
                    base_asset="BTC",
                    quote_asset="USD",
                    tick_size="0.5",
                    lot_size="0.001",
                    min_notional=None,
                    raw={"assetPrecision": 8},
                )
            ]

    @asynccontextmanager
    async def dummy_context(_exchange: str):
        yield DummyConnector()

    monkeypatch.setattr("app.api.routes.exchanges.service.connector", dummy_context)

    response = client.get(f"{settings.API_V1_STR}/exchanges/extended/markets")
    assert response.status_code == 200
    payload = response.json()
    assert "items" in payload
    assert payload["items"][0]["symbol"] == "BTC-USD"

