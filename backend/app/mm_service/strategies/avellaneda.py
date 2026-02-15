from __future__ import annotations

import asyncio
import logging
import math
import uuid
from collections import deque
from dataclasses import dataclass
from decimal import Decimal, ROUND_DOWN, ROUND_UP
from typing import Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import Order, OrderRequest, OrderSide, OrderType, Position

logger = logging.getLogger(__name__)


@dataclass
class AvellanedaStoikovConfig:
    market: str
    order_size: Decimal
    max_position: Decimal
    gamma: Decimal
    kappa: Decimal = Decimal("1.5")
    min_spread_bps: Decimal = Decimal("5")
    max_spread_bps: Decimal = Decimal("500")
    post_only: bool = True
    reduce_only: bool = False
    price_increment: Decimal | None = None
    cooldown_seconds: float = 5.0
    max_consecutive_errors: int = 5
    horizon_hours: float = 24.0
    reprice_threshold_bps: Decimal = Decimal("2")
    taper_start_pct: Decimal = Decimal("0.5")


def _round_down(value: Decimal, increment: Decimal | None) -> Decimal:
    if not increment or increment <= 0:
        return value
    return (value / increment).to_integral_value(rounding=ROUND_DOWN) * increment


def _round_up(value: Decimal, increment: Decimal | None) -> Decimal:
    if not increment or increment <= 0:
        return value
    return (value / increment).to_integral_value(rounding=ROUND_UP) * increment


def _mid_price(bid: Decimal | None, ask: Decimal | None, last: Decimal) -> Decimal:
    if bid is not None and ask is not None and bid > 0 and ask > 0:
        return (bid + ask) / Decimal("2")
    return last


def _ln_approx(x: Decimal) -> Decimal:
    return Decimal(str(math.log(float(x))))


_SIGMA_WARMUP = Decimal("0.3")
_SIGMA_FLOOR = Decimal("0.01")
_MIN_BUFFER_SIZE = 20


def _rolling_sigma(
    mid_buffer: deque[float], samples_per_day: float,
) -> Decimal:
    if len(mid_buffer) < _MIN_BUFFER_SIZE:
        return _SIGMA_WARMUP

    log_returns: list[float] = []
    buf = list(mid_buffer)
    for i in range(1, len(buf)):
        if buf[i - 1] > 0 and buf[i] > 0:
            log_returns.append(math.log(buf[i] / buf[i - 1]))

    if len(log_returns) < 2:
        return _SIGMA_WARMUP

    mean = sum(log_returns) / len(log_returns)
    variance = sum((r - mean) ** 2 for r in log_returns) / (len(log_returns) - 1)
    std = math.sqrt(variance)

    if std == 0:
        return _SIGMA_FLOOR

    annualized = std * math.sqrt(samples_per_day)
    sigma = Decimal(str(annualized))

    if sigma < _SIGMA_FLOOR:
        sigma = _SIGMA_FLOOR

    return sigma


def _get_inventory(positions: list[Position], market: str) -> Decimal:
    for pos in positions:
        if pos.market == market or pos.market.replace("/", "-") == market.replace("/", "-"):
            signed_size = pos.size
            if pos.side == OrderSide.SELL:
                signed_size = -pos.size
            return signed_size
    return Decimal("0")


def _tapered_size(
    base_size: Decimal,
    q: Decimal,
    max_position: Decimal,
    taper_start_pct: Decimal,
    side: OrderSide,
) -> Decimal:
    """Scale order size down as inventory approaches max_position.

    Only tapers the side that would *increase* exposure:
    - long inventory → taper buys, keep sells full
    - short inventory → taper sells, keep buys full
    """
    if max_position <= 0:
        return base_size

    # Buys increase long exposure, sells increase short exposure
    if side == OrderSide.BUY and q <= 0:
        return base_size
    if side == OrderSide.SELL and q >= 0:
        return base_size

    inventory_ratio = abs(q) / max_position
    if inventory_ratio <= taper_start_pct:
        return base_size

    # Linear taper: 100% at taper_start → 0% at max_position
    remaining = Decimal("1") - taper_start_pct
    if remaining <= 0:
        return Decimal("0")
    scale = max(Decimal("0"), (Decimal("1") - inventory_ratio) / remaining)
    return base_size * scale


