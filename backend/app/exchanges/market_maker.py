from __future__ import annotations

import asyncio
import uuid
from decimal import Decimal, ROUND_HALF_UP
from typing import Iterable

from pydantic import BaseModel, ConfigDict, Field

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import OrderRequest, OrderSide


class MarketMakerConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    market: str
    levels: int = 2
    price_offset_bps: Decimal = Decimal("30")
    order_size: Decimal
    reprice_tolerance_bps: Decimal = Decimal("5")
    post_only: bool = True
    reduce_only: bool = False
    price_increment: Decimal | None = None


def _round_price(price: Decimal, increment: Decimal | None) -> Decimal:
    if increment is None or increment <= 0:
        return price
    return (price / increment).to_integral_value(rounding=ROUND_HALF_UP) * increment


async def run_market_maker(
    connector: ExchangeConnector,
    config: MarketMakerConfig,
    *,
    stop_event: asyncio.Event | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    best_bid = None
    best_ask = None
    best_bid_condition = asyncio.Condition()
    best_ask_condition = asyncio.Condition()

    async def watch_orderbook() -> None:
        nonlocal best_bid, best_ask
        async for book in connector.subscribe_orderbook(config.market):
            if stop_event.is_set():
                break
            next_best_bid = book.bids[0].price if book.bids else None
            next_best_ask = book.asks[0].price if book.asks else None
            if next_best_bid != best_bid:
                best_bid = next_best_bid
                async with best_bid_condition:
                    best_bid_condition.notify_all()
            if next_best_ask != best_ask:
                best_ask = next_best_ask
                async with best_ask_condition:
                    best_ask_condition.notify_all()

    async def quote_side(level: int, side: OrderSide) -> None:
        price_offset_pct = (config.price_offset_bps / Decimal("10000")) * (
            Decimal(level + 1)
        )
        prev_order_id: str | None = None
        prev_order_price: Decimal | None = None

        while not stop_event.is_set():
            if side == OrderSide.SELL:
                async with best_ask_condition:
                    await best_ask_condition.wait()
                reference = best_ask
                direction = Decimal("1")
            else:
                async with best_bid_condition:
                    await best_bid_condition.wait()
                reference = best_bid
                direction = Decimal("-1")

            if reference is None:
                await asyncio.sleep(0)
                continue

            target_price = _round_price(
                reference + direction * reference * price_offset_pct,
                config.price_increment,
            )

            if prev_order_price is None:
                should_reprice = True
            else:
                actual_delta = abs((prev_order_price - reference) / reference)
                target_delta = price_offset_pct
                tolerance = config.reprice_tolerance_bps / Decimal("10000")
                should_reprice = abs(actual_delta - target_delta) > tolerance

            if should_reprice:
                if prev_order_id is not None:
                    await connector.cancel_order(prev_order_id)
                client_order_id = uuid.uuid4().hex
                placed = await connector.place_order(
                    OrderRequest(
                        market=config.market,
                        side=side,
                        price=target_price,
                        size=config.order_size,
                        client_order_id=client_order_id,
                        post_only=config.post_only,
                        reduce_only=config.reduce_only,
                    )
                )
                prev_order_id = placed.id
                prev_order_price = target_price
            await asyncio.sleep(0)

    orderbook_task = asyncio.create_task(watch_orderbook())
    tasks = [
        asyncio.create_task(quote_side(level, side))
        for level in range(config.levels)
        for side in (OrderSide.BUY, OrderSide.SELL)
    ]

    try:
        await asyncio.gather(orderbook_task, *tasks)
    finally:
        stop_event.set()
        orderbook_task.cancel()
        for task in tasks:
            task.cancel()
