from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Any

from fastapi import WebSocket


@dataclass
class TradingSnapshot:
    seq: int
    orders: list[dict[str, Any]]
    positions: list[dict[str, Any]]
    timestamp: float


class TradingStreamBroker:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._subscribers: dict[str, set[WebSocket]] = {}
        self._snapshots: dict[str, TradingSnapshot] = {}

    async def subscribe(self, credential_id: str, websocket: WebSocket) -> None:
        async with self._lock:
            subscribers = self._subscribers.setdefault(credential_id, set())
            subscribers.add(websocket)

    async def unsubscribe(self, credential_id: str, websocket: WebSocket) -> None:
        async with self._lock:
            subscribers = self._subscribers.get(credential_id)
            if not subscribers:
                return
            subscribers.discard(websocket)
            if not subscribers:
                self._subscribers.pop(credential_id, None)

    async def clear_snapshot(self, credential_id: str) -> None:
        async with self._lock:
            self._snapshots.pop(credential_id, None)

    async def publish(self, credential_id: str, event: dict[str, Any]) -> None:
        payload = self._apply_event(credential_id, event)
        await self._broadcast(credential_id, payload)

    def snapshot_payload(self, credential_id: str) -> dict[str, Any] | None:
        snapshot = self._snapshots.get(credential_id)
        if not snapshot:
            return None
        return {
            "type": "snapshot",
            "credential_id": credential_id,
            "seq": snapshot.seq,
            "timestamp": snapshot.timestamp,
            "orders": snapshot.orders,
            "positions": snapshot.positions,
        }

    def _next_seq(self, credential_id: str, incoming_seq: int | None) -> int:
        current = self._snapshots.get(credential_id)
        if incoming_seq is not None:
            return incoming_seq
        if not current:
            return 1
        return current.seq + 1

    def _apply_event(self, credential_id: str, event: dict[str, Any]) -> dict[str, Any]:
        event_type = str(event.get("type", "")).strip()
        if not event_type:
            return {
                "type": "error",
                "credential_id": credential_id,
                "message": "Missing event type",
                "timestamp": time.time(),
            }

        incoming_seq = event.get("seq")
        seq = self._next_seq(credential_id, incoming_seq if isinstance(incoming_seq, int) else None)
        timestamp = float(event.get("timestamp") or time.time())

        if event_type == "snapshot":
            orders = list(event.get("orders") or [])
            positions = list(event.get("positions") or [])
            self._snapshots[credential_id] = TradingSnapshot(
                seq=seq,
                orders=orders,
                positions=positions,
                timestamp=timestamp,
            )
            return {
                "type": "snapshot",
                "credential_id": credential_id,
                "seq": seq,
                "timestamp": timestamp,
                "orders": orders,
                "positions": positions,
            }

        snapshot = self._snapshots.get(credential_id)
        if not snapshot:
            snapshot = TradingSnapshot(seq=0, orders=[], positions=[], timestamp=timestamp)
            self._snapshots[credential_id] = snapshot

        if event_type.startswith("order."):
            self._apply_order_event(snapshot, event_type, event)
        elif event_type.startswith("position."):
            self._apply_position_event(snapshot, event_type, event)

        snapshot.seq = seq
        snapshot.timestamp = timestamp

        payload = dict(event)
        payload["seq"] = seq
        payload["timestamp"] = timestamp
        payload["credential_id"] = credential_id
        return payload

    _TERMINAL_ORDER_STATUSES = frozenset({"filled", "canceled", "rejected"})

    def _apply_order_event(
        self, snapshot: TradingSnapshot, event_type: str, event: dict[str, Any]
    ) -> None:
        order = event.get("order")
        if event_type == "order.upsert" and isinstance(order, dict):
            order_id = str(order.get("id"))
            if not order_id:
                return
            status = str(order.get("status", "")).lower()
            if status in self._TERMINAL_ORDER_STATUSES:
                # Terminal orders are no longer open — remove from snapshot
                snapshot.orders = [
                    item for item in snapshot.orders
                    if str(item.get("id")) != order_id
                ]
                return
            existing = {str(item.get("id")): item for item in snapshot.orders}
            existing[order_id] = order
            snapshot.orders = list(existing.values())
            return
        if event_type == "order.cancel":
            order_id = event.get("order_id")
            if not order_id:
                return
            snapshot.orders = [
                item for item in snapshot.orders if str(item.get("id")) != str(order_id)
            ]

    def _apply_position_event(
        self, snapshot: TradingSnapshot, event_type: str, event: dict[str, Any]
    ) -> None:
        position = event.get("position")
        if event_type == "position.upsert" and isinstance(position, dict):
            position_id = str(position.get("id"))
            if not position_id:
                return
            existing = {str(item.get("id")): item for item in snapshot.positions}
            existing[position_id] = position
            snapshot.positions = list(existing.values())
            return
        if event_type == "position.close":
            position_id = event.get("position_id")
            if not position_id:
                return
            snapshot.positions = [
                item
                for item in snapshot.positions
                if str(item.get("id")) != str(position_id)
            ]

    async def _broadcast(self, credential_id: str, payload: dict[str, Any]) -> None:
        subscribers = list(self._subscribers.get(credential_id, set()))
        if not subscribers:
            return
        to_remove: list[WebSocket] = []
        for websocket in subscribers:
            try:
                await websocket.send_json(payload)
            except Exception:
                to_remove.append(websocket)
        if to_remove:
            async with self._lock:
                active = self._subscribers.get(credential_id, set())
                for websocket in to_remove:
                    active.discard(websocket)


trading_stream = TradingStreamBroker()
