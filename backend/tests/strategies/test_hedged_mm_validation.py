from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.routes.strategies import (
    _validate_hedged_mm_config,
    _validate_leg_market_exists,
)
from app.exchanges.types import (
    AccountStreamUpdate,
    ExchangeCapabilities,
    Market,
    Order,
    OrderFill,
    OrderSide,
    OrderStatus,
    OrderType,
)
from app.mm_service.strategies.hedged_mm import HedgedMMConfig, _State, _ws_fill_listener

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


async def test_validate_hedged_mm_config_allows_missing_leg_markets() -> None:
    await _validate_hedged_mm_config(
        {
            "target_volume_notional": "1000",
            "target_oi_notional": "500",
            "session_hours": 4,
            "buildup_side": "buy",
        }
    )


@pytest.mark.parametrize("field", ["market_a", "market_b"])
async def test_validate_hedged_mm_config_rejects_blank_optional_market(field: str) -> None:
    config = {
        "target_volume_notional": "1000",
        "target_oi_notional": "500",
        "session_hours": 4,
        field: "   ",
    }
    with pytest.raises(HTTPException) as exc_info:
        await _validate_hedged_mm_config(config)

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == f"Invalid {field}"


async def test_validate_leg_market_exists_accepts_matching_market(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class DummyConnector:
        async def list_markets(self) -> list[Market]:
            return [
                Market(
                    symbol="BTC-USD",
                    base_asset="BTC",
                    quote_asset="USD",
                    tick_size=Decimal("0.1"),
                    lot_size=Decimal("0.001"),
                )
            ]

    @asynccontextmanager
    async def connector_for_credential(_exchange_slug: str, _credential: object):
        yield DummyConnector()

    class DummyExchangeService:
        def connector_for_credential(self, exchange_slug: str, credential: object):
            return connector_for_credential(exchange_slug, credential)

    monkeypatch.setattr(
        "app.api.routes.strategies.ExchangeService", lambda: DummyExchangeService()
    )

    await _validate_leg_market_exists("extended", object(), "BTC-USD", "maker")


async def test_validate_leg_market_exists_rejects_unknown_market(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class DummyConnector:
        async def list_markets(self) -> list[Market]:
            return [
                Market(
                    symbol="BTC-USD",
                    base_asset="BTC",
                    quote_asset="USD",
                )
            ]

    @asynccontextmanager
    async def connector_for_credential(_exchange_slug: str, _credential: object):
        yield DummyConnector()

    class DummyExchangeService:
        def connector_for_credential(self, exchange_slug: str, credential: object):
            return connector_for_credential(exchange_slug, credential)

    monkeypatch.setattr(
        "app.api.routes.strategies.ExchangeService", lambda: DummyExchangeService()
    )

    with pytest.raises(HTTPException) as exc_info:
        await _validate_leg_market_exists("extended", object(), "ETH-USD", "maker")

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "maker market not found on extended"


@dataclass
class _AccountConnector:
    updates: list[AccountStreamUpdate]

    def get_capabilities(self) -> ExchangeCapabilities:
        return ExchangeCapabilities(supports_ws_account=True)

    async def subscribe_account(self, _market: str) -> AsyncIterator[AccountStreamUpdate]:
        for update in self.updates:
            yield update


async def test_ws_fill_listener_ignores_untracked_orders() -> None:
    tracked_fill = OrderFill(
        id="fill-tracked",
        order_id="tracked-order",
        market="BTC-USD",
        side=OrderSide.BUY,
        price=Decimal("100"),
        size=Decimal("0.5"),
        fee_paid=Decimal("0.01"),
    )
    untracked_fill = OrderFill(
        id="fill-untracked",
        order_id="other-order",
        market="BTC-USD",
        side=OrderSide.SELL,
        price=Decimal("101"),
        size=Decimal("1"),
    )
    terminal_order = Order(
        id="tracked-order",
        market="BTC-USD",
        side=OrderSide.BUY,
        order_type=OrderType.POST_ONLY,
        status=OrderStatus.CANCELED,
        size=Decimal("0.5"),
    )

    connector = _AccountConnector(
        updates=[
            AccountStreamUpdate(
                fills=[untracked_fill, tracked_fill],
                orders=[terminal_order],
            )
        ]
    )
    config = HedgedMMConfig(
        market_a="BTC-USD",
        market_b="ETH-USD",
        target_volume_notional=Decimal("1000"),
        target_oi_notional=Decimal("500"),
        session_hours=1,
    )
    state = _State(cycle=1)
    state.tracked_order_ids_a.add("tracked-order")
    state.pending_order_id = "tracked-order"
    stop_event = SimpleNamespace(is_set=lambda: False)

    await _ws_fill_listener(connector, config, state, stop_event)

    # Only tracked fill is consumed.
    assert state.position_a == Decimal("0.5")
    assert state.volume_a == 50.0
    assert state.total_fees_a == Decimal("0.01")

    first = state.fill_queue.get_nowait()
    second = state.fill_queue.get_nowait()
    assert isinstance(first, OrderFill)
    assert first.id == "fill-tracked"
    assert second == ("terminal", "tracked-order")
    assert state.tracked_order_ids_a == set()
