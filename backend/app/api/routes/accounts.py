from typing import Any

from fastapi import APIRouter
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.exchanges.catalog import get_exchange_seed
from app.models import Exchange, ExchangeCredential

router = APIRouter(prefix="/accounts", tags=["accounts"])


@router.get("", response_model=list[dict[str, Any]])
def list_accounts(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[dict[str, Any]]:
    statement = (
        select(ExchangeCredential, Exchange)
        .join(Exchange, Exchange.id == ExchangeCredential.exchange_id)
        .where(ExchangeCredential.user_id == current_user.id)
    )
    results = session.exec(statement).all()
    response: list[dict[str, Any]] = []
    for credential, exchange in results:
        seed = get_exchange_seed(exchange.slug)
        response.append(
            {
                "exchange_slug": exchange.slug,
                "exchange_name": exchange.name,
                "status": "connected",
                "equity": 0.0,
                "u_pnl": 0.0,
                "r_pnl": 0.0,
                "balance": "$0.00",
                "points_label": seed["points_label"] if seed else "",
            }
        )
    return response
