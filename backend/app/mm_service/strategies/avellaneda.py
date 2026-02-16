from __future__ import annotations

import asyncio
import logging
import math
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_DOWN, ROUND_UP
from typing import Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    ExchangeCapabilities,
    FeeSchedule,
    Order,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    Trade,
)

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
    # --- New fields (defaults = current behaviour) ---
    fee_accounting: bool = False
    filled_order_delay: float = 0.0
    order_levels: int = 1
    level_spacing_bps: Decimal = Decimal("10")
    hanging_orders: bool = False
    hanging_max_spread_bps: Decimal = Decimal("0")
    dynamic_kappa: bool = False
    kappa_window_seconds: float = 60.0
    order_optimization: bool = False
    use_websocket: bool = False
    decaying_t: bool = False
    warmup_samples: int = 20
    min_horizon_hours: float = 1.0
    ws_recalc_threshold_bps: float = 1.0
    panic_cancel_bps: float = 0.0  # 0=disabled; instant cancel_all when mid moves this far from quoted mid
    # --- Auto Risk mode (all 0/disabled = manual mode) ---
    max_drawdown: float = 0.0
    session_duration_seconds: float = 0.0
    gamma_min: Decimal = Decimal("0.01")
    gamma_max: Decimal = Decimal("1.0")


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------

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


_SIGMA_WARMUP = 0.3
_SIGMA_FLOOR = 0.01
_MIN_BUFFER_SIZE = 20


def _rolling_sigma(
    mid_buffer: deque[float], samples_per_day: float,
) -> float:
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

    daily_sigma = std * math.sqrt(samples_per_day)

    if daily_sigma < _SIGMA_FLOOR:
        return _SIGMA_FLOOR

    return daily_sigma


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
    """Scale order size down as inventory approaches max_position."""
    if max_position <= 0:
        return base_size

    if side == OrderSide.BUY and q <= 0:
        return base_size
    if side == OrderSide.SELL and q >= 0:
        return base_size

    inventory_ratio = abs(q) / max_position
    if inventory_ratio <= taper_start_pct:
        return base_size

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


def _dynamic_gamma(
    drawdown: float,
    max_drawdown: float,
    gamma_min: Decimal,
    gamma_max: Decimal,
) -> tuple[Decimal, float]:
    """Compute dynamic gamma and burn_pct from drawdown.

    Returns (gamma, burn_pct).
    """
    if max_drawdown <= 0:
        return gamma_min, 0.0
    burn_pct = max(0.0, drawdown / max_drawdown)
    scale = min(burn_pct ** 2, 1.0)
    gamma = gamma_min + (gamma_max - gamma_min) * Decimal(str(scale))
    return gamma, burn_pct


async def _close_position(
    connector: ExchangeConnector,
    market: str,
    q: Decimal,
    live_state: _LiveState | None = None,
) -> None:
    """Close position by placing a market order in the opposite direction.

    Re-reads the actual position from the exchange to avoid stale-q errors
    (e.g. "Reduce-only order size exceeds position size").
    If a live WS position is available and fresh, use that instead of REST.
    """
    _WS_POSITION_STALE_S = 30.0
    if (
        live_state is not None
        and live_state.ws_account_active
        and live_state.ws_position is not None
        and (time.monotonic() - live_state.ws_position_ts) < _WS_POSITION_STALE_S
    ):
        actual_q = live_state.ws_position
    else:
        # REST fallback
        try:
            positions = await connector.get_positions()
            actual_q = _get_inventory(positions, market)
        except Exception as exc:
            logger.warning(
                "close_position: get_positions failed for %s: %s, using passed q=%s",
                market,
                exc,
                q,
            )
            actual_q = q

    if actual_q == 0 and q != 0:
        # Exchange snapshots can lag right after cancel/flatten. Prefer
        # caller-supplied inventory over silently skipping flatten.
        logger.warning(
            "close_position: exchange returned zero inventory for %s, using passed q=%s",
            market,
            q,
        )
        actual_q = q

    if actual_q == 0:
        return
    side = OrderSide.SELL if actual_q > 0 else OrderSide.BUY
    try:
        await connector.place_order(OrderRequest(
            market=market,
            side=side,
            size=abs(actual_q),
            order_type=OrderType.MARKET,
            reduce_only=True,
        ))
    except Exception as exc:
        logger.warning("close_position failed for %s: %s", market, exc)


async def _safe_cancel_all(connector: ExchangeConnector, market: str) -> None:
    try:
        await connector.cancel_all(market=market)
    except Exception as exc:
        logger.warning("cancel_all failed for %s: %s", market, exc)


# ---------------------------------------------------------------------------
# Order optimization — snap to best bid/ask
# ---------------------------------------------------------------------------

def _optimize_order_price(
    target: Decimal,
    side: OrderSide,
    best_bid: Decimal | None,
    best_ask: Decimal | None,
    mid: Decimal,
    min_spread_bps: Decimal,
    price_increment: Decimal | None,
) -> Decimal:
    """If computed price is worse than BBO, snap closer while respecting min spread."""
    min_dist = mid * min_spread_bps / Decimal("20000")  # half of min spread

    if side == OrderSide.BUY:
        if best_bid is not None and best_bid > 0 and target < best_bid:
            improved = best_bid
            # Don't cross the min-spread boundary
            ceiling = mid - min_dist
            if improved > ceiling:
                improved = ceiling
            if improved > target:
                return _round_down(improved, price_increment)
    else:
        if best_ask is not None and best_ask > 0 and target > best_ask:
            improved = best_ask
            floor = mid + min_dist
            if improved < floor:
                improved = floor
            if improved < target:
                return _round_up(improved, price_increment)
    return target


