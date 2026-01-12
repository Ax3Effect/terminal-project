from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

from app.core.encryption import decrypt_secret
from app.exchanges.base import ExchangeConnector
from app.exchanges.registry import (
    get_connector,
    get_connector_from_settings,
    list_exchange_names,
)
from app.exchanges.types import ExchangeCredentials, ExtendedExchangeCredentials
from app.models import ExchangeCredential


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
        return ExchangeCredentials(
            api_key=api_key,
            api_secret=api_secret,
            passphrase=decrypt_secret(credential.passphrase_encrypted),
            extra=credential.extra,
        )

    @asynccontextmanager
    async def connector_for_credential(
        self, exchange_slug: str, credential: ExchangeCredential
    ) -> AsyncIterator[ExchangeConnector]:
        credentials = self._build_credentials(exchange_slug, credential)
        connector = get_connector(exchange_slug, credentials)
        await connector.connect()
        try:
            yield connector
        finally:
            await connector.close()
