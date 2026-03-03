from __future__ import annotations

import asyncio
import contextlib
import logging
import uuid
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

from sqlmodel import Session, select

from app.core.db import engine
from app.exchanges.catalog import get_exchange_seed, uses_live_account_stream
from app.exchanges.service import ExchangeService
from app.exchanges.types import AccountStreamUpdate
from app.models import BotRun, BotStatus, Exchange, ExchangeCredential, Strategy
from app.streaming.trading import trading_stream

logger = logging.getLogger("app.streaming.terminal_trading")


@dataclass
class _CredentialRecord:
    credential: ExchangeCredential
    exchange: Exchange


@dataclass
class _StreamState:
    refcount: int = 0
    init_task: asyncio.Task[None] | None = None
    runner: asyncio.Task[None] | None = None


def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump(mode="json")
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


def _serialize_order(order: Any) -> dict[str, Any]:
    payload = _serialize(order)
    if payload.get("id") is None and payload.get("client_order_id") is not None:
        payload["id"] = str(payload["client_order_id"])
    return payload


def _serialize_position(position: Any) -> dict[str, Any]:
    payload = _serialize(position)
    market = str(payload.get("market") or "").strip()
    if market and payload.get("id") is None:
        payload["id"] = market
    return payload


def _serialize_fill(fill: Any) -> dict[str, Any]:
    return _serialize(fill)


def _is_zero_position(position: dict[str, Any]) -> bool:
    raw = position.get("size")
    if raw is None:
        return False
    try:
        return Decimal(str(raw)) == 0
    except (InvalidOperation, ValueError):
        return False


def _supports_terminal_account_stream(exchange_slug: str) -> bool:
    exchange = get_exchange_seed(exchange_slug)
    if exchange is None:
        return False
    return bool(exchange["capabilities"].get("supports_ws_account"))


