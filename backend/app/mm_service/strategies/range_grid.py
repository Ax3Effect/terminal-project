"""Range Grid Bot — Buy Low, Sell High in a fixed price corridor.

Places buy limit orders below current mid price and sell limit orders above
(when there is position to sell). On fill: places counter-order one grid step
away.

Boundary behaviour:
  Price < lower → all buys filled → full bag → bot idles, waits.
  Price > upper → all sells filled → position 0 → bot idles, waits.
  NO cancel / unwind on range exit — just idle.

Stop loss (price-based): cancel_all + market close when mid hits user-specified
stop_loss_lower / stop_loss_upper.

Margin stop (emergency %): same unwind if total PnL loss exceeds
margin * margin_stop_pct / 100.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderType,
)

logger = logging.getLogger(__name__)

_ZERO = Decimal("0")
_TWO = Decimal("2")


# ---------------------------------------------------------------------------
# Config & State
# ---------------------------------------------------------------------------


@dataclass
class RangeGridConfig:
    market: str
    order_size: Decimal
    lower_price: Decimal
    upper_price: Decimal
    num_levels: int = 11
    # Stop loss (price-based) — full unwind when mid hits
    stop_loss_lower: Decimal | None = None
    stop_loss_upper: Decimal | None = None
    # Safety
    margin: Decimal | None = None
    margin_stop_pct: float = 20.0
    # Mechanics
    tick_size: Decimal = Decimal("0.1")
    min_order_size: Decimal | None = None
    post_only: bool = True
    cooldown_seconds: float = 2.0
    max_consecutive_errors: int = 10


@dataclass
class _State:
    grid_levels: list[Decimal] = field(default_factory=list)
    grid_step: Decimal = _ZERO
    position: Decimal = _ZERO
    avg_entry_price: Decimal = _ZERO
    realized_pnl: Decimal = _ZERO
    total_fees: Decimal = _ZERO
    volume: float = 0.0
    cycle: int = 0
    seen_fill_ids: set[str] = field(default_factory=set)
    active_order_ids: set[str] = field(default_factory=set)
    consecutive_errors: int = 0


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


async def _fetch_mid(connector: ExchangeConnector, market: str) -> Decimal:
    t = await connector.get_ticker(market)
    bid = t.bid or t.last_price
    ask = t.ask or t.last_price
    return (bid + ask) / _TWO


def _round_price(price: Decimal, tick_size: Decimal) -> Decimal:
    if tick_size <= _ZERO:
        return price
    return (price / tick_size).to_integral_value(rounding=ROUND_HALF_UP) * tick_size


def _find_closest_level(levels: list[Decimal], price: Decimal) -> Decimal:
    return min(levels, key=lambda lvl: abs(lvl - price))


# ---------------------------------------------------------------------------
# Order placement
# ---------------------------------------------------------------------------


async def _place_limit(
    connector: ExchangeConnector,
    config: RangeGridConfig,
    state: _State,
    side: OrderSide,
    price: Decimal,
) -> str | None:
    size = config.order_size
    if size <= _ZERO or price <= _ZERO:
        return None

    if side == OrderSide.SELL and state.position <= _ZERO:
        logger.debug("[range_grid] #%d skip SELL — no position", state.cycle)
        return None

    order_type = OrderType.POST_ONLY if config.post_only else OrderType.LIMIT
    request = OrderRequest(
        market=config.market,
        side=side,
        order_type=order_type,
        price=price,
        size=size,
        client_order_id=uuid.uuid4().hex[:16],
        post_only=config.post_only,
    )
    try:
        order = await connector.place_order(request)
        state.active_order_ids.add(order.id)
        logger.info(
            "[range_grid] #%d PLACED %s %s @ %s (id=%s)",
            state.cycle, side.value, size, price, order.id,
        )
        return order.id
    except Exception as exc:
        err = str(exc).lower()
        if "post" in err and "only" in err:
            logger.info("[range_grid] #%d PostOnly rejected @ %s", state.cycle, price)
        elif "size" in err and ("small" in err or "minimum" in err or "below" in err):
            logger.warning("[range_grid] #%d Size rejected: %s (%s)", state.cycle, size, exc)
        else:
            logger.warning("[range_grid] #%d Place error: %s", state.cycle, exc)
        return None


async def _cancel_all_orders(
    connector: ExchangeConnector,
    config: RangeGridConfig,
    state: _State,
) -> None:
    try:
        await connector.cancel_all(market=config.market)
    except Exception as exc:
        logger.warning("[range_grid] cancel_all: %s", exc)
    state.active_order_ids.clear()


async def _market_close(
    connector: ExchangeConnector,
    config: RangeGridConfig,
    state: _State,
) -> None:
    if state.position == _ZERO:
        return
    side = OrderSide.SELL if state.position > _ZERO else OrderSide.BUY
    size = abs(state.position)
    try:
        await connector.place_order(OrderRequest(
            market=config.market,
            side=side,
            order_type=OrderType.MARKET,
            size=size,
            reduce_only=True,
            client_order_id=uuid.uuid4().hex[:16],
        ))
        logger.info("[range_grid] MARKET CLOSE %s %s", side.value, size)
        state.position = _ZERO
        state.avg_entry_price = _ZERO
    except Exception as exc:
        logger.error("[range_grid] Market close failed: %s", exc)


# ---------------------------------------------------------------------------
# Fill processing (FIFO PnL)
# ---------------------------------------------------------------------------


def _process_fill(state: _State, fill: OrderFill) -> None:
    price = fill.price
    size = fill.size
    fee = fill.fee_paid or _ZERO

    state.total_fees += fee
    state.volume += float(size * price)

    if fill.side == OrderSide.BUY:
        new_position = state.position + size
        if new_position > _ZERO:
            state.avg_entry_price = (
                (state.avg_entry_price * max(state.position, _ZERO) + price * size)
                / new_position
            )
        state.position = new_position
    else:  # SELL
        if state.position > _ZERO:
            close_size = min(size, state.position)
            state.realized_pnl += (price - state.avg_entry_price) * close_size
            state.position -= close_size
            if state.position <= _ZERO:
                state.position = _ZERO
                state.avg_entry_price = _ZERO


# ---------------------------------------------------------------------------
# State snapshot for runtime_state / UI
# ---------------------------------------------------------------------------


def _snapshot(
    state: _State, config: RangeGridConfig, mid: Decimal,
) -> dict[str, Any]:
    unrealized = _ZERO
    if state.position > _ZERO and mid > _ZERO:
        unrealized = state.position * (mid - state.avg_entry_price)
    total_pnl = state.realized_pnl + unrealized - state.total_fees
    return {
        "position": str(state.position),
        "avg_entry": str(state.avg_entry_price),
        "realized_pnl": str(state.realized_pnl),
        "unrealized_pnl": str(unrealized),
        "total_pnl": str(total_pnl),
        "total_fees": str(state.total_fees),
        "volume": f"{state.volume:.2f}",
        "cycle": str(state.cycle),
        "active_orders": str(len(state.active_order_ids)),
        "grid_step": str(state.grid_step),
        "num_levels": str(config.num_levels),
        "lower_price": str(config.lower_price),
        "upper_price": str(config.upper_price),
    }


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------


async def run_range_grid_strategy(
    connector: ExchangeConnector,
    config: RangeGridConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    state = _State()

    # Compute grid levels (fixed forever)
    if config.num_levels < 2:
        config.num_levels = 2
    state.grid_step = (
        (config.upper_price - config.lower_price) / Decimal(config.num_levels - 1)
    )
    state.grid_levels = [
        _round_price(
            config.lower_price + state.grid_step * Decimal(i),
            config.tick_size,
        )
        for i in range(config.num_levels)
    ]

    min_level = state.grid_levels[0]
    max_level = state.grid_levels[-1]

    logger.info(
        "[range_grid] START: market=%s levels=%d step=%s range=[%s, %s] sl=[%s, %s]",
        config.market, config.num_levels, state.grid_step,
        config.lower_price, config.upper_price,
        config.stop_loss_lower, config.stop_loss_upper,
    )

    try:
        # ── Fetch market info for tick_size / min_order_size ──────────
        try:
            markets = await connector.list_markets()
            market_info = next(
                (m for m in markets if m.symbol == config.market), None,
            )
            if market_info:
                if market_info.tick_size:
                    config.tick_size = market_info.tick_size
                if market_info.min_order_size:
                    config.min_order_size = market_info.min_order_size
                logger.info(
                    "[range_grid] Market: tick=%s min_size=%s",
                    config.tick_size, config.min_order_size,
                )
        except Exception as exc:
            logger.warning("[range_grid] Market info: %s", exc)

        # ── Seed position from exchange (survives restarts) ──────────
        try:
            for p in await connector.get_positions():
                if p.market == config.market:
                    sign = Decimal("1") if p.side == OrderSide.BUY else Decimal("-1")
                    state.position = p.size * sign
                    if p.entry_price:
                        state.avg_entry_price = p.entry_price
                    logger.info(
                        "[range_grid] Seeded position: %s @ %s",
                        state.position, state.avg_entry_price,
                    )
                    break
        except Exception as exc:
            logger.warning("[range_grid] Position seed: %s", exc)

        # ── Cancel stale orders ──────────────────────────────────────
        await _cancel_all_orders(connector, config, state)

        # ── Place initial grid ───────────────────────────────────────
        mid = await _fetch_mid(connector, config.market)
        logger.info("[range_grid] Mid: %s, Position: %s", mid, state.position)

        for level in state.grid_levels:
            if level < mid:
                await _place_limit(connector, config, state, OrderSide.BUY, level)
            elif level > mid and state.position > _ZERO:
                await _place_limit(connector, config, state, OrderSide.SELL, level)

        # ── Main loop ────────────────────────────────────────────────
        while not stop_event.is_set():
            state.cycle += 1

            # Fetch mid
            try:
                mid = await _fetch_mid(connector, config.market)
            except Exception as exc:
                logger.warning("[range_grid] #%d Ticker: %s", state.cycle, exc)
                state.consecutive_errors += 1
                if state.consecutive_errors > config.max_consecutive_errors:
                    logger.error("[range_grid] Too many errors, stopping")
                    break
                await asyncio.sleep(config.cooldown_seconds)
                continue
            state.consecutive_errors = 0

            # ── Stop loss (price-based) ──────────────────────────────
            if config.stop_loss_lower and mid <= config.stop_loss_lower:
                logger.warning(
                    "[range_grid] STOP LOSS: mid=%s <= sl_lower=%s",
                    mid, config.stop_loss_lower,
                )
                await _cancel_all_orders(connector, config, state)
                await _market_close(connector, config, state)
                break

            if config.stop_loss_upper and mid >= config.stop_loss_upper:
                logger.warning(
                    "[range_grid] STOP LOSS: mid=%s >= sl_upper=%s",
                    mid, config.stop_loss_upper,
                )
                await _cancel_all_orders(connector, config, state)
                await _market_close(connector, config, state)
                break

            # ── Margin stop (emergency %) ────────────────────────────
            if config.margin and config.margin > _ZERO:
                unrealized = _ZERO
                if state.position > _ZERO and mid > _ZERO:
                    unrealized = state.position * (mid - state.avg_entry_price)
                total_pnl = state.realized_pnl + unrealized - state.total_fees
                loss_limit = (
                    config.margin
                    * Decimal(str(config.margin_stop_pct))
                    / Decimal("100")
                )
                if total_pnl < _ZERO and abs(total_pnl) > loss_limit:
                    logger.warning(
                        "[range_grid] MARGIN STOP: pnl=%s limit=-%s",
                        total_pnl, loss_limit,
                    )
                    await _cancel_all_orders(connector, config, state)
                    await _market_close(connector, config, state)
                    break

            # ── Poll fills ───────────────────────────────────────────
            try:
                fills = await connector.get_fills(market=config.market)
            except Exception as exc:
                logger.warning("[range_grid] #%d get_fills: %s", state.cycle, exc)
                await asyncio.sleep(config.cooldown_seconds)
                continue

            for fill in fills:
                if fill.id in state.seen_fill_ids:
                    continue
                state.seen_fill_ids.add(fill.id)
                state.active_order_ids.discard(fill.order_id)

                _process_fill(state, fill)

                logger.info(
                    "[range_grid] #%d FILL: %s %s @ %s → pos=%s avg=%s rpnl=%s",
                    state.cycle, fill.side.value, fill.size, fill.price,
                    state.position, state.avg_entry_price, state.realized_pnl,
                )

                fill_level = _find_closest_level(state.grid_levels, fill.price)

                if fill.side == OrderSide.BUY:
                    counter_price = _round_price(
                        fill_level + state.grid_step, config.tick_size,
                    )
                    if counter_price <= max_level and state.position > _ZERO:
                        await _place_limit(
                            connector, config, state,
                            OrderSide.SELL, counter_price,
                        )

                elif fill.side == OrderSide.SELL:
                    counter_price = _round_price(
                        fill_level - state.grid_step, config.tick_size,
                    )
                    if counter_price >= min_level:
                        await _place_limit(
                            connector, config, state,
                            OrderSide.BUY, counter_price,
                        )

            # Emit state
            if on_state:
                on_state(_snapshot(state, config, mid))

            await asyncio.sleep(config.cooldown_seconds)

    except asyncio.CancelledError:
        logger.info("[range_grid] Cancelled")
    except Exception as exc:
        logger.error("[range_grid] Fatal: %s", exc, exc_info=True)
    finally:
        await _cancel_all_orders(connector, config, state)
        mid_final = _ZERO
        try:
            mid_final = await _fetch_mid(connector, config.market)
        except Exception:
            pass
        logger.info(
            "[range_grid] DONE: pos=%s rpnl=%s fees=%s vol=%.2f cycles=%d",
            state.position, state.realized_pnl, state.total_fees,
            state.volume, state.cycle,
        )
        if on_state:
            on_state(_snapshot(state, config, mid_final))
