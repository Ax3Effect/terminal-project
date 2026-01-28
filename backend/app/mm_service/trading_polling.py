from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.models import BotRun, BotStatus, Exchange, ExchangeCredential, Strategy
from app.mm_service.trading_stream import trading_stream_client

logger = logging.getLogger("app.mm_service.trading_polling")


def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump()
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


class TradingSnapshotPoller:
    def __init__(self, interval_seconds: float, concurrency: int = 5) -> None:
        self._interval = interval_seconds
        self._concurrency = max(1, concurrency)
        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()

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
                logger.warning("Trading snapshot poll failed: %s", exc)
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
        if not results:
            return

        semaphore = asyncio.Semaphore(self._concurrency)

        async def poll_credential(
            credential: ExchangeCredential, exchange: Exchange
        ) -> None:
            async with semaphore:
                try:
                    async with exchange_service.connector_for_credential(
                        exchange.slug, credential
                    ) as connector:
                        orders = await connector.get_open_orders()
                        positions = await connector.get_positions()
                except AuthenticationError:
                    logger.debug(
                        "Trading snapshot auth error for credential %s", credential.id
                    )
                    return
                except RateLimitError:
                    logger.debug(
                        "Trading snapshot rate limited for credential %s", credential.id
                    )
                    return
                except (ExchangeError, NotImplementedError, ValueError) as exc:
                    logger.debug(
                        "Trading snapshot exchange error for credential %s: %s",
                        credential.id,
                        exc,
                    )
                    return
                except Exception as exc:  # pragma: no cover - runtime guard
                    logger.debug(
                        "Trading snapshot unexpected error for credential %s: %s",
                        credential.id,
                        exc,
                    )
                    return

                await trading_stream_client.emit_snapshot(
                    str(credential.id),
                    orders=[_serialize(order) for order in orders],
                    positions=[_serialize(position) for position in positions],
                )

        await asyncio.gather(
            *(poll_credential(credential, exchange) for credential, exchange in results)
        )

    def _resolve_active_credentials(
        self, session: Session
    ) -> list[tuple[ExchangeCredential, Exchange]]:
        statement = (
            select(BotRun, Strategy, Exchange)
            .join(Strategy, BotRun.strategy_id == Strategy.id)
            .join(Exchange, Strategy.exchange_id == Exchange.id)
            .where(BotRun.status == BotStatus.RUNNING)
        )
        runs = list(session.exec(statement))
        if not runs:
            return []

        resolved: dict[str, tuple[ExchangeCredential, Exchange]] = {}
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
            resolved[str(credential.id)] = (credential, exchange)
        return list(resolved.values())


trading_snapshot_poller = TradingSnapshotPoller(
    settings.TRADING_SNAPSHOT_INTERVAL_SECONDS, settings.TRADING_SNAPSHOT_CONCURRENCY
)
