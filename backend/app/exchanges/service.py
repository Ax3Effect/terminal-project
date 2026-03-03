from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
import time
from typing import AsyncIterator

from app.core.encryption import decrypt_secret
from app.exchanges.base import ExchangeConnector
from app.exchanges.registry import (
    get_connector,
    get_connector_from_settings,
    list_exchange_names,
)
from app.exchanges.types import (
    EtherealExchangeCredentials,
    ExchangeCredentials,
    ExtendedExchangeCredentials,
    HyperliquidExchangeCredentials,
)
from app.models import ExchangeCredential

logger = logging.getLogger(__name__)

# Global connector cache for connection reuse
_CONNECTOR_CACHE: dict[str, ExchangeConnector] = {}
_CREDENTIAL_CONNECTOR_CACHE: dict[str, tuple[ExchangeConnector, float]] = {}
_CREDENTIAL_CONNECTOR_LOCKS: dict[str, asyncio.Lock] = {}
_CREDENTIAL_CONNECTOR_CACHE_LOCK = asyncio.Lock()
_CREDENTIAL_CONNECTOR_TTL_SECONDS = 300.0
_CREDENTIAL_PREWARM_TASKS: dict[str, asyncio.Task[None]] = {}


async def close_cached_connectors() -> None:
    prewarm_tasks: list[asyncio.Task[None]] = []
    connectors_to_close: list[ExchangeConnector] = []
    async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
        prewarm_tasks = list(_CREDENTIAL_PREWARM_TASKS.values())
        _CREDENTIAL_PREWARM_TASKS.clear()
        connectors_to_close.extend(
            connector for connector, _ in _CREDENTIAL_CONNECTOR_CACHE.values()
        )
        _CREDENTIAL_CONNECTOR_CACHE.clear()
        _CREDENTIAL_CONNECTOR_LOCKS.clear()
    for task in prewarm_tasks:
        if task.done():
            continue
        task.cancel()
    for task in prewarm_tasks:
        try:
            await task
        except asyncio.CancelledError:
            pass
        except Exception:
            logger.warning("Credential prewarm task failed during shutdown", exc_info=True)
    connectors_to_close.extend(_CONNECTOR_CACHE.values())
    _CONNECTOR_CACHE.clear()
    for connector in connectors_to_close:
        await connector.close()