# ---------------------------------------------------------------------------
# Multi-level order builder
# ---------------------------------------------------------------------------

@dataclass
class _TargetOrder:
    side: OrderSide
    price: Decimal
    size: Decimal
    level: int


def _build_order_levels(
    reservation_price: Decimal,
    half_spread: Decimal,
    mid: Decimal,
    config: AvellanedaStoikovConfig,
    buy_size: Decimal,
    sell_size: Decimal,
    *,
    best_bid: Decimal | None = None,
    best_ask: Decimal | None = None,
    maker_fee_bps: Decimal = Decimal("0"),
) -> list[_TargetOrder]:
    """Generate N bid/ask target orders."""
    targets: list[_TargetOrder] = []
    spacing = mid * config.level_spacing_bps / Decimal("10000")

    for i in range(config.order_levels):
        offset = half_spread + spacing * i

        bid = reservation_price - offset
        ask = reservation_price + offset

        # Fee adjustment
        if maker_fee_bps > 0:
            fee_adj = mid * maker_fee_bps / Decimal("10000")
            bid -= fee_adj
            ask += fee_adj

        # Order optimization (snap to BBO)
        if config.order_optimization and i == 0:
            bid = _optimize_order_price(
                bid, OrderSide.BUY, best_bid, best_ask,
                mid, config.min_spread_bps, config.price_increment,
            )
            ask = _optimize_order_price(
                ask, OrderSide.SELL, best_bid, best_ask,
                mid, config.min_spread_bps, config.price_increment,
            )

        # Crossed-price guard
        if bid >= ask:
            half_min = mid * config.min_spread_bps / Decimal("20000")
            bid = mid - half_min - spacing * i
            ask = mid + half_min + spacing * i

        # Sanity clamps
        bid = max(bid, mid * Decimal("0.5"))
        if bid <= 0:
            bid = mid * Decimal("0.001")
        ask = min(ask, mid * Decimal("1.5"))

        # Round to tick
        bid = _round_down(bid, config.price_increment)
        ask = _round_up(ask, config.price_increment)

        if buy_size > 0:
            targets.append(_TargetOrder(OrderSide.BUY, bid, buy_size, i))
        if sell_size > 0:
            targets.append(_TargetOrder(OrderSide.SELL, ask, sell_size, i))

    return targets


# ---------------------------------------------------------------------------
# Dynamic kappa estimator
# ---------------------------------------------------------------------------

class KappaEstimator:
    """Estimate order-arrival intensity κ from recent trades."""

    def __init__(self, window_seconds: float = 60.0) -> None:
        self._window = window_seconds
        self._trades: deque[tuple[float, float]] = deque()  # (timestamp, price)
        self._seen_ts: float = 0.0  # last seen trade timestamp (wall-clock)

    def add_trade(self, trade: Trade) -> None:
        if trade.timestamp is None:
            return
        ts = trade.timestamp.timestamp()
        if ts <= self._seen_ts:
            return
        self._trades.append((ts, float(trade.price)))
        self._seen_ts = ts
        self._prune()

    def add_trades(self, trades: list[Trade]) -> None:
        for t in trades:
            self.add_trade(t)
        self._prune()

    def _prune(self) -> None:
        cutoff = time.time() - self._window
        while self._trades and self._trades[0][0] < cutoff:
            self._trades.popleft()

    def estimate(self, reference_price: Decimal, spread: Decimal) -> Decimal | None:
        """Estimate κ = λ / δ where λ is trade arrival rate and δ is half-spread.

        Returns None if insufficient data.
        """
        self._prune()

        if len(self._trades) < 2:
            return None

        # Time span covered
        t_span = self._trades[-1][0] - self._trades[0][0]
        if t_span <= 0:
            return None

        # Count trades that crossed the spread (aggressive trades)
        ref = float(reference_price)
        half_s = float(spread) / 2.0
        crossings = 0
        for _, price in self._trades:
            if abs(price - ref) >= half_s:
                crossings += 1

        if crossings == 0:
            return None

        # λ = crossings per second, κ = λ / δ
        lam = crossings / t_span
        delta = half_s if half_s > 0 else 1e-8
        kappa_val = lam / delta

        return Decimal(str(max(kappa_val, 0.01)))


# ---------------------------------------------------------------------------
# WebSocket market-data feed
# ---------------------------------------------------------------------------

@dataclass
class _LiveState:
    # Market data (from WS orderbook or REST)
    mid: Decimal = Decimal("0")
    best_bid: Decimal | None = None
    best_ask: Decimal | None = None
    market_data_ts: float = 0.0

    # Recalc trigger
    recalc_event: asyncio.Event = field(default_factory=asyncio.Event)

    # Order tracking (from WS order feed)
    ws_orders_active: bool = False
    recent_fill_sides: deque[tuple[float, str]] = field(default_factory=deque)
    known_order_ids: set[str] = field(default_factory=set)

    # WS account stream (positions + fills + orders)
    ws_account_active: bool = False
    ws_position: Decimal | None = None
    ws_position_ts: float = 0.0
    ws_fills: deque[OrderFill] = field(default_factory=deque)
    ws_open_orders: dict[str, Order] = field(default_factory=dict)
    ws_open_orders_ready: bool = False  # True after first snapshot received

    # Panic cancel — mid at which orders were last placed
    quoted_mid: Decimal = Decimal("0")
    panic_cancelled: bool = False


