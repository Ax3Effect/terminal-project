"""Scale Order — distribute limit orders across a price range.

Places N orders between price_from and price_to with configurable
distribution (linear, ascending, descending) and skew.  Monitors fills
and auto-stops when all orders are filled or cancelled.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import OrderSide
from app.mm_service.strategies.algo_common import (
    AlgoProgress,
    _ZERO,
    _ONE,
    cancel_all_child_orders,
    place_limit_order,
    round_down_to_lot,
    round_to_tick,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class ScaleConfig:
    market: str
    side: str  # "buy" or "sell"
    total_qty: Decimal
    price_from: Decimal
    price_to: Decimal
    num_orders: int = 5
    distribution: str = "linear"  # linear | ascending | descending
    skew: Decimal = Decimal("50")  # 0 = mild, 100 = extreme
    post_only: bool = True


# ---------------------------------------------------------------------------
# Level tracking
# ---------------------------------------------------------------------------


@dataclass
class ScaleLevel:
    index: int
    price: Decimal
    qty: Decimal
    filled: Decimal = _ZERO
    order_id: str | None = None
    status: str = "pending"  # pending | open | filled | cancelled


# ---------------------------------------------------------------------------
# Distribution calculation
# ---------------------------------------------------------------------------


def _compute_levels(config: ScaleConfig, tick_size: Decimal, lot_size: Decimal) -> list[ScaleLevel]:
    n = config.num_orders
    if n < 2:
        n = 2

    # Price levels — linearly spaced
    prices: list[Decimal] = []
    for i in range(n):
        frac = Decimal(str(i)) / Decimal(str(n - 1)) if n > 1 else _ZERO
        p = config.price_from + (config.price_to - config.price_from) * frac
        prices.append(round_to_tick(p, tick_size))

    # Quantity weights based on distribution
    raw_weights: list[Decimal] = []
    skew_factor = config.skew / Decimal("100")  # 0-1

    for i in range(n):
        if config.distribution == "ascending":
            # More qty at higher indices (higher prices for buy = worse fills,
            # lower prices for sell = worse fills)
            base = Decimal(str(i + 1))
            w = base ** (_ONE + skew_factor * Decimal("2"))
        elif config.distribution == "descending":
            base = Decimal(str(n - i))
            w = base ** (_ONE + skew_factor * Decimal("2"))
        else:
            # Linear — equal distribution
            w = _ONE
        raw_weights.append(w)

    total_weight = sum(raw_weights)
    levels: list[ScaleLevel] = []
    allocated = _ZERO

    for i in range(n):
        if i == n - 1:
            # Last level gets remainder to avoid rounding dust
            qty = config.total_qty - allocated
        else:
            qty = config.total_qty * raw_weights[i] / total_weight
            qty = round_down_to_lot(qty, lot_size)

        allocated += qty
        levels.append(ScaleLevel(index=i, price=prices[i], qty=qty))

    return levels


# ---------------------------------------------------------------------------
# Runtime state builder
# ---------------------------------------------------------------------------


def _build_state(
    levels: list[ScaleLevel],
    progress: AlgoProgress,
    elapsed: float,
) -> dict[str, Any]:
    level_data = []
    for lv in levels:
        level_data.append({
            "price": str(lv.price),
            "qty": str(lv.qty),
            "filled": str(lv.filled),
            "status": lv.status,
        })
    return {
        "strategy_type": "scale",
        "filled_qty": str(progress.filled_qty),
        "total_qty": str(progress.total_qty),
        "fill_pct": f"{progress.fill_pct:.1f}",
        "vwap_price": str(progress.vwap_price),
        "total_fees": str(progress.total_fees),
        "num_fills": str(progress.num_fills),
        "num_orders": str(len(levels)),
        "levels": level_data,
        "elapsed": str(int(elapsed)),
    }


# ---------------------------------------------------------------------------
# Main strategy
# ---------------------------------------------------------------------------


async def run_scale_strategy(
    connector: ExchangeConnector,
    config: ScaleConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    start_time = time.monotonic()
    side = OrderSide.BUY if config.side.lower() == "buy" else OrderSide.SELL
    progress = AlgoProgress(total_qty=config.total_qty)
    seen_fill_ids: set[str] = set()

    # Fetch market info
    markets = await connector.list_markets()
    market_info = next((m for m in markets if m.symbol == config.market), None)
    tick_size = market_info.tick_size if market_info and market_info.tick_size else Decimal("0.1")
    lot_size = market_info.lot_size if market_info and market_info.lot_size else Decimal("0.001")
    min_order_size = market_info.min_order_size if market_info and market_info.min_order_size else _ZERO

    # Compute levels
    levels = _compute_levels(config, tick_size, lot_size)

    # Filter out levels with qty below minimum
    for lv in levels:
        if lv.qty < min_order_size:
            lv.status = "cancelled"
            logger.warning("[scale] Level %d qty %s < min %s, skipping", lv.index, lv.qty, min_order_size)

    logger.info(
        "[scale] START: market=%s side=%s total=%s levels=%d dist=%s",
        config.market, config.side, config.total_qty, len(levels), config.distribution,
    )

    tracked_ids: set[str] = set()
    prefix = f"sc{__import__('uuid').uuid4().hex[:6]}"

    try:
        # Place all orders
        for lv in levels:
            if stop_event.is_set():
                break
            if lv.status == "cancelled":
                continue

            order_id = await place_limit_order(
                connector, config.market, side, lv.price, lv.qty,
                tick_size, lot_size,
                post_only=config.post_only,
                client_prefix=prefix,
            )
            if order_id:
                lv.order_id = order_id
                lv.status = "open"
                tracked_ids.add(order_id)
                logger.info("[scale] Placed level %d: %s @ %s (id=%s)", lv.index, lv.qty, lv.price, order_id)
            else:
                lv.status = "cancelled"

        # Emit initial state
        if on_state:
            on_state(_build_state(levels, progress, time.monotonic() - start_time))

        # Monitor fills
        while not stop_event.is_set() and not progress.is_complete:
            await asyncio.sleep(2.0)

            # Check for fills
            try:
                fills = await connector.get_fills(market=config.market)
            except Exception as exc:
                logger.warning("[scale] get_fills error: %s", exc)
                continue

            for f in fills:
                if f.id in seen_fill_ids:
                    continue
                # Match to our tracked orders
                matched_level = next(
                    (lv for lv in levels if lv.order_id and lv.order_id == f.order_id),
                    None,
                )
                if matched_level is None:
                    continue

                seen_fill_ids.add(f.id)
                matched_level.filled += f.size
                if matched_level.filled >= matched_level.qty:
                    matched_level.status = "filled"
                else:
                    matched_level.status = "partial"

                fee = f.fee_paid or _ZERO
                progress.on_fill(f.size, f.price, fee)
                logger.info(
                    "[scale] FILL: level %d %s @ %s (total filled=%s/%s)",
                    matched_level.index, f.size, f.price,
                    progress.filled_qty, progress.total_qty,
                )

            # Check if all orders done
            all_done = all(lv.status in ("filled", "cancelled") for lv in levels)
            if all_done:
                break

            # Check open orders — mark cancelled if vanished
            try:
                open_orders = await connector.get_open_orders(market=config.market)
                open_ids = {o.id for o in open_orders}
                for lv in levels:
                    if lv.order_id and lv.status == "open" and lv.order_id not in open_ids:
                        lv.status = "filled" if lv.filled >= lv.qty else "cancelled"
            except Exception:
                pass

            if on_state:
                on_state(_build_state(levels, progress, time.monotonic() - start_time))

    except asyncio.CancelledError:
        logger.info("[scale] Cancelled")
    except Exception as exc:
        logger.error("[scale] Fatal: %s", exc, exc_info=True)
    finally:
        # Cancel remaining orders
        remaining_ids = {lv.order_id for lv in levels if lv.order_id and lv.status == "open"}
        if remaining_ids:
            await cancel_all_child_orders(connector, config.market, remaining_ids)

        elapsed = time.monotonic() - start_time
        logger.info(
            "[scale] DONE: filled=%s/%s vwap=%s fees=%s elapsed=%ds",
            progress.filled_qty, progress.total_qty,
            progress.vwap_price, progress.total_fees, int(elapsed),
        )
        if on_state:
            on_state(_build_state(levels, progress, elapsed))
