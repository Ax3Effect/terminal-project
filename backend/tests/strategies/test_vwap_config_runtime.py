from __future__ import annotations

from contextlib import asynccontextmanager
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from app.api.routes.strategies import _validate_vwap_config
from app.exchanges.types import Market
from app.mm_service.strategies.vwap import VWAPConfig, run_vwap_strategy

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


def _vwap_config(**overrides: object) -> dict[str, object]:
    config: dict[str, object] = {
        "market": "ETH-USD",
        "side": "buy",
        "total_qty": "1",
        "duration_seconds": 1800,
        "urgency_bps": "5",
        "num_slices": 10,
        "lookback_hours": 4,
        "num_buckets": 20,
    }
    config.update(overrides)
    return config


@pytest.mark.parametrize("num_buckets", [0, -1, 501])
async def test_validate_vwap_rejects_invalid_num_buckets(
    monkeypatch: pytest.MonkeyPatch, num_buckets: int
) -> None:
    _mock_exchange_service(monkeypatch)
    with pytest.raises(HTTPException) as exc_info:
        await _validate_vwap_config(
            "extended", object(), _vwap_config(num_buckets=num_buckets)
        )
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "num_buckets must be between 1 and 500"


async def test_run_vwap_uses_config_num_buckets() -> None:
    connector = object()
    config = VWAPConfig(
        market="ETH-USD",
        side="buy",
        total_qty=Decimal("1"),
        duration_seconds=600,
        num_slices=5,
        num_buckets=37,
    )

    build_profile = AsyncMock(return_value=None)
    run_split = AsyncMock(return_value=None)
    with patch(
        "app.mm_service.strategies.vwap._build_volume_profile",
        build_profile,
    ), patch(
        "app.mm_service.strategies.vwap.run_time_split_strategy",
        run_split,
    ):
        await run_vwap_strategy(connector, config)

    build_profile.assert_awaited_once_with(connector, "ETH-USD", 37, 4.0)
    # num_slices argument passed through to split strategy
    assert run_split.await_args.args[6] == 5


async def test_run_vwap_falls_back_when_num_buckets_nonpositive() -> None:
    connector = object()
    config = VWAPConfig(
        market="ETH-USD",
        side="buy",
        total_qty=Decimal("1"),
        duration_seconds=300,
        num_slices=6,
        num_buckets=0,
    )

    build_profile = AsyncMock(return_value=None)
    run_split = AsyncMock(return_value=None)
    with patch(
        "app.mm_service.strategies.vwap._build_volume_profile",
        build_profile,
    ), patch(
        "app.mm_service.strategies.vwap.run_time_split_strategy",
        run_split,
    ):
        await run_vwap_strategy(connector, config)

    # Falls back to num_slices when config.num_buckets is invalid
    build_profile.assert_awaited_once_with(connector, "ETH-USD", 6, 4.0)
