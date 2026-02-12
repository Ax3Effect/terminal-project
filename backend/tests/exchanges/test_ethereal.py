from __future__ import annotations

import asyncio
from decimal import Decimal
from types import SimpleNamespace

from app.exchanges.ethereal import EtherealExchangeConnector
from app.exchanges.types import (
    EtherealExchangeCredentials,
    OrderRequest,
    OrderSide,
    OrderType,
    StopType,
)


class _FakeEtherealClient:
    def __init__(self) -> None:
        self.chain = SimpleNamespace(address="0x1111111111111111111111111111111111111111")
        self.prepare_order_calls: list[dict[str, object]] = []

    async def prepare_order(self, **kwargs: object) -> dict[str, object]:
        self.prepare_order_calls.append(kwargs)
        return {"prepared": True}

    async def submit_order(self, _payload: object) -> object:
        return SimpleNamespace(
            id="eth-order-1",
            result=SimpleNamespace(value="Ok"),
            filled=Decimal("0"),
            model_dump=lambda: {"id": "eth-order-1"},
        )


def _connector_with_fake_client() -> tuple[EtherealExchangeConnector, _FakeEtherealClient]:
    connector = EtherealExchangeConnector(
        credentials=EtherealExchangeCredentials(
            api_key="k",
            api_secret=None,
            address="0x1111111111111111111111111111111111111111",
            private_key="0x59c6995e998f97a5a0044966f094538e8f7f5f1f4be5dbb6204fe51296170827",
            subaccount_name="0x7072696d61727900000000000000000000000000000000000000000000000000",
            subaccount_id="sub-1",
            network="mainnet",
        )
    )
    client = _FakeEtherealClient()
    connector._client = client
    return connector, client


def test_order_request_accepts_camelcase_stop_fields() -> None:
    order = OrderRequest.model_validate(
        {
            "market": "ETH-USD",
            "side": "sell",
            "order_type": "market",
            "size": "0.02",
            "reduce_only": True,
            "stopPrice": "1900.55",
            "stopType": 1,
        }
    )
    assert order.stop_price == Decimal("1900.55")
    assert order.stop_type == StopType.STOP_LOSS


def test_place_order_market_stop_passes_stop_fields_to_prepare_order() -> None:
    connector, client = _connector_with_fake_client()

    async def _fake_resolve_product(_: str) -> object:
        return SimpleNamespace(
            onchain_id=1,
            min_quantity=Decimal("0.001"),
            lot_size=Decimal("0.001"),
            tick_size=Decimal("0.1"),
            min_price=Decimal("1"),
            max_price=Decimal("1000000"),
        )

    async def _fake_resolve_subaccount() -> tuple[str, str]:
        return ("sub-1", "0x7072696d61727900000000000000000000000000000000000000000000000000")

    connector.assert_signing_ready = lambda: None  # type: ignore[method-assign]
    connector._resolve_product = _fake_resolve_product  # type: ignore[method-assign]
    connector._resolve_subaccount = _fake_resolve_subaccount  # type: ignore[method-assign]
    connector._resolve_signer = lambda: "0x1111111111111111111111111111111111111111"  # type: ignore[method-assign]

    placed = asyncio.run(
        connector.place_order(
            OrderRequest(
                market="ETH-USD",
                side=OrderSide.SELL,
                order_type=OrderType.MARKET,
                size=Decimal("0.025"),
                reduce_only=True,
                stop_price=Decimal("1900.59"),
                stop_type=StopType.STOP_LOSS,
            )
        )
    )

    assert len(client.prepare_order_calls) == 1
    call = client.prepare_order_calls[0]
    assert call["order_type"] == "MARKET"
    assert call["stop_type"] == 1
    # Stop prices are normalized to market tick-size.
    assert call["stop_price"] == Decimal("1900.5")
    assert call["reduce_only"] is True
    assert placed.id == "eth-order-1"
    assert placed.order_type == OrderType.MARKET
