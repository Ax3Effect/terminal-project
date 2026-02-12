from __future__ import annotations

import asyncio
from decimal import Decimal
from types import SimpleNamespace

import pytest

from app.exchanges.extended import ExtendedExchangeConnector
from app.exchanges.types import (
    ExtendedExchangeCredentials,
    Market,
    OrderRequest,
    OrderSide,
    OrderType,
    Ticker,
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


def test_apply_price_rules_rounds_by_side() -> None:
    assert ExtendedExchangeConnector._apply_price_rules(
        price=Decimal("100.123"),
        tick_size=Decimal("0.05"),
        side=OrderSide.BUY,
    ) == Decimal("100.15")
    assert ExtendedExchangeConnector._apply_price_rules(
        price=Decimal("100.123"),
        tick_size=Decimal("0.05"),
        side=OrderSide.SELL,
    ) == Decimal("100.10")


class _FakeTradingClient:
    def __init__(self) -> None:
        self.place_order_calls: list[dict[str, object]] = []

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


def test_place_order_market_uses_ioc_limit_submission() -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_load_markets() -> list[object]:
        return []

    async def _fake_get_ticker(_: str) -> Ticker:
        return Ticker(
            market="BTC-USD",
            last_price=Decimal("50000"),
            bid=Decimal("49990"),
            ask=Decimal("50010"),
        )

    connector._load_markets = _fake_load_markets  # type: ignore[method-assign]
    connector.get_ticker = _fake_get_ticker  # type: ignore[method-assign]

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

    from x10.perpetual.orders import OrderSide as X10OrderSide
    from x10.perpetual.orders import TimeInForce as X10TimeInForce

    assert len(client.place_order_calls) == 1
    assert client.place_order_calls[0]["market_name"] == "BTC-USD"
    assert client.place_order_calls[0]["amount_of_synthetic"] == Decimal("0.01")
    assert client.place_order_calls[0]["price"] == Decimal("50385.075")
    assert client.place_order_calls[0]["side"] == X10OrderSide.BUY
    assert client.place_order_calls[0]["post_only"] is False
    assert client.place_order_calls[0]["time_in_force"] == X10TimeInForce.IOC
    assert placed.id == "limit-order-1"
    assert placed.order_type == OrderType.MARKET
    assert placed.time_in_force == TimeInForce.IOC
    assert placed.price == Decimal("50385.075")


def test_place_order_market_retries_with_wider_slippage() -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_load_markets() -> list[object]:
        return []

    async def _fake_get_ticker(_: str) -> Ticker:
        return Ticker(
            market="BTC-USD",
            last_price=Decimal("100"),
            bid=Decimal("99"),
            ask=Decimal("100"),
        )

    attempt_prices: list[Decimal] = []

    async def _fake_place_order(**kwargs: object) -> object:
        price = kwargs["price"]
        assert isinstance(price, Decimal)
        attempt_prices.append(price)
        if len(attempt_prices) == 1:
            raise RuntimeError("There is no liquidity at that price")
        return SimpleNamespace(
            data=SimpleNamespace(id="market-order-2"),
            model_dump=lambda: {"order": {"id": "market-order-2"}},
        )

    connector._load_markets = _fake_load_markets  # type: ignore[method-assign]
    connector.get_ticker = _fake_get_ticker  # type: ignore[method-assign]
    client.place_order = _fake_place_order  # type: ignore[method-assign]

    placed = asyncio.run(
        connector.place_order(
            OrderRequest(
                market="BTC-USD",
                side=OrderSide.BUY,
                order_type=OrderType.MARKET,
                size=Decimal("0.01"),
            )
        )
    )

    assert client.place_order_calls == []
    assert attempt_prices == [Decimal("100.7500"), Decimal("101.00")]
    assert placed.id == "market-order-2"
    assert placed.time_in_force == TimeInForce.IOC
    assert placed.price == Decimal("101.00")


def test_place_order_limit_accepts_camelcase_tpsl_payload() -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_load_markets() -> list[object]:
        return []

    connector._load_markets = _fake_load_markets  # type: ignore[method-assign]

    order = OrderRequest.model_validate(
        {
            "market": "BTC-USD",
            "side": "buy",
            "order_type": "limit",
            "price": "50010",
            "size": "0.02",
            "tpSlType": "ORDER",
            "takeProfit": {
                "triggerPrice": "51000",
                "triggerPriceType": "LAST",
            },
            "stopLoss": {
                "triggerPrice": "49000",
                "triggerPriceType": "LAST",
                "price": "48950",
                "priceType": "LIMIT",
            },
        }
    )

    placed = asyncio.run(connector.place_order(order))

    from x10.perpetual.orders import (
        OrderPriceType as X10OrderPriceType,
        OrderTpslType as X10OrderTpslType,
        OrderTriggerPriceType as X10OrderTriggerPriceType,
    )

    assert len(client.place_order_calls) == 1
    call = client.place_order_calls[0]
    take_profit = call["take_profit"]
    stop_loss = call["stop_loss"]
    assert call["tp_sl_type"] == X10OrderTpslType.ORDER
    assert take_profit is not None
    assert stop_loss is not None
    assert take_profit.trigger_price == Decimal("51000")
    assert take_profit.trigger_price_type == X10OrderTriggerPriceType.LAST
    assert take_profit.price == Decimal("51000")
    assert take_profit.price_type == X10OrderPriceType.LIMIT
    assert stop_loss.trigger_price == Decimal("49000")
    assert stop_loss.trigger_price_type == X10OrderTriggerPriceType.LAST
    assert stop_loss.price == Decimal("48950")
    assert stop_loss.price_type == X10OrderPriceType.LIMIT
    assert placed.id == "limit-order-1"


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
    assert client.place_order_calls[0]["time_in_force"] == X10TimeInForce.GTT
    assert placed.id == "limit-order-1"
    assert placed.order_type == OrderType.LIMIT
    assert placed.time_in_force == TimeInForce.GTC


def test_place_order_limit_normalizes_price_to_tick_size() -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_load_markets() -> list[Market]:
        return [
            Market(
                symbol="BTC-USD",
                base_asset="BTC",
                quote_asset="USD",
                tick_size=Decimal("0.1"),
                lot_size=Decimal("0.001"),
                raw={},
            )
        ]

    connector._load_markets = _fake_load_markets  # type: ignore[method-assign]

    placed = asyncio.run(
        connector.place_order(
            OrderRequest(
                market="BTC-USD",
                side=OrderSide.SELL,
                order_type=OrderType.LIMIT,
                price=Decimal("50010.123456"),
                size=Decimal("0.02"),
            )
        )
    )

    assert len(client.place_order_calls) == 1
    assert client.place_order_calls[0]["price"] == Decimal("50010.1")
    assert placed.price == Decimal("50010.1")