async def _ws_orderbook_feed(
    connector: ExchangeConnector,
    market: str,
    state: _LiveState,
    stop_event: asyncio.Event,
    threshold_bps: float = 1.0,
    panic_cancel_bps: float = 0.0,
) -> None:
    """Background task: stream orderbook via WS and update shared state.

    Uses depth=1 — strategy only needs top-of-book (best bid/ask).
    Full-depth orderbook stays untouched for frontend consumers.
    """
    try:
        async for book in connector.subscribe_orderbook(market, depth=1):
            if stop_event.is_set():
                return
            if book.bids and book.asks:
                best_bid = book.bids[0].price
                best_ask = book.asks[0].price
                new_mid = (best_bid + best_ask) / Decimal("2")
                state.best_bid = best_bid
                state.best_ask = best_ask
                old_mid = state.mid
                state.mid = new_mid
                state.market_data_ts = time.monotonic()

                # Panic cancel — mid moved too far from where we quoted
                if (
                    panic_cancel_bps > 0
                    and state.quoted_mid > 0
                    and not state.panic_cancelled
                ):
                    drift_bps = (
                        abs(float(new_mid - state.quoted_mid))
                        / float(state.quoted_mid)
                        * 10000.0
                    )
                    if drift_bps >= panic_cancel_bps:
                        logger.warning(
                            "[%s] PANIC CANCEL — mid drifted %.1f bps "
                            "(quoted=%.2f now=%.2f), cancelling all",
                            market, drift_bps,
                            float(state.quoted_mid), float(new_mid),
                        )
                        state.panic_cancelled = True
                        try:
                            await connector.cancel_all(market=market)
                        except Exception as exc:
                            logger.warning("panic cancel_all failed: %s", exc)
                        state.recalc_event.set()
                        continue

                # Only trigger recalc on meaningful mid change
                if old_mid > 0 and threshold_bps > 0:
                    change_bps = abs(float(new_mid - old_mid) / float(old_mid)) * 10000.0
                    if change_bps >= threshold_bps:
                        state.recalc_event.set()
                else:
                    state.recalc_event.set()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logger.warning("WS orderbook feed error: %s", exc)


async def _ws_trade_feed(
    connector: ExchangeConnector,
    market: str,
    state: _LiveState,
    stop_event: asyncio.Event,
    kappa_estimator: KappaEstimator | None,
) -> None:
    """Background task: stream public trades via WS for kappa estimation."""
    try:
        trade_count = 0
        async for trade in connector.subscribe_trades(market):
            if stop_event.is_set():
                return
            if kappa_estimator is not None:
                kappa_estimator.add_trade(trade)
            trade_count += 1
            # Set recalc event periodically, not on every trade
            if trade_count % 10 == 0:
                state.recalc_event.set()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logger.warning("WS trade feed error: %s", exc)


async def _ws_order_feed(
    connector: ExchangeConnector,
    market: str,
    state: _LiveState,
    stop_event: asyncio.Event,
) -> None:
    """Background task: stream order updates via WS for fill detection."""
    state.ws_orders_active = True
    try:
        async for order in connector.subscribe_orders(market):
            if stop_event.is_set():
                return
            if order.status in (OrderStatus.FILLED, OrderStatus.PARTIAL):
                if order.id in state.known_order_ids:
                    side_str = "buy" if order.side == OrderSide.BUY else "sell"
                    state.recent_fill_sides.append((time.monotonic(), side_str))
                    state.recalc_event.set()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logger.warning("WS order feed error: %s", exc)
    finally:
        state.ws_orders_active = False
        state.recalc_event.set()


async def _ws_account_feed(
    connector: ExchangeConnector,
    market: str,
    state: _LiveState,
    stop_event: asyncio.Event,
) -> None:
    """Background task: stream full account updates (orders, fills, positions).

    Only works with connectors that expose ``subscribe_account`` (Extended).
    Falls back silently if the method is absent.
    """
    subscribe_account = getattr(connector, "subscribe_account", None)
    if subscribe_account is None:
        return  # connector doesn't support it — REST path will be used

    state.ws_account_active = True
    state.ws_orders_active = True  # account feed includes order events
    try:
        async for update in subscribe_account(market):
            if stop_event.is_set():
                return
            if not state.ws_open_orders_ready:
                # First snapshot received (even if it carries zero orders).
                state.ws_open_orders_ready = True

            # --- Order events → open-order tracking + fill-side detection ---
            for order in update.orders:
                # Track open orders (replace REST get_open_orders)
                if order.status in (OrderStatus.OPEN, OrderStatus.PARTIAL):
                    state.ws_open_orders[order.id] = order
                else:
                    state.ws_open_orders.pop(order.id, None)

                # Fill-side detection for filled_order_delay
                if order.status in (OrderStatus.FILLED, OrderStatus.PARTIAL):
                    if order.id in state.known_order_ids:
                        side_str = "buy" if order.side == OrderSide.BUY else "sell"
                        state.recent_fill_sides.append((time.monotonic(), side_str))
                        state.recalc_event.set()

            # --- Position events → inventory ---
            for pos in update.positions:
                signed_size = pos.size
                if pos.side == OrderSide.SELL:
                    signed_size = -pos.size
                state.ws_position = signed_size
                state.ws_position_ts = time.monotonic()
                state.recalc_event.set()

            # --- Fill events → PnL tracking ---
            for fill in update.fills:
                state.ws_fills.append(fill)

    except asyncio.CancelledError:
        return
    except Exception as exc:
        logger.warning("WS account feed error: %s", exc)
    finally:
        state.ws_account_active = False
        state.ws_orders_active = False
        state.ws_open_orders_ready = False
        state.ws_open_orders.clear()
        state.recalc_event.set()


