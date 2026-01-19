from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass
from decimal import Decimal, ROUND_DOWN
from typing import Callable, Iterable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import OrderRequest, OrderSide, OrderType


@dataclass
class GridStrategyConfig:
    market: str
    levels: int
    spacing_bps: Decimal
    order_size: Decimal
    post_only: bool = True
    reduce_only: bool = False
    price_increment: Decimal | None = None
    reprice_tolerance_bps: Decimal = Decimal("5")
    cooldown_seconds: float = 8.0


def _round_down(value: Decimal, increment: Decimal | None) -> Decimal:
    if not increment or increment <= 0:
        return value
    return (value / increment).to_integral_value(rounding=ROUND_DOWN) * increment


def _mid_price(bid: Decimal | None, ask: Decimal | None, last: Decimal) -> Decimal:
    if bid is not None and ask is not None and bid > 0 and ask > 0:
        return (bid + ask) / Decimal("2")
    return last


def _build_targets(mid: Decimal, config: GridStrategyConfig) -> list[tuple[OrderSide, Decimal]]:
    step = (mid * config.spacing_bps) / Decimal("10000")
    targets: list[tuple[OrderSide, Decimal]] = []
    for level in range(1, config.levels + 1):
        buy_price = _round_down(mid - (step * Decimal(level)), config.price_increment)
        sell_price = _round_down(mid + (step * Decimal(level)), config.price_increment)
        if buy_price > 0:
            targets.append((OrderSide.BUY, buy_price))
        if sell_price > 0:
            targets.append((OrderSide.SELL, sell_price))
    return targets


def _order_key(side: OrderSide, price: Decimal) -> tuple[str, Decimal]:
    return (side.value, price)


async def run_grid_strategy(
    connector: ExchangeConnector,
    config: GridStrategyConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, str | int]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    last_mid: Decimal | None = None

    while not stop_event.is_set():
        ticker = await connector.get_ticker(config.market)
        mid = _mid_price(ticker.bid, ticker.ask, ticker.last_price)
        targets = _build_targets(mid, config)
        target_keys = {_order_key(side, price) for side, price in targets}

        open_orders = await connector.get_open_orders(market=config.market)
        open_keys = {
            _order_key(order.side, Decimal(order.price))
            for order in open_orders
            if order.price is not None
        }

        tolerance = config.reprice_tolerance_bps / Decimal("10000")
        if (
            last_mid is not None
            and last_mid > 0
            and abs(mid - last_mid) / last_mid <= tolerance
            and open_keys == target_keys
        ):
            if on_state:
                on_state(
                    {
                        "mid": str(mid),
                        "open_orders": len(open_orders),
                        "targets": len(targets),
                        "status": "stable",
                    }
                )
            await asyncio.sleep(config.cooldown_seconds)
            continue

        # Cancel orders that are no longer on target.
        for order in open_orders:
            if order.price is None:
                continue
            key = _order_key(order.side, Decimal(order.price))
            if key not in target_keys:
                await connector.cancel_order(order.id)

        # Place any missing target orders.
        missing = target_keys - open_keys
        for side, price in targets:
            if _order_key(side, price) not in missing:
                continue
            await connector.place_order(
                OrderRequest(
                    market=config.market,
                    side=side,
                    order_type=OrderType.LIMIT,
                    price=price,
                    size=config.order_size,
                    client_order_id=uuid.uuid4().hex,
                    post_only=config.post_only,
                    reduce_only=config.reduce_only,
                )
            )

        if on_state:
            on_state(
                {
                    "mid": str(mid),
                    "open_orders": len(open_orders),
                    "targets": len(targets),
                    "status": "requoted",
                }
            )

        last_mid = mid
        await asyncio.sleep(config.cooldown_seconds)
