from __future__ import annotations

from contextlib import asynccontextmanager
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.api.routes.strategies import _validate_scale_config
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
                min_order_size=Decimal("0.001"),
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
        "total_qty": "10",
        "price_from": "2400",
        "price_to": "2600",
        "num_orders": 10,
        "distribution": "linear",
        "skew": "50",
    }
    cfg.update(overrides)
    return cfg


@pytest.mark.parametrize("skew", ["-1", "100.1", "101"])
async def test_validate_scale_rejects_invalid_skew(
    monkeypatch: pytest.MonkeyPatch, skew: str
) -> None:
    _mock_exchange_service(monkeypatch)
    with pytest.raises(HTTPException) as exc_info:
        await _validate_scale_config(
            "extended", object(), _config(skew=skew)
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "skew must be between 0 and 100"


async def test_validate_scale_accepts_boundary_skew_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _mock_exchange_service(monkeypatch)
    await _validate_scale_config("extended", object(), _config(skew="0"))
    await _validate_scale_config("extended", object(), _config(skew="100"))
