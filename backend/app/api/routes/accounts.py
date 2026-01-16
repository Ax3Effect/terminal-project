from typing import Any

import uuid

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import (
    MmBotError,
    get_account_snapshot,
    get_open_orders,
    get_trade_history,
)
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


@router.get("/{credential_id}/snapshot")
async def get_account_snapshot_for_credential(
    credential_id: uuid.UUID,
    session: SessionDep,
    current_user: CurrentPrivyUser,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        return await get_account_snapshot(str(credential.id))
    except MmBotError:
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}


@router.get("/{credential_id}/orders/open")
async def list_open_orders_for_credential(
    credential_id: uuid.UUID,
    session: SessionDep,
    current_user: CurrentPrivyUser,
    market: str | None = None,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        return await get_open_orders(str(credential.id), market=market)
    except MmBotError:
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}


@router.get("/{credential_id}/trades")
async def list_trade_history_for_credential(
    credential_id: uuid.UUID,
    session: SessionDep,
    current_user: CurrentPrivyUser,
    market: str | None = None,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        return await get_trade_history(str(credential.id), market=market)
    except MmBotError:
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}
