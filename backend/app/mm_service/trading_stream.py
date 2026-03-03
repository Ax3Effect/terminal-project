from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from typing import Any

import websockets
from fastapi.encoders import jsonable_encoder

from app.core.config import settings

logger = logging.getLogger("app.mm_service.trading_stream")


class TradingStreamClient:
    def __init__(self, url: str, token: str | None) -> None:
        self._url = url
        self._token = token
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=1000)
        self._task: asyncio.Task[None] | None = None
        self._connected = asyncio.Event()

    @property
    def enabled(self) -> bool:
        return bool(self._url)

    async def start(self) -> None:
        if not self.enabled:
            logger.info("Trading stream disabled: TRADING_STREAM_URL not set")
            return
        if self._task and not self._task.done():
            return
        self._task = asyncio.create_task(self._run(), name="mm-trading-stream")

    async def stop(self) -> None:
        if not self._task:
            return
        self._task.cancel()
        try:
            await self._task
        except asyncio.CancelledError:
            pass
        self._task = None

    async def emit(self, event: dict[str, Any]) -> None:
        if not self.enabled:
            return
        if not isinstance(event, dict):
            return
        payload = jsonable_encoder(event)
        try:
            self._queue.put_nowait(payload)
        except asyncio.QueueFull:
            logger.warning("Trading stream queue full; dropping event %s", payload.get("type"))

    async def emit_snapshot(
        self,
        credential_id: str,
        *,
        orders: list[dict[str, Any]],
        positions: list[dict[str, Any]],
    ) -> None:
        await self.emit(
            {
                "type": "snapshot",
                "credential_id": credential_id,
                "orders": orders,
                "positions": positions,
            }
        )

    async def emit_order_upsert(self, credential_id: str, order: dict[str, Any]) -> None:
        await self.emit(
            {
                "type": "order.upsert",
                "credential_id": credential_id,
                "order": order,
            }
        )

    async def emit_order_cancel(self, credential_id: str, order_id: str) -> None:
        await self.emit(
            {
                "type": "order.cancel",
                "credential_id": credential_id,
                "order_id": order_id,
            }
        )

    async def emit_fill_upsert(self, credential_id: str, fill: dict[str, Any]) -> None:
        await self.emit(
            {
                "type": "fill.upsert",
                "credential_id": credential_id,
                "fill": fill,
            }
        )

    async def emit_position_upsert(
        self, credential_id: str, position: dict[str, Any]
    ) -> None:
        await self.emit(
            {
                "type": "position.upsert",
                "credential_id": credential_id,
                "position": position,
            }
        )

    async def emit_position_close(self, credential_id: str, position_id: str) -> None:
        await self.emit(
            {
                "type": "position.close",
                "credential_id": credential_id,
                "position_id": position_id,
            }
        )

    async def _run(self) -> None:
        headers: list[tuple[str, str]] = []
        if self._token:
            headers.append(("Authorization", f"Bearer {self._token}"))

        backoff = 1
        while True:
            try:
                async with websockets.connect(
                    self._url,
                    extra_headers=headers,
                    ping_interval=20,
                    ping_timeout=20,
                ) as ws:
                    self._connected.set()
                    backoff = 1
                    logger.info("Trading stream connected: %s", self._url)
                    receiver = asyncio.create_task(self._drain_incoming(ws))
                    try:
                        while True:
                            event = await self._queue.get()
                            try:
                                await ws.send(json.dumps(event))
                            except Exception:
                                try:
                                    self._queue.put_nowait(event)
                                except asyncio.QueueFull:
                                    logger.warning(
                                        "Trading stream queue full after send failure; dropping event %s",
                                        event.get("type"),
                                    )
                                raise
                    finally:
                        receiver.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await receiver
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self._connected.clear()
                logger.warning("Trading stream disconnected: %s", exc)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 30)

    async def _drain_incoming(self, ws: websockets.WebSocketClientProtocol) -> None:
        try:
            async for _ in ws:
                continue
        except Exception:
            return


trading_stream_client = TradingStreamClient(
    settings.TRADING_STREAM_URL, settings.MM_BOT_TOKEN
)
