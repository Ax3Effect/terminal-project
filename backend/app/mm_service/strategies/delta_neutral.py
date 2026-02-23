"""Delta-Neutral Order — simultaneous execution across two exchanges.

Supports four execution modes based on maker/taker per leg:

| Leg A    | Leg B    | Algorithm                                    |
|----------|----------|----------------------------------------------|
| taker    | taker    | asyncio.gather — fire both simultaneously    |
| maker    | taker    | Limit on A, wait fill, market on B           |
| taker    | maker    | Limit on B, wait fill, market on A           |
| maker    | maker    | Both limits, monitor, unwind on partial      |

Auto-stops when fully filled.  Unwinds partial fills if configured.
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
from app.exchanges.types import OrderSide, OrderType, OrderRequest
from app.mm_service.strategies.algo_common import (
    _ZERO,
    _BPS,
    bps_offset,
    place_limit_order,
    place_market_order,
    round_down_to_lot,
    round_to_tick,
    wait_for_order_fill,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class DeltaNeutralConfig:
    total_qty: Decimal
    leg_a_mode: str = "taker"  # "maker" or "taker"
    leg_b_mode: str = "taker"
    maker_limit_offset_bps: Decimal = Decimal("1")
    maker_timeout_seconds: float = 30.0
    unwind_on_partial: bool = True


# ---------------------------------------------------------------------------
# Leg state
# ---------------------------------------------------------------------------


@dataclass
class LegState:
    exchange: str
    market: str
    mode: str  # "maker" or "taker"
    side: OrderSide
    qty: Decimal
    filled: Decimal = _ZERO
    fill_price: Decimal = _ZERO
    status: str = "pending"  # pending | filling | filled | failed


# ---------------------------------------------------------------------------
# State builder
# ---------------------------------------------------------------------------


def _build_state(
    leg_a: LegState,
    leg_b: LegState,
    spread_bps: float,
    elapsed: float,
) -> dict[str, Any]:
    net = leg_a.filled - leg_b.filled
    return {
        "strategy_type": "delta_neutral",
        "leg_a": {
            "exchange": leg_a.exchange,
            "market": leg_a.market,
            "mode": leg_a.mode,
            "side": leg_a.side.value,
            "qty": str(leg_a.qty),
            "filled": str(leg_a.filled),
            "fill_price": str(leg_a.fill_price),
            "status": leg_a.status,
        },
        "leg_b": {
            "exchange": leg_b.exchange,
            "market": leg_b.market,
            "mode": leg_b.mode,
            "side": leg_b.side.value,
            "qty": str(leg_b.qty),
            "filled": str(leg_b.filled),
            "fill_price": str(leg_b.fill_price),
            "status": leg_b.status,
        },
        "net_position": str(net),
        "spread_captured_bps": f"{spread_bps:.1f}",
        "elapsed": str(int(elapsed)),
    }


# ---------------------------------------------------------------------------
# Execution helpers
# ---------------------------------------------------------------------------


async def _execute_taker_leg(
    connector: ExchangeConnector,
    leg: LegState,
    lot_size: Decimal,
) -> None:
    """Execute a taker (market) leg."""
    leg.status = "filling"
    order_id = await place_market_order(
        connector, leg.market, leg.side, leg.qty, lot_size,
        client_prefix="dn",
    )
    if order_id:
        # Wait briefly for fill confirmation
        await asyncio.sleep(1.0)
        try:
            fills = await connector.get_fills(market=leg.market)
            for f in fills:
                if f.order_id == order_id:
                    leg.filled += f.size
                    if leg.fill_price == _ZERO:
                        leg.fill_price = f.price
        except Exception:
            pass
        leg.status = "filled" if leg.filled > _ZERO else "failed"
    else:
        leg.status = "failed"


async def _execute_maker_leg(
    connector: ExchangeConnector,
    leg: LegState,
    tick_size: Decimal,
    lot_size: Decimal,
    offset_bps: Decimal,
    timeout: float,
) -> None:
    """Execute a maker (limit) leg."""
    leg.status = "filling"

    try:
        ticker = await connector.get_ticker(leg.market)
    except Exception as exc:
        logger.warning("[dn] ticker error for %s: %s", leg.market, exc)
        leg.status = "failed"
        return

    if leg.side == OrderSide.BUY:
        base_price = ticker.bid or ticker.last_price
        price = base_price + bps_offset(base_price, offset_bps)
        if ticker.ask and price >= ticker.ask:
            price = base_price
    else:
        base_price = ticker.ask or ticker.last_price
        price = base_price - bps_offset(base_price, offset_bps)
        if ticker.bid and price <= ticker.bid:
            price = base_price

    order_id = await place_limit_order(
        connector, leg.market, leg.side, price, leg.qty,
        tick_size, lot_size,
        post_only=True,
        client_prefix="dn",
    )
    if not order_id:
        leg.status = "failed"
        return

    # Wait for fill
    seen: set[str] = set()
    fills = await wait_for_order_fill(
        connector, leg.market, order_id,
        timeout=timeout,
        seen_fill_ids=seen,
    )

    for f in fills:
        leg.filled += f.size
        if leg.fill_price == _ZERO:
            leg.fill_price = f.price

    # Cancel remainder
    try:
        await connector.cancel_order(order_id)
    except Exception:
        pass

    leg.status = "filled" if leg.filled > _ZERO else "failed"


async def _unwind_leg(
    connector: ExchangeConnector,
    leg: LegState,
    lot_size: Decimal,
) -> None:
    """Market-close a partially filled leg."""
    if leg.filled <= _ZERO:
        return

    close_side = OrderSide.SELL if leg.side == OrderSide.BUY else OrderSide.BUY
    logger.info("[dn] UNWIND %s %s %s", leg.exchange, close_side.value, leg.filled)

    await place_market_order(
        connector, leg.market, close_side, leg.filled, lot_size,
        reduce_only=True,
        client_prefix="dn",
    )


# ---------------------------------------------------------------------------
# Main strategy
# ---------------------------------------------------------------------------


async def run_delta_neutral_strategy(
    connector_a: ExchangeConnector,
    connector_b: ExchangeConnector,
    config: DeltaNeutralConfig,
    market_a: str,
    market_b: str,
    exchange_a: str = "A",
    exchange_b: str = "B",
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    start_time = time.monotonic()

    # Fetch market info for both legs
    markets_a = await connector_a.list_markets()
    info_a = next((m for m in markets_a if m.symbol == market_a), None)
    tick_a = info_a.tick_size if info_a and info_a.tick_size else Decimal("0.1")
    lot_a = info_a.lot_size if info_a and info_a.lot_size else Decimal("0.001")

    markets_b = await connector_b.list_markets()
    info_b = next((m for m in markets_b if m.symbol == market_b), None)
    tick_b = info_b.tick_size if info_b and info_b.tick_size else Decimal("0.1")
    lot_b = info_b.lot_size if info_b and info_b.lot_size else Decimal("0.001")

    # Set up legs — A is long, B is short
    leg_a = LegState(
        exchange=exchange_a,
        market=market_a,
        mode=config.leg_a_mode,
        side=OrderSide.BUY,
        qty=round_down_to_lot(config.total_qty, lot_a),
    )
    leg_b = LegState(
        exchange=exchange_b,
        market=market_b,
        mode=config.leg_b_mode,
        side=OrderSide.SELL,
        qty=round_down_to_lot(config.total_qty, lot_b),
    )

    logger.info(
        "[dn] START: A=%s(%s) B=%s(%s) qty=%s mode=%s/%s",
        market_a, config.leg_a_mode, market_b, config.leg_b_mode,
        config.total_qty, config.leg_a_mode, config.leg_b_mode,
    )

    try:
        mode = (config.leg_a_mode, config.leg_b_mode)

        if mode == ("taker", "taker"):
            # Fire both simultaneously
            await asyncio.gather(
                _execute_taker_leg(connector_a, leg_a, lot_a),
                _execute_taker_leg(connector_b, leg_b, lot_b),
            )

        elif mode == ("maker", "taker"):
            # Maker on A, wait for fill, then taker on B
            await _execute_maker_leg(
                connector_a, leg_a, tick_a, lot_a,
                config.maker_limit_offset_bps, config.maker_timeout_seconds,
            )
            if leg_a.filled > _ZERO:
                leg_b.qty = round_down_to_lot(leg_a.filled, lot_b)
                await _execute_taker_leg(connector_b, leg_b, lot_b)
            elif config.unwind_on_partial:
                logger.info("[dn] Leg A unfilled, nothing to hedge")

        elif mode == ("taker", "maker"):
            # Maker on B, wait for fill, then taker on A
            await _execute_maker_leg(
                connector_b, leg_b, tick_b, lot_b,
                config.maker_limit_offset_bps, config.maker_timeout_seconds,
            )
            if leg_b.filled > _ZERO:
                leg_a.qty = round_down_to_lot(leg_b.filled, lot_a)
                await _execute_taker_leg(connector_a, leg_a, lot_a)
            elif config.unwind_on_partial:
                logger.info("[dn] Leg B unfilled, nothing to hedge")

        elif mode == ("maker", "maker"):
            # Place both limits, monitor
            await asyncio.gather(
                _execute_maker_leg(
                    connector_a, leg_a, tick_a, lot_a,
                    config.maker_limit_offset_bps, config.maker_timeout_seconds,
                ),
                _execute_maker_leg(
                    connector_b, leg_b, tick_b, lot_b,
                    config.maker_limit_offset_bps, config.maker_timeout_seconds,
                ),
            )
            # Unwind asymmetric fills
            if config.unwind_on_partial:
                a_filled = leg_a.filled > _ZERO
                b_filled = leg_b.filled > _ZERO
                if a_filled and not b_filled:
                    logger.info("[dn] Asymmetric: A filled, B not — unwinding A")
                    await _unwind_leg(connector_a, leg_a, lot_a)
                elif b_filled and not a_filled:
                    logger.info("[dn] Asymmetric: B filled, A not — unwinding B")
                    await _unwind_leg(connector_b, leg_b, lot_b)

        # Calculate spread captured
        spread_bps = 0.0
        if leg_a.fill_price > _ZERO and leg_b.fill_price > _ZERO:
            mid = (leg_a.fill_price + leg_b.fill_price) / Decimal("2")
            if mid > _ZERO:
                spread_bps = float(
                    abs(leg_b.fill_price - leg_a.fill_price) / mid * _BPS
                )

        elapsed = time.monotonic() - start_time
        logger.info(
            "[dn] DONE: A_filled=%s B_filled=%s spread=%.1fbps elapsed=%ds",
            leg_a.filled, leg_b.filled, spread_bps, int(elapsed),
        )

        if on_state:
            on_state(_build_state(leg_a, leg_b, spread_bps, elapsed))

    except asyncio.CancelledError:
        logger.info("[dn] Cancelled")
        # Unwind on cancel
        if config.unwind_on_partial:
            if leg_a.filled > _ZERO and leg_b.filled == _ZERO:
                await _unwind_leg(connector_a, leg_a, lot_a)
            elif leg_b.filled > _ZERO and leg_a.filled == _ZERO:
                await _unwind_leg(connector_b, leg_b, lot_b)
    except Exception as exc:
        logger.error("[dn] Fatal: %s", exc, exc_info=True)
    finally:
        elapsed = time.monotonic() - start_time
        if on_state:
            spread_bps = 0.0
            if leg_a.fill_price > _ZERO and leg_b.fill_price > _ZERO:
                mid = (leg_a.fill_price + leg_b.fill_price) / Decimal("2")
                if mid > _ZERO:
                    spread_bps = float(abs(leg_b.fill_price - leg_a.fill_price) / mid * _BPS)
            on_state(_build_state(leg_a, leg_b, spread_bps, elapsed))