def _needs_reprice(
    current_price: Decimal | None,
    target_price: Decimal,
    mid: Decimal,
    threshold_bps: Decimal,
) -> bool:
    if current_price is None or mid <= 0:
        return True
    delta_bps = abs(current_price - target_price) / mid * Decimal("10000")
    return delta_bps > threshold_bps


async def _safe_cancel_all(connector: ExchangeConnector, market: str) -> None:
    try:
        await connector.cancel_all(market=market)
    except Exception:
        pass


async def run_avellaneda_strategy(
    connector: ExchangeConnector,
    config: AvellanedaStoikovConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, str | int]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    consecutive_errors = 0
    last_inventory: Decimal | None = None
    inventory_stale_count = 0

    # Rolling volatility buffer
    mid_buffer: deque[float] = deque(maxlen=200)
    samples_per_day = 86400.0 / config.cooldown_seconds

    # Time horizon as fraction of a day
    T = Decimal(str(config.horizon_hours)) / Decimal("24")

    try:
        while not stop_event.is_set():
            try:
                # 1. Market data
                ticker = await connector.get_ticker(config.market)
                mid = _mid_price(ticker.bid, ticker.ask, ticker.last_price)

                # 2. Volatility estimate (rolling mid prices)
                mid_buffer.append(float(mid))
                sigma = _rolling_sigma(mid_buffer, samples_per_day)

                # 3. Inventory
                try:
                    positions = await connector.get_positions()
                    q = _get_inventory(positions, config.market)
                    last_inventory = q
                    inventory_stale_count = 0
                except Exception:
                    inventory_stale_count += 1
                    if inventory_stale_count > 2 or last_inventory is None:
                        await _safe_cancel_all(connector, config.market)
                        if on_state:
                            on_state({
                                "status": "inventory_unknown",
                                "stale_count": inventory_stale_count,
                            })
                        await asyncio.sleep(config.cooldown_seconds)
                        continue
                    q = last_inventory

                # 4. Avellaneda-Stoikov formulas
                reservation_price = mid - q * config.gamma * sigma ** 2 * T
                optimal_spread = (
                    config.gamma * sigma ** 2 * T
                    + (Decimal("2") / config.gamma)
                    * _ln_approx(Decimal("1") + config.gamma / config.kappa)
                )

                # 5. Safety clamps
                spread_bps = (optimal_spread / mid) * Decimal("10000") if mid > 0 else config.min_spread_bps
                spread_bps = max(spread_bps, config.min_spread_bps)
                spread_bps = min(spread_bps, config.max_spread_bps)
                half_spread = mid * spread_bps / Decimal("20000")

                bid_price = reservation_price - half_spread
                ask_price = reservation_price + half_spread

                # Crossed-price guard
                if bid_price >= ask_price:
                    half_min = mid * config.min_spread_bps / Decimal("20000")
                    bid_price = _round_down(mid - half_min, config.price_increment)
                    ask_price = _round_up(mid + half_min, config.price_increment)

                # Never let bid go below 50% of mid
                bid_price = max(bid_price, mid * Decimal("0.5"))
                if bid_price <= 0:
                    bid_price = mid * Decimal("0.001")

                # Never let ask go above 150% of mid
                ask_price = min(ask_price, mid * Decimal("1.5"))

                # Round to tick
                bid_price = _round_down(bid_price, config.price_increment)
                ask_price = _round_up(ask_price, config.price_increment)

                # 6. Position limit — tapering
                buy_size = _tapered_size(
                    config.order_size, q, config.max_position,
                    config.taper_start_pct, OrderSide.BUY,
                )
                sell_size = _tapered_size(
                    config.order_size, q, config.max_position,
                    config.taper_start_pct, OrderSide.SELL,
                )
                # Quantize to original precision
                if config.order_size > 0:
                    buy_size = buy_size.quantize(config.order_size, rounding=ROUND_DOWN)
                    sell_size = sell_size.quantize(config.order_size, rounding=ROUND_DOWN)

                place_buy = buy_size > 0
                place_sell = sell_size > 0

                # 7. State reconciliation — compare live orders with targets
                open_orders = await connector.get_open_orders(market=config.market)

                current_bid: Order | None = None
                current_ask: Order | None = None
                stale_ids: list[str] = []

                for order in open_orders:
                    if order.side == OrderSide.BUY and current_bid is None:
                        current_bid = order
                    elif order.side == OrderSide.SELL and current_ask is None:
                        current_ask = order
                    else:
                        stale_ids.append(order.id)

                reprice_bid = (
                    not place_buy
                    or _needs_reprice(
                        current_bid.price if current_bid else None,
                        bid_price, mid, config.reprice_threshold_bps,
                    )
                )
                reprice_ask = (
                    not place_sell
                    or _needs_reprice(
                        current_ask.price if current_ask else None,
                        ask_price, mid, config.reprice_threshold_bps,
                    )
                )

                # Collect IDs to cancel
                if reprice_bid and current_bid:
                    stale_ids.append(current_bid.id)
                if reprice_ask and current_ask:
                    stale_ids.append(current_ask.id)
                if not place_buy and current_bid:
                    stale_ids.append(current_bid.id)
                if not place_sell and current_ask:
                    stale_ids.append(current_ask.id)

                # Cancel stale / repriced orders
                if stale_ids:
                    cancel_tasks = [connector.cancel_order(oid) for oid in stale_ids]
                    cancel_results = await asyncio.gather(*cancel_tasks, return_exceptions=True)
                    for oid, result in zip(stale_ids, cancel_results):
                        if isinstance(result, Exception):
                            logger.warning("cancel %s failed: %s", oid, result)

                # Place orders that need repricing (in parallel)
                buy_ok = not reprice_bid and current_bid is not None
                sell_ok = not reprice_ask and current_ask is not None
                place_tasks: list[tuple[str, asyncio.Task[Order]]] = []

                if place_buy and reprice_bid:
                    place_tasks.append((
                        "buy",
                        asyncio.ensure_future(connector.place_order(
                            OrderRequest(
                                market=config.market,
                                side=OrderSide.BUY,
                                order_type=OrderType.LIMIT,
                                price=bid_price,
                                size=buy_size,
                                post_only=config.post_only,
                                client_order_id=uuid.uuid4().hex,
                            )
                        )),
                    ))
                if place_sell and reprice_ask:
                    place_tasks.append((
                        "sell",
                        asyncio.ensure_future(connector.place_order(
                            OrderRequest(
                                market=config.market,
                                side=OrderSide.SELL,
                                order_type=OrderType.LIMIT,
                                price=ask_price,
                                size=sell_size,
                                post_only=config.post_only,
                                client_order_id=uuid.uuid4().hex,
                            )
                        )),
                    ))

                for side_label, task in place_tasks:
                    try:
                        await task
                        if side_label == "buy":
                            buy_ok = True
                        else:
                            sell_ok = True
                    except Exception as exc:
                        logger.warning("place %s failed: %s", side_label, exc)
                        if on_state:
                            on_state({
                                "status": f"place_{side_label}_error",
                                "error": str(exc),
                            })

                # 8. Report state
                repriced = []
                if reprice_bid:
                    repriced.append("bid")
                if reprice_ask:
                    repriced.append("ask")

                status = "quoting" if (buy_ok or sell_ok) else "rejected"
                if on_state:
                    on_state({
                        "mid": str(mid),
                        "bid": str(bid_price),
                        "ask": str(ask_price),
                        "inventory": str(q),
                        "sigma": str(sigma),
                        "spread_bps": str(spread_bps),
                        "reservation_price": str(reservation_price),
                        "T": str(T),
                        "buy_size": str(buy_size),
                        "sell_size": str(sell_size),
                        "repriced": ",".join(repriced) if repriced else "none",
                        "status": status,
                        "buy_ok": buy_ok,
                        "sell_ok": sell_ok,
                    })

                consecutive_errors = 0
                await asyncio.sleep(config.cooldown_seconds)

            except Exception as exc:
                consecutive_errors += 1
                logger.error("iteration error (%d/%d): %s",
                             consecutive_errors, config.max_consecutive_errors, exc)
                if on_state:
                    on_state({
                        "status": "error",
                        "error": str(exc),
                        "consecutive_errors": consecutive_errors,
                    })
                if consecutive_errors >= config.max_consecutive_errors:
                    raise
                await asyncio.sleep(config.cooldown_seconds * 2)

    finally:
        await _safe_cancel_all(connector, config.market)
