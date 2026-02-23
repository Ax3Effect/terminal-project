from __future__ import annotations

from contextlib import asynccontextmanager
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.api.routes.strategies import _validate_spread_grid_config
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
        "order_size": "1",
        "spacing_bps": "-1",
        "reset_threshold_bps": "20",
        "max_inventory": "50",
        "session_stop_loss_usd": "50",
        "margin_budget": "50",
        "leverage": "20",
        "unwind_mode": "MARKET",
        "min_spread_ticks": 2,
        "max_resets_per_minute": 5,
        "requote_interval_ms": 200,
    }
    cfg.update(overrides)
    return cfg


async def test_validate_spread_grid_allows_taker_spacing(monkeypatch: pytest.MonkeyPatch) -> None:
    _mock_exchange_service(monkeypatch)
    await _validate_spread_grid_config("extended", object(), _config(spacing_bps="-2"))


@pytest.mark.parametrize("leverage", ["0", "-1"])
async def test_validate_spread_grid_rejects_nonpositive_leverage(
    monkeypatch: pytest.MonkeyPatch, leverage: str
) -> None:
    _mock_exchange_service(monkeypatch)
    with pytest.raises(HTTPException) as exc_info:
        await _validate_spread_grid_config(
            "extended", object(), _config(leverage=leverage)
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "leverage must be positive"


@pytest.mark.parametrize("margin_budget", ["0", "-10"])
async def test_validate_spread_grid_rejects_nonpositive_margin_budget(
    monkeypatch: pytest.MonkeyPatch, margin_budget: str
) -> None:
    _mock_exchange_service(monkeypatch)
    with pytest.raises(HTTPException) as exc_info:
        await _validate_spread_grid_config(
            "extended", object(), _config(margin_budget=margin_budget)
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "margin_budget must be positive"


async def test_validate_spread_grid_rejects_nonpositive_reset_threshold(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _mock_exchange_service(monkeypatch)
    with pytest.raises(HTTPException) as exc_info:
        await _validate_spread_grid_config(
            "extended", object(), _config(reset_threshold_bps="0")
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "reset_threshold_bps must be positive"
