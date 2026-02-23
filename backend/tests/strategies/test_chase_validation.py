from __future__ import annotations

from contextlib import asynccontextmanager
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.api.routes.strategies import _validate_chase_config
from app.exchanges.types import Market

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


class _DummyConnector:
    async def list_markets(self) -> list[Market]:
        return [
            Market(
                symbol="ETH-USD",
                base_asset="ETH",
                quote_asset="USD",
                tick_size=Decimal("0.1"),
                lot_size=Decimal("0.001"),
            )
        ]


def _mock_exchange_service(monkeypatch: pytest.MonkeyPatch) -> None:
    @asynccontextmanager
    async def connector_for_credential(_exchange_slug: str, _credential: object):
        yield _DummyConnector()

    class DummyExchangeService:
        def connector_for_credential(self, exchange_slug: str, credential: object):
            return connector_for_credential(exchange_slug, credential)

    monkeypatch.setattr(
        "app.api.routes.strategies.ExchangeService", lambda: DummyExchangeService()
    )


def _config(**overrides: object) -> dict[str, object]:
    cfg: dict[str, object] = {
        "market": "ETH-USD",
        "side": "buy",
        "total_qty": "1",
        "chase_distance_bps": "1",
        "max_deviation_bps": "50",
        "retry_interval_ms": 100,
    }
    cfg.update(overrides)
    return cfg


@pytest.mark.parametrize("retry_interval_ms", [0, -1, -100])
async def test_validate_chase_rejects_nonpositive_retry_interval(
    monkeypatch: pytest.MonkeyPatch, retry_interval_ms: float
) -> None:
    _mock_exchange_service(monkeypatch)
    with pytest.raises(HTTPException) as exc_info:
        await _validate_chase_config(
            "extended", object(), _config(retry_interval_ms=retry_interval_ms)
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "retry_interval_ms must be positive"
