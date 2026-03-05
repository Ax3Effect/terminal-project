from decimal import Decimal
from typing import Any

import uuid

from fastapi import APIRouter, HTTPException
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import (
    MmBotError,
    cancel_all_orders,
    cancel_order,
    get_account_snapshot,
    get_order_history,
    get_open_orders,
    get_trade_history,
    close_position,
    place_order,
)
from app.exchanges.catalog import get_exchange_seed
from app.exchanges.types import OrderRequest
from app.models import Exchange, ExchangeCredential

router = APIRouter(prefix="/accounts", tags=["accounts"])


class ClosePositionRequest(BaseModel):
    market: str
    side: str | None = None
    size: Decimal | None = None
    order_type: str | None = None
    price: Decimal | None = None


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
    except MmBotError as exc:
        if exc.args and str(exc.args[0]) == "MM bot timeout":
            return {
                "ok": False,
                "reason": "mm_bot_timeout",
                "is_temporary": True,
            }
        if exc.status_code == 401:
            return {
                "ok": False,
                "reason": "mm_bot_unauthorized",
                "is_temporary": False,
            }
        detail = getattr(exc, "detail", None)
        if detail and len(detail) > 200:
            detail = detail[:200]
        return {
            "ok": False,
            "reason": "mm_bot_unavailable",
            "detail": detail,
            "is_temporary": True,
        }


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
    except MmBotError as exc:
        if exc.args and str(exc.args[0]) == "MM bot timeout":
            return {"ok": False, "reason": "mm_bot_timeout", "is_temporary": True}
        if exc.status_code == 401:
            return {"ok": False, "reason": "mm_bot_unauthorized", "is_temporary": False}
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
    except MmBotError as exc:
        if exc.args and str(exc.args[0]) == "MM bot timeout":
            return {"ok": False, "reason": "mm_bot_timeout", "is_temporary": True}
        if exc.status_code == 401:
            return {"ok": False, "reason": "mm_bot_unauthorized", "is_temporary": False}
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}


@router.get("/{credential_id}/orders/history")
async def list_order_history_for_credential(
    credential_id: uuid.UUID,
    session: SessionDep,
    current_user: CurrentPrivyUser,
    market: str | None = None,
    status: str = "filled",
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        return await get_order_history(str(credential.id), market=market, status=status)
    except MmBotError as exc:
        if exc.args and str(exc.args[0]) == "MM bot timeout":
            return {"ok": False, "reason": "mm_bot_timeout", "is_temporary": True}
        if exc.status_code == 401:
            return {"ok": False, "reason": "mm_bot_unauthorized", "is_temporary": False}
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}


@router.post("/{credential_id}/orders")
async def place_order_for_credential(
    credential_id: uuid.UUID,
    order: OrderRequest,
    session: SessionDep,
    current_user: CurrentPrivyUser,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        payload = jsonable_encoder(order)
        return await place_order(str(credential.id), payload)
    except MmBotError as exc:
        if exc.args and str(exc.args[0]) == "MM bot timeout":
            return {"ok": False, "reason": "mm_bot_timeout", "is_temporary": True}
        if exc.status_code == 401:
            return {"ok": False, "reason": "mm_bot_unauthorized", "is_temporary": False}
        detail = getattr(exc, "detail", None)
        if detail and len(detail) > 200:
            detail = detail[:200]
        return {"ok": False, "reason": "mm_bot_unavailable", "detail": detail, "is_temporary": True}


@router.post("/{credential_id}/positions/close")
async def close_position_for_credential(
    credential_id: uuid.UUID,
    payload: ClosePositionRequest,
    session: SessionDep,
    current_user: CurrentPrivyUser,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        request_payload = jsonable_encoder(payload)
        return await close_position(str(credential.id), request_payload)
    except MmBotError as exc:
        if exc.args and str(exc.args[0]) == "MM bot timeout":
            return {"ok": False, "reason": "mm_bot_timeout", "is_temporary": True}
        if exc.status_code == 401:
            return {"ok": False, "reason": "mm_bot_unauthorized", "is_temporary": False}
        detail = getattr(exc, "detail", None)
        if detail and len(detail) > 200:
            detail = detail[:200]
        return {"ok": False, "reason": "mm_bot_unavailable", "detail": detail, "is_temporary": True}


@router.post("/{credential_id}/orders/cancel")
async def cancel_order_for_credential(
    credential_id: uuid.UUID,
    order_id: str,
    session: SessionDep,
    current_user: CurrentPrivyUser,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    try:
        return await cancel_order(str(credential.id), order_id)
    except MmBotError:
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}


@router.post("/{credential_id}/orders/cancel-all")
async def cancel_all_orders_for_credential(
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
        return await cancel_all_orders(str(credential.id), market=market)
    except MmBotError:
        return {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}
