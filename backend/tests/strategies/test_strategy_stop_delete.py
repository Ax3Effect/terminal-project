from __future__ import annotations

import uuid
from datetime import datetime, timezone

import pytest
from fastapi import HTTPException
from sqlmodel import Session, select

from app.api.routes.strategies import delete_strategy, stop_strategy
from app.bots.mm_client import MmBotError
from app.core.db import engine
from app.models import BotRun, BotStatus, Exchange, Strategy, StrategyStatus, User

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


def _create_running_strategy(session: Session) -> tuple[User, Strategy, BotRun]:
    exchange = session.exec(select(Exchange).where(Exchange.slug == "extended")).first()
    assert exchange is not None

    user = User(
        email=f"stop-delete-{uuid.uuid4().hex}@example.com",
        hashed_password="test-hash",
    )
    session.add(user)
    session.flush()

    strategy = Strategy(
        name="Test strategy",
        user_id=user.id,
        exchange_id=exchange.id,
        status=StrategyStatus.ACTIVE,
        strategy_type="grid",
        config={"market": "BTC-USD", "order_size": "0.01"},
    )
    session.add(strategy)
    session.flush()

    bot_run = BotRun(
        strategy_id=strategy.id,
        status=BotStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
        last_heartbeat_at=datetime.now(timezone.utc),
    )
    session.add(bot_run)
    session.commit()
    session.refresh(user)
    session.refresh(strategy)
    session.refresh(bot_run)
    return user, strategy, bot_run


async def test_stop_strategy_does_not_flip_status_when_mm_bot_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _fail_stop(_run_id: str) -> dict:
        raise MmBotError("MM bot unavailable")

    monkeypatch.setattr("app.api.routes.strategies.stop_run", _fail_stop)

    with Session(engine) as session:
        user, strategy, bot_run = _create_running_strategy(session)

        with pytest.raises(HTTPException) as exc_info:
            await stop_strategy(session=session, current_user=user, strategy_id=strategy.id)

        assert exc_info.value.status_code == 502
        refreshed_run = session.get(BotRun, bot_run.id)
        assert refreshed_run is not None
        assert refreshed_run.status == BotStatus.RUNNING
        refreshed_strategy = session.get(Strategy, strategy.id)
        assert refreshed_strategy is not None
        assert refreshed_strategy.status == StrategyStatus.ACTIVE


async def test_delete_strategy_fails_closed_when_mm_bot_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _fail_stop(_run_id: str) -> dict:
        raise MmBotError("MM bot unavailable")

    monkeypatch.setattr("app.api.routes.strategies.stop_run", _fail_stop)

    with Session(engine) as session:
        user, strategy, bot_run = _create_running_strategy(session)

        with pytest.raises(HTTPException) as exc_info:
            await delete_strategy(session=session, current_user=user, strategy_id=strategy.id)

        assert exc_info.value.status_code == 502
        assert session.get(Strategy, strategy.id) is not None
        refreshed_run = session.get(BotRun, bot_run.id)
        assert refreshed_run is not None
        assert refreshed_run.status == BotStatus.RUNNING


async def test_delete_strategy_removes_strategy_after_successful_stop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _ok_stop(_run_id: str) -> dict:
        return {"status": "stopped"}

    monkeypatch.setattr("app.api.routes.strategies.stop_run", _ok_stop)

    with Session(engine) as session:
        user, strategy, _ = _create_running_strategy(session)

        result = await delete_strategy(
            session=session,
            current_user=user,
            strategy_id=strategy.id,
        )

        assert result.message == "deleted"
        assert session.get(Strategy, strategy.id) is None
