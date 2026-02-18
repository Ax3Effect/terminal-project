from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.mm_service import runner

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


def _make_fake_session(
    *,
    strategy_id: uuid.UUID,
    maker_credential_id: uuid.UUID,
    taker_credential_id: uuid.UUID,
    maker_market: str,
    taker_market: str,
):
    maker_exchange_id = uuid.uuid4()
    taker_exchange_id = uuid.uuid4()

    maker_leg = SimpleNamespace(
        strategy_id=strategy_id,
        role="maker",
        credential_id=maker_credential_id,
        exchange_id=maker_exchange_id,
        market=maker_market,
    )
    taker_leg = SimpleNamespace(
        strategy_id=strategy_id,
        role="taker",
        credential_id=taker_credential_id,
        exchange_id=taker_exchange_id,
        market=taker_market,
    )

    objects_by_key = {
        (runner.ExchangeCredential, maker_credential_id): SimpleNamespace(id=maker_credential_id),
        (runner.ExchangeCredential, taker_credential_id): SimpleNamespace(id=taker_credential_id),
        (runner.Exchange, maker_exchange_id): SimpleNamespace(slug="extended"),
        (runner.Exchange, taker_exchange_id): SimpleNamespace(slug="ethereal"),
    }

    class _FakeSession:
        def __enter__(self):
            return self

        def __exit__(self, _exc_type, _exc, _tb):
            return False

        def exec(self, _statement):
            return [maker_leg, taker_leg]

        def get(self, model, object_id):
            return objects_by_key.get((model, object_id))

    return _FakeSession


class _DummyExchangeService:
    @asynccontextmanager
    async def connector_for_credential(self, _exchange_slug: str, _credential: object):
        yield object()


async def _fake_heartbeat(_bot_run_id: uuid.UUID, stop_event: asyncio.Event) -> None:
    await stop_event.wait()


async def test_run_hedged_mm_uses_leg_markets_over_strategy_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    strategy_id = uuid.uuid4()
    maker_credential_id = uuid.uuid4()
    taker_credential_id = uuid.uuid4()
    strategy = SimpleNamespace(id=strategy_id)

    fake_session = _make_fake_session(
        strategy_id=strategy_id,
        maker_credential_id=maker_credential_id,
        taker_credential_id=taker_credential_id,
        maker_market="BTC-USD",
        taker_market="ETH-USD",
    )
    monkeypatch.setattr("app.mm_service.runner.Session", lambda _engine: fake_session())

    captured_config: dict[str, object] = {}

    def _capture_build(config: dict[str, object]):
        captured_config.update(config)
        return object()

    run_hedged = AsyncMock()
    monkeypatch.setattr("app.mm_service.runner._build_hedged_mm_config", _capture_build)
    monkeypatch.setattr("app.mm_service.runner.run_hedged_mm_strategy", run_hedged)
    monkeypatch.setattr("app.mm_service.runner._heartbeat_loop", _fake_heartbeat)
    monkeypatch.setattr("app.mm_service.runner._update_bot_status", AsyncMock())

    await runner._run_hedged_mm(
        bot_run_id=uuid.uuid4(),
        stop_event=asyncio.Event(),
        exchange_service=_DummyExchangeService(),
        strategy=strategy,
        strategy_config={
            "market_a": "SHOULD-BE-IGNORED-A",
            "market_b": "SHOULD-BE-IGNORED-B",
            "target_volume_notional": "1000",
            "target_oi_notional": "500",
            "session_hours": 2,
        },
    )

    assert captured_config["market_a"] == "BTC-USD"
    assert captured_config["market_b"] == "ETH-USD"
    run_hedged.assert_awaited_once()


async def test_run_hedged_mm_rejects_duplicate_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    strategy_id = uuid.uuid4()
    duplicate_credential_id = uuid.uuid4()
    strategy = SimpleNamespace(id=strategy_id)

    fake_session = _make_fake_session(
        strategy_id=strategy_id,
        maker_credential_id=duplicate_credential_id,
        taker_credential_id=duplicate_credential_id,
        maker_market="BTC-USD",
        taker_market="ETH-USD",
    )
    monkeypatch.setattr("app.mm_service.runner.Session", lambda _engine: fake_session())

    update_status = AsyncMock()
    monkeypatch.setattr("app.mm_service.runner._update_bot_status", update_status)

    await runner._run_hedged_mm(
        bot_run_id=uuid.uuid4(),
        stop_event=asyncio.Event(),
        exchange_service=_DummyExchangeService(),
        strategy=strategy,
        strategy_config={
            "target_volume_notional": "1000",
            "target_oi_notional": "500",
            "session_hours": 2,
        },
    )

    update_status.assert_awaited_once()
    args = update_status.await_args.args
    assert args[1] == runner.BotStatus.ERROR
    assert args[2] == "hedged_mm maker and taker credentials must differ"
