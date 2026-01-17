from __future__ import annotations

from typing import Any

from app.core.config import settings
from app.exchanges.base import ExchangeConnector
from app.exchanges.extended import ExtendedExchangeConnector
from app.exchanges.variational import VariationalOmniConnector
from app.exchanges.types import ExchangeCredentials, ExtendedExchangeCredentials

EXCHANGE_CONNECTORS: dict[str, type[ExchangeConnector]] = {
    "extended": ExtendedExchangeConnector,
    "variational-omni": VariationalOmniConnector,
}


def list_exchange_names() -> list[str]:
    return sorted(EXCHANGE_CONNECTORS.keys())


def get_connector(
    name: str, credentials: ExchangeCredentials | None = None
) -> ExchangeConnector:
    connector_cls = EXCHANGE_CONNECTORS.get(name)
    if connector_cls is None:
        raise ValueError(f"Unknown exchange connector: {name}")
    if credentials is None:
        if connector_cls is ExtendedExchangeConnector:
            raise ValueError("Extended Exchange credentials are required.")
        raise ValueError("Credentials are required for this connector.")
    if connector_cls is ExtendedExchangeConnector and not isinstance(
        credentials, ExtendedExchangeCredentials
    ):
        raise ValueError("Extended Exchange credentials are required.")
    if connector_cls is ExtendedExchangeConnector:
        environment = settings.EXTENDED_EXCHANGE_ENV or "testnet"
        return connector_cls(credentials, environment=environment)
    return connector_cls(credentials)  # type: ignore[arg-type]


def get_connector_from_settings(name: str) -> ExchangeConnector:
    connector_cls = EXCHANGE_CONNECTORS.get(name)
    if connector_cls is None:
        raise ValueError(f"Unknown exchange connector: {name}")
    if connector_cls is ExtendedExchangeConnector:
        return ExtendedExchangeConnector.from_settings()
    raise ValueError("No settings-based constructor for this connector.")
