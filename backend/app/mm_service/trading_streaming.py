"""Per-credential WebSocket account streaming for live-stream-capable exchanges.

TradingAccountStreamer replaces REST polling for exchanges that support
the terminal trading stream end-to-end.

Non-streamed exchanges continue to be handled by
TradingSnapshotPoller as before.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Any

from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app.core.db import engine
from app.exchanges.catalog import uses_live_account_stream
from app.exchanges.service import ExchangeService
from app.exchanges.types import AccountStreamUpdate
from app.models import OrderIntent, OrderStatus, Strategy
from app.mm_service.orders import invalidate_history_cache_for_credential
from app.mm_service.trading_polling import (
    PollTarget,
    _insert_positions,
    _serialize,
    _upsert_fills,
    _upsert_orders,
)
from app.mm_service.trading_stream import trading_stream_client

logger = logging.getLogger("app.mm_service.trading_streaming")


def _is_ws_account(slug: str) -> bool:
    return uses_live_account_stream(slug)


def _intent_matches_scope(market: str, scope: str | None) -> bool:
    """Return True if a strategy market belongs to the given HL openOrders scope."""
    if scope is None:
        return True
    scope_norm = str(scope).strip().lower()
    market_norm = str(market or "").strip().lower()
    if not market_norm:
        return False
    # Base-perp scope is "" (or "base"): only non-dex symbols (no prefix "dex:")
    if scope_norm in {"", "base"}:
        return ":" not in market_norm
    return market_norm.startswith(f"{scope_norm}:")


def _reconcile_open_orders_snapshot(
    session: Session,
    *,
    strategy_id: Any,
    exchange_id: Any,
    orders: list[Any],
    snapshot_scope: str | None,
    timestamp: datetime,
) -> list[str]:
    """Mark missing open intents as canceled for a scoped openOrders snapshot."""
    snapshot_order_ids = {
        str(order.id)
        for order in orders
        if getattr(order, "id", None) is not None and str(order.id) != ""
    }
    snapshot_client_ids = {
        str(order.client_order_id)
        for order in orders
        if getattr(order, "client_order_id", None)
    }

    statement = (
        select(OrderIntent)
        .where(OrderIntent.strategy_id == strategy_id)
        .where(OrderIntent.exchange_id == exchange_id)
        .where(OrderIntent.status.in_((OrderStatus.QUEUED, OrderStatus.SUBMITTED)))
    )
    intents = list(session.exec(statement))
    canceled_order_ids: list[str] = []
    for intent in intents:
        if not _intent_matches_scope(intent.market, snapshot_scope):
            continue
        is_present = False
        if intent.exchange_order_id and intent.exchange_order_id in snapshot_order_ids:
            is_present = True
        elif intent.external_order_id and intent.external_order_id in snapshot_client_ids:
            is_present = True
        if is_present:
            continue
        intent.status = OrderStatus.CANCELED
        intent.timestamp = timestamp
        session.add(intent)
        canceled_order_ids.append(
            intent.exchange_order_id or intent.external_order_id or str(intent.id)
        )
    return canceled_order_ids


class _AccountCache:
    """In-memory cache of latest WS account data per credential."""

    __slots__ = ("orders", "positions", "balances", "updated_at", "positions_seeded", "orders_seeded")

    def __init__(self) -> None:
        self.orders: list[dict[str, Any]] = []
        self.positions: list[dict[str, Any]] = []
        self.balances: list[dict[str, Any]] = []
        self.updated_at: float = 0.0
        self.positions_seeded: bool = False
        self.orders_seeded: bool = False


class TradingAccountStreamer:
    """Manages per-credential WS streaming tasks for live-stream accounts."""

    def __init__(self) -> None:
        self._tasks: dict[str, asyncio.Task] = {}
        self._stop_events: dict[str, asyncio.Event] = {}
        self._cache: dict[str, _AccountCache] = {}

    def get_cached_snapshot(self, credential_id: str) -> dict[str, Any] | None:
        """Return cached orders+positions+balances, or None if not seeded yet."""
        import time as _time

        entry = self._cache.get(credential_id)
        if entry is None or not entry.orders_seeded:
            return None
        # positions_seeded may stay False if user has no positions
        # (clearinghouseState WS skips empty positions). After 5s of
        # having orders, treat empty positions as valid.
        if not entry.positions_seeded:
            if _time.monotonic() - entry.updated_at < 5.0:
                return None
        return {
            "orders": entry.orders,
            "positions": entry.positions,
            "balances": entry.balances,
            "updated_at": entry.updated_at,
        }

    def _update_cache(self, cred_id: str, update: AccountStreamUpdate) -> None:
        """Update in-memory cache from a WS AccountStreamUpdate."""
        import time as _time

        entry = self._cache.get(cred_id)
        if entry is None:
            entry = _AccountCache()
            self._cache[cred_id] = entry

        if update.is_snapshot and update.snapshot_kind == "orders":
            entry.orders = [_serialize(o) for o in update.orders]
            entry.orders_seeded = True
        elif update.orders:
            # Incremental order updates
            orders_by_id = {str(o.get("id")): o for o in entry.orders}
            for o in update.orders:
                serialized = _serialize(o)
                oid = str(serialized.get("id", ""))
                status = str(serialized.get("status", "")).lower()
                if status in ("filled", "canceled", "rejected"):
                    orders_by_id.pop(oid, None)
                elif oid:
                    orders_by_id[oid] = serialized
            entry.orders = list(orders_by_id.values())

        if update.is_snapshot and update.snapshot_kind == "positions":
            entry.positions = [_serialize(p) for p in update.positions]
            entry.positions_seeded = True
        elif update.positions:
            positions_by_market = {str(p.get("market")): p for p in entry.positions}
            for p in update.positions:
                serialized = _serialize(p)
                market = str(serialized.get("market", ""))
                if market:
                    positions_by_market[market] = serialized
            entry.positions = list(positions_by_market.values())

        entry.updated_at = _time.monotonic()

    async def stop(self) -> None:
        for ev in self._stop_events.values():
            ev.set()
        if self._tasks:
            await asyncio.gather(*self._tasks.values(), return_exceptions=True)
        self._tasks.clear()
        self._stop_events.clear()

    async def sync_targets(self, targets: list[PollTarget]) -> None:
        """Called each polling cycle. Starts/stops WS tasks to match active targets."""
        ws_ids = {
            str(t.credential.id)
            for t in targets
            if _is_ws_account(t.exchange.slug)
        }

        # Stop tasks for credentials no longer in the active set
        for cred_id in list(self._tasks):
            if cred_id not in ws_ids:
                self._stop_events[cred_id].set()
                task = self._tasks.pop(cred_id)
                self._stop_events.pop(cred_id, None)
                await asyncio.shield(task)

        # Start tasks for new or dead credentials
        for target in targets:
            if not _is_ws_account(target.exchange.slug):
                continue
            cred_id = str(target.credential.id)
            if cred_id not in self._tasks or self._tasks[cred_id].done():
                stop_ev = asyncio.Event()
                self._stop_events[cred_id] = stop_ev
                self._tasks[cred_id] = asyncio.create_task(
                    self._run(target, stop_ev),
                    name=f"ws-account-{cred_id[:8]}",
                )

    async def _run(self, target: PollTarget, stop: asyncio.Event) -> None:
        cred_id = str(target.credential.id)
        service = ExchangeService()
        while not stop.is_set():
            try:
                async with service.connector_for_credential(
                    target.exchange.slug, target.credential
                ) as connector:
                    async for update in connector.subscribe_account():
                        if stop.is_set():
                            return
                        self._update_cache(cred_id, update)
                        await _process_update(cred_id, update, target)
            except Exception as exc:
                if stop.is_set():
                    return
                logger.warning(
                    "WS account stream cred=%s: %s — retry in 5s", cred_id, exc
                )
                await asyncio.sleep(5)


async def _process_update(
    cred_id: str, update: AccountStreamUpdate, target: PollTarget
) -> None:
    timestamp = datetime.now(timezone.utc)
    canceled_order_ids: list[str] = []
    should_invalidate_history = bool(update.orders or update.fills)

    with Session(engine) as session:
        if not session.get(Strategy, target.strategy_id):
            logger.debug(
                "Strategy %s deleted; skipping WS account update", target.strategy_id
            )
            return
        try:
            if update.fills:
                _upsert_fills(
                    session,
                    strategy_id=target.strategy_id,
                    exchange_id=target.exchange.id,
                    fills=update.fills,
                )
            if update.orders:
                _upsert_orders(
                    session,
                    strategy_id=target.strategy_id,
                    exchange_id=target.exchange.id,
                    orders=update.orders,
                )
            if update.is_snapshot and update.snapshot_kind == "orders":
                canceled_order_ids = _reconcile_open_orders_snapshot(
                    session,
                    strategy_id=target.strategy_id,
                    exchange_id=target.exchange.id,
                    orders=update.orders,
                    snapshot_scope=update.snapshot_scope,
                    timestamp=timestamp,
                )
            if update.positions:
                _insert_positions(
                    session,
                    strategy_id=target.strategy_id,
                    exchange_id=target.exchange.id,
                    positions=update.positions,
                    timestamp=timestamp,
                )
            session.commit()
        except IntegrityError:
            session.rollback()
            logger.debug(
                "Strategy %s deleted during WS update write, skipping",
                target.strategy_id,
            )
            return

    if should_invalidate_history:
        await invalidate_history_cache_for_credential(target.credential.id)

    for fill in update.fills:
        payload = _serialize(fill)
        payload["exchange_slug"] = target.exchange.slug
        await trading_stream_client.emit_fill_upsert(cred_id, payload)
    for o in update.orders:
        await trading_stream_client.emit_order_upsert(cred_id, _serialize(o))
    for order_id in canceled_order_ids:
        await trading_stream_client.emit_order_cancel(cred_id, order_id)
    for p in update.positions:
        await trading_stream_client.emit_position_upsert(cred_id, _serialize(p))
