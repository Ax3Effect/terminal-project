from __future__ import annotations

import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

from app.exchanges.types import OrderSide
from app.mm_service.trading_streaming import (
    _is_ws_account,
    _intent_matches_scope,
    _reconcile_open_orders_snapshot,
)
from app.models import OrderIntent, OrderStatus


class _FakeSession:
    def __init__(self, intents: list[OrderIntent]) -> None:
        self._intents = intents
        self.added: list[OrderIntent] = []

    def exec(self, _statement):  # noqa: ANN001
        return self._intents

    def add(self, intent: OrderIntent) -> None:
        self.added.append(intent)


def _make_intent(
    *,
    strategy_id: uuid.UUID,
    exchange_id: uuid.UUID,
    market: str,
    status: OrderStatus = OrderStatus.SUBMITTED,
    exchange_order_id: str | None = None,
    external_order_id: str | None = None,
) -> OrderIntent:
    return OrderIntent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market=market,
        side=OrderSide.BUY,
        status=status,
        exchange_order_id=exchange_order_id,
        external_order_id=external_order_id,
    )


def test_intent_matches_scope_base_and_dex() -> None:
    assert _intent_matches_scope("ETH-USD", "")
    assert _intent_matches_scope("ETH-USD", "base")
    assert not _intent_matches_scope("cash:USA500-USD", "")
    assert _intent_matches_scope("cash:USA500-USD", "cash")
    assert not _intent_matches_scope("crypto:BTC-USD", "cash")


def test_reconcile_empty_base_snapshot_cancels_only_base_scope() -> None:
    strategy_id = uuid.uuid4()
    exchange_id = uuid.uuid4()
    timestamp = datetime.now(timezone.utc)

    base_intent = _make_intent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market="ETH-USD",
        exchange_order_id="ex-base-1",
    )
    dex_intent = _make_intent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market="cash:USA500-USD",
        exchange_order_id="ex-dex-1",
    )
    session = _FakeSession([base_intent, dex_intent])

    canceled = _reconcile_open_orders_snapshot(
        session,
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        orders=[],
        snapshot_scope="",
        timestamp=timestamp,
    )

    assert canceled == ["ex-base-1"]
    assert base_intent.status == OrderStatus.CANCELED
    assert base_intent.timestamp == timestamp
    assert dex_intent.status == OrderStatus.SUBMITTED


def test_reconcile_keeps_orders_present_by_exchange_or_client_id() -> None:
    strategy_id = uuid.uuid4()
    exchange_id = uuid.uuid4()
    timestamp = datetime.now(timezone.utc)

    by_exchange = _make_intent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market="ETH-USD",
        exchange_order_id="ex-1",
        external_order_id="client-1",
    )
    by_client = _make_intent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market="ETH-USD",
        exchange_order_id=None,
        external_order_id="client-2",
    )
    session = _FakeSession([by_exchange, by_client])
    orders = [
        SimpleNamespace(id="ex-1", client_order_id="something-else"),
        SimpleNamespace(id=None, client_order_id="client-2"),
    ]

    canceled = _reconcile_open_orders_snapshot(
        session,
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        orders=orders,
        snapshot_scope=None,
        timestamp=timestamp,
    )

    assert canceled == []
    assert by_exchange.status == OrderStatus.SUBMITTED
    assert by_client.status == OrderStatus.SUBMITTED


def test_reconcile_uses_intent_id_fallback_for_cancel_event() -> None:
    strategy_id = uuid.uuid4()
    exchange_id = uuid.uuid4()
    timestamp = datetime.now(timezone.utc)

    orphan = _make_intent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market="ETH-USD",
        exchange_order_id=None,
        external_order_id=None,
    )
    session = _FakeSession([orphan])

    canceled = _reconcile_open_orders_snapshot(
        session,
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        orders=[],
        snapshot_scope=None,
        timestamp=timestamp,
    )

    assert canceled == [str(orphan.id)]
    assert orphan.status == OrderStatus.CANCELED


def test_ws_account_gate_matches_terminal_stream_support() -> None:
    assert _is_ws_account("extended") is True
    assert _is_ws_account("hyperliquid") is True
    assert _is_ws_account("ethereal") is False
    assert _is_ws_account("variational-omni") is False
