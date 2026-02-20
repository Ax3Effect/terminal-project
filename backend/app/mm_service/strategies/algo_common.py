"""Shared utilities for algorithmic order strategies (TWAP, VWAP, Chase, Scale, DN).

These are finite-execution orders that auto-stop when the target quantity is
fully filled.  They reuse the Strategy / BotRun infrastructure.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import OrderFill, OrderRequest, OrderSide, OrderStatus, OrderType

logger = logging.getLogger(__name__)

_ZERO = Decimal("0")
_ONE = Decimal("1")
_BPS = Decimal("10000")


# ---------------------------------------------------------------------------
# Rounding helpers
# ---------------------------------------------------------------------------


def round_to_tick(price: Decimal, tick_size: Decimal) -> Decimal:
    if tick_size <= _ZERO:
        return price
    return (price / tick_size).quantize(_ONE, rounding=ROUND_HALF_UP) * tick_size


def round_down_to_lot(qty: Decimal, lot_size: Decimal) -> Decimal:
    if lot_size <= _ZERO:
        return qty
    return (qty / lot_size).to_integral_value(rounding=ROUND_DOWN) * lot_size


# ---------------------------------------------------------------------------
# Progress tracker
# ---------------------------------------------------------------------------


@dataclass
class AlgoProgress:
    """Tracks execution progress for a finite-execution algo order."""

    total_qty: Decimal = _ZERO
    filled_qty: Decimal = _ZERO
    vwap_numerator: Decimal = _ZERO  # sum(price * qty) for VWAP calc
    total_fees: Decimal = _ZERO
    num_fills: int = 0

    @property
    def remaining_qty(self) -> Decimal:
        return max(self.total_qty - self.filled_qty, _ZERO)

    @property
    def fill_pct(self) -> float:
        if self.total_qty <= _ZERO:
            return 0.0
        return float(self.filled_qty / self.total_qty * 100)

    @property
    def is_complete(self) -> bool:
        return self.filled_qty >= self.total_qty

    @property
    def vwap_price(self) -> Decimal:
        if self.filled_qty <= _ZERO:
            return _ZERO
        return self.vwap_numerator / self.filled_qty

    def on_fill(self, qty: Decimal, price: Decimal, fee: Decimal = _ZERO) -> None:
        self.filled_qty += qty
        self.vwap_numerator += price * qty
        self.total_fees += fee
        self.num_fills += 1


# ---------------------------------------------------------------------------
# Order helpers
# ---------------------------------------------------------------------------


async def cancel_all_child_orders(
    connector: ExchangeConnector,
    market: str,
    tracked_ids: set[str],
) -> int:
    """Best-effort cancel of all tracked order IDs.  Returns count cancelled."""
    cancelled = 0
    for order_id in list(tracked_ids):
        try:
            await connector.cancel_order(order_id)
            cancelled += 1
        except Exception:
            pass
    return cancelled


async def wait_for_order_fill(
    connector: ExchangeConnector,
    market: str,
    order_id: str,
    timeout: float = 10.0,
    poll_interval: float = 0.5,
    seen_fill_ids: set[str] | None = None,
) -> list[OrderFill]:
    """Poll for fills on a specific order.  Returns list of new fills."""
    if seen_fill_ids is None:
        seen_fill_ids = set()
    fills: list[OrderFill] = []
    deadline = time.monotonic() + timeout

    while time.monotonic() < deadline:
        await asyncio.sleep(poll_interval)
        try:
            all_fills = await connector.get_fills(market=market)
        except Exception as exc:
            logger.warning("[algo] get_fills error: %s", exc)
            continue

        for f in all_fills:
            if f.order_id != order_id or f.id in seen_fill_ids:
                continue
            seen_fill_ids.add(f.id)
            fills.append(f)

        if fills:
            break

        # Check if order still open
        try:
            open_orders = await connector.get_open_orders(market=market)
            if not any(o.id == order_id for o in open_orders):
                # Order gone — do one last fill check
                try:
                    for f in await connector.get_fills(market=market):
                        if f.order_id == order_id and f.id not in seen_fill_ids:
                            seen_fill_ids.add(f.id)
                            fills.append(f)
                except Exception:
                    pass
                break
        except Exception:
            pass

    return fills


async def place_limit_order(
    connector: ExchangeConnector,
    market: str,
    side: OrderSide,
    price: Decimal,
    size: Decimal,
    tick_size: Decimal,
    lot_size: Decimal,
    *,
    post_only: bool = False,
    reduce_only: bool = False,
    client_prefix: str = "algo",
) -> str | None:
    """Place a limit order, returns exchange order ID or None on failure."""
    price = round_to_tick(price, tick_size)
    size = round_down_to_lot(size, lot_size)

    if price <= _ZERO or size <= _ZERO:
        return None

    cid = f"{client_prefix}{uuid.uuid4().hex[:10]}"
    order_type = OrderType.POST_ONLY if post_only else OrderType.LIMIT
    request = OrderRequest(
        market=market,
        side=side,
        order_type=order_type,
        price=price,
        size=size,
        client_order_id=cid,
        post_only=post_only,
        reduce_only=reduce_only,
    )
    try:
        order = await connector.place_order(request)
        return order.id
    except Exception as exc:
        logger.warning("[algo] Order error: %s", exc)
        return None


async def place_market_order(
    connector: ExchangeConnector,
    market: str,
    side: OrderSide,
    size: Decimal,
    lot_size: Decimal,
    *,
    reduce_only: bool = False,
    client_prefix: str = "algo",
) -> str | None:
    """Place a market order, returns exchange order ID or None on failure."""
    size = round_down_to_lot(size, lot_size)
    if size <= _ZERO:
        return None

    cid = f"{client_prefix}{uuid.uuid4().hex[:10]}"
    request = OrderRequest(
        market=market,
        side=side,
        order_type=OrderType.MARKET,
        size=size,
        client_order_id=cid,
        reduce_only=reduce_only,
    )
    try:
        order = await connector.place_order(request)
        return order.id
    except Exception as exc:
        logger.warning("[algo] Market order error: %s", exc)
        return None


def bps_offset(price: Decimal, bps: Decimal) -> Decimal:
    """Calculate price offset from basis points."""
    return price * bps / _BPS
