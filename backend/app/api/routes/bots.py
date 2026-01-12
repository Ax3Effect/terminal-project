import uuid

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import BotRun, BotRunPublic, Strategy

router = APIRouter(prefix="/bots", tags=["bots"])


@router.get("", response_model=list[BotRunPublic])
def list_bots(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[BotRunPublic]:
    statement = (
        select(BotRun)
        .join(Strategy, Strategy.id == BotRun.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .order_by(BotRun.created_at.desc())
    )
    return list(session.exec(statement))


@router.get("/{bot_id}", response_model=BotRunPublic)
def get_bot(
    session: SessionDep, current_user: CurrentPrivyUser, bot_id: uuid.UUID
) -> BotRunPublic:
    bot = session.get(BotRun, bot_id)
    if not bot:
        raise HTTPException(status_code=404, detail="Bot not found")
    strategy = session.get(Strategy, bot.strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    return bot
