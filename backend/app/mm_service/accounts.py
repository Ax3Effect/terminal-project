from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.models import Exchange, ExchangeCredential

logger = logging.getLogger("app.mm_service.accounts")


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
            return {"ok": False, "reason": "credential_not_found", "is_temporary": False}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found", "is_temporary": False}

    service = ExchangeService()
    orders: list[dict[str, Any]] = []
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            # Ethereal (and some other exchanges) can be slow; run independent calls concurrently.
            balances_result, positions_result, orders_result = await asyncio.gather(
                connector.get_balances(),
                connector.get_positions(),
                connector.get_open_orders(),
                return_exceptions=True,
            )
            if isinstance(balances_result, Exception):
                raise balances_result
            if isinstance(positions_result, Exception):
                raise positions_result

            balances = balances_result
            positions = positions_result

            if isinstance(orders_result, Exception):
                orders = []
            else:
                orders = [_serialize(order) for order in orders_result]
    except AuthenticationError as exc:
        reason = "invalid_credentials"
        if exchange.slug == "ethereal" and "subaccount" in str(exc).lower():
            reason = "subaccount_missing"
        return {"ok": False, "reason": reason, "is_temporary": False}
    except RateLimitError:
        return {
            "ok": False,
            "reason": "rate_limited",
            "retry_after_seconds": 30,
            "is_temporary": True,
        }
    except (ExchangeError, NotImplementedError) as exc:
        return {
            "ok": False,
            "reason": str(exc) or "exchange_error",
            "is_temporary": True,
        }
    except Exception as exc:  # pragma: no cover - runtime guard
        return {
            "ok": False,
            "reason": str(exc) or "unknown_error",
            "is_temporary": True,
        }

    if not positions:
        logger.info(
            "Account snapshot returned 0 positions for credential %s on %s (balances=%d orders=%d)",
            credential_id,
            exchange.slug,
            len(balances),
            len(orders),
        )
    elif settings.MM_BOT_DEBUG:
        logger.info(
            "Account snapshot positions=%d for credential %s on %s (balances=%d orders=%d)",
            len(positions),
            credential_id,
            exchange.slug,
            len(balances),
            len(orders),
        )

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "balances": [_serialize(balance) for balance in balances],
        "positions": [_serialize(position) for position in positions],
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    return response