class TerminalTradingStreamManager:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._states: dict[str, _StreamState] = {}

    async def acquire(self, credential_id: str) -> None:
        async with self._lock:
            state = self._states.setdefault(credential_id, _StreamState())
            state.refcount += 1
            if state.init_task is None or state.init_task.done():
                state.init_task = asyncio.create_task(
                    self._initialize(credential_id),
                    name=f"terminal-trading-init-{credential_id[:8]}",
                )
            init_task = state.init_task
        try:
            await asyncio.shield(init_task)
        except Exception:
            await self.release(credential_id)
            raise

    async def release(self, credential_id: str) -> None:
        init_task: asyncio.Task[None] | None = None
        runner: asyncio.Task[None] | None = None
        async with self._lock:
            state = self._states.get(credential_id)
            if state is None:
                return
            if state.refcount > 0:
                state.refcount -= 1
            if state.refcount > 0:
                return
            init_task = state.init_task
            runner = state.runner
            self._states.pop(credential_id, None)

        current = asyncio.current_task()
        for task in (runner, init_task):
            if task is None or task.done() or task is current:
                continue
            task.cancel()
        for task in (runner, init_task):
            if task is None or task is current:
                continue
            with contextlib.suppress(asyncio.CancelledError):
                await task
        await trading_stream.clear_snapshot(credential_id)

    async def stop(self) -> None:
        async with self._lock:
            state_items = list(self._states.items())
            self._states.clear()

        tasks: list[asyncio.Task[None]] = []
        for _, state in state_items:
            if state.runner is not None:
                tasks.append(state.runner)
            if state.init_task is not None:
                tasks.append(state.init_task)
        for task in tasks:
            if task.done():
                continue
            task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await task
        for credential_id, _ in state_items:
            await trading_stream.clear_snapshot(credential_id)

    async def _initialize(self, credential_id: str) -> None:
        record = await asyncio.to_thread(self._load_credential_record, credential_id)
        await self._seed_snapshot(record)
        if not _supports_terminal_account_stream(record.exchange.slug):
            return
        is_mm_bot_managed = await asyncio.to_thread(
            self._is_live_mm_bot_managed,
            record.credential,
            record.exchange,
        )
        if is_mm_bot_managed:
            return

        async with self._lock:
            state = self._states.get(credential_id)
            if state is None or state.refcount <= 0:
                return
            if state.runner is not None and not state.runner.done():
                return
            state.runner = asyncio.create_task(
                self._run_stream(record),
                name=f"terminal-trading-runner-{credential_id[:8]}",
            )

    def _load_credential_record(self, credential_id: str) -> _CredentialRecord:
        credential_uuid = uuid.UUID(str(credential_id))
        with Session(engine) as session:
            result = session.exec(
                select(ExchangeCredential, Exchange)
                .join(Exchange, Exchange.id == ExchangeCredential.exchange_id)
                .where(ExchangeCredential.id == credential_uuid)
            ).first()
            if result is None:
                raise LookupError(f"Credential {credential_id} not found")
            credential, exchange = result
            return _CredentialRecord(credential=credential, exchange=exchange)

    def _is_live_mm_bot_managed(
        self,
        credential: ExchangeCredential,
        exchange: Exchange,
    ) -> bool:
        if not uses_live_account_stream(exchange.slug):
            return False
        with Session(engine) as session:
            strategies = session.exec(
                select(Strategy)
                .join(BotRun, BotRun.strategy_id == Strategy.id)
                .where(BotRun.status == BotStatus.RUNNING)
                .where(Strategy.user_id == credential.user_id)
                .where(Strategy.exchange_id == exchange.id)
            ).all()
            fallback_credential = session.exec(
                select(ExchangeCredential)
                .where(ExchangeCredential.user_id == credential.user_id)
                .where(ExchangeCredential.exchange_id == exchange.id)
            ).first()
        fallback_credential_id = (
            fallback_credential.id if fallback_credential is not None else None
        )
        for strategy in strategies:
            if strategy.credential_id == credential.id:
                return True
            if strategy.credential_id is None and fallback_credential_id == credential.id:
                return True
        return False

    async def _seed_snapshot(self, record: _CredentialRecord) -> None:
        service = ExchangeService()
        try:
            async with service.connector_for_credential(
                record.exchange.slug, record.credential
            ) as connector:
                await self._refresh_snapshot_from_connector(
                    str(record.credential.id), connector
                )
        except Exception as exc:
            logger.warning(
                "Terminal trading snapshot init failed cred=%s exchange=%s: %s",
                record.credential.id,
                record.exchange.slug,
                exc,
            )

    async def _refresh_snapshot_from_connector(
        self,
        credential_id: str,
        connector: Any,
    ) -> None:
        orders: list[dict[str, Any]] = []
        positions: list[dict[str, Any]] = []
        snapshot_failed = False
        try:
            raw_orders = await connector.get_open_orders()
            orders = [_serialize_order(order) for order in raw_orders]
        except Exception as exc:
            logger.warning(
                "Terminal trading snapshot open-orders failed cred=%s: %s",
                credential_id,
                exc,
            )
            snapshot_failed = True
        try:
            raw_positions = await connector.get_positions()
            positions = [_serialize_position(position) for position in raw_positions]
        except Exception as exc:
            logger.warning(
                "Terminal trading snapshot positions failed cred=%s: %s",
                credential_id,
                exc,
            )
            snapshot_failed = True
        if snapshot_failed and not orders and not positions:
            return

        await trading_stream.publish(
            credential_id,
            {
                "type": "snapshot",
                "orders": orders,
                "positions": positions,
            },
        )

    async def _run_stream(self, record: _CredentialRecord) -> None:
        credential_id = str(record.credential.id)
        exchange_slug = record.exchange.slug
        service = ExchangeService()
        while True:
            try:
                async with service.connector_for_credential(
                    exchange_slug, record.credential
                ) as connector:
                    async for update in connector.subscribe_account():
                        await self._publish_update(credential_id, connector, update)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "Terminal trading stream retry cred=%s exchange=%s: %s",
                    credential_id,
                    exchange_slug,
                    exc,
                )
                await asyncio.sleep(5)

    async def _publish_update(
        self,
        credential_id: str,
        connector: Any,
        update: AccountStreamUpdate,
    ) -> None:
        publish_order_upserts = True
        publish_position_updates = True
        if update.is_snapshot:
            current = trading_stream.snapshot_payload(credential_id) or {}
            next_orders = current.get("orders") or []
            next_positions = current.get("positions") or []
            if update.snapshot_kind in (None, "orders"):
                next_orders = [_serialize_order(order) for order in update.orders]
                publish_order_upserts = False
            if update.snapshot_kind in (None, "positions"):
                next_positions = [
                    _serialize_position(position) for position in update.positions
                ]
                publish_position_updates = False
            await trading_stream.publish(
                credential_id,
                {
                    "type": "snapshot",
                    "orders": list(next_orders),
                    "positions": list(next_positions),
                },
            )

        if publish_order_upserts:
            for order in update.orders:
                await trading_stream.publish(
                    credential_id,
                    {
                        "type": "order.upsert",
                        "order": _serialize_order(order),
                    },
                )

        for fill in update.fills:
            await trading_stream.publish(
                credential_id,
                {
                    "type": "fill.upsert",
                    "fill": _serialize_fill(fill),
                },
            )
        if update.fills and not update.positions and not update.is_snapshot:
            await self._refresh_snapshot_from_connector(credential_id, connector)

        if publish_position_updates:
            for position in update.positions:
                payload = _serialize_position(position)
                if _is_zero_position(payload):
                    position_id = str(payload.get("id") or "").strip()
                    if position_id:
                        await trading_stream.publish(
                            credential_id,
                            {
                                "type": "position.close",
                                "position_id": position_id,
                            },
                        )
                    continue
                await trading_stream.publish(
                    credential_id,
                    {
                        "type": "position.upsert",
                        "position": payload,
                    },
                )


terminal_trading_stream = TerminalTradingStreamManager()
