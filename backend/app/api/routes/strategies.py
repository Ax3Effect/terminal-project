import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.exchanges.catalog import get_exchange_seed
from app.bots.mm_client import MmBotError, start_run, stop_run
from app.models import (
    BotRun,
    BotStatus,
    Exchange,
    ExchangeCredential,
    Strategy,
    StrategyCreate,
    StrategyLeg,
    StrategyPublic,
    StrategyStatus,
    StrategyUpdate,
)

router = APIRouter(prefix="/strategies", tags=["strategies"])


def _get_exchange_by_slug(session: SessionDep, slug: str) -> Exchange:
    exchange = session.exec(select(Exchange).where(Exchange.slug == slug)).first()
    if exchange:
        return exchange
    seed = get_exchange_seed(slug)
    if seed is None:
        raise HTTPException(status_code=404, detail="Unknown exchange")
    exchange = Exchange(
        slug=seed["slug"],
        name=seed["name"],
        status=seed["status"],
        base_url=seed["base_url"],
    )
    session.add(exchange)
    session.commit()
    session.refresh(exchange)
    return exchange


@router.get("", response_model=list[StrategyPublic])
def list_strategies(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[StrategyPublic]:
    statement = select(Strategy).where(Strategy.user_id == current_user.id)
    return list(session.exec(statement))


@router.post("", response_model=StrategyPublic)
def create_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_in: StrategyCreate,
) -> StrategyPublic:
    exchange = _get_exchange_by_slug(session, strategy_in.exchange_slug)
    if strategy_in.credential_id:
        credential = session.get(ExchangeCredential, strategy_in.credential_id)
        if (
            not credential
            or credential.user_id != current_user.id
            or credential.exchange_id != exchange.id
        ):
            raise HTTPException(status_code=400, detail="Invalid credential")
    strategy = Strategy(
        user_id=current_user.id,
        exchange_id=exchange.id,
        name=strategy_in.name,
        template_key=strategy_in.template_key,
        strategy_type=strategy_in.strategy_type,
        credential_id=strategy_in.credential_id,
        config=strategy_in.config,
        status=StrategyStatus.DRAFT,
    )
    session.add(strategy)
    session.commit()
    session.refresh(strategy)
    return strategy


@router.patch("/{strategy_id}", response_model=StrategyPublic)
def update_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
    strategy_in: StrategyUpdate,
) -> StrategyPublic:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    update_data = strategy_in.model_dump(exclude_unset=True)
    if "credential_id" in update_data and update_data["credential_id"]:
        credential = session.get(ExchangeCredential, update_data["credential_id"])
        if (
            not credential
            or credential.user_id != current_user.id
            or credential.exchange_id != strategy.exchange_id
        ):
            raise HTTPException(status_code=400, detail="Invalid credential")
    strategy.sqlmodel_update(update_data)
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(strategy)
    session.commit()
    session.refresh(strategy)
    return strategy


@router.post("/{strategy_id}/start", response_model=BotRun)
async def start_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
) -> BotRun:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    legs = list(
        session.exec(select(StrategyLeg).where(StrategyLeg.strategy_id == strategy.id))
    )
    if legs:
        for leg in legs:
            if not leg.credential_id:
                raise HTTPException(
                    status_code=400,
                    detail="Missing exchange credentials for strategy legs",
                )
            credential = session.get(ExchangeCredential, leg.credential_id)
            if not credential or credential.user_id != current_user.id:
                raise HTTPException(status_code=400, detail="Invalid credential")
            if credential.exchange_id != leg.exchange_id:
                raise HTTPException(
                    status_code=400, detail="Credential exchange mismatch"
                )
    else:
        credential_statement = (
            select(ExchangeCredential)
            .where(ExchangeCredential.user_id == current_user.id)
            .where(ExchangeCredential.exchange_id == strategy.exchange_id)
        )
        if strategy.credential_id:
            credential_statement = credential_statement.where(
                ExchangeCredential.id == strategy.credential_id
            )
        credential = session.exec(credential_statement).first()
        if credential is None:
            raise HTTPException(status_code=400, detail="Missing exchange credentials")
    bot_run = BotRun(
        strategy_id=strategy.id,
        status=BotStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
        last_heartbeat_at=datetime.now(timezone.utc),
    )
    strategy.status = StrategyStatus.ACTIVE
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(bot_run)
    session.add(strategy)
    session.commit()
    session.refresh(bot_run)
    try:
        await start_run(str(bot_run.id))
    except MmBotError as exc:
        bot_run.status = BotStatus.ERROR
        bot_run.error_message = str(exc)
        strategy.status = StrategyStatus.PAUSED
        strategy.updated_at = datetime.now(timezone.utc)
        session.add(bot_run)
        session.add(strategy)
        session.commit()
        raise HTTPException(status_code=502, detail="MM bot unavailable") from exc
    return bot_run


@router.post("/{strategy_id}/stop", response_model=BotRun)
async def stop_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
) -> BotRun:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    bot_run = session.exec(
        select(BotRun)
        .where(BotRun.strategy_id == strategy.id)
        .where(BotRun.status == BotStatus.RUNNING)
        .order_by(BotRun.created_at.desc())
    ).first()
    if bot_run is None:
        raise HTTPException(status_code=400, detail="No running bot found")
    bot_run.status = BotStatus.STOPPED
    bot_run.stopped_at = datetime.now(timezone.utc)
    strategy.status = StrategyStatus.PAUSED
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(bot_run)
    session.add(strategy)
    session.commit()
    session.refresh(bot_run)
    try:
        await stop_run(str(bot_run.id))
    except MmBotError as exc:
        raise HTTPException(status_code=502, detail="MM bot unavailable") from exc
    return bot_run
