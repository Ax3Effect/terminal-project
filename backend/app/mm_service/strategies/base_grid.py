"""Base Grid — shared infrastructure for grid-based strategies.

Provides reusable building blocks:
- StateMachine + BotState enum
- OrderTracker + TrackedOrder for order lifecycle management
- PnLTracker for average-cost position tracking
- Signal types for strategy loop queues
- BaseGridStrategy with common order operations, unwind, shutdown
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from enum import Enum
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    Order,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    TimeInForce,
)

logger = logging.getLogger(__name__)

_ZERO = Decimal("0")
_ONE = Decimal("1")
_TWO = Decimal("2")
_BPS = Decimal("10000")
_MAX_SEEN_FILLS = 10_000


# ---------------------------------------------------------------------------
# State machine
# ---------------------------------------------------------------------------


class BotState(Enum):
    INITIALIZING = "initializing"
    RUNNING = "running"
    RESETTING = "resetting"
    PAUSED = "paused"
    STOPPING = "stopping"
    STOPPED = "stopped"
    FATAL_ERROR = "fatal_error"


_VALID_TRANSITIONS: dict[BotState, set[BotState]] = {
    BotState.INITIALIZING: {BotState.RUNNING, BotState.FATAL_ERROR, BotState.STOPPING},
    BotState.RUNNING: {BotState.RESETTING, BotState.PAUSED, BotState.STOPPING, BotState.FATAL_ERROR},
    BotState.RESETTING: {BotState.RUNNING, BotState.PAUSED, BotState.STOPPING, BotState.FATAL_ERROR},
    BotState.PAUSED: {BotState.RUNNING, BotState.STOPPING, BotState.FATAL_ERROR},
    BotState.STOPPING: {BotState.STOPPED, BotState.FATAL_ERROR},
    BotState.STOPPED: set(),
    BotState.FATAL_ERROR: set(),
}


class StateMachine:
    def __init__(self) -> None:
        self._state = BotState.INITIALIZING

    @property
    def state(self) -> BotState:
        return self._state

    @property
    def can_trade(self) -> bool:
        return self._state == BotState.RUNNING

    @property
    def is_terminal(self) -> bool:
        return self._state in (BotState.STOPPED, BotState.FATAL_ERROR)

    def transition(self, new_state: BotState) -> None:
        allowed = _VALID_TRANSITIONS.get(self._state, set())
        if new_state not in allowed:
            raise ValueError(
                f"Invalid transition: {self._state.value} -> {new_state.value}"
            )
        logger.warning("[bg] state: %s -> %s", self._state.value, new_state.value)
        self._state = new_state


# ---------------------------------------------------------------------------
# Order tracking
# ---------------------------------------------------------------------------


@dataclass
class TrackedOrder:
    client_order_id: str
    exchange_order_id: str | None
    side: OrderSide
    price: Decimal
    qty: Decimal
    filled_qty: Decimal = _ZERO
    status: str = "pending"  # pending | open | partial | filled | cancelled | unknown
    purpose: str = "entry"  # entry | exit | unwind
    created_at: float = field(default_factory=time.monotonic)
    updated_at: float = field(default_factory=time.monotonic)
    ack_latency_ms: float | None = None


class OrderTracker:
    def __init__(self) -> None:
        self._orders: dict[str, TrackedOrder] = {}  # keyed by client_order_id
        self._exchange_to_client: dict[str, str] = {}

    def register(
        self,
        client_order_id: str,
        side: OrderSide,
        price: Decimal,
        qty: Decimal,
        purpose: str = "entry",
    ) -> TrackedOrder:
        tracked = TrackedOrder(
            client_order_id=client_order_id,
            exchange_order_id=None,
            side=side,
            price=price,
            qty=qty,
            purpose=purpose,
        )
        self._orders[client_order_id] = tracked
        return tracked

    def confirm(self, client_order_id: str, exchange_order_id: str) -> None:
        tracked = self._orders.get(client_order_id)
        if tracked:
            tracked.exchange_order_id = exchange_order_id
            tracked.status = "open"
            tracked.ack_latency_ms = (time.monotonic() - tracked.created_at) * 1000
            tracked.updated_at = time.monotonic()
            self._exchange_to_client[exchange_order_id] = client_order_id

    def get_by_exchange_id(self, exchange_order_id: str) -> TrackedOrder | None:
        cid = self._exchange_to_client.get(exchange_order_id)
        return self._orders.get(cid) if cid else None

    def on_fill(self, exchange_order_id: str, filled_qty: Decimal) -> TrackedOrder | None:
        tracked = self.get_by_exchange_id(exchange_order_id)
        if not tracked:
            return None
        tracked.filled_qty += filled_qty
        if tracked.filled_qty >= tracked.qty:
            tracked.status = "filled"
        else:
            tracked.status = "partial"
        return tracked

    def on_cancel(self, exchange_order_id: str) -> TrackedOrder | None:
        tracked = self.get_by_exchange_id(exchange_order_id)
        if tracked and tracked.status not in ("filled",):
            tracked.status = "cancelled"
        return tracked

    _ACTIVE_STATUSES = ("pending", "open", "partial", "unknown")

    def get_active_by_side(self, side: OrderSide) -> list[TrackedOrder]:
        return [
            t for t in self._orders.values()
            if t.side == side and t.status in self._ACTIVE_STATUSES
        ]

    def get_active_exits(self) -> list[TrackedOrder]:
        return [
            t for t in self._orders.values()
            if t.purpose == "exit" and t.status in self._ACTIVE_STATUSES
        ]

    def get_all_active(self) -> list[TrackedOrder]:
        return [
            t for t in self._orders.values()
            if t.status in self._ACTIVE_STATUSES
        ]

    def get_all_active_ids(self) -> set[str]:
        return {
            t.exchange_order_id
            for t in self._orders.values()
            if t.exchange_order_id and t.status in self._ACTIVE_STATUSES
        }

    def pending_exposure(self, side: OrderSide) -> Decimal:
        """Total unfilled qty of active orders on a given side."""
        total = _ZERO
        for t in self._orders.values():
            if t.side == side and t.status in self._ACTIVE_STATUSES:
                total += t.qty - t.filled_qty
        return total

    def clear_filled_and_cancelled(self) -> None:
        to_remove = [
            cid for cid, t in self._orders.items()
            if t.status in ("filled", "cancelled")
        ]
        for cid in to_remove:
            tracked = self._orders.pop(cid)
            if tracked.exchange_order_id:
                self._exchange_to_client.pop(tracked.exchange_order_id, None)

    def clear_all(self) -> None:
        self._orders.clear()
        self._exchange_to_client.clear()


# ---------------------------------------------------------------------------
# PnL tracking (average cost method)
# ---------------------------------------------------------------------------


class PnLTracker:
    def __init__(self) -> None:
        self.net_position: Decimal = _ZERO
        self.avg_entry_price: Decimal = _ZERO
        self.realized_pnl: Decimal = _ZERO
        self.total_fees: Decimal = _ZERO
        self.total_volume: Decimal = _ZERO
        self.num_fills: int = 0
        self.num_resets: int = 0

    @property
    def session_pnl(self) -> Decimal:
        return self.realized_pnl - self.total_fees

    def on_fill(
        self,
        side: OrderSide,
        qty: Decimal,
        price: Decimal,
        fee: Decimal = _ZERO,
    ) -> None:
        self.num_fills += 1
        self.total_fees += fee
        self.total_volume += qty * price

        signed_qty = qty if side == OrderSide.BUY else -qty

        new_position = self.net_position + signed_qty

        if side == OrderSide.BUY:
            if self.net_position >= _ZERO:
                # Increase long
                total_cost = self.avg_entry_price * self.net_position + price * qty
                self.net_position = new_position
                if self.net_position > _ZERO:
                    self.avg_entry_price = total_cost / self.net_position
            else:
                # Closing short (possibly flipping to long)
                closing = min(qty, abs(self.net_position))
                self.realized_pnl += (self.avg_entry_price - price) * closing
                remaining = qty - closing
                self.net_position = new_position
                if remaining > _ZERO:
                    # Flipped to long
                    self.avg_entry_price = price
                elif self.net_position == _ZERO:
                    self.avg_entry_price = _ZERO
        else:  # SELL
            if self.net_position <= _ZERO:
                # Increase short
                total_cost = self.avg_entry_price * abs(self.net_position) + price * qty
                self.net_position = new_position
                if self.net_position < _ZERO:
                    self.avg_entry_price = total_cost / abs(self.net_position)
            else:
                # Closing long (possibly flipping to short)
                closing = min(qty, self.net_position)
                self.realized_pnl += (price - self.avg_entry_price) * closing
                remaining = qty - closing
                self.net_position = new_position
                if remaining > _ZERO:
                    # Flipped to short
                    self.avg_entry_price = price
                elif self.net_position == _ZERO:
                    self.avg_entry_price = _ZERO

    def set_initial_position(self, net_position: Decimal, avg_price: Decimal) -> None:
        self.net_position = net_position
        self.avg_entry_price = avg_price


# ---------------------------------------------------------------------------
# Signal types for strategy loop queue
# ---------------------------------------------------------------------------


@dataclass
class FillSignal:
    fill: OrderFill
    tracked: TrackedOrder


@dataclass
class ResetSignal:
    reason: str


@dataclass
class StopSignal:
    pass


@dataclass
class RequoteSignal:
    pass


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _round_to_tick(price: Decimal, tick_size: Decimal) -> Decimal:
    if tick_size <= _ZERO:
        return price
    return (price / tick_size).quantize(_ONE, rounding=ROUND_HALF_UP) * tick_size


def _round_down_to_lot(qty: Decimal, lot_size: Decimal) -> Decimal:
    if lot_size <= _ZERO:
        return qty
    return (qty / lot_size).to_integral_value(rounding=ROUND_DOWN) * lot_size


def _signed_position(connector_positions: list, market: str) -> Decimal:
    """Convert Position objects to signed net position."""
    for p in connector_positions:
        if p.market == market:
            sign = _ONE if p.side == OrderSide.BUY else -_ONE
            return p.size * sign
    return _ZERO


# ---------------------------------------------------------------------------
# BaseGridStrategy — shared infrastructure for grid bots
# ---------------------------------------------------------------------------


class BaseGridStrategy:
    """Common base for grid-based strategies.

    Provides: order placement/cancellation with tracking, position unwind
    with retry, market initialization, shutdown sequence, fill dedup.

    Subclasses override ``run()``, ``_build_runtime_state()``, and
    strategy-specific logic (fill handling, grid placement, etc.).
    """

    _strategy_tag: str = "bg"  # subclass overrides: "sg", "rg"

    def __init__(
        self,
        connector: ExchangeConnector,
        config: Any,
        stop_event: asyncio.Event,
        on_state: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self._connector = connector
        self._config = config
        self._stop_event = stop_event
        self._on_state = on_state

        self._sm = StateMachine()
        self._tracker = OrderTracker()
        self._pnl = PnLTracker()

        self._prefix = (
            getattr(config, "instance_id", None)
            or f"{self._strategy_tag}{''.join(c for c in config.market if c.isalnum())[:12]}"
        )

        self._signal_queue: asyncio.Queue[
            FillSignal | ResetSignal | StopSignal | RequoteSignal
        ] = asyncio.Queue()

        # Market info (populated during _initialize_market)
        self._tick_size: Decimal = Decimal("0.1")
        self._lot_size: Decimal = Decimal("0.001")
        self._min_order_size: Decimal = _ZERO
        self._maker_fee_bps: Decimal = _ZERO

        # Prices
        self._best_bid: Decimal = _ZERO
        self._best_ask: Decimal = _ZERO
        self._mid_price: Decimal = _ZERO

        # Error tracking
        self._consecutive_errors: int = 0

        # Seen fill IDs to deduplicate
        self._seen_fill_ids: set[str] = set()

        # Pending fills buffer: FOK fills that arrived before confirm()
        self._pending_fills: list[OrderFill] = []
        self._pending_fills_start: dict[str, float] = {}  # order_id -> monotonic time

        # All exchange order IDs placed during this session
        self._session_oids: set[str] = set()

        # Rejection memory
        self._rejected_buy_price: Decimal | None = None
        self._rejected_sell_price: Decimal | None = None

        # Orderbook freshness (used by _orderbook_loop stale guard)
        self._last_book_at: float = 0.0

        # Fatal error — set by _place_tracked_order on rate limits etc.
        # Checked by run() loops to break + re-raise to runner.py
        self._fatal_error: str | None = None

        # WS caches — populated by _account_loop / _orderbook_loop
        self._ws_open_orders_by_scope: dict[str, list[Order]] = {}
        self._ws_open_orders_at: float = 0.0
        self._ws_positions_by_scope: dict[str, list[Position]] = {}
        self._ws_positions_at: float = 0.0

        # Startup readiness events (set once when first WS snapshot arrives)
        self._ws_book_ready = asyncio.Event()
        self._ws_positions_ready = asyncio.Event()
        self._ws_orders_ready = asyncio.Event()

    # ------------------------------------------------------------------
    # WS cache properties
    # ------------------------------------------------------------------

    @property
    def _ws_open_orders(self) -> list[Order]:
        """Merged open orders across all DEX scopes."""
        result: list[Order] = []
        for orders in self._ws_open_orders_by_scope.values():
            result.extend(orders)
        return result

    @property
    def _ws_positions(self) -> list[Position]:
        """Merged positions across all DEX scopes."""
        result: list[Position] = []
        for positions in self._ws_positions_by_scope.values():
            result.extend(positions)
        return result

    # ------------------------------------------------------------------
    # Market initialization
    # ------------------------------------------------------------------

    async def _initialize_market(self) -> None:
        """Fetch market metadata and seed any missing startup state."""
        tag = self._strategy_tag
        logger.warning("[%s:%s] Initializing: market=%s", tag, self._prefix, self._config.market)

        # Fetch market info (REST — one-time static metadata)
        markets = await self._connector.list_markets()
        market_info = next(
            (m for m in markets if m.symbol == self._config.market), None,
        )
        if market_info is None:
            raise RuntimeError(f"Market {self._config.market} not found")

        if market_info.tick_size:
            self._tick_size = market_info.tick_size
        if market_info.lot_size:
            self._lot_size = market_info.lot_size
        if market_info.min_order_size:
            self._min_order_size = market_info.min_order_size

        # Fetch fee schedule (REST — one-time)
        try:
            fees = await self._connector.get_fees(self._config.market)
            self._maker_fee_bps = fees.maker_fee_bps
        except Exception as exc:
            logger.warning("[%s] Could not fetch fees: %s", tag, exc)

        if self._mid_price <= _ZERO:
            try:
                await self._seed_orderbook_from_rest()
            except Exception as exc:
                logger.warning("[%s] Could not seed mid price from REST: %s", tag, exc)

        if self._ws_positions_at <= 0.0:
            await self._seed_account_caches_from_rest(
                load_positions=True,
                load_orders=False,
            )

        # Seed position from startup caches.
        try:
            net_pos = _signed_position(self._ws_positions, self._config.market)
            if net_pos != _ZERO:
                est_price = self._mid_price
                for p in self._ws_positions:
                    if p.market == self._config.market and p.entry_price:
                        est_price = p.entry_price
                        break
                self._pnl.set_initial_position(net_pos, est_price)
                logger.warning("[%s] Initial position: %s @ ~%s", tag, net_pos, est_price)
        except Exception as exc:
            logger.warning("[%s] Could not seed position from startup caches: %s", tag, exc)

    # ------------------------------------------------------------------
    # Order placement
    # ------------------------------------------------------------------

    async def _place_tracked_order(
        self,
        side: OrderSide,
        price: Decimal,
        qty: Decimal,
        purpose: str = "entry",
        *,
        reduce_only: bool = False,
        post_only: bool = True,
        taker: bool = False,
    ) -> TrackedOrder | None:
        tag = self._strategy_tag
        if price <= _ZERO or qty <= _ZERO:
            logger.warning("[%s] SKIP order: price=%s qty=%s", tag, price, qty)
            return None

        # Round to market increments
        price = _round_to_tick(price, self._tick_size)
        qty = _round_down_to_lot(qty, self._lot_size)

        if qty < self._min_order_size:
            logger.warning("[%s] SKIP order: qty %s < min %s", tag, qty, self._min_order_size)
            return None

        cid = f"{self._prefix}{uuid.uuid4().hex[:10]}"
        tracked = self._tracker.register(cid, side, price, qty, purpose)

        if taker:
            order_type = OrderType.LIMIT
            tif = TimeInForce.FOK
        elif post_only:
            order_type = OrderType.POST_ONLY
            tif = TimeInForce.GTC
        else:
            order_type = OrderType.LIMIT
            tif = TimeInForce.GTC

        request = OrderRequest(
            market=self._config.market,
            side=side,
            order_type=order_type,
            price=price,
            size=qty,
            client_order_id=cid,
            post_only=False if taker else post_only,
            reduce_only=reduce_only,
            time_in_force=tif,
        )

        try:
            order = await self._connector.place_order(request)
            if not order.id:
                tracked.status = "unknown"
                logger.warning("[%s] EMPTY_OID: cid=%s — leaving unknown for reconciliation", tag, cid)
                return tracked
            self._tracker.confirm(cid, order.id)
            self._session_oids.add(order.id)
            self._consecutive_errors = 0
            logger.warning(
                "[%s] ORDER: %s %s %s @ %s (id=%s, purpose=%s)",
                tag, side.value, qty, self._config.market, price, order.id, purpose,
            )
            # FOK orders fill during place_order; WS fill may already be
            # buffered in _pending_fills.  Replay now that confirm() mapped
            # the exchange_order_id so the fill can match.
            if taker and self._pending_fills:
                await self._replay_pending_fills()
            return tracked
        except Exception as exc:
            self._consecutive_errors += 1
            err = str(exc).lower()
            is_rejection = (
                ("post" in err and "only" in err)
                or ("size" in err and ("small" in err or "minimum" in err or "below" in err))
                or "orderrejected" in type(exc).__name__.lower()
            )
            # Rate limit / cumulative request cap — fatal, stop the bot
            is_rate_limit = (
                "cumulative requests" in err
                or "rate limit" in err
                or "too many requests" in err
            )
            if is_rate_limit:
                tracked.status = "cancelled"
                self._fatal_error = str(exc)
                logger.error("[%s] RATE_LIMIT_FATAL: %s — stopping bot", tag, exc)
                try:
                    self._sm.transition(BotState.FATAL_ERROR)
                except ValueError:
                    pass
                return None

            if is_rejection:
                tracked.status = "cancelled"
                if "post" in err and "only" in err:
                    logger.warning("[%s] PostOnly rejected: %s %s @ %s (would cross)", tag, side.value, qty, price)
                    if purpose == "entry":
                        if side == OrderSide.BUY:
                            self._rejected_buy_price = price
                        else:
                            self._rejected_sell_price = price
                elif "size" in err:
                    logger.warning("[%s] Size rejected: %s (%s)", tag, qty, exc)
                else:
                    logger.warning("[%s] Order rejected: %s", tag, exc)
            else:
                tracked.status = "unknown"
                logger.warning("[%s] PLACE_UNKNOWN: cid=%s err=%s — leaving for reconciliation", tag, cid, exc)
            return None

    async def _cancel_tracked_order(self, tracked: TrackedOrder) -> None:
        tag = self._strategy_tag
        if not tracked.exchange_order_id:
            return
        cancel_confirmed = False
        try:
            await self._connector.cancel_order(tracked.exchange_order_id)
            cancel_confirmed = True
            logger.warning(
                "[%s] Cancel OK: id=%s side=%s price=%s purpose=%s",
                tag, tracked.exchange_order_id, tracked.side.value, tracked.price, tracked.purpose,
            )
        except Exception as exc:
            err = str(exc).lower()
            if "not found" in err or "already" in err:
                cancel_confirmed = True
                logger.warning(
                    "[%s] Cancel benign error: id=%s err=%s",
                    tag, tracked.exchange_order_id, exc,
                )
            else:
                logger.warning(
                    "[%s] CANCEL_AMBIGUOUS: id=%s side=%s price=%s purpose=%s err=%s — NOT marking cancelled",
                    tag, tracked.exchange_order_id, tracked.side.value, tracked.price,
                    tracked.purpose, exc,
                )
        if cancel_confirmed:
            self._tracker.on_cancel(tracked.exchange_order_id)

    async def _cancel_own_orders(self) -> int:
        """Cancel ALL orders on the market (bot controls it exclusively).

        Uses batch_cancel for efficiency (single API call).
        Returns the number of orders cancelled.
        """
        tag = self._strategy_tag
        # Use WS cache if available, otherwise fall back to REST
        if self._ws_open_orders_at > 0:
            exchange_orders = [
                o for o in self._ws_open_orders
                if o.market == self._config.market
            ]
        else:
            try:
                exchange_orders = await self._connector.get_open_orders(
                    market=self._config.market,
                )
            except Exception as exc:
                logger.warning("[%s:%s] get_open_orders failed: %s", tag, self._prefix, exc)
                return 0

        if not exchange_orders:
            return 0

        order_ids = [o.id for o in exchange_orders]
        try:
            await self._connector.batch_cancel(order_ids)
            logger.warning(
                "[%s:%s] _cancel_own batch OK: %d orders [%s]",
                tag, self._prefix, len(order_ids),
                ", ".join(order_ids),
            )
        except Exception as exc:
            logger.warning(
                "[%s:%s] _cancel_own batch FAILED: %s, falling back to individual",
                tag, self._prefix, exc,
            )
            for o in exchange_orders:
                try:
                    await self._connector.cancel_order(o.id)
                except Exception:
                    pass

        for o in exchange_orders:
            self._tracker.on_cancel(o.id)
        return len(exchange_orders)

    # ------------------------------------------------------------------
    # Batch order placement (single API call for initial grid)
    # ------------------------------------------------------------------

    async def _batch_place_tracked(
        self,
        order_specs: list[tuple[OrderSide, Decimal, Decimal, str]],
        *,
        post_only: bool = True,
    ) -> list[TrackedOrder]:
        """Place multiple orders in a single batch API call.

        Each spec is (side, price, qty, purpose).
        Returns list of successfully tracked orders.
        """
        tag = self._strategy_tag
        if not order_specs:
            return []

        requests: list[OrderRequest] = []
        cids: list[str] = []
        tracked_list: list[TrackedOrder] = []

        for side, price, qty, purpose in order_specs:
            if price <= _ZERO or qty <= _ZERO:
                continue
            price = _round_to_tick(price, self._tick_size)
            qty = _round_down_to_lot(qty, self._lot_size)
            if qty < self._min_order_size:
                continue

            cid = f"{self._prefix}{uuid.uuid4().hex[:10]}"
            tracked = self._tracker.register(cid, side, price, qty, purpose)
            tracked_list.append(tracked)
            cids.append(cid)

            order_type = OrderType.POST_ONLY if post_only else OrderType.LIMIT
            requests.append(OrderRequest(
                market=self._config.market,
                side=side,
                order_type=order_type,
                price=price,
                size=qty,
                client_order_id=cid,
                post_only=post_only,
                time_in_force=TimeInForce.GTC,
            ))

        if not requests:
            return []

        try:
            results = await self._connector.batch_place(requests)
            confirmed = []
            for i, order in enumerate(results):
                tracked = tracked_list[i]
                if not order.id:
                    tracked.status = "unknown"
                    logger.warning("[%s] BATCH_EMPTY_OID: cid=%s", tag, cids[i])
                    continue
                self._tracker.confirm(cids[i], order.id)
                self._session_oids.add(order.id)
                confirmed.append(tracked)

            self._consecutive_errors = 0
            logger.warning(
                "[%s] BATCH_PLACE: %d/%d orders placed in 1 API call",
                tag, len(confirmed), len(requests),
            )
            return confirmed

        except Exception as exc:
            err = str(exc).lower()
            is_rate_limit = (
                "cumulative requests" in err
                or "rate limit" in err
                or "too many requests" in err
            )
            if is_rate_limit:
                for t in tracked_list:
                    t.status = "cancelled"
                self._fatal_error = str(exc)
                logger.error("[%s] RATE_LIMIT_FATAL: %s — stopping bot", tag, exc)
                try:
                    self._sm.transition(BotState.FATAL_ERROR)
                except ValueError:
                    pass
            else:
                self._consecutive_errors += 1
                for t in tracked_list:
                    t.status = "cancelled"
                logger.warning("[%s] BATCH_PLACE failed: %s", tag, exc)
            return []

    # ------------------------------------------------------------------
    # Pending fills replay (FOK race condition handling)
    # ------------------------------------------------------------------

    async def _replay_pending_fills(self) -> None:
        """Try to match buffered fills against tracker.

        Uses swap-and-clear to avoid losing fills: during ``await`` the
        event loop may yield to account_loop which appends new fills.
        We capture the current list first, then merge back unmatched +
        newly arrived fills.

        Fills older than 10s are from a previous session — update PnL
        and discard (they'll never match a tracker entry).
        """
        tag = self._strategy_tag
        if not self._pending_fills:
            return
        to_replay = self._pending_fills
        self._pending_fills = []
        still_pending: list[OrderFill] = []
        now = time.monotonic()
        for pf in to_replay:
            tracked = self._tracker.on_fill(pf.order_id, pf.size)
            if tracked is None:
                age = now - self._pending_fills_start.get(pf.order_id, now)
                if age > 10.0:
                    # Stale fill from previous session — discard without PnL update.
                    # Position was already seeded from exchange in _initialize_market().
                    logger.warning(
                        "[%s] FILL_STALE: %s %s @ %s (order=%s, age=%.1fs) — discarding",
                        tag, pf.side.value, pf.size, pf.price, pf.order_id, age,
                    )
                    self._pending_fills_start.pop(pf.order_id, None)
                    continue
                # First time seeing this fill — record timestamp
                if pf.order_id not in self._pending_fills_start:
                    self._pending_fills_start[pf.order_id] = now
                still_pending.append(pf)
                continue
            self._pending_fills_start.pop(pf.order_id, None)
            fee = pf.fee_paid or _ZERO
            self._pnl.on_fill(pf.side, pf.size, pf.price, fee)
            logger.warning(
                "[%s] FILL (replayed): %s %s @ %s (order=%s, fee=%s, pnl=%s)",
                tag, pf.side.value, pf.size, pf.price,
                pf.order_id, fee, self._pnl.session_pnl,
            )
            await self._signal_queue.put(
                FillSignal(fill=pf, tracked=tracked)
            )
        self._pending_fills = still_pending + self._pending_fills

    # ------------------------------------------------------------------
    # Signal queue helpers
    # ------------------------------------------------------------------

    def _drain_signal_queue(self) -> None:
        """Drain stale signals accumulated during reset/pause, preserving StopSignals."""
        drained = 0
        while not self._signal_queue.empty():
            try:
                sig = self._signal_queue.get_nowait()
                if isinstance(sig, StopSignal):
                    self._signal_queue.put_nowait(sig)
                    break
                drained += 1
            except asyncio.QueueEmpty:
                break
        if drained:
            logger.debug("[%s] Drained %d stale signals after reset", self._strategy_tag, drained)

    # ------------------------------------------------------------------
    # Unwind position
    # ------------------------------------------------------------------

    async def _unwind_position(
        self, position: Decimal, max_retries: int = 3,
    ) -> None:
        """Close open position via market or aggressive limit order."""
        tag = self._strategy_tag

        tracked_pos = position
        try:
            positions = await self._connector.get_positions()
            real_pos = _signed_position(positions, self._config.market)
            if real_pos == _ZERO and tracked_pos != _ZERO:
                logger.warning(
                    "[%s] UNWIND_DRIFT: tracker=%s real=%s — keeping tracker until confirmed",
                    tag, tracked_pos, real_pos,
                )
            else:
                if real_pos != tracked_pos:
                    logger.warning(
                        "[%s] UNWIND_DRIFT: tracker=%s real=%s — using real",
                        tag, tracked_pos, real_pos,
                    )
                position = real_pos
                self._pnl.net_position = real_pos
        except Exception as exc:
            logger.warning("[%s] UNWIND: could not fetch real position: %s — using tracker", tag, exc)

        if abs(position) <= _ZERO:
            return

        close_side = OrderSide.SELL if position > _ZERO else OrderSide.BUY
        close_size = abs(position)
        close_size = _round_down_to_lot(close_size, self._lot_size)

        if close_size < self._min_order_size:
            logger.warning("[%s] Position %s too small to unwind", tag, position)
            return

        for attempt in range(max_retries):
            try:
                unwind_mode = getattr(self._config, "unwind_mode", "MARKET")
                if unwind_mode == "AGGRESSIVE_LIMIT":
                    unwind_offset_bps = getattr(
                        self._config, "unwind_limit_offset_bps", Decimal("50"),
                    )
                    offset = self._mid_price * unwind_offset_bps / _BPS
                    if close_side == OrderSide.SELL:
                        price = _round_to_tick(
                            self._mid_price - offset, self._tick_size,
                        )
                    else:
                        price = _round_to_tick(
                            self._mid_price + offset, self._tick_size,
                        )

                    request = OrderRequest(
                        market=self._config.market,
                        side=close_side,
                        order_type=OrderType.LIMIT,
                        price=price,
                        size=close_size,
                        reduce_only=True,
                        client_order_id=f"{self._prefix}{uuid.uuid4().hex[:10]}",
                    )
                else:
                    # Market order
                    request = OrderRequest(
                        market=self._config.market,
                        side=close_side,
                        order_type=OrderType.MARKET,
                        size=close_size,
                        reduce_only=True,
                        client_order_id=f"{self._prefix}{uuid.uuid4().hex[:10]}",
                    )

                cid = request.client_order_id
                price_est = price if unwind_mode == "AGGRESSIVE_LIMIT" else self._mid_price
                self._tracker.register(cid, close_side, price_est, close_size, purpose="unwind")
                order = await self._connector.place_order(request)
                self._tracker.confirm(cid, order.id)
                logger.warning(
                    "[%s] UNWIND: %s %s @ %s (id=%s, attempt=%d)",
                    tag, close_side.value, close_size,
                    unwind_mode, order.id, attempt + 1,
                )

                # Wait briefly for fill
                await asyncio.sleep(2.0)

                # Verify position closed
                positions = await self._connector.get_positions()
                real_pos = _signed_position(positions, self._config.market)
                self._pnl.net_position = real_pos

                if abs(real_pos) <= self._min_order_size:
                    logger.warning("[%s] Unwind complete: position=%s", tag, real_pos)
                    return

                # Still has position, update for retry
                close_size = _round_down_to_lot(abs(real_pos), self._lot_size)
                close_side = OrderSide.SELL if real_pos > _ZERO else OrderSide.BUY
                logger.warning(
                    "[%s] Unwind partial: remaining=%s, retrying", tag, real_pos,
                )

            except Exception as exc:
                err = str(exc).lower()
                logger.warning("[%s] Unwind attempt %d error: %s", tag, attempt + 1, exc)
                if "increasesposition" in err or "no open position" in err:
                    try:
                        positions = await self._connector.get_positions()
                        real_pos = _signed_position(positions, self._config.market)
                        self._pnl.net_position = real_pos
                        if abs(real_pos) <= self._min_order_size:
                            logger.warning("[%s] Unwind: no real position, done", tag)
                            return
                        close_size = _round_down_to_lot(abs(real_pos), self._lot_size)
                        close_side = OrderSide.SELL if real_pos > _ZERO else OrderSide.BUY
                        logger.warning("[%s] Unwind: re-fetched real_pos=%s, retrying", tag, real_pos)
                    except Exception as pos_exc:
                        logger.warning("[%s] Unwind: could not re-fetch position: %s", tag, pos_exc)
                if attempt < max_retries - 1:
                    await asyncio.sleep(1.0)

        logger.error("[%s] Unwind failed after %d attempts", tag, max_retries)
        try:
            self._sm.transition(BotState.FATAL_ERROR)
        except ValueError:
            pass

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------

    async def _shutdown(self) -> None:
        tag = self._strategy_tag

        if self._sm.is_terminal:
            # Fatal error — still cancel open orders, but skip unwind
            logger.warning("[%s] Fatal shutdown — cancelling orders only", tag)
            try:
                await self._cancel_own_orders()
            except Exception as exc:
                logger.warning("[%s] Cancel on fatal shutdown failed: %s", tag, exc)
            return

        logger.warning("[%s] Shutting down", tag)
        try:
            self._sm.transition(BotState.STOPPING)
        except ValueError:
            pass

        # Cancel our orders
        await self._cancel_own_orders()

        # Give WS fills time to arrive before clearing tracker
        await asyncio.sleep(0.5)
        self._tracker.clear_filled_and_cancelled()

        # Unwind if configured
        close_on_stop = getattr(self._config, "close_on_stop", True)
        if close_on_stop:
            net_pos = self._pnl.net_position
            if abs(net_pos) > _ZERO:
                await self._unwind_position(net_pos)

        # Final stats
        logger.warning(
            "[%s] STOPPED: pnl=%s fees=%s volume=%s fills=%d resets=%d pos=%s",
            tag, self._pnl.session_pnl, self._pnl.total_fees, self._pnl.total_volume,
            self._pnl.num_fills, self._pnl.num_resets, self._pnl.net_position,
        )

        try:
            self._sm.transition(BotState.STOPPED)
        except ValueError:
            pass

    # ------------------------------------------------------------------
    # 5-task WS architecture (run + loops)
    # ------------------------------------------------------------------

    async def run(self) -> None:
        """Main entry point — 5 async tasks driven by WS."""
        tag = self._strategy_tag
        try:
            # Start WS loops first so caches are populated before init
            ob_task = asyncio.create_task(self._orderbook_loop(), name=f"{tag}-orderbook")
            acct_task = asyncio.create_task(self._account_loop(), name=f"{tag}-account")

            # Wait for WS caches (with REST fallback on timeout)
            await self._wait_for_ws_caches(timeout=15.0)
            if self._stop_event.is_set():
                return

            # Strategy-specific init (reads from WS caches, no REST)
            await self._initialize()

            tasks = [
                ob_task,
                acct_task,
                asyncio.create_task(self._strategy_loop(), name=f"{tag}-strategy"),
                asyncio.create_task(self._risk_monitor_loop(), name=f"{tag}-risk"),
                asyncio.create_task(self._state_reporter_loop(), name=f"{tag}-reporter"),
            ]

            stop_task = asyncio.create_task(self._stop_event.wait(), name=f"{tag}-stop-wait")
            done, pending = await asyncio.wait(
                [*tasks, stop_task], return_when=asyncio.FIRST_COMPLETED,
            )

            if stop_task in done or self._stop_event.is_set():
                await self._signal_queue.put(StopSignal())

            for t in pending:
                t.cancel()
            for t in pending:
                try:
                    await t
                except (asyncio.CancelledError, Exception):
                    pass

        except asyncio.CancelledError:
            logger.warning("[%s] Cancelled", tag)
        except Exception as exc:
            logger.error("[%s] Fatal: %s", tag, exc, exc_info=True)
            if not self._sm.is_terminal:
                try:
                    self._sm.transition(BotState.FATAL_ERROR)
                except ValueError:
                    pass
        finally:
            await self._shutdown()
            self._report_state()
            if self._fatal_error:
                raise RuntimeError(self._fatal_error)

    async def _initialize(self) -> None:
        """Override in subclass for strategy-specific init.
        Must call ``await self._initialize_market()`` first.
        """
        await self._initialize_market()

    async def _wait_for_event_or_stop(
        self, event: asyncio.Event, timeout: float,
    ) -> bool:
        event_task = asyncio.create_task(event.wait())
        stop_task = asyncio.create_task(self._stop_event.wait())
        try:
            done, pending = await asyncio.wait(
                {event_task, stop_task},
                timeout=timeout,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if event_task in done and event.is_set():
                return True
            for task in pending:
                task.cancel()
            for task in pending:
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
            return False
        finally:
            for task in (event_task, stop_task):
                if not task.done():
                    task.cancel()

    async def _seed_orderbook_from_rest(self) -> None:
        ticker = await self._connector.get_ticker(self._config.market)
        bid = ticker.bid or ticker.last_price
        ask = ticker.ask or ticker.last_price
        self._best_bid = bid
        self._best_ask = ask
        self._mid_price = (bid + ask) / _TWO
        self._ws_book_ready.set()

    async def _seed_account_caches_from_rest(
        self, *, load_positions: bool = True, load_orders: bool = True,
    ) -> None:
        tag = self._strategy_tag
        requests: list[tuple[str, Any]] = []
        if load_positions:
            requests.append(("positions", self._connector.get_positions()))
        if load_orders:
            requests.append(("orders", self._connector.get_open_orders()))
        if not requests:
            return

        results = await asyncio.gather(
            *(request for _, request in requests),
            return_exceptions=True,
        )
        for (kind, _), result in zip(requests, results):
            if isinstance(result, Exception):
                logger.warning("[%s] REST %s seed failed: %s", tag, kind, result)
                continue
            if kind == "positions":
                self._ws_positions_by_scope[""] = result
                self._ws_positions_at = time.monotonic()
                self._ws_positions_ready.set()
            else:
                self._ws_open_orders_by_scope[""] = result
                self._ws_open_orders_at = time.monotonic()
                self._ws_orders_ready.set()

    async def _wait_for_ws_caches(self, timeout: float = 15.0) -> None:
        """Wait for initial book state and seed account caches if WS is quiet."""
        tag = self._strategy_tag

        book_ready = await self._wait_for_event_or_stop(
            self._ws_book_ready,
            timeout,
        )
        if self._stop_event.is_set():
            return
        if not book_ready:
            logger.warning("[%s] WS orderbook timeout (%.0fs), falling back to REST", tag, timeout)
            await self._seed_orderbook_from_rest()

        await self._seed_account_caches_from_rest(
            load_positions=self._ws_positions_at <= 0.0,
            load_orders=self._ws_open_orders_at <= 0.0,
        )

        logger.warning(
            "[%s] WS caches ready: mid=%s positions=%d orders=%d",
            tag, self._mid_price, len(self._ws_positions), len(self._ws_open_orders),
        )

    # ------------------------------------------------------------------
    # Orderbook loop — WS best bid/ask
    # ------------------------------------------------------------------

    async def _orderbook_loop(self) -> None:
        tag = self._strategy_tag
        backoff = 1.0
        ws_retries = 0
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            try:
                async for book in self._connector.subscribe_orderbook(
                    self._config.market
                ):
                    if self._stop_event.is_set() or self._sm.is_terminal:
                        return

                    if book.bids:
                        self._best_bid = book.bids[0].price
                    if book.asks:
                        self._best_ask = book.asks[0].price

                    if self._best_bid > _ZERO and self._best_ask > _ZERO:
                        self._mid_price = (self._best_bid + self._best_ask) / _TWO

                    self._last_book_at = time.monotonic()

                    if not self._ws_book_ready.is_set():
                        self._ws_book_ready.set()

                    # Resume if paused by stale guard
                    if self._sm.state == BotState.PAUSED:
                        logger.warning("[%s] Orderbook recovered, resuming", tag)
                        try:
                            self._sm.transition(BotState.RUNNING)
                        except ValueError:
                            pass

                    # Strategy-specific per-tick logic (drift, requote, etc.)
                    await self._on_orderbook_tick()

                    backoff = 1.0
                    ws_retries = 0

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[%s] orderbook_loop error: %s", tag, exc)
                if not self._sm.is_terminal:
                    if self._sm.can_trade:
                        await self._cancel_own_orders()
                        try:
                            self._sm.transition(BotState.PAUSED)
                        except ValueError:
                            pass

                    ws_retries += 1
                    if ws_retries > 5:
                        logger.error("[%s] OB WS failed %d times, stopping", tag, ws_retries)
                        await self._signal_queue.put(StopSignal())
                        return

                    await asyncio.sleep(min(backoff, 30.0))
                    backoff = min(backoff * 2, 30.0)
                    if self._sm.state == BotState.PAUSED:
                        try:
                            self._sm.transition(BotState.RUNNING)
                        except ValueError:
                            pass

    async def _on_orderbook_tick(self) -> None:
        """Override in subclass for per-tick logic (drift detection, requote)."""
        pass

    # ------------------------------------------------------------------
    # Account loop — WS fills and order updates
    # ------------------------------------------------------------------

    async def _account_loop(self) -> None:
        tag = self._strategy_tag
        if not self._connector.get_capabilities().supports_ws_account:
            logger.warning("[%s] No WS account support, account_loop inactive", tag)
            return

        backoff = 1.0
        ws_retries = 0
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            try:
                async for update in self._connector.subscribe_account(
                    self._config.market
                ):
                    if self._stop_event.is_set() or self._sm.is_terminal:
                        return

                    await self._replay_pending_fills()

                    for fill in update.fills:
                        if fill.id in self._seen_fill_ids:
                            continue
                        self._seen_fill_ids.add(fill.id)
                        if len(self._seen_fill_ids) > _MAX_SEEN_FILLS:
                            self._seen_fill_ids.clear()

                        tracked = self._tracker.on_fill(fill.order_id, fill.size)
                        if tracked is None:
                            self._pending_fills.append(fill)
                            logger.warning(
                                "[%s] FILL_PENDING: order=%s not in tracker yet, buffering",
                                tag, fill.order_id,
                            )
                            continue

                        fee = fill.fee_paid or _ZERO
                        self._pnl.on_fill(fill.side, fill.size, fill.price, fee)

                        logger.warning(
                            "[%s] FILL: %s %s @ %s (order=%s, fee=%s, pnl=%s)",
                            tag, fill.side.value, fill.size, fill.price,
                            fill.order_id, fee, self._pnl.session_pnl,
                        )

                        await self._signal_queue.put(
                            FillSignal(fill=fill, tracked=tracked)
                        )

                    # Process order cancellations
                    await self._on_account_orders(update)

                    # --- Update WS caches ---

                    # openOrders snapshot (per-DEX full replacement)
                    if update.is_snapshot and update.snapshot_kind == "orders":
                        scope = update.snapshot_scope or ""
                        self._ws_open_orders_by_scope[scope] = list(update.orders)
                        self._ws_open_orders_at = time.monotonic()
                        if not self._ws_orders_ready.is_set():
                            self._ws_orders_ready.set()

                    # clearinghouseState snapshot (per-DEX full replacement)
                    if update.is_snapshot and update.snapshot_kind == "positions":
                        scope = update.snapshot_scope or ""
                        self._ws_positions_by_scope[scope] = list(update.positions)
                        self._ws_positions_at = time.monotonic()
                        if not self._ws_positions_ready.is_set():
                            self._ws_positions_ready.set()

                    # Non-snapshot position updates (Extended/x10 connector)
                    if not update.is_snapshot and update.positions:
                        for pos in update.positions:
                            scope_list = self._ws_positions_by_scope.setdefault("", [])
                            replaced = False
                            for i, existing in enumerate(scope_list):
                                if existing.market == pos.market:
                                    scope_list[i] = pos
                                    replaced = True
                                    break
                            if not replaced:
                                scope_list.append(pos)
                        self._ws_positions_at = time.monotonic()
                        if not self._ws_positions_ready.is_set():
                            self._ws_positions_ready.set()

                    # Incremental orderUpdates: sync open orders cache
                    if not update.is_snapshot and update.orders:
                        for order in update.orders:
                            if order.status in (
                                OrderStatus.CANCELED,
                                OrderStatus.REJECTED,
                                OrderStatus.FILLED,
                            ):
                                for scope in self._ws_open_orders_by_scope:
                                    self._ws_open_orders_by_scope[scope] = [
                                        o for o in self._ws_open_orders_by_scope[scope]
                                        if o.id != order.id
                                    ]
                            elif order.status in (OrderStatus.OPEN, OrderStatus.PARTIAL):
                                found = False
                                for scope, ol in self._ws_open_orders_by_scope.items():
                                    for i, existing in enumerate(ol):
                                        if existing.id == order.id:
                                            ol[i] = order
                                            found = True
                                            break
                                    if found:
                                        break
                                if not found:
                                    self._ws_open_orders_by_scope.setdefault("", []).append(order)

                    backoff = 1.0
                    ws_retries = 0

                logger.warning("[%s] account WS disconnected", tag)

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[%s] account_loop error: %s", tag, exc)

            if self._sm.is_terminal:
                return
            if self._sm.can_trade:
                await self._cancel_own_orders()

            ws_retries += 1
            if ws_retries > 5:
                logger.error("[%s] Account WS failed %d times, stopping", tag, ws_retries)
                await self._signal_queue.put(StopSignal())
                return

            await asyncio.sleep(min(backoff, 30.0))
            backoff = min(backoff * 2, 30.0)

    async def _on_account_orders(self, update: Any) -> None:
        """Override in subclass to process WS order updates (cancels, rejections)."""
        pass

    # ------------------------------------------------------------------
    # Strategy loop — signal queue consumer
    # ------------------------------------------------------------------

    async def _strategy_loop(self) -> None:
        tag = self._strategy_tag
        while not self._sm.is_terminal:
            try:
                signal = await asyncio.wait_for(
                    self._signal_queue.get(), timeout=5.0,
                )
            except asyncio.TimeoutError:
                if self._stop_event.is_set():
                    await self._shutdown()
                    return
                continue
            except asyncio.CancelledError:
                return

            try:
                if isinstance(signal, StopSignal):
                    await self._shutdown()
                    return

                if isinstance(signal, FillSignal):
                    if self._sm.can_trade:
                        await self._on_fill(signal.fill, signal.tracked)
                    continue

                # Strategy-specific signals (ResetSignal, RequoteSignal, etc.)
                await self._on_signal(signal)

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.error("[%s] strategy_loop error: %s", tag, exc, exc_info=True)
                self._consecutive_errors += 1
                max_errors = getattr(self._config, "max_consecutive_errors", 10)
                if self._consecutive_errors >= max_errors:
                    logger.error("[%s] Too many consecutive errors, fatal", tag)
                    try:
                        self._sm.transition(BotState.FATAL_ERROR)
                    except ValueError:
                        pass
                    return

    async def _on_fill(self, fill: OrderFill, tracked: TrackedOrder) -> None:
        """Override in subclass — handle a confirmed fill (ping-pong logic)."""
        pass

    async def _on_signal(self, signal: Any) -> None:
        """Override in subclass — handle strategy-specific signals."""
        pass

    # ------------------------------------------------------------------
    # Risk monitor — periodic reconciliation
    # ------------------------------------------------------------------

    async def _risk_monitor_loop(self) -> None:
        tag = self._strategy_tag
        reconcile_s = getattr(self._config, "reconcile_interval_s", 60)
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            await asyncio.sleep(reconcile_s)

            if self._sm.is_terminal or self._stop_event.is_set():
                return

            try:
                # Reconcile position (from WS cache)
                real_pos = _signed_position(self._ws_positions, self._config.market)
                tracked_pos = self._pnl.net_position

                if real_pos != tracked_pos:
                    logger.warning("[%s] DRIFT: tracked=%s real=%s", tag, tracked_pos, real_pos)
                    if self._mid_price > _ZERO:
                        if tracked_pos == _ZERO and real_pos != _ZERO:
                            self._pnl.avg_entry_price = self._mid_price
                        elif real_pos == _ZERO:
                            self._pnl.avg_entry_price = _ZERO
                        elif (tracked_pos > _ZERO) != (real_pos > _ZERO):
                            self._pnl.avg_entry_price = self._mid_price
                        elif abs(real_pos) > abs(tracked_pos):
                            old_cost = self._pnl.avg_entry_price * abs(tracked_pos)
                            delta_cost = self._mid_price * (abs(real_pos) - abs(tracked_pos))
                            self._pnl.avg_entry_price = (old_cost + delta_cost) / abs(real_pos)
                    self._pnl.net_position = real_pos

                # Strategy-specific risk checks
                await self._on_risk_check()

                self._tracker.clear_filled_and_cancelled()

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[%s] risk_monitor error: %s", tag, exc)

    async def _on_risk_check(self) -> None:
        """Override in subclass for additional risk checks (stop loss, order reconciliation)."""
        pass

    # ------------------------------------------------------------------
    # State reporter — periodic state emission
    # ------------------------------------------------------------------

    async def _state_reporter_loop(self) -> None:
        tag = self._strategy_tag
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            self._report_state()
            await self._on_state_report()
            await asyncio.sleep(5.0)

    async def _on_state_report(self) -> None:
        """Override in subclass for periodic checks (stale price guard)."""
        pass

    # ------------------------------------------------------------------
    # State reporter helper
    # ------------------------------------------------------------------

    def _report_state(self) -> None:
        if self._on_state:
            self._on_state(self._build_runtime_state())

    def _build_runtime_state(self) -> dict[str, Any]:
        """Override in subclass to provide strategy-specific runtime state."""
        state_val = self._sm.state.value
        result: dict[str, Any] = {
            "strategy_type": self._strategy_tag,
            "state": state_val,
            "status": state_val,  # frontend reads "status"
            "mid_price": str(self._mid_price),
            "net_position": str(self._pnl.net_position),
            "avg_entry_price": str(self._pnl.avg_entry_price),
            "realized_pnl": str(self._pnl.realized_pnl),
            "session_pnl": str(self._pnl.session_pnl),
            "total_fees": str(self._pnl.total_fees),
            "total_volume": str(self._pnl.total_volume),
            "num_fills": str(self._pnl.num_fills),
        }
        if self._fatal_error:
            result["error"] = self._fatal_error
        return result
