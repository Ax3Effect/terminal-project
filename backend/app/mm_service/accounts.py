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


def _get_ws_cache(credential_id: uuid.UUID) -> dict[str, Any] | None:
    """Try to get cached WS data from TradingAccountStreamer (Hyperliquid only)."""
    try:
        from app.mm_service.main import trading_account_streamer
        return trading_account_streamer.get_cached_snapshot(str(credential_id))
    except Exception:
        return None


async def get_account_snapshot(credential_id: uuid.UUID) -> dict[str, Any]:
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found", "is_temporary": False}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found", "is_temporary": False}

    # For Hyperliquid: use WS cache for positions/orders, only REST for balances
    ws_cache = _get_ws_cache(credential_id) if exchange.slug == "hyperliquid" else None

    service = ExchangeService()
    orders: list[dict[str, Any]] = []
    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            if ws_cache is not None:
                # WS cache hit — only fetch balances via REST
                # (spotClearinghouseState has no WS subscription)
                balances = await connector.get_balances()
                positions_data = ws_cache["positions"]
                orders = ws_cache["orders"]
                logger.debug(
                    "Account snapshot from WS cache: cred=%s positions=%d orders=%d",
                    credential_id, len(positions_data), len(orders),
                )
            else:
                # No WS cache — full REST fallback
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
                positions_data = [_serialize(position) for position in positions_result]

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

    if not positions_data:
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
            len(positions_data),
            credential_id,
            exchange.slug,
            len(balances),
            len(orders),
        )

    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "balances": [_serialize(balance) for balance in balances],
        "positions": positions_data,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await service.ensure_credential_warm(exchange.slug, credential)
    return response
