from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlmodel import Session
import logging

from app.core.db import engine
from app.core.config import settings
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.exchanges.types import OrderRequest
from app.models import Exchange, ExchangeCredential

logger = logging.getLogger("app.mm_service.orders")

def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump()
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


async def get_open_orders(
    credential_id: uuid.UUID, *, market: str | None = None
) -> dict[str, Any]:
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.get_open_orders credential=%s market=%s", credential_id, market
        )
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            orders = await connector.get_open_orders(market=market)
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    return {
        "ok": True,
        "exchange_slug": exchange.slug,
        "items": [_serialize(order) for order in orders],
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


async def get_trade_history(
    credential_id: uuid.UUID, *, market: str | None = None
) -> dict[str, Any]:
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.get_trade_history credential=%s market=%s", credential_id, market
        )
    if market is None:
        return {"ok": False, "reason": "market_required"}
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            fills = await connector.get_fills(market=market)
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    return {
        "ok": True,
        "exchange_slug": exchange.slug,
        "items": [_serialize(fill) for fill in fills],
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


async def place_order(credential_id: uuid.UUID, order: OrderRequest) -> dict[str, Any]:
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.place_order credential=%s market=%s side=%s type=%s size=%s price=%s",
            credential_id,
            order.market,
            order.side,
            order.order_type,
            order.size,
            order.price,
        )
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            placed = await connector.place_order(order)
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    return {
        "ok": True,
        "exchange_slug": exchange.slug,
        "order": _serialize(placed),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


async def cancel_order(credential_id: uuid.UUID, order_id: str) -> dict[str, Any]:
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            await connector.cancel_order(order_id)
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    return {
        "ok": True,
        "exchange_slug": exchange.slug,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


async def cancel_all_orders(
    credential_id: uuid.UUID, *, market: str | None = None
) -> dict[str, Any]:
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            await connector.cancel_all(market=market)
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    return {
        "ok": True,
        "exchange_slug": exchange.slug,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
