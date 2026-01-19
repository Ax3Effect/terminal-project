import uuid
from datetime import datetime, timezone
from decimal import Decimal, ROUND_DOWN

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.exchanges.catalog import get_exchange_seed
from app.exchanges.exceptions import ExchangeError
from app.exchanges.service import ExchangeService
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


class QuickStartStrategy(BaseModel):
    exchange_slug: str
    market: str
    budget: Decimal = Field(gt=0)
    name: str | None = None
    levels: int = Field(default=6, ge=2, le=12)
    spacing_bps: Decimal = Field(default=Decimal("25"), gt=0)
    post_only: bool = True
    reduce_only: bool = False
    credential_id: uuid.UUID | None = None
    auto_start: bool = True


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


def _round_down(value: Decimal, increment: Decimal | None) -> Decimal:
    if not increment or increment <= 0:
        return value
    return (value / increment).to_integral_value(rounding=ROUND_DOWN) * increment


def _normalize_market(market: str) -> str:
    return market.replace("/","-").replace("-PERP","")


def _resolve_credential(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    exchange: Exchange,
    credential_id: uuid.UUID | None,
) -> ExchangeCredential | None:
    credential_statement = (
        select(ExchangeCredential)
        .where(ExchangeCredential.user_id == current_user.id)
        .where(ExchangeCredential.exchange_id == exchange.id)
    )
    if credential_id:
        credential_statement = credential_statement.where(
            ExchangeCredential.id == credential_id
        )
    return session.exec(credential_statement).first()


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


@router.post("/quick-start", response_model=BotRun)
async def quick_start_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    payload: QuickStartStrategy,
) -> BotRun:
    exchange = _get_exchange_by_slug(session, payload.exchange_slug)
    normalized_market = _normalize_market(payload.market)
    credential = _resolve_credential(
        session, current_user, exchange, payload.credential_id
    )
    if not credential:
        raise HTTPException(status_code=400, detail="Missing exchange credentials")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange.slug, credential
        ) as connector:
            ticker = await connector.get_ticker(normalized_market)
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (market for market in markets if market.symbol == normalized_market), None
    )
    price = Decimal(ticker.last_price)
    levels = int(payload.levels)
    total_levels = levels * 2
    notional_per_order = payload.budget / Decimal(total_levels)
    raw_size = notional_per_order / price if price else Decimal("0")
    order_size = _round_down(raw_size, market_info.lot_size if market_info else None)
    if order_size <= 0:
        raise HTTPException(status_code=400, detail="Computed order size is too small")

    strategy_config = {
        "market": normalized_market,
        "levels": levels,
        "spacing_bps": payload.spacing_bps,
        "order_size": order_size,
        "reprice_tolerance_bps": 5,
        "post_only": payload.post_only,
        "reduce_only": payload.reduce_only,
        "price_increment": market_info.tick_size if market_info else None,
        "cooldown_seconds": 8,
        "dry_run": False,
    }
    name = payload.name or f"Grid MM {normalized_market}"

    strategy = Strategy(
        user_id=current_user.id,
        exchange_id=exchange.id,
        name=name,
        strategy_type="grid",
        credential_id=credential.id,
        config=strategy_config,
        status=StrategyStatus.DRAFT,
    )
    session.add(strategy)
    session.commit()
    session.refresh(strategy)

    if not payload.auto_start:
        bot_run = BotRun(
            strategy_id=strategy.id,
            status=BotStatus.STOPPED,
            started_at=None,
        )
        session.add(bot_run)
        session.commit()
        session.refresh(bot_run)
        return bot_run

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
