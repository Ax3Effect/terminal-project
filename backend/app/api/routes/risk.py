import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import MmBotError, cancel_all_orders, stop_run
from app.models import BotRun, BotStatus, RiskState, Strategy, StrategyStatus

router = APIRouter(prefix="/risk", tags=["risk"])


class KillSwitchRequest(BaseModel):
    enabled: bool
    reason: str | None = None


class KillSwitchStatus(BaseModel):
    enabled: bool
    reason: str | None
    updated_at: datetime
    stopped_runs: int | None = None
    errors: list[str] | None = None


def _get_risk_state(session: SessionDep) -> RiskState:
    state = session.exec(select(RiskState)).first()
    if state:
        return state
    state = RiskState(kill_switch=False)
    session.add(state)
    session.commit()
    session.refresh(state)
    return state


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
        try:
            await stop_run(str(bot.id))
        except MmBotError as exc:
            raise HTTPException(status_code=502, detail="MM bot unavailable") from exc


@router.get("/kill-switch", response_model=KillSwitchStatus)
def get_kill_switch(
    session: SessionDep, current_user: CurrentPrivyUser
) -> KillSwitchStatus:
    state = _get_risk_state(session)
    return KillSwitchStatus(
        enabled=state.kill_switch,
        reason=state.reason,
        updated_at=state.updated_at,
    )


@router.post("/kill-switch", response_model=KillSwitchStatus)
async def set_kill_switch(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    payload: KillSwitchRequest,
) -> KillSwitchStatus:
    state = _get_risk_state(session)
    state.kill_switch = payload.enabled
    state.reason = payload.reason
    state.updated_at = datetime.now(timezone.utc)
    session.add(state)
    session.commit()
    session.refresh(state)

    stopped_runs = 0
    errors: list[str] = []
    if payload.enabled:
        running = list(
            session.exec(select(BotRun).where(BotRun.status == BotStatus.RUNNING))
        )
        strategy_map = {
            strategy.id: strategy
            for strategy in session.exec(select(Strategy)).all()
        }
        now = datetime.now(timezone.utc)
        for bot in running:
            bot.status = BotStatus.STOPPED
            bot.stopped_at = now
            session.add(bot)
            strategy = strategy_map.get(bot.strategy_id)
            if strategy:
                strategy.status = StrategyStatus.PAUSED
                strategy.updated_at = now
                session.add(strategy)
        session.commit()

        for bot in running:
            try:
                await stop_run(str(bot.id))
            except MmBotError:
                errors.append(f"stop_run:{bot.id}")
        for bot in running:
            strategy = strategy_map.get(bot.strategy_id)
            if not strategy or not strategy.credential_id:
                continue
            try:
                await cancel_all_orders(str(strategy.credential_id))
            except MmBotError:
                errors.append(f"cancel_all:{strategy.credential_id}")
        stopped_runs = len(running)

    return KillSwitchStatus(
        enabled=state.kill_switch,
        reason=state.reason,
        updated_at=state.updated_at,
        stopped_runs=stopped_runs if payload.enabled else None,
        errors=errors if errors else None,
    )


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
