from fastapi import APIRouter
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import OrderFill, OrderIntent, Strategy

router = APIRouter(prefix="/trades", tags=["trades"])


@router.get("", response_model=list[OrderFill])
def list_trades(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[OrderFill]:
    statement = (
        select(OrderFill)
        .join(OrderIntent, OrderIntent.id == OrderFill.order_intent_id)
        .join(Strategy, Strategy.id == OrderIntent.strategy_id)
        .where(Strategy.user_id == current_user.id)
    )
    return list(session.exec(statement))
