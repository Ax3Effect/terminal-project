from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlmodel import Session

from app.core.db import engine
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.models import Exchange, ExchangeCredential
from app.mm_service.trading_stream import trading_stream_client


def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump()
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


async def get_account_snapshot(credential_id: uuid.UUID) -> dict[str, Any]:
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    service = ExchangeService()
    orders: list[dict[str, Any]] = []
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            balances = await connector.get_balances()
            positions = await connector.get_positions()
            try:
                orders = [
                    _serialize(order) for order in await connector.get_open_orders()
                ]
            except Exception:
                orders = []
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "balances": [_serialize(balance) for balance in balances],
        "positions": [_serialize(position) for position in positions],
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await trading_stream_client.emit_snapshot(
        str(credential_id),
        orders=orders,
        positions=[_serialize(position) for position in positions],
    )
    return response
