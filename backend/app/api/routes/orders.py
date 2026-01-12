from fastapi import APIRouter
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import OrderIntent, OrderStatus, Strategy

router = APIRouter(prefix="/orders", tags=["orders"])


@router.get("/open", response_model=list[OrderIntent])
def list_open_orders(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[OrderIntent]:
    statement = (
        select(OrderIntent)
        .join(Strategy, Strategy.id == OrderIntent.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .where(
            ~OrderIntent.status.in_(
                [OrderStatus.FILLED, OrderStatus.CANCELED, OrderStatus.REJECTED]
            )
        )
    )
    return list(session.exec(statement))


@router.get("/history", response_model=list[OrderIntent])
def list_order_history(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[OrderIntent]:
    statement = (
        select(OrderIntent)
        .join(Strategy, Strategy.id == OrderIntent.strategy_id)
        .where(Strategy.user_id == current_user.id)
    )
    return list(session.exec(statement))