class ExchangeService:
    def list_exchanges(self) -> list[str]:
        return list_exchange_names()

    @asynccontextmanager
    async def connector(self, name: str) -> AsyncIterator[ExchangeConnector]:
        """Get a connector with connection pooling - reuses existing connections."""
        if name not in _CONNECTOR_CACHE:
            connector = get_connector_from_settings(name)
            await connector.connect()
            _CONNECTOR_CACHE[name] = connector
        yield _CONNECTOR_CACHE[name]
        # Don't close - keep connection alive for reuse

    def _build_credentials(
        self, exchange_slug: str, credential: ExchangeCredential
    ) -> ExchangeCredentials:
        api_key = decrypt_secret(credential.api_key_encrypted) or ""
        api_secret = decrypt_secret(credential.api_secret_encrypted)
        if exchange_slug == "extended":
            return ExtendedExchangeCredentials(
                api_key=api_key,
                api_secret=api_secret,
                public_key=decrypt_secret(credential.public_key_encrypted) or "",
                private_key=decrypt_secret(credential.private_key_encrypted) or "",
                vault=credential.vault or 0,
                extra=credential.extra,
            )
        if exchange_slug == "ethereal":
            address = decrypt_secret(credential.public_key_encrypted) or None
            private_key = decrypt_secret(credential.private_key_encrypted) or None
            extra = credential.extra or {}
            if not address:
                address = extra.get("address")
            # Ethereal integration is mainnet-only.
            extra = {**extra, "network": "mainnet"}
            return EtherealExchangeCredentials(
                api_key=api_key,
                api_secret=api_secret,
                address=address,
                private_key=private_key,
                subaccount_id=extra.get("subaccount_id"),
                subaccount_name=extra.get("subaccount_name"),
                network="mainnet",
                rpc_url=extra.get("rpc_url"),
                base_url=extra.get("base_url"),
                archive_base_url=extra.get("archive_base_url"),
                extra=extra,
            )
        if exchange_slug == "hyperliquid":
            wallet_address = decrypt_secret(credential.public_key_encrypted) or api_key
            private_key = decrypt_secret(credential.private_key_encrypted) or ""
            extra = credential.extra or {}
            use_vault = str(extra.get("use_vault", "false")).lower() in (
                "true",
                "1",
                "yes",
            )
            network = extra.get("network", "mainnet")
            return HyperliquidExchangeCredentials(
                api_key=wallet_address,
                wallet_address=wallet_address,
                private_key=private_key,
                use_vault=use_vault,
                network=network,
                extra=extra,
            )
        return ExchangeCredentials(
            api_key=api_key,
            api_secret=api_secret,
            passphrase=decrypt_secret(credential.passphrase_encrypted),
            extra=credential.extra,
        )

    @staticmethod
    def _credential_cache_key(
        exchange_slug: str, credential: ExchangeCredential
    ) -> str:
        return (
            f"{exchange_slug}:{credential.id}:"
            f"{credential.updated_at.isoformat(timespec='microseconds')}"
        )

    async def _get_or_create_credential_connector(
        self, exchange_slug: str, credential: ExchangeCredential
    ) -> tuple[str, ExchangeConnector]:
        cache_key = self._credential_cache_key(exchange_slug, credential)
        now = time.monotonic()
        async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
            cached = _CREDENTIAL_CONNECTOR_CACHE.get(cache_key)
            if cached is not None:
                connector, _ = cached
                _CREDENTIAL_CONNECTOR_CACHE[cache_key] = (connector, now)
                return cache_key, connector
            lock = _CREDENTIAL_CONNECTOR_LOCKS.setdefault(cache_key, asyncio.Lock())

        async with lock:
            async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
                cached = _CREDENTIAL_CONNECTOR_CACHE.get(cache_key)
                if cached is not None:
                    connector, _ = cached
                    _CREDENTIAL_CONNECTOR_CACHE[cache_key] = (connector, time.monotonic())
                    return cache_key, connector

            credentials = self._build_credentials(exchange_slug, credential)
            connector = get_connector(exchange_slug, credentials)
            await connector.connect()

            async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
                _CREDENTIAL_CONNECTOR_CACHE[cache_key] = (
                    connector,
                    time.monotonic(),
                )
            return cache_key, connector

    async def _touch_credential_connector(
        self, cache_key: str, connector: ExchangeConnector
    ) -> None:
        async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
            cached = _CREDENTIAL_CONNECTOR_CACHE.get(cache_key)
            if cached is not None and cached[0] is connector:
                _CREDENTIAL_CONNECTOR_CACHE[cache_key] = (connector, time.monotonic())

    async def _evict_stale_credential_connectors(
        self, *, preserve_key: str | None = None
    ) -> None:
        now = time.monotonic()
        stale_entries: list[tuple[str, ExchangeConnector]] = []
        async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
            for cache_key, (connector, last_used_at) in list(
                _CREDENTIAL_CONNECTOR_CACHE.items()
            ):
                if cache_key == preserve_key:
                    continue
                if now - last_used_at < _CREDENTIAL_CONNECTOR_TTL_SECONDS:
                    continue
                stale_entries.append((cache_key, connector))
                _CREDENTIAL_CONNECTOR_CACHE.pop(cache_key, None)
                _CREDENTIAL_CONNECTOR_LOCKS.pop(cache_key, None)

        for _, connector in stale_entries:
            await connector.close()

    async def ensure_credential_warm(
        self, exchange_slug: str, credential: ExchangeCredential
    ) -> None:
        cache_key = self._credential_cache_key(exchange_slug, credential)
        async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
            existing = _CREDENTIAL_PREWARM_TASKS.get(cache_key)
            if existing is not None and not existing.done():
                return
            task = asyncio.create_task(
                self._prewarm_credential_connector(cache_key, exchange_slug, credential),
                name=f"exchange-prewarm-{exchange_slug}-{str(credential.id)[:8]}",
            )
            _CREDENTIAL_PREWARM_TASKS[cache_key] = task

    async def _prewarm_credential_connector(
        self,
        cache_key: str,
        exchange_slug: str,
        credential: ExchangeCredential,
    ) -> None:
        try:
            _, connector = await self._get_or_create_credential_connector(
                exchange_slug, credential
            )
            list_markets = getattr(connector, "list_markets", None)
            if callable(list_markets):
                await list_markets()
            await self._touch_credential_connector(cache_key, connector)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "Credential connector prewarm failed exchange=%s credential=%s: %s",
                exchange_slug,
                credential.id,
                exc,
            )
        finally:
            async with _CREDENTIAL_CONNECTOR_CACHE_LOCK:
                task = _CREDENTIAL_PREWARM_TASKS.get(cache_key)
                if task is asyncio.current_task():
                    _CREDENTIAL_PREWARM_TASKS.pop(cache_key, None)

    @asynccontextmanager
    async def connector_for_credential(
        self, exchange_slug: str, credential: ExchangeCredential
    ) -> AsyncIterator[ExchangeConnector]:
        await self._evict_stale_credential_connectors()
        cache_key, connector = await self._get_or_create_credential_connector(
            exchange_slug, credential
        )
        try:
            yield connector
        finally:
            await self._touch_credential_connector(cache_key, connector)
