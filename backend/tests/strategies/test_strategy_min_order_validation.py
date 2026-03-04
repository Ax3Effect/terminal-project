from __future__ import annotations

from contextlib import asynccontextmanager
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.api.routes import strategies
from app.exchanges.types import Market

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


class _FakeConnector:
    def __init__(self, market: Market) -> None:
        self._market = market

    async def list_markets(self) -> list[Market]:
        return [self._market]


class _FakeExchangeService:
    def __init__(self, market: Market) -> None:
        self._market = market

    @asynccontextmanager
    async def connector_for_credential(self, _exchange_slug: str, _credential: object):
        yield _FakeConnector(self._market)


def _patch_exchange_service(
    monkeypatch: pytest.MonkeyPatch,
    *,
    min_order_size: str,
    lot_size: str = "0.001",
) -> None:
    market = Market(
        symbol="BTC-USD",
        base_asset="BTC",
        quote_asset="USD",
        tick_size=Decimal("0.1"),
        lot_size=Decimal(lot_size),
        min_order_size=Decimal(min_order_size),
    )
    monkeypatch.setattr(
        strategies,
        "ExchangeService",
        lambda: _FakeExchangeService(market),
    )


async def test_grid_validation_uses_effective_min_order_size(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_exchange_service(monkeypatch, min_order_size="0.01", lot_size="0.001")

    with pytest.raises(HTTPException, match="Order size below market minimum"):
        await strategies._validate_grid_config(
            "extended",
            object(),
            {
                "market": "BTC-USD",
                "levels": 6,
                "spacing_bps": "10",
                "order_size": "0.005",
            },
        )


async def test_chase_validation_rejects_total_qty_below_market_minimum(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_exchange_service(monkeypatch, min_order_size="0.02", lot_size="0.001")

    with pytest.raises(HTTPException, match="total_qty"):
        await strategies._validate_chase_config(
            "extended",
            object(),
            {
                "market": "BTC-USD",
                "side": "buy",
                "total_qty": "0.01",
                "chase_distance_bps": "1",
                "max_deviation_bps": "50",
                "retry_interval_ms": 100,
            },
        )


async def test_twap_validation_rejects_slice_qty_below_market_minimum(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_exchange_service(monkeypatch, min_order_size="0.01", lot_size="0.001")

    with pytest.raises(HTTPException, match="Per-slice qty"):
        await strategies._validate_twap_config(
            "extended",
            object(),
            {
                "market": "BTC-USD",
                "side": "buy",
                "total_qty": "0.05",
                "duration_seconds": 300,
                "num_slices": 20,
                "urgency_bps": "0",
            },
        )
