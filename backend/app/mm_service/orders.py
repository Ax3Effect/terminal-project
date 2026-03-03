from __future__ import annotations

import asyncio
import logging
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.exchanges.types import OrderRequest, OrderSide, OrderType, Position
from app.mm_service.trading_stream import trading_stream_client
from app.models import Exchange, ExchangeCredential
from app.observability import record_order_operation

logger = logging.getLogger("app.mm_service.orders")

_HISTORY_CACHE_TTL_SECONDS = 5.0
_HISTORY_CACHE_MAX_ITEMS = 256
_history_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_history_cache_lock = asyncio.Lock()

def _record_order_result(
    *,
    operation: str,
    started_at: float,
    exchange_slug: str | None,
    ok: bool,
    reason: str | None = None,
) -> None:
    record_order_operation(
        exchange=exchange_slug,
        operation=operation,
        duration_seconds=time.perf_counter() - started_at,
        ok=ok,
        reason=reason,
    )


def _order_failure(
    *,
    operation: str,
    started_at: float,
    exchange_slug: str | None,
    reason: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    _record_order_result(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange_slug,
        ok=False,
        reason=reason,
    )
    return payload


def _order_success(
    *,
    operation: str,
    started_at: float,
    exchange_slug: str | None,
    payload: dict[str, Any],
) -> dict[str, Any]:
    _record_order_result(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange_slug,
        ok=True,
        reason="ok",
    )
    return payload


def _auth_error_payload(exc: AuthenticationError) -> dict[str, Any]:
    payload: dict[str, Any] = {"ok": False, "reason": "invalid_credentials"}
    if settings.ENVIRONMENT == "local" or settings.MM_BOT_DEBUG:
        payload["detail"] = str(exc)
    return payload


def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump()
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


def _serialize_with_exchange(items: list[Any], exchange_slug: str) -> list[dict[str, Any]]:
    serialized: list[dict[str, Any]] = []
    for item in items:
        payload = _serialize(item)
        payload["exchange_slug"] = exchange_slug
        serialized.append(payload)
    return serialized


def _normalize_status(value: Any) -> str:
    return str(value or "").strip().lower()


def _status_from_payload(value: Any) -> str:
    if hasattr(value, "value"):
        return _normalize_status(getattr(value, "value"))
    return _normalize_status(value)


def _history_cache_key(
    *,
    namespace: str,
    credential_id: uuid.UUID,
    market: str | None,
    status: str | None = None,
) -> str:
    return "|".join(
        [
            namespace,
            str(credential_id),
            (market or "*").strip().lower(),
            (status or "*").strip().lower(),
        ]
    )


async def _history_cache_get(key: str) -> dict[str, Any] | None:
    now = time.monotonic()
    async with _history_cache_lock:
        cached = _history_cache.get(key)
        if cached is None:
            return None
        expires_at, payload = cached
        if now >= expires_at:
            _history_cache.pop(key, None)
            return None
        return payload


async def _history_cache_set(key: str, payload: dict[str, Any]) -> None:
    async with _history_cache_lock:
        if len(_history_cache) >= _HISTORY_CACHE_MAX_ITEMS:
            oldest_key = min(_history_cache.items(), key=lambda item: item[1][0])[0]
            _history_cache.pop(oldest_key, None)
        _history_cache[key] = (time.monotonic() + _HISTORY_CACHE_TTL_SECONDS, payload)


async def _history_cache_invalidate_credential(credential_id: uuid.UUID) -> None:
    cred_token = f"|{credential_id}|"
    async with _history_cache_lock:
        keys_to_delete = [key for key in _history_cache if cred_token in key]
        for key in keys_to_delete:
            _history_cache.pop(key, None)


async def invalidate_history_cache_for_credential(credential_id: uuid.UUID) -> None:
    await _history_cache_invalidate_credential(credential_id)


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
    operation = "get_open_orders"
    started_at = time.perf_counter()
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.get_open_orders credential=%s market=%s", credential_id, market
        )
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="credential_not_found",
                payload={"ok": False, "reason": "credential_not_found"},
            )
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="exchange_not_found",
                payload={"ok": False, "reason": "exchange_not_found"},
            )

    # Try WS cache for Hyperliquid (zero REST calls)
    if exchange.slug == "hyperliquid":
        try:
            from app.mm_service.main import trading_account_streamer
            ws_cache = trading_account_streamer.get_cached_snapshot(str(credential_id))
        except Exception:
            ws_cache = None
        if ws_cache is not None:
            cached_orders = ws_cache["orders"]
            if market:
                market_norm = market.strip()
                cached_orders = [
                    o for o in cached_orders
                    if str(o.get("market", "")).strip() == market_norm
                ]
            return _order_success(
                operation=operation,
                started_at=started_at,
                exchange_slug=exchange.slug,
                payload={
                    "ok": True,
                    "exchange_slug": exchange.slug,
                    "items": cached_orders,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                },
            )

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            orders = await connector.get_open_orders(market=market)
    except AuthenticationError as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="invalid_credentials",
            payload=_auth_error_payload(exc),
        )
    except RateLimitError:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="rate_limited",
            payload={"ok": False, "reason": "rate_limited", "retry_after_seconds": 30},
        )
    except (ExchangeError, NotImplementedError) as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="exchange_error",
            payload={"ok": False, "reason": str(exc) or "exchange_error"},
        )
    except Exception as exc:  # pragma: no cover - runtime guard
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="unknown_error",
            payload={"ok": False, "reason": str(exc) or "unknown_error"},
        )

    return _order_success(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange.slug,
        payload={
        "ok": True,
        "exchange_slug": exchange.slug,
        "items": [_serialize(order) for order in orders],
        "timestamp": datetime.now(timezone.utc).isoformat(),
        },
    )


