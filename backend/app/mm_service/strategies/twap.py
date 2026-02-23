"""TWAP — Time-Weighted Average Price execution.

Splits a large order into equal-sized slices executed at regular intervals
over a configurable duration.  Unfilled slices carry forward.  Supports
randomized jitter and urgency-based pricing.
"""

from __future__ import annotations

import asyncio
import logging
import random
import time
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import OrderSide
from app.mm_service.strategies.algo_common import (
    AlgoProgress,
    _ZERO,
    _BPS,
    bps_offset,
    cancel_all_child_orders,
    place_limit_order,
    round_down_to_lot,
    round_to_tick,
    wait_for_order_fill,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class TWAPConfig:
    market: str
    side: str  # "buy" or "sell"
    total_qty: Decimal
    duration_seconds: int = 1800  # 30 minutes default
    urgency_bps: Decimal = Decimal("0")  # 0 = passive, 200 = aggressive
    num_slices: int = 0  # 0 = auto-calculate
    randomize_pct: float = 15.0
    limit_only: bool = True


# ---------------------------------------------------------------------------
# State builder
# ---------------------------------------------------------------------------


def _build_state(
    progress: AlgoProgress,
    config: TWAPConfig,
    current_slice: int,
    total_slices: int,
    elapsed: float,
    time_remaining: float,
) -> dict[str, Any]:
    return {
        "strategy_type": "twap",
        "filled_qty": str(progress.filled_qty),
        "total_qty": str(progress.total_qty),
        "fill_pct": f"{progress.fill_pct:.1f}",
        "vwap_price": str(progress.vwap_price),
        "total_fees": str(progress.total_fees),
        "num_fills": str(progress.num_fills),
        "current_slice": str(current_slice),
        "total_slices": str(total_slices),
        "elapsed": str(int(elapsed)),
        "time_remaining": str(max(0, int(time_remaining))),
        "duration_seconds": str(config.duration_seconds),
    }


# ---------------------------------------------------------------------------
# Core execution (shared with VWAP via volume_weights parameter)
# ---------------------------------------------------------------------------


async def run_time_split_strategy(
    connector: ExchangeConnector,
    market: str,
    side_str: str,
    total_qty: Decimal,
    duration_seconds: int,
    urgency_bps: Decimal,
    num_slices: int,
    randomize_pct: float,
    limit_only: bool,
    volume_weights: list[Decimal] | None,
    strategy_type: str,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    """Shared engine for TWAP and VWAP execution."""
    if stop_event is None:
        stop_event = asyncio.Event()

    start_time = time.monotonic()
    side = OrderSide.BUY if side_str.lower() == "buy" else OrderSide.SELL
    progress = AlgoProgress(total_qty=total_qty)
    seen_fill_ids: set[str] = set()

    # Fetch market info
    markets = await connector.list_markets()
    market_info = next((m for m in markets if m.symbol == market), None)
    tick_size = market_info.tick_size if market_info and market_info.tick_size else Decimal("0.1")
    lot_size = market_info.lot_size if market_info and market_info.lot_size else Decimal("0.001")

    # Auto-calculate slices: ~30s per slice
    if num_slices <= 0:
        num_slices = max(int(duration_seconds / 30), 2)

    # Compute per-slice quantities
    if volume_weights and len(volume_weights) == num_slices:
        total_weight = sum(volume_weights)
        slice_qtys = [
            round_down_to_lot(total_qty * w / total_weight, lot_size)
            for w in volume_weights
        ]
        # Assign remainder to last slice
        allocated = sum(slice_qtys[:-1])
        slice_qtys[-1] = total_qty - allocated
    else:
        base_qty = round_down_to_lot(total_qty / Decimal(str(num_slices)), lot_size)
        slice_qtys = [base_qty] * num_slices
        allocated = base_qty * Decimal(str(num_slices - 1))
        slice_qtys[-1] = total_qty - allocated

    interval = duration_seconds / num_slices
    prefix = f"tw{__import__('uuid').uuid4().hex[:6]}"

    logger.info(
        "[%s] START: market=%s side=%s qty=%s duration=%ds slices=%d",
        strategy_type, market, side_str, total_qty, duration_seconds, num_slices,
    )

    try:
        carry_forward = _ZERO

        for slice_idx in range(num_slices):
            if stop_event.is_set() or progress.is_complete:
                break

            # Wait until target time with jitter
            target_time = start_time + interval * slice_idx
            jitter = 0.0
            if randomize_pct > 0 and slice_idx > 0:
                max_jitter = interval * randomize_pct / 100.0
                jitter = random.uniform(-max_jitter, max_jitter)

            wait_until = target_time + jitter
            now = time.monotonic()
            if wait_until > now:
                try:
                    await asyncio.wait_for(
                        stop_event.wait(),
                        timeout=wait_until - now,
                    )
                    break  # stop_event was set
                except asyncio.TimeoutError:
                    pass

            if stop_event.is_set():
                break

            # Calculate slice qty + carry forward
            slice_qty = slice_qtys[slice_idx] + carry_forward
            remaining = progress.remaining_qty
            slice_qty = min(slice_qty, remaining)
            slice_qty = round_down_to_lot(slice_qty, lot_size)

            if slice_qty <= _ZERO:
                continue

            # Get ticker and calculate limit price
            try:
                ticker = await connector.get_ticker(market)
            except Exception as exc:
                logger.warning("[%s] ticker error: %s", strategy_type, exc)
                carry_forward = slice_qty
                continue

            if side == OrderSide.BUY:
                base_price = ticker.bid or ticker.last_price
                limit_price = base_price + bps_offset(base_price, urgency_bps)
                # Don't cross ask
                if ticker.ask and limit_price >= ticker.ask:
                    limit_price = base_price
            else:
                base_price = ticker.ask or ticker.last_price
                limit_price = base_price - bps_offset(base_price, urgency_bps)
                # Don't cross bid
                if ticker.bid and limit_price <= ticker.bid:
                    limit_price = base_price

            limit_price = round_to_tick(limit_price, tick_size)

            # Place order
            order_id = await place_limit_order(
                connector, market, side, limit_price, slice_qty,
                tick_size, lot_size,
                post_only=limit_only,
                client_prefix=prefix,
            )

            if order_id is None:
                carry_forward = slice_qty
                continue

            logger.info(
                "[%s] Slice %d/%d: %s @ %s (id=%s)",
                strategy_type, slice_idx + 1, num_slices, slice_qty, limit_price, order_id,
            )

            # Wait for fill until next slice time
            fill_timeout = interval * 0.8  # Leave 20% buffer
            fills = await wait_for_order_fill(
                connector, market, order_id,
                timeout=fill_timeout,
                seen_fill_ids=seen_fill_ids,
            )

            filled_this_slice = _ZERO
            for f in fills:
                fee = f.fee_paid or _ZERO
                progress.on_fill(f.size, f.price, fee)
                filled_this_slice += f.size

            # Cancel unfilled remainder
            try:
                await connector.cancel_order(order_id)
            except Exception:
                pass

            unfilled = slice_qty - filled_this_slice
            carry_forward = max(unfilled, _ZERO)

            if filled_this_slice > _ZERO:
                logger.info(
                    "[%s] Slice %d filled=%s carry=%s (progress=%s/%s)",
                    strategy_type, slice_idx + 1, filled_this_slice, carry_forward,
                    progress.filled_qty, progress.total_qty,
                )

            # Emit state
            elapsed = time.monotonic() - start_time
            time_remaining = duration_seconds - elapsed
            if on_state:
                on_state({
                    "strategy_type": strategy_type,
                    "filled_qty": str(progress.filled_qty),
                    "total_qty": str(progress.total_qty),
                    "fill_pct": f"{progress.fill_pct:.1f}",
                    "vwap_price": str(progress.vwap_price),
                    "total_fees": str(progress.total_fees),
                    "num_fills": str(progress.num_fills),
                    "current_slice": str(slice_idx + 1),
                    "total_slices": str(num_slices),
                    "elapsed": str(int(elapsed)),
                    "time_remaining": str(max(0, int(time_remaining))),
                    "duration_seconds": str(duration_seconds),
                })

    except asyncio.CancelledError:
        logger.info("[%s] Cancelled", strategy_type)
    except Exception as exc:
        logger.error("[%s] Fatal: %s", strategy_type, exc, exc_info=True)
    finally:
        # Cancel any remaining orders
        try:
            open_orders = await connector.get_open_orders(market=market)
            our_ids = {o.id for o in open_orders if o.client_order_id and o.client_order_id.startswith(prefix)}
            if our_ids:
                await cancel_all_child_orders(connector, market, our_ids)
        except Exception:
            pass

        elapsed = time.monotonic() - start_time
        logger.info(
            "[%s] DONE: filled=%s/%s vwap=%s fees=%s elapsed=%ds",
            strategy_type, progress.filled_qty, progress.total_qty,
            progress.vwap_price, progress.total_fees, int(elapsed),
        )
        if on_state:
            on_state({
                "strategy_type": strategy_type,
                "filled_qty": str(progress.filled_qty),
                "total_qty": str(progress.total_qty),
                "fill_pct": f"{progress.fill_pct:.1f}",
                "vwap_price": str(progress.vwap_price),
                "total_fees": str(progress.total_fees),
                "num_fills": str(progress.num_fills),
                "current_slice": str(num_slices),
                "total_slices": str(num_slices),
                "elapsed": str(int(elapsed)),
                "time_remaining": "0",
                "duration_seconds": str(duration_seconds),
            })


# ---------------------------------------------------------------------------
# TWAP entry point
# ---------------------------------------------------------------------------


async def run_twap_strategy(
    connector: ExchangeConnector,
    config: TWAPConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    await run_time_split_strategy(
        connector,
        config.market,
        config.side,
        config.total_qty,
        config.duration_seconds,
        config.urgency_bps,
        config.num_slices,
        config.randomize_pct,
        config.limit_only,
        volume_weights=None,  # TWAP = equal weights
        strategy_type="twap",
        stop_event=stop_event,
        on_state=on_state,
    )
