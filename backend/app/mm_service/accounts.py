from __future__ import annotations

import asyncio
import logging
import uuid
from decimal import Decimal, InvalidOperation
from datetime import datetime, timezone
from typing import Any

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.exchanges.catalog import get_exchange_seed
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.service import ExchangeService
from app.models import Exchange, ExchangeCredential

logger = logging.getLogger("app.mm_service.accounts")

_IN_FLIGHT_SNAPSHOT_TASKS: dict[uuid.UUID, asyncio.Task[dict[str, Any]]] = {}
_IN_FLIGHT_SNAPSHOT_LOCK = asyncio.Lock()


def _serialize(item: Any) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump()
    if hasattr(item, "dict"):
        return item.dict()
    return {"value": item}


def _to_decimal(value: Any) -> Decimal:
    if isinstance(value, Decimal):
        return value
    try:
        return Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return Decimal("0")


def _normalize_asset_code(value: Any) -> str:
    return str(value or "").strip().upper()


def _build_balance_groups(
    exchange_slug: str, serialized_balances: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    seed = get_exchange_seed(exchange_slug)
    if seed is None:
        return []
    group_defs = seed.get("collateral_groups") or []
    if not group_defs:
        return []

    by_asset: dict[str, dict[str, Any]] = {}
    for balance in serialized_balances:
        if not isinstance(balance, dict):
            continue
        raw_asset = str(balance.get("asset") or "").strip()
        if not raw_asset:
            continue
        normalized_asset = _normalize_asset_code(raw_asset)
        entry = by_asset.setdefault(
            normalized_asset,
            {
                "asset": raw_asset,
                "total": Decimal("0"),
                "available": Decimal("0"),
            },
        )
        entry["total"] += _to_decimal(balance.get("total"))
        entry["available"] += _to_decimal(balance.get("available"))

    grouped: list[dict[str, Any]] = []
    for group in group_defs:
        group_id = str(group.get("group_id") or "").strip()
        if not group_id:
            continue
        assets = [
            _normalize_asset_code(asset)
            for asset in group.get("assets", [])
            if str(asset).strip()
        ]
        group_multipliers = group.get("multipliers") or {}
        multipliers: dict[str, float] = {}
        components: list[dict[str, Any]] = []
        group_total = Decimal("0")
        group_available = Decimal("0")

        for asset in assets:
            multiplier = _to_decimal(group_multipliers.get(asset, 1))
            multipliers[asset] = float(multiplier)
            summary = by_asset.get(asset)
            if summary is None:
                continue
            effective_total = summary["total"] * multiplier
            effective_available = summary["available"] * multiplier
            group_total += effective_total
            group_available += effective_available
            components.append(
                {
                    "asset": summary["asset"],
                    "normalized_asset": asset,
                    "total": str(summary["total"]),
                    "available": str(summary["available"]),
                    "multiplier": float(multiplier),
                    "effective_total": str(effective_total),
                    "effective_available": str(effective_available),
                }
            )

        grouped.append(
            {
                "group_id": group_id,
                "label": str(group.get("label") or group_id),
                "assets": assets,
                "multipliers": multipliers,
                "total": str(group_total),
                "available": str(group_available),
                "components": components,
            }
        )

    return grouped


def _get_ws_cache(credential_id: uuid.UUID) -> dict[str, Any] | None:
    """Try to get cached WS data from TradingAccountStreamer (Hyperliquid only)."""
    try:
        from app.mm_service.main import trading_account_streamer
        return trading_account_streamer.get_cached_snapshot(str(credential_id))
    except Exception:
        return None


async def get_account_snapshot(credential_id: uuid.UUID) -> dict[str, Any]:
    """Return an account snapshot, coalescing concurrent calls per credential."""
    async with _IN_FLIGHT_SNAPSHOT_LOCK:
        task = _IN_FLIGHT_SNAPSHOT_TASKS.get(credential_id)
        if task is None or task.done():
            task = asyncio.create_task(
                _load_account_snapshot(credential_id),
                name=f"account-snapshot-{str(credential_id)[:8]}",
            )
            _IN_FLIGHT_SNAPSHOT_TASKS[credential_id] = task
            task.add_done_callback(
                lambda done_task, cid=credential_id: _schedule_snapshot_cleanup(cid, done_task)
            )
    return await asyncio.shield(task)


def _schedule_snapshot_cleanup(
    credential_id: uuid.UUID,
    task: asyncio.Task[dict[str, Any]],
) -> None:
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(_clear_in_flight_snapshot_task(credential_id, task))
    except RuntimeError:
        # Event loop is closed; process teardown will clean in-memory state.
        return


async def _clear_in_flight_snapshot_task(
    credential_id: uuid.UUID,
    task: asyncio.Task[dict[str, Any]],
) -> None:
    async with _IN_FLIGHT_SNAPSHOT_LOCK:
        current = _IN_FLIGHT_SNAPSHOT_TASKS.get(credential_id)
        if current is task:
            _IN_FLIGHT_SNAPSHOT_TASKS.pop(credential_id, None)


async def _load_account_snapshot(credential_id: uuid.UUID) -> dict[str, Any]:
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

    serialized_balances = [_serialize(balance) for balance in balances]
    response = {
        "ok": True,
        "exchange_slug": exchange.slug,
        "balances": serialized_balances,
        "balance_groups": _build_balance_groups(exchange.slug, serialized_balances),
        "positions": positions_data,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    await service.ensure_credential_warm(exchange.slug, credential)
    return response