# ---------------------------------------------------------------------------
# Main strategy loop
# ---------------------------------------------------------------------------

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

    # Time horizon
    T = Decimal(str(config.horizon_hours)) / Decimal("24")

    # --- Pre-loop init ---

    # (a) Fee accounting
    maker_fee_bps = Decimal("0")
    if config.fee_accounting:
        try:
            fee_schedule: FeeSchedule = await connector.get_fees(config.market)
            maker_fee_bps = fee_schedule.maker_fee_bps
            logger.info("fee_accounting: maker_fee_bps=%s", maker_fee_bps)
        except Exception as exc:
            logger.warning("Failed to fetch fees, disabling fee_accounting: %s", exc)

    # (a2) Auto-fetch tick size if price_increment not set
    if config.price_increment is None:
        try:
            markets = await connector.list_markets()
            for m in markets:
                if m.symbol == config.market:
                    if m.tick_size is not None:
                        config.price_increment = Decimal(str(m.tick_size))
                        logger.info("auto tick_size: price_increment=%s from market %s",
                                    config.price_increment, config.market)
                    break
        except Exception as exc:
            logger.warning("Failed to fetch tick_size: %s", exc)

    # (b) Decaying T
    session_start = time.monotonic()

    # (c) WebSocket feeds
    capabilities: ExchangeCapabilities = connector.get_capabilities()
    live_state = _LiveState()
    ws_tasks: list[asyncio.Task[None]] = []
    use_ws = config.use_websocket and capabilities.supports_ws

    if use_ws:
        ws_tasks.append(asyncio.create_task(
            _ws_orderbook_feed(
                connector, config.market, live_state, stop_event,
                threshold_bps=config.ws_recalc_threshold_bps,
                panic_cancel_bps=config.panic_cancel_bps,
            )
        ))

    use_ws_trades = use_ws and capabilities.supports_ws_trades
    use_ws_orders = use_ws and capabilities.supports_ws_orders

    # (d) Dynamic kappa
    kappa_estimator: KappaEstimator | None = None
    if config.dynamic_kappa:
        kappa_estimator = KappaEstimator(window_seconds=config.kappa_window_seconds)

    if use_ws_trades:
        ws_tasks.append(asyncio.create_task(
            _ws_trade_feed(
                connector, config.market, live_state, stop_event,
                kappa_estimator,
            )
        ))

    if use_ws_orders:
        # Prefer account stream (orders + fills + positions in one WS)
        if hasattr(connector, "subscribe_account"):
            ws_tasks.append(asyncio.create_task(
                _ws_account_feed(connector, config.market, live_state, stop_event)
            ))
        else:
            ws_tasks.append(asyncio.create_task(
                _ws_order_feed(connector, config.market, live_state, stop_event)
            ))

    # (e) Fill detection state
    seen_fill_ids: set[str] = set()
    last_bid_fill_time: float = 0.0
    last_ask_fill_time: float = 0.0

    # (f) Hanging orders
    hanging_order_ids: set[str] = set()

    # (g) Auto Risk mode state
    use_auto_risk = config.max_drawdown > 0
    pnl_net_cash: float = 0.0
    pnl_initial_value: float | None = None
    pnl_initial_q: float = 0.0
    pnl_fill_q_delta: float = 0.0
    pnl_seen_fill_ids: set[str] = set()
    session_start_time: float = time.monotonic()

    try:
        while not stop_event.is_set():
            try:
                now = time.monotonic()

                # 1. Market data (WS or REST)
                best_bid: Decimal | None = None
                best_ask: Decimal | None = None

                if use_ws and live_state.market_data_ts > 0:
                    staleness = now - live_state.market_data_ts
                    if staleness < config.cooldown_seconds * 3:
                        mid = live_state.mid
                        best_bid = live_state.best_bid
                        best_ask = live_state.best_ask
                    else:
                        logger.warning("WS data stale (%.1fs), falling back to REST", staleness)
                        ticker = await connector.get_ticker(config.market)
                        mid = _mid_price(ticker.bid, ticker.ask, ticker.last_price)
                        best_bid = ticker.bid
                        best_ask = ticker.ask
                else:
                    ticker = await connector.get_ticker(config.market)
                    mid = _mid_price(ticker.bid, ticker.ask, ticker.last_price)
                    best_bid = ticker.bid
                    best_ask = ticker.ask

                # 2. Volatility estimate
                mid_buffer.append(float(mid))
                sigma = _rolling_sigma(mid_buffer, samples_per_day)

                # 2b. Warmup check
                if len(mid_buffer) < config.warmup_samples:
                    logger.info(
                        "[%s] warming up %d/%d  mid=%.2f",
                        config.market, len(mid_buffer), config.warmup_samples, float(mid),
                    )
                    if on_state:
                        on_state({
                            "status": "warming_up",
                            "samples": len(mid_buffer),
                            "needed": config.warmup_samples,
                        })
                    await asyncio.sleep(config.cooldown_seconds)
                    continue

                # 3. Inventory — prefer WS position if fresh
                _WS_POSITION_STALE_S = 30.0
                if (
                    live_state.ws_account_active
                    and live_state.ws_position is not None
                    and (now - live_state.ws_position_ts) < _WS_POSITION_STALE_S
                ):
                    q = live_state.ws_position
                    last_inventory = q
                    inventory_stale_count = 0
                else:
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

                # 3b. Auto Risk — PnL tracking, HWM, kill switch, session timeout
                effective_gamma = config.gamma
                session_pnl: float = 0.0
                burn_pct: float = 0.0
                drawdown: float = 0.0

                if use_auto_risk:
                    mid_f_pnl = float(mid)

                    # Seed fill IDs on first cycle (don't count as PnL)
                    if pnl_initial_value is None:
                        pnl_initial_value = float(q) * mid_f_pnl
                        pnl_initial_q = float(q)
                        try:
                            seed_fills = await connector.get_fills(market=config.market)
                            for f in seed_fills:
                                pnl_seen_fill_ids.add(f.id)
                        except Exception as exc:
                            logger.warning("auto_risk seed get_fills failed: %s", exc)

                    # Accumulate new fills into pnl_net_cash
                    # WS fills when account stream active, REST fallback otherwise
                    if live_state.ws_account_active:
                        while live_state.ws_fills:
                            f = live_state.ws_fills.popleft()
                            if f.id not in pnl_seen_fill_ids:
                                pnl_seen_fill_ids.add(f.id)
                                cash_sign = 1.0 if f.side == OrderSide.SELL else -1.0
                                pnl_net_cash += cash_sign * float(f.price) * float(f.size)
                                pos_sign = 1.0 if f.side == OrderSide.BUY else -1.0
                                pnl_fill_q_delta += pos_sign * float(f.size)
                                logger.info(
                                    "[%s] PnL FILL (ws) id=%s %s %.6f @ %.2f cash_delta=%.4f",
                                    config.market, f.id,
                                    "SELL" if f.side == OrderSide.SELL else "BUY",
                                    float(f.size), float(f.price),
                                    cash_sign * float(f.price) * float(f.size),
                                )
                    else:
                        try:
                            fills = await connector.get_fills(market=config.market)
                            for f in fills:
                                if f.id not in pnl_seen_fill_ids:
                                    pnl_seen_fill_ids.add(f.id)
                                    cash_sign = 1.0 if f.side == OrderSide.SELL else -1.0
                                    pnl_net_cash += cash_sign * float(f.price) * float(f.size)
                                    pos_sign = 1.0 if f.side == OrderSide.BUY else -1.0
                                    pnl_fill_q_delta += pos_sign * float(f.size)
                        except Exception as exc:
                            logger.warning("auto_risk get_fills failed: %s", exc)

                    # Compute equity — position derived from fills (self-consistent)
                    fill_q = pnl_initial_q + pnl_fill_q_delta
                    current_value = fill_q * mid_f_pnl
                    session_pnl = pnl_net_cash + current_value - pnl_initial_value
                    drawdown = max(0.0, -session_pnl)

                    # Dynamic gamma — scales with absolute loss
                    effective_gamma, burn_pct = _dynamic_gamma(
                        drawdown, config.max_drawdown,
                        config.gamma_min, config.gamma_max,
                    )

                    logger.info(
                        "[%s] auto_risk pnl=%.2f loss=%.2f burn=%.1f%% gamma=%.4f "
                        "fill_q=%.6f ws_q=%s",
                        config.market, session_pnl, drawdown,
                        burn_pct * 100, float(effective_gamma),
                        fill_q, live_state.ws_position,
                    )

                    # Kill switch — absolute loss exceeds max_drawdown
                    if burn_pct >= 1.0:
                        logger.warning(
                            "[%s] KILL SWITCH — burn_pct=%.2f, "
                            "cancelling and closing\n"
                            "  session_pnl = pnl_net_cash + fill_q * mid - initial_value\n"
                            "  pnl_net_cash=%.6f\n"
                            "  fill_q=%.6f (initial_q=%.6f + fill_delta=%.6f)\n"
                            "  current_value=%.6f (fill_q * mid = %.6f * %.2f)\n"
                            "  initial_value=%.6f\n"
                            "  session_pnl=%.6f  loss=%.6f  max_drawdown=%.2f\n"
                            "  burn_pct = %.6f / %.2f = %.4f\n"
                            "  actual_q=%.6f  ws_position=%s  seen_fills=%d\n"
                            "  mid=%.2f",
                            config.market, burn_pct,
                            pnl_net_cash,
                            fill_q, pnl_initial_q, pnl_fill_q_delta,
                            current_value, fill_q, mid_f_pnl,
                            pnl_initial_value,
                            session_pnl, drawdown, config.max_drawdown,
                            drawdown, config.max_drawdown, burn_pct,
                            float(q), live_state.ws_position,
                            len(pnl_seen_fill_ids),
                            mid_f_pnl,
                        )
                        await _safe_cancel_all(connector, config.market)
                        await _close_position(
                            connector, config.market, q, live_state,
                        )
                        if on_state:
                            on_state({
                                "status": "risk_limit",
                                "session_pnl": str(round(session_pnl, 4)),
                                "drawdown": str(round(drawdown, 4)),
                                "burn_pct": str(round(burn_pct, 4)),
                            })
                        stop_event.set()
                        return

                    # Session timeout
                    if (
                        config.session_duration_seconds > 0
                        and (now - session_start_time) >= config.session_duration_seconds
                    ):
                        logger.info(
                            "[%s] SESSION ENDED — elapsed=%.0fs, cancelling and closing",
                            config.market, now - session_start_time,
                        )
                        await _safe_cancel_all(connector, config.market)
                        await _close_position(connector, config.market, q, live_state)
                        if on_state:
                            on_state({
                                "status": "session_ended",
                                "session_pnl": str(round(session_pnl, 4)),
                                "session_elapsed": str(round(now - session_start_time, 1)),
                            })
                        stop_event.set()
                        return

                # 4. Dynamic kappa — REST fallback for trades
                effective_kappa = config.kappa
                if config.dynamic_kappa and kappa_estimator is not None:
                    if not use_ws_trades:
                        try:
                            recent_trades = await connector.get_recent_trades(
                                config.market, limit=50
                            )
                            kappa_estimator.add_trades(recent_trades)
                        except Exception as exc:
                            logger.warning("get_recent_trades failed: %s", exc)

                # 5. Decaying T with floor
                if config.decaying_t:
                    elapsed_hours = (now - session_start) / 3600.0
                    remaining = max(
                        config.horizon_hours - elapsed_hours,
                        config.min_horizon_hours,
                    )
                    T = Decimal(str(remaining)) / Decimal("24")

                # 6. A-S formulas (float math)
                if config.dynamic_kappa and kappa_estimator is not None:
                    est = kappa_estimator.estimate(mid, mid * config.min_spread_bps / Decimal("10000"))
                    if est is not None:
                        effective_kappa = est

                mid_f = float(mid)
                q_f = float(q)
                gamma_f = float(effective_gamma)
                sigma_f = float(sigma)
                T_f = float(T)
                kappa_f = float(effective_kappa)

                r_price_f = mid_f - q_f * gamma_f * sigma_f ** 2 * T_f
                opt_spread_f = (
                    gamma_f * sigma_f ** 2 * T_f
                    + (2.0 / gamma_f) * math.log(1.0 + gamma_f / kappa_f)
                )

                reservation_price = Decimal(str(r_price_f))
                optimal_spread = Decimal(str(opt_spread_f))

                # 7. Safety clamps on spread
                spread_bps = (optimal_spread / mid) * Decimal("10000") if mid > 0 else config.min_spread_bps
                spread_bps = max(spread_bps, config.min_spread_bps)
                spread_bps = min(spread_bps, config.max_spread_bps)
                half_spread = mid * spread_bps / Decimal("20000")

                # 8. Position limit — tapering
                buy_size = _tapered_size(
                    config.order_size, q, config.max_position,
                    config.taper_start_pct, OrderSide.BUY,
                )
                sell_size = _tapered_size(
                    config.order_size, q, config.max_position,
                    config.taper_start_pct, OrderSide.SELL,
                )
                if config.order_size > 0:
                    buy_size = buy_size.quantize(config.order_size, rounding=ROUND_DOWN)
                    sell_size = sell_size.quantize(config.order_size, rounding=ROUND_DOWN)

                # 9. Build target order levels
                targets = _build_order_levels(
                    reservation_price, half_spread, mid, config,
                    buy_size, sell_size,
                    best_bid=best_bid, best_ask=best_ask,
                    maker_fee_bps=maker_fee_bps,
                )

                # 9b. Order math logging
                for t in targets:
                    crosses = (
                        (t.side == OrderSide.BUY and best_ask is not None and t.price >= best_ask)
                        or (t.side == OrderSide.SELL and best_bid is not None and t.price <= best_bid)
                    )
                    logger.info(
                        "[%s] TARGET %s L%d price=%.2f size=%.4f | "
                        "mid=%.2f r=%.2f spread=%.1fbps half=%.2f | "
                        "bbo=%.2f/%.2f tick=%s%s",
                        config.market,
                        "BID" if t.side == OrderSide.BUY else "ASK",
                        t.level, float(t.price), float(t.size),
                        float(mid), float(reservation_price),
                        float(spread_bps), float(half_spread),
                        float(best_bid or 0), float(best_ask or 0),
                        config.price_increment,
                        " *** CROSSES BBO" if crosses else "",
                    )

                # 10. Fill detection
                place_buy = buy_size > 0
                place_sell = sell_size > 0

                if config.filled_order_delay > 0:
                    if live_state.ws_orders_active:
                        # WS path: read fills from live_state
                        while live_state.recent_fill_sides:
                            fill_time, fill_side = live_state.recent_fill_sides.popleft()
                            logger.info("[%s] FILL %s (ws)", config.market, fill_side)
                            if fill_side == "buy":
                                last_bid_fill_time = fill_time
                            else:
                                last_ask_fill_time = fill_time
                    else:
                        # REST fallback: poll fills
                        try:
                            fills = await connector.get_fills(market=config.market)
                            for fill in fills:
                                if fill.id not in seen_fill_ids:
                                    seen_fill_ids.add(fill.id)
                                    side_str = "buy" if fill.side == OrderSide.BUY else "sell"
                                    logger.info("[%s] FILL %s (rest)", config.market, side_str)
                                    if side_str == "buy":
                                        last_bid_fill_time = now
                                    else:
                                        last_ask_fill_time = now
                        except Exception as exc:
                            logger.warning("get_fills failed: %s", exc)

                    if now - last_bid_fill_time < config.filled_order_delay:
                        place_buy = False
                    if now - last_ask_fill_time < config.filled_order_delay:
                        place_sell = False

                # 11. Open orders + hanging orders
                # WS open orders when account stream is active, REST fallback
                if live_state.ws_account_active and live_state.ws_open_orders_ready:
                    open_orders = list(live_state.ws_open_orders.values())
                else:
                    open_orders = await connector.get_open_orders(market=config.market)

                current_bid_ids = {o.id for o in open_orders if o.side == OrderSide.BUY}
                current_ask_ids = {o.id for o in open_orders if o.side == OrderSide.SELL}

                if config.hanging_orders:
                    for order in open_orders:
                        if (
                            order.filled_size is not None
                            and order.filled_size > 0
                            and order.status == OrderStatus.PARTIAL
                        ):
                            hanging_order_ids.add(order.id)
                    # Remove IDs no longer in open orders
                    hanging_order_ids &= (current_bid_ids | current_ask_ids)

                # 12. Reconciliation — diff target vs live orders
                target_bids = [t for t in targets if t.side == OrderSide.BUY and place_buy]
                target_asks = [t for t in targets if t.side == OrderSide.SELL and place_sell]

                live_bids = [o for o in open_orders if o.side == OrderSide.BUY]
                live_asks = [o for o in open_orders if o.side == OrderSide.SELL]

                cancel_ids: set[str] = set()
                orders_to_place: list[OrderRequest] = []

                _reconcile_side(
                    live_bids, target_bids, mid, config, hanging_order_ids,
                    cancel_ids, orders_to_place,
                )
                _reconcile_side(
                    live_asks, target_asks, mid, config, hanging_order_ids,
                    cancel_ids, orders_to_place,
                )

                # 13. Execute cancels
                if cancel_ids:
                    logger.info("[%s] cancelling %d orders", config.market, len(cancel_ids))
                    ids_list = list(cancel_ids)
                    if capabilities.supports_batch and len(ids_list) > 1:
                        try:
                            await connector.batch_cancel(ids_list)
                        except Exception as exc:
                            logger.warning("batch_cancel failed: %s", exc)
                    else:
                        cancel_tasks = [connector.cancel_order(oid) for oid in ids_list]
                        cancel_results = await asyncio.gather(*cancel_tasks, return_exceptions=True)
                        for oid, result in zip(ids_list, cancel_results):
                            if isinstance(result, Exception):
                                logger.warning("cancel %s failed: %s", oid, result)
                    # Eagerly remove from WS order cache
                    for oid in cancel_ids:
                        live_state.ws_open_orders.pop(oid, None)

                # 14. Execute placements
                buy_ok = False
                sell_ok = False

                if orders_to_place:
                    for req in orders_to_place:
                        logger.info(
                            "[%s] PLACE %s %.4f @ %.2f",
                            config.market,
                            "BUY" if req.side == OrderSide.BUY else "SELL",
                            float(req.size), float(req.price),
                        )
                    if capabilities.supports_batch and len(orders_to_place) > 1:
                        try:
                            placed = await connector.batch_place(orders_to_place)
                            for p in placed:
                                live_state.known_order_ids.add(p.id)
                                live_state.ws_open_orders[p.id] = p
                                if p.side == OrderSide.BUY:
                                    buy_ok = True
                                else:
                                    sell_ok = True
                        except Exception as exc:
                            logger.warning("batch_place failed: %s", exc)
                            if on_state:
                                on_state({"status": "batch_place_error", "error": str(exc)})
                    else:
                        place_tasks_labeled: list[tuple[str, asyncio.Task[Order]]] = []
                        for req in orders_to_place:
                            label = "buy" if req.side == OrderSide.BUY else "sell"
                            place_tasks_labeled.append((
                                label,
                                asyncio.ensure_future(connector.place_order(req)),
                            ))
                        for side_label, task in place_tasks_labeled:
                            try:
                                placed_order = await task
                                live_state.known_order_ids.add(placed_order.id)
                                live_state.ws_open_orders[placed_order.id] = placed_order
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

                # Orders kept from previous cycle count as OK
                if not place_buy:
                    buy_ok = True  # intentionally not quoting
                elif not buy_ok:
                    # Check if we still have live bids (kept, not cancelled)
                    remaining_bids = current_bid_ids - cancel_ids
                    buy_ok = len(remaining_bids) > 0

                if not place_sell:
                    sell_ok = True
                elif not sell_ok:
                    remaining_asks = current_ask_ids - cancel_ids
                    sell_ok = len(remaining_asks) > 0

                # Update quoted mid for panic cancel tracking
                if buy_ok or sell_ok:
                    live_state.quoted_mid = mid
                    live_state.panic_cancelled = False

                # 15. Report state
                status = "quoting" if (buy_ok or sell_ok) else "rejected"
                bid_str = f"{float(target_bids[0].price):.2f}" if target_bids else "--"
                ask_str = f"{float(target_asks[0].price):.2f}" if target_asks else "--"
                logger.info(
                    "[%s] %s  mid=%.2f  bid=%s ask=%s  spread=%.1fbps  q=%.4f  σ=%.6f",
                    config.market, status, float(mid),
                    bid_str, ask_str, float(spread_bps),
                    float(q), float(sigma),
                )
                if on_state:
                    state_dict: dict[str, str | int | bool] = {
                        "mid": str(mid),
                        "bid": "",
                        "ask": "",
                        "inventory": str(q),
                        "sigma": str(sigma),
                        "spread_bps": str(spread_bps),
                        "reservation_price": str(reservation_price),
                        "T": str(T),
                        "buy_size": str(buy_size),
                        "sell_size": str(sell_size),
                        "kappa": str(effective_kappa),
                        "effective_gamma": str(effective_gamma),
                        "order_levels": config.order_levels,
                        "status": status,
                        "buy_ok": buy_ok,
                        "sell_ok": sell_ok,
                    }
                    if target_bids:
                        state_dict["bid"] = str(target_bids[0].price)
                    if target_asks:
                        state_dict["ask"] = str(target_asks[0].price)
                    if config.hanging_orders:
                        state_dict["hanging_count"] = len(hanging_order_ids)
                    if use_auto_risk:
                        state_dict["session_pnl"] = str(round(session_pnl, 4))
                        state_dict["drawdown"] = str(round(drawdown, 4))
                        state_dict["burn_pct"] = str(round(burn_pct, 4))
                        state_dict["session_elapsed"] = str(
                            round(now - session_start_time, 1)
                        )
                    on_state(state_dict)

                consecutive_errors = 0

                # Wait for WS event or timeout
                if use_ws:
                    try:
                        await asyncio.wait_for(
                            live_state.recalc_event.wait(),
                            timeout=config.cooldown_seconds,
                        )
                        live_state.recalc_event.clear()
                    except asyncio.TimeoutError:
                        pass
                else:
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
        for task in ws_tasks:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        await _safe_cancel_all(connector, config.market)