async def get_trade_history(
    credential_id: uuid.UUID, *, market: str | None = None
) -> dict[str, Any]:
    operation = "get_trade_history"
    started_at = time.perf_counter()
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.get_trade_history credential=%s market=%s", credential_id, market
        )
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="credential_not_found",
                payload={"ok": False, "reason": "credential_not_found"},
            )
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="exchange_not_found",
                payload={"ok": False, "reason": "exchange_not_found"},
            )

    cache_key = _history_cache_key(
        namespace="trades",
        credential_id=credential_id,
        market=market,
    )
    cached = await _history_cache_get(cache_key)
    if cached is not None:
        return cached

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            fills = await connector.get_fills(market=market)
    except AuthenticationError as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="invalid_credentials",
            payload=_auth_error_payload(exc),
        )
    except RateLimitError:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="rate_limited",
            payload={"ok": False, "reason": "rate_limited", "retry_after_seconds": 30},
        )
    except (ExchangeError, NotImplementedError) as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="exchange_error",
            payload={"ok": False, "reason": str(exc) or "exchange_error"},
        )
    except Exception as exc:  # pragma: no cover - runtime guard
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="unknown_error",
            payload={"ok": False, "reason": str(exc) or "unknown_error"},
        )

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "items": _serialize_with_exchange(fills, exchange.slug),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await _history_cache_set(cache_key, response)
    return _order_success(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange.slug,
        payload=response,
    )


async def get_order_history(
    credential_id: uuid.UUID,
    *,
    market: str | None = None,
    status: str = "filled",
) -> dict[str, Any]:
    if settings.MM_BOT_DEBUG:
        logger.debug(
            "mm.get_order_history credential=%s market=%s status=%s",
            credential_id,
            market,
            status,
        )
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found"}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found"}

    normalized_status = _normalize_status(status) or "filled"
    apply_status_filter = normalized_status not in {"", "all"}
    connector_status = normalized_status if apply_status_filter else None
    cache_key = _history_cache_key(
        namespace="orders_history",
        credential_id=credential_id,
        market=market,
        status=normalized_status if apply_status_filter else None,
    )
    cached = await _history_cache_get(cache_key)
    if cached is not None:
        return cached

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            orders = await connector.get_order_history(
                market=market, status=connector_status
            )
    except AuthenticationError as exc:
        return _auth_error_payload(exc)
    except RateLimitError:
        return {"ok": False, "reason": "rate_limited", "retry_after_seconds": 30}
    except (ExchangeError, NotImplementedError) as exc:
        return {"ok": False, "reason": str(exc) or "exchange_error"}
    except Exception as exc:  # pragma: no cover - runtime guard
        return {"ok": False, "reason": str(exc) or "unknown_error"}

    filtered_orders = []
    for order in orders:
        payload = _serialize(order)
        if apply_status_filter and _status_from_payload(payload.get("status")) != normalized_status:
            continue
        filtered_orders.append(payload)

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "items": [
            {**item, "exchange_slug": exchange.slug} for item in filtered_orders
        ],
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await _history_cache_set(cache_key, response)
    return response


