from decimal import Decimal

from fastapi import APIRouter
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import ActivePositionPublic, Exchange, OrderSide, PositionSnapshot, Strategy

router = APIRouter(prefix="/positions", tags=["positions"])

def _format_currency(value: Decimal | None) -> str:
    if value is None:
        return "$0"
    return f"${float(value):,.2f}"


def _format_pnl(value: Decimal | None) -> str:
    if value is None:
        return "$0"
    sign = "+" if value >= 0 else "-"
    return f"{sign}${abs(float(value)):,.2f}"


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
    latest: dict[tuple[str, str, str], tuple[PositionSnapshot, Exchange]] = {}
    for snap, exchange in snapshots:
        key = (str(snap.strategy_id), str(snap.exchange_id), snap.market)
        current = latest.get(key)
        if current is None or snap.timestamp > current[0].timestamp:
            latest[key] = (snap, exchange)
    response: list[ActivePositionPublic] = []
    for snap, exchange in latest.values():
        size = snap.size or Decimal("0")
        mark_price = snap.mark_price or snap.entry_price
        notional = abs(size) * (mark_price or Decimal("0"))
        size_display = _format_currency(notional) if notional else str(size)
        pnl_value: Decimal | None = None
        if snap.entry_price is not None and snap.mark_price is not None and snap.size:
            pnl_value = (snap.mark_price - snap.entry_price) * snap.size
            if snap.side == OrderSide.SELL:
                pnl_value = -pnl_value
        response.append(
            ActivePositionPublic(
                id=str(snap.id),
                strategy_id=str(snap.strategy_id),
                size=size_display,
                pnl=_format_pnl(pnl_value),
                delta=0.0,
                status="Running",
                venue=exchange.name,
            )
        )
    return response
