import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.orchestrator import stop_bot
from app.models import BotRun, BotStatus, Strategy, StrategyStatus

router = APIRouter(prefix="/risk", tags=["risk"])


async def _stop_active_bot(session: SessionDep, strategy: Strategy) -> None:
    bot = (
        session.exec(
            select(BotRun)
            .where(BotRun.strategy_id == strategy.id)
            .where(BotRun.status == BotStatus.RUNNING)
            .order_by(BotRun.created_at.desc())
        )
        .first()
    )
    if bot:
        bot.status = BotStatus.STOPPED
        bot.stopped_at = datetime.now(timezone.utc)
        session.add(bot)
        await stop_bot(bot.id)


@router.post("/{strategy_id}/grace-close")
async def grace_close(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> dict[str, str]:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    await _stop_active_bot(session, strategy)
    strategy.status = StrategyStatus.PAUSED
    session.add(strategy)
    session.commit()
    return {"status": "queued"}


@router.post("/{strategy_id}/twap-close")
async def twap_close(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> dict[str, str]:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    await _stop_active_bot(session, strategy)
    strategy.status = StrategyStatus.PAUSED
    session.add(strategy)
    session.commit()
    return {"status": "queued"}


@router.post("/{strategy_id}/panic-close")
async def panic_close(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> dict[str, str]:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    await _stop_active_bot(session, strategy)
    strategy.status = StrategyStatus.PAUSED
    session.add(strategy)
    session.commit()
    return {"status": "queued"}
