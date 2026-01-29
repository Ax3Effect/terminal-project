from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from sqlmodel import Session
import logging

from app.core.db import engine
from app.core.config import settings
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.exchanges.types import OrderRequest, OrderSide, OrderType, Position
from app.models import Exchange, ExchangeCredential
from app.mm_service.trading_stream import trading_stream_client

logger = logging.getLogger("app.mm_service.orders")

def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump()
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


def _normalize_market(market: str) -> str:
    return market.replace("/", "-").replace("_", "-").replace("-PERP", "").replace(
        "PERP", ""
    ).strip()


def _markets_match(left: str, right: str) -> bool:
    return _normalize_market(left) == _normalize_market(right)


def _normalize_side(value: OrderSide | str | None) -> OrderSide:
    if value is None:
        return OrderSide.BUY
    if isinstance(value, OrderSide):
        return value
    return OrderSide.BUY if str(value).lower() in {"buy", "long"} else OrderSide.SELL


def _normalize_order_type(value: OrderType | str | None) -> OrderType:
    if value is None:
        return OrderType.MARKET
    if isinstance(value, OrderType):
        return value
    normalized = str(value).lower()
    if normalized == "limit":
        return OrderType.LIMIT
    if normalized == "post_only":
        return OrderType.POST_ONLY
    return OrderType.MARKET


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

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "order": _serialize(placed),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await trading_stream_client.emit_order_upsert(
        str(credential_id), _serialize(placed)
    )
    return response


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

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await trading_stream_client.emit_order_cancel(str(credential_id), order_id)
    return response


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
    orders: list[dict[str, Any]] = []
    positions: list[dict[str, Any]] = []
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            await connector.cancel_all(market=market)
            try:
                orders = [
                    _serialize(order) for order in await connector.get_open_orders()
                ]
            except Exception:
                orders = []
            try:
                positions = [
                    _serialize(position) for position in await connector.get_positions()
                ]
            except Exception:
                positions = []
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    if orders or positions:
        await trading_stream_client.emit_snapshot(
            str(credential_id), orders=orders, positions=positions
        )
    return response


async def close_position(
    credential_id: uuid.UUID,
    market: str,
    side: OrderSide | str | None,
    *,
    size: Decimal | None = None,
    order_type: OrderType | str | None = None,
    price: Decimal | None = None,
) -> dict[str, Any]:
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.close_position credential=%s market=%s side=%s size=%s type=%s price=%s",
            credential_id,
            market,
            side,
            size,
            order_type,
            price,
        )
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    normalized_market = _normalize_market(market)
    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            resolved_side = _normalize_side(side) if side is not None else None
            resolved_size = size
            if resolved_size is None:
                positions = await connector.get_positions()
                position: Position | None = next(
                    (
                        pos
                        for pos in positions
                        if _markets_match(str(pos.market), normalized_market)
                        and (
                            resolved_side is None
                            or _normalize_side(pos.side) == resolved_side
                        )
                    ),
                    None,
                )
                if position is None or position.size is None:
                    return {"ok": False, "reason": "position_not_found"}
                if resolved_side is None:
                    resolved_side = _normalize_side(position.side)
                resolved_size = Decimal(str(position.size))
            if resolved_size == 0:
                return {"ok": False, "reason": "position_not_found"}

            if resolved_side is None:
                resolved_side = OrderSide.BUY
            close_side = (
                OrderSide.SELL if resolved_side == OrderSide.BUY else OrderSide.BUY
            )
            resolved_order_type = _normalize_order_type(order_type)
            if resolved_order_type != OrderType.MARKET and price is None:
                return {"ok": False, "reason": "price_required"}

            order = OrderRequest(
                market=market,
                side=close_side,
                order_type=resolved_order_type,
                price=price,
                size=abs(resolved_size),
                reduce_only=True,
            )
            placed = await connector.place_order(order)
    except AuthenticationError:
        return {"ok": False, "reason": "invalid_credentials"}
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "order": _serialize(placed),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await trading_stream_client.emit_order_upsert(
        str(credential_id), _serialize(placed)
    )
    return response
