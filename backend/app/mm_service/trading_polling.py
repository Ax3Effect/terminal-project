from __future__ import annotations

import asyncio
import logging
import time
import uuid
from decimal import Decimal
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterable

from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.exchanges.catalog import uses_live_account_stream
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.exchanges.types import Order as ExchangeOrder
from app.exchanges.types import OrderFill as ExchangeFill
from app.exchanges.types import OrderSide as ExchangeOrderSide
from app.exchanges.types import OrderStatus as ExchangeOrderStatus
from app.exchanges.types import Position as ExchangePosition
from app.models import (
    BotRun,
    BotStatus,
    Exchange,
    ExchangeCredential,
    EquitySnapshot,
    OrderFill,
    OrderIntent,
    OrderSide,
    OrderStatus,
    PositionSnapshot,
    Strategy,
)
from app.mm_service.trading_stream import trading_stream_client

logger = logging.getLogger("app.mm_service.trading_polling")


@dataclass(frozen=True)
class PollTarget:
    credential: ExchangeCredential
    exchange: Exchange
    strategy_id: uuid.UUID
    bot_run_ids: tuple[uuid.UUID, ...]


def _json_safe(obj: Any) -> Any:
    """Recursively convert non-JSON-native types for JSON serialization.

    Exchange connectors return raw payloads containing arbitrary types
    (UUID, Decimal, enums, custom classes like Type4, etc.).
    Whitelist JSON-native types and str() everything else to avoid
    TypeError on insert into the ``raw`` JSON column of OrderFill.
    """
    if obj is None or isinstance(obj, (bool, int, float, str)):
        return obj
    if isinstance(obj, dict):
        return {str(k): _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    return str(obj)


def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump(mode="json")
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


def _normalize_timestamp(value: datetime | None) -> datetime:
    if value is None:
        return datetime.now(timezone.utc)
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _normalize_side(value: ExchangeOrderSide | str | None) -> OrderSide:
    if value is None:
        return OrderSide.BUY
    if isinstance(value, ExchangeOrderSide):
        return OrderSide.BUY if value == ExchangeOrderSide.BUY else OrderSide.SELL
    return OrderSide.BUY if str(value).lower() in {"buy", "long"} else OrderSide.SELL


def _normalize_status(value: ExchangeOrderStatus | str | None) -> OrderStatus:
    if value is None:
        return OrderStatus.SUBMITTED
    if isinstance(value, ExchangeOrderStatus):
        value = value.value
    normalized = str(value).lower()
    if normalized == "filled":
        return OrderStatus.FILLED
    if normalized in {"canceled", "cancelled"}:
        return OrderStatus.CANCELED
    if normalized == "rejected":
        return OrderStatus.REJECTED
    if normalized == "queued":
        return OrderStatus.QUEUED
    return OrderStatus.SUBMITTED


def _find_order_intent(
    session: Session,
    *,
    strategy_id: uuid.UUID,
    exchange_id: uuid.UUID,
    exchange_order_id: str | None,
    external_order_id: str | None,
) -> OrderIntent | None:
    statement = (
        select(OrderIntent)
        .where(OrderIntent.strategy_id == strategy_id)
        .where(OrderIntent.exchange_id == exchange_id)
    )
    if exchange_order_id:
        statement = statement.where(OrderIntent.exchange_order_id == exchange_order_id)
        return session.exec(statement).first()
    if external_order_id:
        statement = statement.where(OrderIntent.external_order_id == external_order_id)
        return session.exec(statement).first()
    return None


def _upsert_orders(
    session: Session,
    *,
    strategy_id: uuid.UUID,
    exchange_id: uuid.UUID,
    orders: Iterable[ExchangeOrder],
) -> dict[str, OrderIntent]:
    resolved: dict[str, OrderIntent] = {}
    for order in orders:
        exchange_order_id = str(order.id) if getattr(order, "id", None) else None
        external_order_id = getattr(order, "client_order_id", None)
        intent = _find_order_intent(
            session,
            strategy_id=strategy_id,
            exchange_id=exchange_id,
            exchange_order_id=exchange_order_id,
            external_order_id=external_order_id,
        )
        timestamp = _normalize_timestamp(
            getattr(order, "created_at", None) or getattr(order, "updated_at", None)
        )
        if intent is None:
            intent = OrderIntent(
                strategy_id=strategy_id,
                exchange_id=exchange_id,
                market=order.market,
                side=_normalize_side(order.side),
                price=order.price,
                size=order.size,
                status=_normalize_status(order.status),
                external_order_id=external_order_id,
                exchange_order_id=exchange_order_id,
                timestamp=timestamp,
            )
        else:
            intent.market = order.market
            intent.side = _normalize_side(order.side)
            intent.price = order.price
            intent.size = order.size
            intent.status = _normalize_status(order.status)
            intent.external_order_id = external_order_id or intent.external_order_id
            intent.exchange_order_id = exchange_order_id or intent.exchange_order_id
            intent.timestamp = timestamp
        session.add(intent)
        key = exchange_order_id or external_order_id or str(intent.id)
        resolved[key] = intent
    session.flush()
    return resolved


def _ensure_order_intent_for_fill(
    session: Session,
    *,
    strategy_id: uuid.UUID,
    exchange_id: uuid.UUID,
    fill: ExchangeFill,
) -> OrderIntent:
    exchange_order_id = str(fill.order_id)
    intent = _find_order_intent(
        session,
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        exchange_order_id=exchange_order_id,
        external_order_id=None,
    )
    if intent:
        return intent
    timestamp = _normalize_timestamp(fill.timestamp)
    intent = OrderIntent(
        strategy_id=strategy_id,
        exchange_id=exchange_id,
        market=fill.market,
        side=_normalize_side(fill.side),
        price=fill.price,
        size=fill.size,
        status=OrderStatus.FILLED,
        external_order_id=None,
        exchange_order_id=exchange_order_id,
        timestamp=timestamp,
    )
    session.add(intent)
    session.flush()
    return intent


def _upsert_fills(
    session: Session,
    *,
    strategy_id: uuid.UUID,
    exchange_id: uuid.UUID,
    fills: Iterable[ExchangeFill],
) -> None:
    for fill in fills:
        timestamp = _normalize_timestamp(fill.timestamp)
        exchange_order_id = str(fill.order_id)
        existing = session.exec(
            select(OrderFill)
            .where(OrderFill.exchange_id == exchange_id)
            .where(OrderFill.exchange_order_id == exchange_order_id)
            .where(OrderFill.timestamp == timestamp)
        ).first()
        if existing:
            continue
        intent = _ensure_order_intent_for_fill(
            session,
            strategy_id=strategy_id,
            exchange_id=exchange_id,
            fill=fill,
        )
        raw_payload = _json_safe(fill.raw)
        if raw_payload is None:
            raw_payload = _json_safe(fill.model_dump(mode="json"))
        session.add(
            OrderFill(
                order_intent_id=intent.id,
                exchange_id=exchange_id,
                market=fill.market,
                side=_normalize_side(fill.side),
                price=fill.price,
                size=fill.size,
                fee_paid=fill.fee_paid,
                fee_asset=fill.fee_asset,
                external_order_id=str(fill.id),
                exchange_order_id=exchange_order_id,
                timestamp=timestamp,
                raw=raw_payload,
            )
        )


def _insert_positions(
    session: Session,
    *,
    strategy_id: uuid.UUID,
    exchange_id: uuid.UUID,
    positions: Iterable[ExchangePosition],
    timestamp: datetime,
) -> None:
    for position in positions:
        size = position.size
        if size is None or size == 0:
            continue
        side = _normalize_side(position.side)
        price = position.entry_price or position.mark_price
        session.add(
            PositionSnapshot(
                strategy_id=strategy_id,
                exchange_id=exchange_id,
                market=position.market,
                side=side,
                size=size,
                price=price,
                entry_price=position.entry_price,
                mark_price=position.mark_price,
                timestamp=timestamp,
            )
        )


def _calculate_unrealized(positions: Iterable[ExchangePosition]) -> Decimal:
    total = Decimal("0")
    for position in positions:
        if position.size is None:
            continue
        if position.entry_price is None or position.mark_price is None:
            continue
        try:
            size = Decimal(str(position.size))
            entry = Decimal(str(position.entry_price))
            mark = Decimal(str(position.mark_price))
        except Exception:
            continue
        direction = Decimal("1") if position.side == ExchangeOrderSide.BUY else Decimal("-1")
        pnl = (mark - entry) * abs(size) * direction
        total += pnl
    return total


def _update_last_polled_state(
    session: Session, bot_run_ids: Iterable[uuid.UUID], polled_at: datetime
) -> None:
    for bot_run_id in bot_run_ids:
        bot_run = session.get(BotRun, bot_run_id)
        if not bot_run:
            continue
        runtime_state = dict(bot_run.runtime_state or {})
        runtime_state["last_polled_at"] = polled_at.isoformat()
        bot_run.runtime_state = runtime_state
        session.add(bot_run)


def _is_ws_account(slug: str) -> bool:
    """Return True for exchanges handled by TradingAccountStreamer (not the poller)."""
    return uses_live_account_stream(slug)


class TradingSnapshotPoller:
    def __init__(self, interval_seconds: float, concurrency: int = 5) -> None:
        self._interval = interval_seconds
        self._concurrency = max(1, concurrency)
        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()
        self._last_polled_at: dict[str, datetime] = {}
        self._streamer: Any = None  # TradingAccountStreamer, set by main.py

    async def start(self) -> None:
        if self._interval <= 0:
            logger.info("Trading snapshot polling disabled: interval <= 0")
            return
        if self._task and not self._task.done():
            return
        self._stop_event.clear()
        self._task = asyncio.create_task(self._run(), name="mm-trading-snapshot-poller")

    async def stop(self) -> None:
        if not self._task:
            return
        self._stop_event.set()
        await self._task
        self._task = None

    async def _run(self) -> None:
        while not self._stop_event.is_set():
            started_at = time.monotonic()
            try:
                await self._poll_once()
            except Exception as exc:  # pragma: no cover - runtime guard
                logger.warning("Trading snapshot poll failed: %s", exc, exc_info=True)
            elapsed = time.monotonic() - started_at
            sleep_for = max(0.0, self._interval - elapsed)
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=sleep_for)
            except asyncio.TimeoutError:
                continue

    async def _poll_once(self) -> None:
        exchange_service = ExchangeService()
        with Session(engine) as session:
            results = self._resolve_active_credentials(session)

        # Sync WS streaming tasks (start/stop per active WS-capable credential).
        # Must run even for empty results so orphan WS tasks are stopped when the
        # last strategy is stopped/deleted.
        if self._streamer is not None:
            await self._streamer.sync_targets(results)

        if not results:
            return

        semaphore = asyncio.Semaphore(self._concurrency)

        async def poll_credential(target: PollTarget) -> None:
            async with semaphore:
                if _is_ws_account(target.exchange.slug):
                    return  # Handled by TradingAccountStreamer
                try:
                    async with exchange_service.connector_for_credential(
                        target.exchange.slug, target.credential
                    ) as connector:
                        orders = await connector.get_open_orders()
                        positions = await connector.get_positions()
                        markets = {
                            *(order.market for order in orders if order.market),
                            *(position.market for position in positions if position.market),
                        }
                        fills: list[ExchangeFill] = []
                        since = self._last_polled_at.get(str(target.credential.id))
                        since_value = since.isoformat() if since else None
                        for market in markets:
                            try:
                                fills.extend(
                                    await connector.get_fills(
                                        market=market, since=since_value
                                    )
                                )
                            except NotImplementedError:
                                break
                except AuthenticationError:
                    logger.debug(
                        "Trading snapshot auth error for credential %s",
                        target.credential.id,
                    )
                    return
                except RateLimitError:
                    logger.debug(
                        "Trading snapshot rate limited for credential %s",
                        target.credential.id,
                    )
                    return
                except (ExchangeError, NotImplementedError, ValueError) as exc:
                    logger.debug(
                        "Trading snapshot exchange error for credential %s: %s",
                        target.credential.id,
                        exc,
                    )
                    return
                except Exception as exc:  # pragma: no cover - runtime guard
                    logger.debug(
                        "Trading snapshot unexpected error for credential %s: %s",
                        target.credential.id,
                        exc,
                    )
                    return

                polled_at = datetime.now(timezone.utc)
                with Session(engine) as session:
                    # Race condition guard: strategy can be deleted between
                    # _resolve_active_credentials and the DB write below
                    # (e.g. user stops+deletes strategy while poll is in-flight).
                    # Check existence first; catch IntegrityError as a safety net.
                    if not session.get(Strategy, target.strategy_id):
                        logger.debug(
                            "Strategy %s deleted before snapshot write, skipping",
                            target.strategy_id,
                        )
                        return
                    try:
                        _upsert_orders(
                            session,
                            strategy_id=target.strategy_id,
                            exchange_id=target.exchange.id,
                            orders=orders,
                        )
                        _upsert_fills(
                            session,
                            strategy_id=target.strategy_id,
                            exchange_id=target.exchange.id,
                            fills=fills,
                        )
                        _insert_positions(
                            session,
                            strategy_id=target.strategy_id,
                            exchange_id=target.exchange.id,
                            positions=positions,
                            timestamp=polled_at,
                        )
                        unrealized = _calculate_unrealized(positions)
                        realized = Decimal("0")
                        session.add(
                            EquitySnapshot(
                                strategy_id=target.strategy_id,
                                credential_id=target.credential.id,
                                realized_pnl=realized,
                                unrealized_pnl=unrealized,
                                equity=unrealized,
                                timestamp=polled_at,
                            )
                        )
                        _update_last_polled_state(session, target.bot_run_ids, polled_at)
                        session.commit()
                    except IntegrityError:
                        session.rollback()
                        logger.debug(
                            "Strategy %s deleted during snapshot write, skipping",
                            target.strategy_id,
                        )
                        return
                self._last_polled_at[str(target.credential.id)] = polled_at

                await trading_stream_client.emit_snapshot(
                    str(target.credential.id),
                    orders=[_serialize(order) for order in orders],
                    positions=[_serialize(position) for position in positions],
                )

        await asyncio.gather(*(poll_credential(target) for target in results))

    def _resolve_active_credentials(
        self, session: Session
    ) -> list[PollTarget]:
        statement = (
            select(BotRun, Strategy, Exchange)
            .join(Strategy, BotRun.strategy_id == Strategy.id)
            .join(Exchange, Strategy.exchange_id == Exchange.id)
            .where(BotRun.status == BotStatus.RUNNING)
        )
        runs = list(session.exec(statement))
        if not runs:
            return []

        resolved: dict[str, PollTarget] = {}
        for bot_run, strategy, exchange in runs:
            credential: ExchangeCredential | None = None
            if strategy.credential_id:
                credential = session.get(ExchangeCredential, strategy.credential_id)
            if credential is None:
                credential = session.exec(
                    select(ExchangeCredential)
                    .where(ExchangeCredential.user_id == strategy.user_id)
                    .where(ExchangeCredential.exchange_id == exchange.id)
                ).first()
            if credential is None:
                continue
            key = str(credential.id)
            if key in resolved:
                existing = resolved[key]
                resolved[key] = PollTarget(
                    credential=existing.credential,
                    exchange=existing.exchange,
                    strategy_id=existing.strategy_id,
                    bot_run_ids=tuple({*existing.bot_run_ids, bot_run.id}),
                )
                continue
            resolved[key] = PollTarget(
                credential=credential,
                exchange=exchange,
                strategy_id=strategy.id,
                bot_run_ids=(bot_run.id,),
            )
        return list(resolved.values())


trading_snapshot_poller = TradingSnapshotPoller(
    settings.TRADING_SNAPSHOT_INTERVAL_SECONDS, settings.TRADING_SNAPSHOT_CONCURRENCY
)
