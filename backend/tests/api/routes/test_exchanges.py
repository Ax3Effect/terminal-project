from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi.testclient import TestClient

from app.core.config import settings
from app.api.routes.exchanges import _compute_snapshot_unrealized
from app.exchanges.types import Market


def test_exchange_config_catalog(client: TestClient) -> None:
    response = client.get(f"{settings.API_V1_STR}/exchanges/config")
    assert response.status_code == 200
    payload = response.json()
    assert isinstance(payload, list)
    assert payload

    extended = next((item for item in payload if item["slug"] == "extended"), None)
    assert extended is not None
    assert extended["routing"]["default_pair"] == "BTC-USD"
    assert extended["trade"]["tp_sl_mode"] == "inline"
    assert extended["data_profile"]["empty_snapshot_threshold"] >= 2
    assert extended["data_profile"]["funding_provider"] == "extended_proxy"
    assert extended["data_profile"]["market_stats_provider"] == "extended_proxy"
    assert extended["data_profile"]["margin_model"] == "none"
    assert any(alias.lower() == "extended" for alias in extended["aliases"])
    assert extended["credential_form"]["fields"]
    assert extended["collateral_groups"]
    assert extended["collateral_groups"][0]["group_id"] == "USD_STABLE"

    ethereal = next((item for item in payload if item["slug"] == "ethereal"), None)
    assert ethereal is not None
    assert ethereal["data_profile"]["margin_model"] == "cross_with_dynamic_mmr"

    hyperliquid = next((item for item in payload if item["slug"] == "hyperliquid"), None)
    assert hyperliquid is not None
    stable_assets = {
        asset.upper() for asset in hyperliquid["collateral_groups"][0]["assets"]
    }
    assert {"USD", "USDC", "USDT", "USDH"}.issubset(stable_assets)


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
    assert payload["items"][0]["exchange_market_id"] is None
    assert payload["items"][0]["aliases"] == []
    assert payload["items"][0]["min_order_size"] is None
    assert "raw" not in payload["items"][0]


def test_compute_snapshot_unrealized() -> None:
    snapshot = {
        "ok": True,
        "positions": [
            {"market": "BTC-USD", "unrealized_pnl": "125.5"},
            {
                "market": "ETH-USD",
                "size": "-2",
                "entry_price": "2500",
                "mark_price": "2400",
                "side": "short",
            },
            {
                "market": "SOL-USD",
                "size": "10",
                "entry_price": "120",
                "mark_price": "118",
                "side": "long",
            },
        ],
    }

    # 125.5 + (100 * 2) + (-2 * 10) = 305.5
    assert _compute_snapshot_unrealized(snapshot) == 305.5