async def place_order(credential_id: uuid.UUID, order: OrderRequest) -> dict[str, Any]:
    operation = "place_order"
    started_at = time.perf_counter()
    phase_timings: dict[str, float] = {}
    outcome = "error"
    reason: str | None = None
    error_type: str | None = None
    exchange_slug: str | None = None
    placed_order_id: str | None = None
    try:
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
        db_lookup_started_at = time.perf_counter()
        with Session(engine) as session:
            credential = session.get(ExchangeCredential, credential_id)
            if not credential:
                reason = "credential_not_found"
                return _order_failure(
                    operation=operation,
                    started_at=started_at,
                    exchange_slug=None,
                    reason="credential_not_found",
                    payload={"ok": False, "reason": "credential_not_found"},
                )
            exchange = session.get(Exchange, credential.exchange_id)
            if not exchange:
                reason = "exchange_not_found"
                return _order_failure(
                    operation=operation,
                    started_at=started_at,
                    exchange_slug=None,
                    reason="exchange_not_found",
                    payload={"ok": False, "reason": "exchange_not_found"},
                )
        phase_timings["db_lookup_ms"] = round(
            (time.perf_counter() - db_lookup_started_at) * 1000, 3
        )
        exchange_slug = exchange.slug

        service = ExchangeService()
        try:
            connector_acquire_started_at = time.perf_counter()
            async with service.connector_for_credential(exchange.slug, credential) as connector:
                phase_timings["connector_acquire_ms"] = round(
                    (time.perf_counter() - connector_acquire_started_at) * 1000, 3
                )
                exchange_place_started_at = time.perf_counter()
                placed = await connector.place_order(order)
                phase_timings["exchange_place_ms"] = round(
                    (time.perf_counter() - exchange_place_started_at) * 1000, 3
                )
        except AuthenticationError as exc:
            # Surface this in local dev logs even if clients only show "invalid_credentials".
            logger.warning(
                "mm.place_order auth error credential=%s exchange=%s: %s",
                credential_id,
                exchange.slug,
                exc,
            )
            outcome = "client_error"
            reason = "invalid_credentials"
            error_type = exc.__class__.__name__.lower()
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=exchange.slug,
                reason="invalid_credentials",
                payload=_auth_error_payload(exc),
            )
        except RateLimitError:
            outcome = "client_error"
            reason = "rate_limited"
            error_type = "ratelimiterror"
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=exchange.slug,
                reason="rate_limited",
                payload={"ok": False, "reason": "rate_limited", "retry_after_seconds": 30},
            )
        except (ExchangeError, NotImplementedError, ValueError) as exc:
            outcome = "client_error"
            reason = "exchange_error"
            error_type = exc.__class__.__name__.lower()
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=exchange.slug,
                reason="exchange_error",
                payload={"ok": False, "reason": str(exc) or "exchange_error"},
            )
        except Exception as exc:  # pragma: no cover - runtime guard
            reason = "unknown_error"
            error_type = exc.__class__.__name__.lower()
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=exchange.slug,
                reason="unknown_error",
                payload={"ok": False, "reason": str(exc) or "unknown_error"},
            )

        response = {
            "ok": True,
            "exchange_slug": exchange.slug,
            "order": _serialize(placed),
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        placed_order_id = str(getattr(placed, "id", "") or "") or None
        cache_invalidate_started_at = time.perf_counter()
        await _history_cache_invalidate_credential(credential_id)
        phase_timings["cache_invalidate_ms"] = round(
            (time.perf_counter() - cache_invalidate_started_at) * 1000, 3
        )
        stream_emit_started_at = time.perf_counter()
        await trading_stream_client.emit_order_upsert(
            str(credential_id), _serialize(placed)
        )
        phase_timings["stream_emit_ms"] = round(
            (time.perf_counter() - stream_emit_started_at) * 1000, 3
        )
        outcome = "success"
        reason = "ok"
        return _order_success(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            payload=response,
        )
    finally:
        logger.log(
            logging.ERROR if outcome == "error" else logging.INFO,
            "mm.order_submit",
            extra={
                "event_name": "order_submit",
                "operation": operation,
                "credential_id": credential_id,
                "exchange_slug": exchange_slug,
                "market": order.market,
                "side": order.side,
                "order_type": order.order_type,
                "time_in_force": order.time_in_force,
                "size": order.size,
                "price": order.price,
                "reduce_only": order.reduce_only,
                "post_only": order.post_only,
                "outcome": outcome,
                "reason": reason,
                "error_type": error_type,
                "order_id": placed_order_id,
                "duration_ms": round((time.perf_counter() - started_at) * 1000, 3),
                **phase_timings,
            },
        )


async def cancel_order(credential_id: uuid.UUID, order_id: str) -> dict[str, Any]:
    operation = "cancel_order"
    started_at = time.perf_counter()
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="credential_not_found",
                payload={"ok": False, "reason": "credential_not_found"},
            )
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="exchange_not_found",
                payload={"ok": False, "reason": "exchange_not_found"},
            )

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            await connector.cancel_order(order_id)
    except AuthenticationError as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="invalid_credentials",
            payload=_auth_error_payload(exc),
        )
    except RateLimitError:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="rate_limited",
            payload={"ok": False, "reason": "rate_limited", "retry_after_seconds": 30},
        )
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="exchange_error",
            payload={"ok": False, "reason": str(exc) or "exchange_error"},
        )
    except Exception as exc:  # pragma: no cover - runtime guard
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="unknown_error",
            payload={"ok": False, "reason": str(exc) or "unknown_error"},
        )

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await _history_cache_invalidate_credential(credential_id)
    await trading_stream_client.emit_order_cancel(str(credential_id), order_id)
    return _order_success(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange.slug,
        payload=response,
    )


