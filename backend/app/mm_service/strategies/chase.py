"""Chase Order — aggressively follows best bid/ask to fill a target quantity.

Places a limit order near the best price and amends (or cancel+replace)
as the market moves.  Stops when fully filled or max deviation breached.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import OrderAmend, OrderSide, OrderType, OrderRequest
from app.mm_service.strategies.algo_common import (
    AlgoProgress,
    _ZERO,
    _BPS,
    bps_offset,
    cancel_all_child_orders,
    round_down_to_lot,
    round_to_tick,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class ChaseConfig:
    market: str
    side: str  # "buy" or "sell"
    total_qty: Decimal
    chase_distance_bps: Decimal = Decimal("1")
    max_deviation_bps: Decimal = Decimal("50")
    retry_interval_ms: float = 100
    post_only: bool = True


# ---------------------------------------------------------------------------
# Runtime state
# ---------------------------------------------------------------------------


def _build_state(
    progress: AlgoProgress,
    config: ChaseConfig,
    current_order_price: Decimal,
    start_price: Decimal,
    deviation_bps: float,
    num_chases: int,
    elapsed: float,
) -> dict[str, Any]:
    return {
        "strategy_type": "chase",
        "filled_qty": str(progress.filled_qty),
        "total_qty": str(progress.total_qty),
        "fill_pct": f"{progress.fill_pct:.1f}",
        "vwap_price": str(progress.vwap_price),
        "total_fees": str(progress.total_fees),
        "num_fills": str(progress.num_fills),
        "current_order_price": str(current_order_price),
        "start_price": str(start_price),
        "deviation_bps": f"{deviation_bps:.1f}",
        "max_deviation_bps": str(config.max_deviation_bps),
        "num_chases": str(num_chases),
        "elapsed": str(int(elapsed)),
    }


# ---------------------------------------------------------------------------
# Main strategy
# ---------------------------------------------------------------------------


async def run_chase_strategy(
    connector: ExchangeConnector,
    config: ChaseConfig,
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
    supports_amend = connector.get_capabilities().supports_amend

    # Fetch market info
    markets = await connector.list_markets()
    market_info = next((m for m in markets if m.symbol == config.market), None)
    tick_size = market_info.tick_size if market_info and market_info.tick_size else Decimal("0.1")
    lot_size = market_info.lot_size if market_info and market_info.lot_size else Decimal("0.001")

    # Get initial price
    ticker = await connector.get_ticker(config.market)
    start_price = ticker.bid if side == OrderSide.BUY else (ticker.ask or ticker.last_price)
    if not start_price or start_price <= _ZERO:
        start_price = ticker.last_price

    prefix = f"ch{uuid.uuid4().hex[:6]}"
    current_order_id: str | None = None
    current_order_price = _ZERO
    num_chases = 0
    retry_s = config.retry_interval_ms / 1000.0

    logger.info(
        "[chase] START: market=%s side=%s qty=%s start=%s chase=%sbps max_dev=%sbps",
        config.market, config.side, config.total_qty, start_price,
        config.chase_distance_bps, config.max_deviation_bps,
    )

    try:
        while not stop_event.is_set() and not progress.is_complete:
            # Get current best price
            try:
                ticker = await connector.get_ticker(config.market)
            except Exception as exc:
                logger.warning("[chase] ticker error: %s", exc)
                await asyncio.sleep(retry_s)
                continue

            if side == OrderSide.BUY:
                best = ticker.bid or ticker.last_price
                target_price = best + bps_offset(best, config.chase_distance_bps)
                # Don't cross the ask
                if ticker.ask and target_price >= ticker.ask:
                    target_price = best
            else:
                best = ticker.ask or ticker.last_price
                target_price = best - bps_offset(best, config.chase_distance_bps)
                # Don't cross the bid
                if ticker.bid and target_price <= ticker.bid:
                    target_price = best

            target_price = round_to_tick(target_price, tick_size)

            # Check deviation from start price
            if start_price > _ZERO:
                deviation_bps = float(abs(target_price - start_price) / start_price * _BPS)
            else:
                deviation_bps = 0.0

            if deviation_bps > float(config.max_deviation_bps):
                logger.warning(
                    "[chase] Max deviation breached: %.1fbps > %sbps, stopping",
                    deviation_bps, config.max_deviation_bps,
                )
                break

            remaining = round_down_to_lot(progress.remaining_qty, lot_size)
            if remaining <= _ZERO:
                break

            # Check fills on current order
            if current_order_id:
                try:
                    fills = await connector.get_fills(market=config.market)
                    for f in fills:
                        if f.order_id != current_order_id or f.id in seen_fill_ids:
                            continue
                        seen_fill_ids.add(f.id)
                        fee = f.fee_paid or _ZERO
                        progress.on_fill(f.size, f.price, fee)
                        logger.info(
                            "[chase] FILL: %s @ %s (filled=%s/%s)",
                            f.size, f.price, progress.filled_qty, progress.total_qty,
                        )
                except Exception as exc:
                    logger.warning("[chase] get_fills error: %s", exc)

                if progress.is_complete:
                    break

                remaining = round_down_to_lot(progress.remaining_qty, lot_size)
                if remaining <= _ZERO:
                    break

            # Place or amend order
            if current_order_id is None:
                # Place new order
                cid = f"{prefix}{uuid.uuid4().hex[:10]}"
                order_type = OrderType.POST_ONLY if config.post_only else OrderType.LIMIT
                request = OrderRequest(
                    market=config.market,
                    side=side,
                    order_type=order_type,
                    price=target_price,
                    size=remaining,
                    client_order_id=cid,
                    post_only=config.post_only,
                )
                try:
                    order = await connector.place_order(request)
                    current_order_id = order.id
                    current_order_price = target_price
                    logger.info("[chase] ORDER: %s @ %s (id=%s)", remaining, target_price, order.id)
                except Exception as exc:
                    logger.warning("[chase] Order error: %s", exc)
                    await asyncio.sleep(retry_s)
                    continue
            elif target_price != current_order_price:
                # Price changed — amend or cancel+replace
                num_chases += 1
                if supports_amend:
                    try:
                        await connector.amend_order(
                            current_order_id,
                            OrderAmend(price=target_price, size=remaining),
                        )
                        current_order_price = target_price
                        logger.debug("[chase] AMEND: %s → %s", current_order_id, target_price)
                    except Exception as exc:
                        logger.warning("[chase] Amend failed: %s, replacing", exc)
                        try:
                            await connector.cancel_order(current_order_id)
                        except Exception:
                            pass
                        current_order_id = None
                        continue
                else:
                    # Cancel + replace
                    try:
                        await connector.cancel_order(current_order_id)
                    except Exception:
                        pass
                    current_order_id = None
                    continue  # Next iteration will place new order

            # Emit state
            if on_state:
                elapsed = time.monotonic() - start_time
                on_state(_build_state(
                    progress, config, current_order_price, start_price,
                    deviation_bps, num_chases, elapsed,
                ))

            await asyncio.sleep(retry_s)

    except asyncio.CancelledError:
        logger.info("[chase] Cancelled")
    except Exception as exc:
        logger.error("[chase] Fatal: %s", exc, exc_info=True)
    finally:
        # Cancel active order
        if current_order_id:
            try:
                await connector.cancel_order(current_order_id)
            except Exception:
                pass

        elapsed = time.monotonic() - start_time
        logger.info(
            "[chase] DONE: filled=%s/%s vwap=%s chases=%d elapsed=%ds",
            progress.filled_qty, progress.total_qty,
            progress.vwap_price, num_chases, int(elapsed),
        )
        if on_state:
            on_state(_build_state(
                progress, config, current_order_price, start_price,
                deviation_bps if 'deviation_bps' in dir() else 0.0,
                num_chases, elapsed,
            ))
