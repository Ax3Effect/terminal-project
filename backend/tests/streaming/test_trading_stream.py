from __future__ import annotations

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


def test_missing_type_returns_error_without_snapshot() -> None:
    broker = TradingStreamBroker()
    payload = broker._apply_event("cred-5", {})
    assert payload["type"] == "error"
    snapshot = broker.snapshot_payload("cred-5")
    assert snapshot["seq"] == 0
