from __future__ import annotations

from typing import Any

from app.core.config import settings
from app.exchanges.base import ExchangeConnector
from app.exchanges.ethereal import EtherealExchangeConnector
from app.exchanges.extended import ExtendedExchangeConnector
from app.exchanges.hyperliquid import HyperliquidExchangeConnector
from app.exchanges.variational import VariationalOmniConnector
from app.exchanges.types import (
    EtherealExchangeCredentials,
    ExchangeCredentials,
    ExtendedExchangeCredentials,
    HyperliquidExchangeCredentials,
)

EXCHANGE_CONNECTORS: dict[str, type[ExchangeConnector]] = {
    "extended": ExtendedExchangeConnector,
    "ethereal": EtherealExchangeConnector,
    "variational-omni": VariationalOmniConnector,
    "hyperliquid": HyperliquidExchangeConnector,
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
            raise ValueError("Extended credentials are required.")
        if connector_cls is EtherealExchangeConnector:
            raise ValueError("Ethereal credentials are required.")
        if connector_cls is HyperliquidExchangeConnector:
            raise ValueError("Hyperliquid credentials are required.")
        raise ValueError("Credentials are required for this connector.")
    if connector_cls is HyperliquidExchangeConnector and not isinstance(
        credentials, HyperliquidExchangeCredentials
    ):
        raise ValueError("Hyperliquid credentials are required.")
    if connector_cls is ExtendedExchangeConnector and not isinstance(
        credentials, ExtendedExchangeCredentials
    ):
        raise ValueError("Extended credentials are required.")
    if connector_cls is EtherealExchangeConnector and not isinstance(
        credentials, EtherealExchangeCredentials
    ):
        raise ValueError("Ethereal credentials are required.")
    if connector_cls is ExtendedExchangeConnector:
        environment = settings.EXTENDED_EXCHANGE_ENV or "testnet"
        return connector_cls(credentials, environment=environment)
    if connector_cls is EtherealExchangeConnector:
        environment = (
            getattr(credentials, "network", None)
            or settings.ETHEREAL_EXCHANGE_ENV
            or "testnet"
        )
        return connector_cls(credentials, environment=environment)
    if connector_cls is HyperliquidExchangeConnector:
        environment = (
            getattr(credentials, "network", None)
            or settings.HYPERLIQUID_NETWORK
            or "mainnet"
        )
        return connector_cls(credentials, environment=environment)
    return connector_cls(credentials)  # type: ignore[arg-type]


def get_connector_from_settings(name: str) -> ExchangeConnector:
    connector_cls = EXCHANGE_CONNECTORS.get(name)
    if connector_cls is None:
        raise ValueError(f"Unknown exchange connector: {name}")
    if connector_cls is ExtendedExchangeConnector:
        return ExtendedExchangeConnector.from_settings()
    if connector_cls is EtherealExchangeConnector:
        return EtherealExchangeConnector.from_settings()
    if connector_cls is HyperliquidExchangeConnector:
        return HyperliquidExchangeConnector.from_settings()
    raise ValueError("No settings-based constructor for this connector.")
