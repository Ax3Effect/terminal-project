from __future__ import annotations

import asyncio
import uuid
from datetime import timedelta

import pytest

from app.exchanges.service import ExchangeService, close_cached_connectors
from app.models import ExchangeCredential, utcnow


class _DummyConnector:
    def __init__(self) -> None:
        self.connect_calls = 0
        self.close_calls = 0
        self.list_markets_calls = 0

    async def connect(self) -> None:
        self.connect_calls += 1

    async def close(self) -> None:
        self.close_calls += 1

    async def list_markets(self) -> list[object]:
        self.list_markets_calls += 1
        return []


def _build_credential() -> ExchangeCredential:
    return ExchangeCredential(
        id=uuid.uuid4(),
        exchange_id=uuid.uuid4(),
        user_id=uuid.uuid4(),
        api_key_encrypted="api-key",
        api_secret_encrypted="api-secret",
        passphrase_encrypted=None,
        public_key_encrypted=None,
        private_key_encrypted=None,
        vault=None,
        extra={},
        updated_at=utcnow(),
    )


def test_connector_for_credential_reuses_cached_connector(monkeypatch: pytest.MonkeyPatch) -> None:
    created: list[_DummyConnector] = []

    def _get_connector(_exchange_slug: str, _credentials: object) -> _DummyConnector:
        connector = _DummyConnector()
        created.append(connector)
        return connector

    monkeypatch.setattr("app.exchanges.service.decrypt_secret", lambda value: value)
    monkeypatch.setattr("app.exchanges.service.get_connector", _get_connector)

    async def _run() -> None:
        credential = _build_credential()
        service = ExchangeService()
        try:
            async with service.connector_for_credential("extended", credential) as first:
                assert first is created[0]
            async with service.connector_for_credential("extended", credential) as second:
                assert second is first
        finally:
            await close_cached_connectors()

    asyncio.run(_run())

    assert len(created) == 1
    assert created[0].connect_calls == 1
    assert created[0].close_calls == 1


def test_connector_for_credential_refreshes_when_credential_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created: list[_DummyConnector] = []

    def _get_connector(_exchange_slug: str, _credentials: object) -> _DummyConnector:
        connector = _DummyConnector()
        created.append(connector)
        return connector

    monkeypatch.setattr("app.exchanges.service.decrypt_secret", lambda value: value)
    monkeypatch.setattr("app.exchanges.service.get_connector", _get_connector)

    async def _run() -> None:
        credential = _build_credential()
        refreshed_credential = credential.model_copy(
            update={"updated_at": credential.updated_at + timedelta(seconds=1)}
        )
        service = ExchangeService()
        try:
            async with service.connector_for_credential("extended", credential):
                pass
            async with service.connector_for_credential("extended", refreshed_credential):
                pass
        finally:
            await close_cached_connectors()

    asyncio.run(_run())

    assert len(created) == 2
    assert all(connector.connect_calls == 1 for connector in created)
    assert all(connector.close_calls == 1 for connector in created)


def test_ensure_credential_warm_primes_market_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created: list[_DummyConnector] = []

    def _get_connector(_exchange_slug: str, _credentials: object) -> _DummyConnector:
        connector = _DummyConnector()
        created.append(connector)
        return connector

    monkeypatch.setattr("app.exchanges.service.decrypt_secret", lambda value: value)
    monkeypatch.setattr("app.exchanges.service.get_connector", _get_connector)

    async def _run() -> None:
        credential = _build_credential()
        service = ExchangeService()
        try:
            await service.ensure_credential_warm("extended", credential)
            await service.ensure_credential_warm("extended", credential)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
        finally:
            await close_cached_connectors()

    asyncio.run(_run())

    assert len(created) == 1
    assert created[0].connect_calls == 1
    assert created[0].list_markets_calls == 1
    assert created[0].close_calls == 1