# ---------------------------------------------------------------------------
# Reconciliation helper
# ---------------------------------------------------------------------------

def _reconcile_side(
    live_orders: list[Order],
    target_orders: list[_TargetOrder],
    mid: Decimal,
    config: AvellanedaStoikovConfig,
    hanging_ids: set[str],
    cancel_ids: set[str],
    orders_to_place: list[OrderRequest],
) -> None:
    """Match target orders to live orders. Cancel stale, place missing."""
    if not target_orders:
        # Cancel all non-hanging
        for o in live_orders:
            if o.id not in hanging_ids:
                cancel_ids.add(o.id)
        return

    # Sort live orders by price (bids descending, asks ascending)
    side = target_orders[0].side
    reverse = side == OrderSide.BUY
    live_sorted = sorted(
        live_orders,
        key=lambda o: o.price if o.price else Decimal("0"),
        reverse=reverse,
    )
    target_sorted = sorted(
        target_orders,
        key=lambda t: t.price,
        reverse=reverse,
    )

    matched: set[str] = set()

    for target in target_sorted:
        best_match: Order | None = None
        best_delta = Decimal("999999999")

        for live in live_sorted:
            if live.id in matched:
                continue
            if live.id in hanging_ids:
                # Hanging order: check if within max spread
                if config.hanging_orders and mid > 0:
                    if config.hanging_max_spread_bps <= 0:
                        # 0 = no limit, always keep hanging orders
                        matched.add(live.id)
                        continue
                    dist_bps = abs((live.price or Decimal("0")) - mid) / mid * Decimal("10000")
                    if dist_bps <= config.hanging_max_spread_bps:
                        matched.add(live.id)  # keep it, skip target slot
                        continue
                    # Too far from mid — will be cancelled below
                continue

            if live.price is None:
                continue

            delta = abs(live.price - target.price)
            if delta < best_delta:
                best_delta = delta
                best_match = live

        if best_match is not None:
            # Check if reprice needed
            if _needs_reprice(best_match.price, target.price, mid, config.reprice_threshold_bps):
                cancel_ids.add(best_match.id)
                orders_to_place.append(_target_to_request(target, config))
            else:
                matched.add(best_match.id)
        else:
            # No live order for this level — place new
            orders_to_place.append(_target_to_request(target, config))

    # Cancel unmatched live orders (except hanging within threshold)
    for live in live_sorted:
        if live.id in matched:
            continue
        if live.id in hanging_ids:
            # Already checked above; if still here it's outside threshold
            if config.hanging_orders and mid > 0:
                if config.hanging_max_spread_bps <= 0:
                    # 0 = no limit, always keep hanging orders
                    continue
                dist_bps = abs((live.price or Decimal("0")) - mid) / mid * Decimal("10000")
                if dist_bps <= config.hanging_max_spread_bps:
                    continue
            cancel_ids.add(live.id)
            continue
        cancel_ids.add(live.id)


def _target_to_request(target: _TargetOrder, config: AvellanedaStoikovConfig) -> OrderRequest:
    return OrderRequest(
        market=config.market,
        side=target.side,
        order_type=OrderType.LIMIT,
        price=target.price,
        size=target.size,
        post_only=config.post_only,
        reduce_only=config.reduce_only,
        client_order_id=uuid.uuid4().hex,
    )