async def cancel_all_orders(
    credential_id: uuid.UUID, *, market: str | None = None
) -> dict[str, Any]:
    operation = "cancel_all_orders"
    started_at = time.perf_counter()
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="credential_not_found",
                payload={"ok": False, "reason": "credential_not_found"},
            )
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="exchange_not_found",
                payload={"ok": False, "reason": "exchange_not_found"},
            )

    service = ExchangeService()
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            await connector.cancel_all(market=market)
    except AuthenticationError as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="invalid_credentials",
            payload=_auth_error_payload(exc),
        )
    except RateLimitError:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="rate_limited",
            payload={"ok": False, "reason": "rate_limited", "retry_after_seconds": 30},
        )
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="exchange_error",
            payload={"ok": False, "reason": str(exc) or "exchange_error"},
        )
    except Exception as exc:  # pragma: no cover - runtime guard
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="unknown_error",
            payload={"ok": False, "reason": str(exc) or "unknown_error"},
        )

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await _history_cache_invalidate_credential(credential_id)
    return _order_success(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange.slug,
        payload=response,
    )


async def close_position(
    credential_id: uuid.UUID,
    market: str,
    side: OrderSide | str | None,
    *,
    size: Decimal | None = None,
    order_type: OrderType | str | None = None,
    price: Decimal | None = None,
) -> dict[str, Any]:
    operation = "close_position"
    started_at = time.perf_counter()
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
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="credential_not_found",
                payload={"ok": False, "reason": "credential_not_found"},
            )
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return _order_failure(
                operation=operation,
                started_at=started_at,
                exchange_slug=None,
                reason="exchange_not_found",
                payload={"ok": False, "reason": "exchange_not_found"},
            )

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
                    return _order_failure(
                        operation=operation,
                        started_at=started_at,
                        exchange_slug=exchange.slug,
                        reason="position_not_found",
                        payload={"ok": False, "reason": "position_not_found"},
                    )
                if resolved_side is None:
                    resolved_side = _normalize_side(position.side)
                resolved_size = Decimal(str(position.size))
            if resolved_size == 0:
                return _order_failure(
                    operation=operation,
                    started_at=started_at,
                    exchange_slug=exchange.slug,
                    reason="position_not_found",
                    payload={"ok": False, "reason": "position_not_found"},
                )

            if resolved_side is None:
                resolved_side = OrderSide.BUY
            close_side = (
                OrderSide.SELL if resolved_side == OrderSide.BUY else OrderSide.BUY
            )
            resolved_order_type = _normalize_order_type(order_type)
            if resolved_order_type != OrderType.MARKET and price is None:
                return _order_failure(
                    operation=operation,
                    started_at=started_at,
                    exchange_slug=exchange.slug,
                    reason="price_required",
                    payload={"ok": False, "reason": "price_required"},
                )

            order = OrderRequest(
                market=market,
                side=close_side,
                order_type=resolved_order_type,
                price=price,
                size=abs(resolved_size),
                reduce_only=True,
            )
            placed = await connector.place_order(order)
    except AuthenticationError as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="invalid_credentials",
            payload=_auth_error_payload(exc),
        )
    except RateLimitError:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="rate_limited",
            payload={"ok": False, "reason": "rate_limited", "retry_after_seconds": 30},
        )
    except (ExchangeError, NotImplementedError, ValueError) as exc:
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="exchange_error",
            payload={"ok": False, "reason": str(exc) or "exchange_error"},
        )
    except Exception as exc:  # pragma: no cover - runtime guard
        return _order_failure(
            operation=operation,
            started_at=started_at,
            exchange_slug=exchange.slug,
            reason="unknown_error",
            payload={"ok": False, "reason": str(exc) or "unknown_error"},
        )

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "order": _serialize(placed),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await _history_cache_invalidate_credential(credential_id)
    await trading_stream_client.emit_order_upsert(
        str(credential_id), _serialize(placed)
    )
    return _order_success(
        operation=operation,
        started_at=started_at,
        exchange_slug=exchange.slug,
        payload=response,
    )
