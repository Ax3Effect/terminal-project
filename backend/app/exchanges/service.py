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
from app.exchanges.types import (
    EtherealExchangeCredentials,
    ExchangeCredentials,
    ExtendedExchangeCredentials,
    HyperliquidExchangeCredentials,
)
from app.models import ExchangeCredential

# Global connector cache for connection reuse
_CONNECTOR_CACHE: dict[str, ExchangeConnector] = {}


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
