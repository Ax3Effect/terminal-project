from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

from app.exchanges.base import ExchangeConnector
from app.exchanges.registry import get_connector_from_settings, list_exchange_names


class ExchangeService:
    def list_exchanges(self) -> list[str]:
        return list_exchange_names()

    @asynccontextmanager
    async def connector(self, name: str) -> AsyncIterator[ExchangeConnector]:
        connector = get_connector_from_settings(name)
        await connector.connect()
        try:
            yield connector
        finally:
            await connector.close()
