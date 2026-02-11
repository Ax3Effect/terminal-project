from __future__ import annotations

import asyncio
from decimal import Decimal
from types import SimpleNamespace

import pytest

from app.exchanges.extended import ExtendedExchangeConnector
from app.exchanges.types import (
    ExtendedExchangeCredentials,
    OrderRequest,
    OrderSide,
    OrderType,
    TimeInForce,
)


def test_apply_size_rules_rounds_down() -> None:
    size = Decimal("1.23456")
    result = ExtendedExchangeConnector._apply_size_rules(
        size=size,
        min_size=Decimal("0.1"),
        step=Decimal("0.01"),
        precision=3,
    )
    assert result == Decimal("1.230")


def test_apply_size_rules_below_min_raises() -> None:
    with pytest.raises(ValueError):
        ExtendedExchangeConnector._apply_size_rules(
            size=Decimal("0.05"),
            min_size=Decimal("0.1"),
            step=Decimal("0.01"),
            precision=2,
        )


def test_apply_size_rules_zero_after_rounding_raises() -> None:
    with pytest.raises(ValueError):
        ExtendedExchangeConnector._apply_size_rules(
            size=Decimal("0.0004"),
            min_size=Decimal("0.0"),
            step=Decimal("0.001"),
            precision=6,
        )


class _FakeOrdersModule:
    def __init__(self) -> None:
        self.calls: list[object] = []

    async def place_order(self, order: object) -> object:
        self.calls.append(order)
        return SimpleNamespace(
            data=SimpleNamespace(id="market-order-1"),
            model_dump=lambda: {"order": {"id": "market-order-1"}},
        )


class _FakeTradingClient:
    def __init__(self) -> None:
        self.place_order_calls: list[dict[str, object]] = []
        self.orders = _FakeOrdersModule()
        self._PerpetualTradingClient__stark_account = object()
        self._PerpetualTradingClient__config = SimpleNamespace(starknet_domain=object())
        self._PerpetualTradingClient__markets = {"BTC-USD": object()}
        self._PerpetualTradingClient__markets_info_module = SimpleNamespace()

    async def place_order(self, **kwargs: object) -> object:
        self.place_order_calls.append(kwargs)
        return SimpleNamespace(
            data=SimpleNamespace(id="limit-order-1"),
            model_dump=lambda: {"order": {"id": "limit-order-1"}},
        )


def _connector_with_fake_client() -> tuple[ExtendedExchangeConnector, _FakeTradingClient]:
    connector = ExtendedExchangeConnector(
        credentials=ExtendedExchangeCredentials(
            api_key="k",
            api_secret=None,
            public_key="p",
            private_key="s",
            vault=1,
        )
    )
    client = _FakeTradingClient()
    connector._client = client
    return connector, client


def test_place_order_market_uses_market_type(monkeypatch: pytest.MonkeyPatch) -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_load_markets() -> list[object]:
        return []

    connector._load_markets = _fake_load_markets  # type: ignore[method-assign]

    class _SignedOrder:
        def __init__(self, *, order_type: object = "LIMIT", post_only: bool = True) -> None:
            object.__setattr__(self, "type", order_type)
            object.__setattr__(self, "post_only", post_only)

        def __setattr__(self, name: str, value: object) -> None:  # noqa: ARG002
            raise TypeError("frozen_instance")

        def model_copy(self, *, update: dict[str, object]) -> "_SignedOrder":
            return _SignedOrder(
                order_type=update.get("type", self.type),
                post_only=bool(update.get("post_only", self.post_only)),
            )

    signed_order = _SignedOrder()
    submitted_order: list[_SignedOrder] = []

    async def _capture_place_order(order: object) -> object:
        assert isinstance(order, _SignedOrder)
        client.orders.calls.append(order)
        submitted_order.append(order)
        return SimpleNamespace(
            data=SimpleNamespace(id="market-order-1"),
            model_dump=lambda: {"order": {"id": "market-order-1"}},
        )

    client.orders.place_order = _capture_place_order  # type: ignore[method-assign]

    def _fake_create_order_object(**_: object) -> _SignedOrder:
        return signed_order

    monkeypatch.setattr(
        "x10.perpetual.order_object.create_order_object",
        _fake_create_order_object,
    )

    placed = asyncio.run(
        connector.place_order(
            OrderRequest(
                market="BTC-USD",
                side=OrderSide.BUY,
                order_type=OrderType.MARKET,
                price=Decimal("50000"),
                size=Decimal("0.01"),
            )
        )
    )

    from x10.perpetual.orders import OrderType as X10OrderType

    assert client.place_order_calls == []
    assert len(client.orders.calls) == 1
    assert len(submitted_order) == 1
    assert submitted_order[0].type == X10OrderType.MARKET
    assert submitted_order[0].post_only is False
    assert placed.id == "market-order-1"
    assert placed.order_type == OrderType.MARKET
    assert placed.time_in_force == TimeInForce.GTC


def test_place_order_limit_uses_sdk_place_order() -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_load_markets() -> list[object]:
        return []

    connector._load_markets = _fake_load_markets  # type: ignore[method-assign]

    placed = asyncio.run(
        connector.place_order(
            OrderRequest(
                market="BTC-USD",
                side=OrderSide.SELL,
                order_type=OrderType.LIMIT,
                price=Decimal("50010"),
                size=Decimal("0.02"),
            )
        )
    )

    from x10.perpetual.orders import TimeInForce as X10TimeInForce

    assert len(client.place_order_calls) == 1
    assert client.orders.calls == []
    assert client.place_order_calls[0]["time_in_force"] == X10TimeInForce.GTT
    assert placed.id == "limit-order-1"
    assert placed.order_type == OrderType.LIMIT
    assert placed.time_in_force == TimeInForce.GTC
