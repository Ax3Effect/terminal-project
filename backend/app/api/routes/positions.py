from fastapi import APIRouter
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import ActivePositionPublic, Exchange, PositionSnapshot, Strategy

router = APIRouter(prefix="/positions", tags=["positions"])


@router.get("", response_model=list[PositionSnapshot])
def list_positions(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[PositionSnapshot]:
    statement = (
        select(PositionSnapshot)
        .join(Strategy, Strategy.id == PositionSnapshot.strategy_id)
        .where(Strategy.user_id == current_user.id)
    )
    return list(session.exec(statement))


@router.get("/active", response_model=list[ActivePositionPublic])
def list_active_positions(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[ActivePositionPublic]:
    statement = (
        select(PositionSnapshot, Exchange)
        .join(Strategy, Strategy.id == PositionSnapshot.strategy_id)
        .join(Exchange, Exchange.id == PositionSnapshot.exchange_id)
        .where(Strategy.user_id == current_user.id)
    )
    snapshots = list(session.exec(statement))
    response: list[ActivePositionPublic] = []
    for snap, exchange in snapshots:
        response.append(
            ActivePositionPublic(
                id=str(snap.id),
                strategy_id=str(snap.strategy_id),
                size=str(snap.size or 0),
                pnl="0",
                delta=0.0,
                status="Running",
                venue=exchange.name,
            )
        )
    return response
