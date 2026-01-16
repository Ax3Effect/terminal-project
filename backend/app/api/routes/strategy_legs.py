import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.exchanges.catalog import get_exchange_seed
from app.models import (
    Exchange,
    ExchangeCredential,
    Strategy,
    StrategyLeg,
    StrategyLegCreate,
    StrategyLegPublic,
    StrategyLegUpdate,
    StrategyStatus,
)

router = APIRouter(prefix="/strategies", tags=["strategy-legs"])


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


def _get_strategy(session: SessionDep, user_id: uuid.UUID, strategy_id: uuid.UUID) -> Strategy:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != user_id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    return strategy


def _validate_credential(
    session: SessionDep,
    user_id: uuid.UUID,
    exchange_id: uuid.UUID,
    credential_id: uuid.UUID | None,
) -> None:
    if not credential_id:
        return
    credential = session.get(ExchangeCredential, credential_id)
    if not credential or credential.user_id != user_id:
        raise HTTPException(status_code=400, detail="Invalid credential")
    if credential.exchange_id != exchange_id:
        raise HTTPException(status_code=400, detail="Credential exchange mismatch")


@router.get("/{strategy_id}/legs", response_model=list[StrategyLegPublic])
def list_legs(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> list[StrategyLegPublic]:
    strategy = _get_strategy(session, current_user.id, strategy_id)
    statement = select(StrategyLeg).where(StrategyLeg.strategy_id == strategy.id)
    return list(session.exec(statement))


@router.post("/{strategy_id}/legs", response_model=StrategyLegPublic)
def create_leg(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
    leg_in: StrategyLegCreate,
) -> StrategyLegPublic:
    strategy = _get_strategy(session, current_user.id, strategy_id)
    if strategy.status == StrategyStatus.ACTIVE:
        raise HTTPException(
            status_code=400, detail="Cannot modify legs while strategy is active"
        )
    exchange = _get_exchange_by_slug(session, leg_in.exchange_slug)
    _validate_credential(session, current_user.id, exchange.id, leg_in.credential_id)
    leg = StrategyLeg(
        strategy_id=strategy.id,
        exchange_id=exchange.id,
        credential_id=leg_in.credential_id,
        market=leg_in.market,
        role=leg_in.role,
    )
    session.add(leg)
    session.commit()
    session.refresh(leg)
    return leg


@router.patch("/{strategy_id}/legs/{leg_id}", response_model=StrategyLegPublic)
def update_leg(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
    leg_id: uuid.UUID,
    leg_in: StrategyLegUpdate,
) -> StrategyLegPublic:
    strategy = _get_strategy(session, current_user.id, strategy_id)
    if strategy.status == StrategyStatus.ACTIVE:
        raise HTTPException(
            status_code=400, detail="Cannot modify legs while strategy is active"
        )
    leg = session.get(StrategyLeg, leg_id)
    if not leg or leg.strategy_id != strategy_id:
        raise HTTPException(status_code=404, detail="Strategy leg not found")

    update_data = leg_in.model_dump(exclude_unset=True)
    if "exchange_slug" in update_data:
        exchange_slug = update_data.pop("exchange_slug")
        if exchange_slug:
            exchange = _get_exchange_by_slug(session, exchange_slug)
            update_data["exchange_id"] = exchange.id
            if "credential_id" not in update_data and leg.credential_id:
                credential = session.get(ExchangeCredential, leg.credential_id)
                if credential and credential.exchange_id != exchange.id:
                    raise HTTPException(
                        status_code=400,
                        detail="Credential exchange mismatch",
                    )

    if "exchange_id" in update_data:
        exchange_id = update_data["exchange_id"]
        _validate_credential(
            session,
            current_user.id,
            exchange_id,
            update_data.get("credential_id", leg.credential_id),
        )
    else:
        _validate_credential(
            session,
            current_user.id,
            leg.exchange_id,
            update_data.get("credential_id"),
        )

    leg.sqlmodel_update(update_data)
    leg.updated_at = datetime.now(timezone.utc)
    session.add(leg)
    session.commit()
    session.refresh(leg)
    return leg


@router.delete("/{strategy_id}/legs/{leg_id}")
def delete_leg(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
    leg_id: uuid.UUID,
) -> dict[str, str]:
    strategy = _get_strategy(session, current_user.id, strategy_id)
    if strategy.status == StrategyStatus.ACTIVE:
        raise HTTPException(
            status_code=400, detail="Cannot modify legs while strategy is active"
        )
    leg = session.get(StrategyLeg, leg_id)
    if not leg or leg.strategy_id != strategy_id:
        raise HTTPException(status_code=404, detail="Strategy leg not found")
    session.delete(leg)
    session.commit()
    return {"status": "deleted"}
