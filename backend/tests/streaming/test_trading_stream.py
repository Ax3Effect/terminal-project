from __future__ import annotations

import asyncio

from app.streaming.trading import TradingStreamBroker


def test_snapshot_sets_seq_and_state() -> None:
    broker = TradingStreamBroker()
    payload = broker._apply_event(
        "cred-1",
        {
            "type": "snapshot",
            "seq": 10,
            "orders": [{"id": "order-1"}],
            "positions": [{"id": "pos-1"}],
        },
    )
    assert payload["type"] == "snapshot"
    assert payload["seq"] == 10
    snapshot = broker.snapshot_payload("cred-1")
    assert snapshot["seq"] == 10
    assert snapshot["orders"] == [{"id": "order-1"}]
    assert snapshot["positions"] == [{"id": "pos-1"}]


def test_seq_increments_without_incoming_seq() -> None:
    broker = TradingStreamBroker()
    first = broker._apply_event(
        "cred-2",
        {"type": "order.upsert", "order": {"id": "order-1"}},
    )
    second = broker._apply_event(
        "cred-2",
        {"type": "order.upsert", "order": {"id": "order-2"}},
    )
    assert first["seq"] == 1
    assert second["seq"] == 2


def test_order_upsert_and_cancel_update_snapshot() -> None:
    broker = TradingStreamBroker()
    broker._apply_event(
        "cred-3",
        {"type": "snapshot", "orders": [], "positions": []},
    )
    broker._apply_event(
        "cred-3",
        {"type": "order.upsert", "order": {"id": "order-1", "market": "BTC-USD"}},
    )
    snapshot = broker.snapshot_payload("cred-3")
    assert len(snapshot["orders"]) == 1
    broker._apply_event(
        "cred-3",
        {"type": "order.cancel", "order_id": "order-1"},
    )
    snapshot = broker.snapshot_payload("cred-3")
    assert snapshot["orders"] == []


def test_position_upsert_and_close_update_snapshot() -> None:
    broker = TradingStreamBroker()
    broker._apply_event(
        "cred-4",
        {"type": "snapshot", "orders": [], "positions": []},
    )
    broker._apply_event(
        "cred-4",
        {"type": "position.upsert", "position": {"id": "pos-1", "market": "ETH-USD"}},
    )
    snapshot = broker.snapshot_payload("cred-4")
    assert len(snapshot["positions"]) == 1
    broker._apply_event(
        "cred-4",
        {"type": "position.close", "position_id": "pos-1"},
    )
    snapshot = broker.snapshot_payload("cred-4")
    assert snapshot["positions"] == []


def test_fill_upsert_advances_seq_without_mutating_snapshot() -> None:
    broker = TradingStreamBroker()
    broker._apply_event(
        "cred-fill",
        {"type": "snapshot", "orders": [{"id": "order-1"}], "positions": []},
    )

    payload = broker._apply_event(
        "cred-fill",
        {
            "type": "fill.upsert",
            "fill": {"id": "fill-1", "order_id": "order-1", "market": "BTC-USD"},
        },
    )

    assert payload["type"] == "fill.upsert"
    assert payload["seq"] == 2
    snapshot = broker.snapshot_payload("cred-fill")
    assert snapshot["orders"] == [{"id": "order-1"}]
    assert snapshot["positions"] == []


def test_missing_type_returns_error_without_snapshot() -> None:
    broker = TradingStreamBroker()
    payload = broker._apply_event("cred-5", {})
    assert payload["type"] == "error"
    assert broker.snapshot_payload("cred-5") is None


def test_clear_snapshot_removes_cached_state() -> None:
    broker = TradingStreamBroker()
    broker._apply_event(
        "cred-clear",
        {"type": "snapshot", "orders": [{"id": "order-1"}], "positions": []},
    )

    asyncio.run(broker.clear_snapshot("cred-clear"))

    assert broker.snapshot_payload("cred-clear") is None
