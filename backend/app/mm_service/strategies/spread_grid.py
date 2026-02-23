"""Spread Grid — BPS-based market-making bot.

Maintains buy/sell orders around a moving reference price (grid center).
Resets when price drifts beyond a threshold and uses ping-pong fill logic
(fill buy → place sell at fill_price + tick, and vice versa).

Phase 1: Core logic — state machine, order tracking, ping-pong, reset,
unwind, PnL tracking.

Phase 2: Join BBA mode, chase_on_fill, whipsaw protection, funding dodge,
latency monitor, WS disconnect hardening, STP conflict resolution.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from enum import Enum
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    AccountStreamUpdate,
    OrderAmend,
    OrderBook,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
    TimeInForce,
)

logger = logging.getLogger(__name__)

_ZERO = Decimal("0")
_ONE = Decimal("1")
_TWO = Decimal("2")
_BPS = Decimal("10000")
_MAX_SEEN_FILLS = 10_000


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class SpreadGridConfig:
    market: str
    order_size: Decimal
    spacing_bps: Decimal = Decimal("-1")            # -1 = Join BBA, >0 = fixed offset
    reset_threshold_bps: Decimal = Decimal("20")
    min_spread_ticks: int = 2
    chase_on_fill: bool = True
    max_inventory: Decimal = Decimal("50")           # legacy backstop (qty)
    margin_budget: Decimal = Decimal("50")             # $ allocated for this bot
    leverage: Decimal = Decimal("20")                  # x leverage
    session_stop_loss_usd: Decimal = Decimal("50")
    max_resets_per_minute: int = 5
    close_on_stop: bool = True
    unwind_mode: str = "MARKET"  # MARKET | AGGRESSIVE_LIMIT
    unwind_limit_offset_bps: Decimal = Decimal("50")
    requote_interval_ms: int = 200
    cooldown_after_reset_ms: int = 1000
    reconcile_interval_s: int = 60
    max_consecutive_errors: int = 10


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
        logger.warning("[sg] state: %s -> %s", self._state.value, new_state.value)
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
    status: str = "pending"  # pending | open | partial | filled | cancelled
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

    def get_active_by_side(self, side: OrderSide) -> list[TrackedOrder]:
        return [
            t for t in self._orders.values()
            if t.side == side and t.status in ("pending", "open", "partial")
        ]

    def get_active_exits(self) -> list[TrackedOrder]:
        return [
            t for t in self._orders.values()
            if t.purpose == "exit" and t.status in ("pending", "open", "partial")
        ]

    def get_all_active(self) -> list[TrackedOrder]:
        return [
            t for t in self._orders.values()
            if t.status in ("pending", "open", "partial")
        ]

    def get_all_active_ids(self) -> set[str]:
        return {
            t.exchange_order_id
            for t in self._orders.values()
            if t.exchange_order_id and t.status in ("pending", "open", "partial")
        }

    def pending_exposure(self, side: OrderSide) -> Decimal:
        """Total unfilled qty of active orders on a given side."""
        total = _ZERO
        for t in self._orders.values():
            if t.side == side and t.status in ("pending", "open", "partial"):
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
# SpreadGridStrategy
# ---------------------------------------------------------------------------


class SpreadGridStrategy:

    def __init__(
        self,
        connector: ExchangeConnector,
        config: SpreadGridConfig,
        stop_event: asyncio.Event,
        on_state: Callable[[dict[str, Any]], None] | None,
    ) -> None:
        self._connector = connector
        self._config = config
        self._stop_event = stop_event
        self._on_state = on_state

        self._sm = StateMachine()
        self._tracker = OrderTracker()
        self._pnl = PnLTracker()

        # Instance prefix for client_order_ids — lets multiple instances
        # coexist on the same account without cancel wars.
        self._prefix = f"sg{uuid.uuid4().hex[:6]}"

        self._signal_queue: asyncio.Queue[
            FillSignal | ResetSignal | StopSignal | RequoteSignal
        ] = asyncio.Queue()

        # Market info (populated during init)
        self._tick_size: Decimal = Decimal("0.1")
        self._lot_size: Decimal = Decimal("0.001")
        self._min_order_size: Decimal = _ZERO
        self._maker_fee_bps: Decimal = _ZERO

        # Prices
        self._best_bid: Decimal = _ZERO
        self._best_ask: Decimal = _ZERO
        self._mid_price: Decimal = _ZERO
        self._grid_center: Decimal = _ZERO

        # Error tracking
        self._consecutive_errors: int = 0

        # Seen fill IDs to deduplicate
        self._seen_fill_ids: set[str] = set()

        # Requote throttle
        self._last_requote_at: float = 0.0

        # Rejection memory — skip placing at a price that was just rejected
        # until the calculated price changes (market moved).
        self._rejected_buy_price: Decimal | None = None
        self._rejected_sell_price: Decimal | None = None

        # Orderbook freshness — detect stale prices from WS hiccups
        self._last_book_at: float = 0.0

        # Whipsaw protection
        self._reset_timestamps: list[float] = []

        # WS disconnect retry counters
        self._ws_ob_retries: int = 0
        self._ws_account_retries: int = 0

    @property
    def _is_taker(self) -> bool:
        return self._config.spacing_bps == Decimal("-2")

    # ------------------------------------------------------------------
    # Margin-based inventory gating
    # ------------------------------------------------------------------

    def _margin_used(self) -> Decimal:
        """Total margin frozen by active orders + open position."""
        total = _ZERO
        for t in self._tracker.get_all_active():
            remaining = t.qty - t.filled_qty
            if remaining > _ZERO:
                total += t.price * remaining / self._config.leverage
        # Position margin
        pos = abs(self._pnl.net_position)
        if pos > _ZERO:
            price = (
                self._pnl.avg_entry_price
                if self._pnl.avg_entry_price > _ZERO
                else self._mid_price
            )
            total += price * pos / self._config.leverage
        return total

    def _can_afford_order(self, price: Decimal, qty: Decimal) -> bool:
        """Check if a new order fits within margin budget."""
        if price <= _ZERO or qty <= _ZERO:
            return False
        used = self._margin_used()
        cost = price * qty / self._config.leverage
        ok = used + cost <= self._config.margin_budget
        if not ok:
            logger.warning(
                "[sg] MARGIN_BLOCK: used=$%s + new=$%s > budget=$%s",
                used.quantize(Decimal("0.01")),
                cost.quantize(Decimal("0.01")),
                self._config.margin_budget,
            )
        return ok

    # ------------------------------------------------------------------
    # Main entry
    # ------------------------------------------------------------------

    async def run(self) -> None:
        try:
            await self._initialize()

            tasks = [
                asyncio.create_task(self._orderbook_loop(), name="sg-orderbook"),
                asyncio.create_task(self._account_loop(), name="sg-account"),
                asyncio.create_task(self._strategy_loop(), name="sg-strategy"),
                asyncio.create_task(self._risk_monitor_loop(), name="sg-risk"),
                asyncio.create_task(self._state_reporter_loop(), name="sg-reporter"),
            ]

            # Wait for stop_event or any task to finish
            stop_task = asyncio.create_task(self._stop_event.wait(), name="sg-stop-wait")
            done, pending = await asyncio.wait(
                [*tasks, stop_task], return_when=asyncio.FIRST_COMPLETED,
            )

            # If stop was requested, signal strategy loop
            if stop_task in done or self._stop_event.is_set():
                await self._signal_queue.put(StopSignal())

            # Cancel remaining
            for t in pending:
                t.cancel()
            for t in pending:
                try:
                    await t
                except (asyncio.CancelledError, Exception):
                    pass

        except asyncio.CancelledError:
            logger.warning("[sg] Cancelled")
        except Exception as exc:
            logger.error("[sg] Fatal: %s", exc, exc_info=True)
            if not self._sm.is_terminal:
                try:
                    self._sm.transition(BotState.FATAL_ERROR)
                except ValueError:
                    pass
        finally:
            # Ensure clean shutdown
            if not self._sm.is_terminal:
                await self._shutdown()
            self._report_state()

    # ------------------------------------------------------------------
    # Initialization
    # ------------------------------------------------------------------

    async def _initialize(self) -> None:
        logger.warning("[sg:%s] Initializing: market=%s", self._prefix, self._config.market)

        # Fetch market info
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

        # Fetch fee schedule
        try:
            fees = await self._connector.get_fees(self._config.market)
            self._maker_fee_bps = fees.maker_fee_bps
        except Exception as exc:
            logger.warning("[sg] Could not fetch fees: %s", exc)

        # Cancel stale orders from a previous run of this instance
        # (won't touch orders from other instances on the same market)
        n = await self._cancel_own_orders()
        if n:
            logger.warning("[sg:%s] Cancelled %d stale orders", self._prefix, n)

        # Load existing position
        try:
            positions = await self._connector.get_positions()
            net_pos = _signed_position(positions, self._config.market)
            if net_pos != _ZERO:
                # Use ticker to estimate avg entry (best effort)
                ticker = await self._connector.get_ticker(self._config.market)
                est_price = ticker.last_price
                self._pnl.set_initial_position(net_pos, est_price)
                logger.warning("[sg] Initial position: %s @ ~%s", net_pos, est_price)
        except Exception as exc:
            logger.warning("[sg] Could not load position: %s", exc)

        # Get initial mid price
        ticker = await self._connector.get_ticker(self._config.market)
        bid = ticker.bid or ticker.last_price
        ask = ticker.ask or ticker.last_price
        self._best_bid = bid
        self._best_ask = ask
        self._mid_price = (bid + ask) / _TWO
        self._grid_center = self._mid_price

        # Validate config
        if self._config.order_size < self._min_order_size:
            raise RuntimeError(
                f"order_size {self._config.order_size} < min_order_size {self._min_order_size}"
            )
        if (
            self._config.spacing_bps > _ZERO
            and self._config.spacing_bps >= self._config.reset_threshold_bps
        ):
            raise RuntimeError(
                f"spacing_bps ({self._config.spacing_bps}) >= reset_threshold_bps "
                f"({self._config.reset_threshold_bps}) — grid would reset immediately"
            )
        if self._config.max_inventory <= self._config.order_size:
            logger.warning(
                "[sg] max_inventory (%s) <= order_size (%s) — only one order per side possible",
                self._config.max_inventory, self._config.order_size,
            )

        if self._mid_price > _ZERO and self._config.max_inventory > _ZERO:
            max_loss_per_reset = (
                self._config.max_inventory * self._mid_price
                * self._config.reset_threshold_bps / _BPS
            )
            if max_loss_per_reset > _ZERO:
                resets_to_stop = self._config.session_stop_loss_usd / max_loss_per_reset
                if resets_to_stop < 5:
                    logger.warning(
                        "[sg] HIGH RISK: stop loss may trigger after ~%.0f resets "
                        "(max_loss_per_reset=%.2f, stop_loss=%.2f)",
                        resets_to_stop, max_loss_per_reset,
                        self._config.session_stop_loss_usd,
                    )

        spacing = self._config.spacing_bps
        mode = "taker" if spacing == Decimal("-2") else "BBA" if spacing == Decimal("-1") else f"fixed {spacing}bps"
        logger.warning(
            "[sg:%s] INIT: market=%s mid=%s tick=%s lot=%s mode=%s "
            "reset=%sbps margin=$%s x%s sl=$%s",
            self._prefix, self._config.market, self._mid_price,
            self._tick_size, self._lot_size, mode,
            self._config.reset_threshold_bps, self._config.margin_budget,
            self._config.leverage, self._config.session_stop_loss_usd,
        )

        self._sm.transition(BotState.RUNNING)

        # Place initial grid
        await self._place_initial_grid()

    # ------------------------------------------------------------------
    # Orderbook loop — stream best bid/ask, detect drift
    # ------------------------------------------------------------------

    async def _orderbook_loop(self) -> None:
        backoff = 1.0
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

                    # Resume if paused by stale guard
                    if self._sm.state == BotState.PAUSED:
                        logger.warning("[sg] Orderbook recovered, resuming")
                        try:
                            self._sm.transition(BotState.RUNNING)
                        except ValueError:
                            pass

                    # Check for drift
                    if (
                        self._sm.can_trade
                        and self._grid_center > _ZERO
                    ):
                        drift_bps = (
                            abs(self._mid_price - self._grid_center)
                            / self._grid_center
                            * _BPS
                        )
                        if drift_bps >= self._config.reset_threshold_bps:
                            await self._signal_queue.put(
                                ResetSignal(
                                    reason=f"drift {drift_bps:.1f}bps >= {self._config.reset_threshold_bps}bps"
                                )
                            )

                    # Requote: re-place missing/stale entry orders.
                    # BBA mode: chases BBO on every tick.
                    # Fixed offset: detects missing entries after round-trip.
                    if self._sm.can_trade:
                        now = time.monotonic()
                        elapsed_ms = (now - self._last_requote_at) * 1000
                        if elapsed_ms >= self._config.requote_interval_ms:
                            self._last_requote_at = now
                            await self._signal_queue.put(RequoteSignal())

                    backoff = 1.0  # reset on successful message
                    self._ws_ob_retries = 0  # reset on successful message

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[sg] orderbook_loop error: %s", exc)
                if not self._sm.is_terminal:
                    # Cancel all orders on disconnect (spec §9.4)
                    if self._sm.can_trade:
                        await self._cancel_own_orders()
                        try:
                            self._sm.transition(BotState.PAUSED)
                        except ValueError:
                            pass

                    self._ws_ob_retries += 1
                    if self._ws_ob_retries > 5:
                        logger.error(
                            "[sg] OB WS failed %d times, stopping",
                            self._ws_ob_retries,
                        )
                        await self._signal_queue.put(StopSignal())
                        return

                    await asyncio.sleep(min(backoff, 30.0))
                    backoff = min(backoff * 2, 30.0)
                    if self._sm.state == BotState.PAUSED:
                        try:
                            self._sm.transition(BotState.RUNNING)
                        except ValueError:
                            pass

    # ------------------------------------------------------------------
    # Account loop — stream fills and order updates
    # ------------------------------------------------------------------

    async def _account_loop(self) -> None:
        if not self._connector.get_capabilities().supports_ws_account:
            logger.warning("[sg] No WS account support, account_loop inactive")
            return

        backoff = 1.0
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            try:
                async for update in self._connector.subscribe_account(
                    self._config.market
                ):
                    if self._stop_event.is_set() or self._sm.is_terminal:
                        return

                    # Process fills
                    for fill in update.fills:
                        if fill.id in self._seen_fill_ids:
                            continue
                        self._seen_fill_ids.add(fill.id)
                        if len(self._seen_fill_ids) > _MAX_SEEN_FILLS:
                            self._seen_fill_ids.clear()

                        tracked = self._tracker.on_fill(
                            fill.order_id, fill.size,
                        )
                        if tracked is None:
                            continue

                        # Update PnL
                        fee = fill.fee_paid or _ZERO
                        self._pnl.on_fill(fill.side, fill.size, fill.price, fee)

                        logger.warning(
                            "[sg] FILL: %s %s @ %s (order=%s, fee=%s, pnl=%s)",
                            fill.side.value, fill.size, fill.price,
                            fill.order_id, fee, self._pnl.session_pnl,
                        )

                        # Signal strategy loop
                        await self._signal_queue.put(
                            FillSignal(fill=fill, tracked=tracked)
                        )

                    # Process order cancellations
                    for order in update.orders:
                        if order.status in (
                            OrderStatus.CANCELED,
                            OrderStatus.REJECTED,
                        ):
                            tracked = self._tracker.on_cancel(order.id)
                            if tracked:
                                logger.warning(
                                    "[sg] CANCEL via WS: %s %s @ %s (id=%s, cid=%s, purpose=%s, reason=%s)",
                                    tracked.side.value, tracked.qty, tracked.price,
                                    order.id, order.client_order_id, tracked.purpose,
                                    order.status.value,
                                )
                                # Remember rejected price so requote skips it
                                if (
                                    order.status == OrderStatus.REJECTED
                                    and tracked.purpose == "entry"
                                ):
                                    if tracked.side == OrderSide.BUY:
                                        self._rejected_buy_price = tracked.price
                                    else:
                                        self._rejected_sell_price = tracked.price

                    backoff = 1.0
                    self._ws_account_retries = 0

                # async for ended normally → WS dropped silently
                logger.warning("[sg] account WS disconnected")

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[sg] account_loop error: %s", exc)

            # Shared reconnection logic (silent drop + exception)
            if self._sm.is_terminal:
                return
            if self._sm.can_trade:
                await self._cancel_own_orders()

            self._ws_account_retries += 1
            if self._ws_account_retries > 5:
                logger.error(
                    "[sg] Account WS failed %d times, stopping",
                    self._ws_account_retries,
                )
                await self._signal_queue.put(StopSignal())
                return

            await asyncio.sleep(min(backoff, 30.0))
            backoff = min(backoff * 2, 30.0)

    # ------------------------------------------------------------------
    # Strategy loop — sole task that places/cancels orders
    # ------------------------------------------------------------------

    async def _strategy_loop(self) -> None:
        while not self._sm.is_terminal:
            try:
                signal = await asyncio.wait_for(
                    self._signal_queue.get(), timeout=5.0,
                )
            except asyncio.TimeoutError:
                # No signal — check if we need to do anything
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

                if isinstance(signal, ResetSignal):
                    if self._sm.can_trade or self._sm.state == BotState.PAUSED:
                        await self._execute_reset(signal.reason)
                    continue

                if isinstance(signal, FillSignal):
                    if self._sm.can_trade:
                        await self._handle_fill(signal.fill, signal.tracked)
                    continue

                if isinstance(signal, RequoteSignal):
                    if self._sm.can_trade:
                        await self._handle_requote()
                    continue

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.error("[sg] strategy_loop error: %s", exc, exc_info=True)
                self._consecutive_errors += 1
                if self._consecutive_errors >= self._config.max_consecutive_errors:
                    logger.error("[sg] Too many consecutive errors, fatal")
                    try:
                        self._sm.transition(BotState.FATAL_ERROR)
                    except ValueError:
                        pass
                    return

    # ------------------------------------------------------------------
    # Risk monitor — periodic reconciliation
    # ------------------------------------------------------------------

    async def _risk_monitor_loop(self) -> None:
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            await asyncio.sleep(self._config.reconcile_interval_s)

            if self._sm.is_terminal or self._stop_event.is_set():
                return

            try:
                # Reconcile position
                positions = await self._connector.get_positions()
                real_pos = _signed_position(positions, self._config.market)
                tracked_pos = self._pnl.net_position

                if real_pos != tracked_pos:
                    logger.warning(
                        "[sg] DRIFT: tracked=%s real=%s", tracked_pos, real_pos,
                    )
                    # Adjust avg_entry_price to prevent phantom PnL from drift
                    if self._mid_price > _ZERO:
                        if tracked_pos == _ZERO and real_pos != _ZERO:
                            # Position appeared from nothing — assume entered at mid
                            self._pnl.avg_entry_price = self._mid_price
                        elif real_pos == _ZERO:
                            self._pnl.avg_entry_price = _ZERO
                        elif (tracked_pos > _ZERO) != (real_pos > _ZERO):
                            # Sign flipped — use mid price for new direction
                            self._pnl.avg_entry_price = self._mid_price
                        elif abs(real_pos) > abs(tracked_pos):
                            # Position grew — blend avg entry with mid price
                            old_cost = self._pnl.avg_entry_price * abs(tracked_pos)
                            delta_cost = self._mid_price * (abs(real_pos) - abs(tracked_pos))
                            self._pnl.avg_entry_price = (old_cost + delta_cost) / abs(real_pos)
                        # If position shrank: avg_entry stays (partial close)
                    self._pnl.net_position = real_pos

                # Reconcile open orders
                exchange_orders = await self._connector.get_open_orders(
                    market=self._config.market
                )
                exchange_ids = {o.id for o in exchange_orders}
                tracked_ids = self._tracker.get_all_active_ids()

                # Cancel orphan orders that belong to THIS instance (by prefix)
                for o in exchange_orders:
                    if o.id in tracked_ids:
                        continue
                    is_ours = o.client_order_id and o.client_order_id.startswith(self._prefix)
                    if is_ours:
                        logger.warning("[sg:%s] Orphan order %s, cancelling", self._prefix, o.id)
                        try:
                            await self._connector.cancel_order(o.id)
                        except Exception:
                            pass

                # Mark tracker orders as cancelled if missing from exchange
                # Grace period: skip recently placed orders (HL REST may lag)
                now = time.monotonic()
                for tracked in self._tracker.get_all_active():
                    if (
                        tracked.exchange_order_id
                        and tracked.exchange_order_id not in exchange_ids
                    ):
                        age = now - tracked.created_at
                        if age < 5.0:
                            logger.warning(
                                "[sg] RECONCILE_SKIP: id=%s age=%.1fs (too fresh)",
                                tracked.exchange_order_id, age,
                            )
                            continue
                        logger.warning(
                            "[sg] RECONCILE_GHOST: id=%s side=%s price=%s age=%.1fs (not on exchange)",
                            tracked.exchange_order_id, tracked.side.value,
                            tracked.price, age,
                        )
                        self._tracker.on_cancel(tracked.exchange_order_id)

                before = len(self._tracker._orders)
                self._tracker.clear_filled_and_cancelled()
                after = len(self._tracker._orders)
                if before != after:
                    logger.warning("[sg] RECONCILE_CLEAR: removed %d from tracker (%d -> %d)", before - after, before, after)

                # Check session stop loss
                if self._pnl.session_pnl < -self._config.session_stop_loss_usd:
                    logger.warning(
                        "[sg] Session stop loss hit: pnl=%s limit=-%s",
                        self._pnl.session_pnl, self._config.session_stop_loss_usd,
                    )
                    await self._signal_queue.put(StopSignal())
                    return

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[sg] risk_monitor error: %s", exc)

    # ------------------------------------------------------------------
    # State reporter — periodic state emission
    # ------------------------------------------------------------------

    async def _state_reporter_loop(self) -> None:
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            self._report_state()

            # Stale price guard: if no orderbook update for >10s, pause + cancel
            if self._last_book_at > 0 and self._sm.can_trade:
                stale_s = time.monotonic() - self._last_book_at
                if stale_s > 10.0:
                    logger.warning(
                        "[sg] Orderbook stale for %.1fs, pausing and cancelling orders",
                        stale_s,
                    )
                    await self._cancel_own_orders()
                    try:
                        self._sm.transition(BotState.PAUSED)
                    except ValueError:
                        pass

            await asyncio.sleep(5.0)

    def _report_state(self) -> None:
        if self._on_state:
            self._on_state(self._build_runtime_state())

    # ------------------------------------------------------------------
    # Price calculation
    # ------------------------------------------------------------------

    def _calculate_order_prices(self) -> tuple[Decimal | None, Decimal | None]:
        """Calculate buy and sell prices based on grid center and spacing."""
        if self._config.spacing_bps == Decimal("-1"):
            # Join BBA — passive maker at BBO
            buy_price = self._best_bid
            sell_price = self._best_ask
        elif self._is_taker:
            # Taker BBA — cross the spread with FOK
            buy_price = self._best_ask
            sell_price = self._best_bid
        elif self._config.spacing_bps > _ZERO:
            # Fixed offset mode
            offset = self._grid_center * self._config.spacing_bps / _BPS
            buy_price = _round_to_tick(self._grid_center - offset, self._tick_size)
            sell_price = _round_to_tick(self._grid_center + offset, self._tick_size)
            # Clamp to live BBO — PostOnly buy can't be above best_bid,
            # PostOnly sell can't be below best_ask.
            if self._best_bid > _ZERO:
                buy_price = min(buy_price, self._best_bid)
            if self._best_ask > _ZERO:
                sell_price = max(sell_price, self._best_ask)
        else:
            raise ValueError(f"Invalid spacing_bps: {self._config.spacing_bps}")

        if buy_price is None or buy_price <= _ZERO or sell_price is None or sell_price <= _ZERO:
            logger.warning(
                "[sg] prices invalid: buy=%s sell=%s center=%s",
                buy_price, sell_price, self._grid_center,
            )
            return None, None

        # STP check — skip in taker mode (crossing is intentional)
        if not self._is_taker:
            min_spread = self._tick_size * self._config.min_spread_ticks
            if sell_price - buy_price < min_spread:
                logger.warning(
                    "[sg] STP conflict: spread=%s < min=%s (buy=%s sell=%s pos=%s)",
                    sell_price - buy_price, min_spread, buy_price, sell_price,
                    self._pnl.net_position,
                )
                return self._resolve_stp_conflict(buy_price, sell_price)

        return buy_price, sell_price

    def _resolve_stp_conflict(
        self, buy_price: Decimal, sell_price: Decimal,
    ) -> tuple[Decimal | None, Decimal | None]:
        """Resolve STP conflict by prioritizing the side that reduces position."""
        pos = self._pnl.net_position
        if pos > _ZERO:
            # Long → only sell (reduce)
            return None, sell_price
        elif pos < _ZERO:
            # Short → only buy (reduce)
            return buy_price, None
        else:
            # Flat → wait for spread to widen
            return None, None

    # ------------------------------------------------------------------
    # Order placement
    # ------------------------------------------------------------------

    async def _place_initial_grid(self) -> None:
        """Place buy + sell orders around grid center (with margin check)."""
        buy_price, sell_price = self._calculate_order_prices()
        size = self._config.order_size

        logger.warning(
            "[sg] GRID: center=%s buy=%s sell=%s pos=%s margin_used=$%s budget=$%s",
            self._grid_center, buy_price, sell_price, self._pnl.net_position,
            self._margin_used().quantize(Decimal("0.01")),
            self._config.margin_budget,
        )

        if buy_price and self._can_afford_order(buy_price, size):
            await self._place_tracked_order(
                OrderSide.BUY, buy_price, size, "entry",
                taker=self._is_taker,
            )

        if sell_price and self._can_afford_order(sell_price, size):
            await self._place_tracked_order(
                OrderSide.SELL, sell_price, size, "entry",
                taker=self._is_taker,
            )

    async def _handle_requote(self) -> None:
        """Cancel stale entry orders and re-place at current prices.

        Per-side: only touches the side that actually needs updating.
        Tracks rejected prices to avoid retrying until market moves.
        """
        new_buy, new_sell = self._calculate_order_prices()
        active = self._tracker.get_all_active()
        all_orders = list(self._tracker._orders.values())
        now = time.monotonic()
        if not hasattr(self, '_last_requote_debug') or now - self._last_requote_debug > 10.0:
            self._last_requote_debug = now
            logger.warning(
                "[sg] REQUOTE_DEBUG: active=%d total_tracked=%d margin=$%s/$%s statuses=[%s]",
                len(active), len(all_orders),
                self._margin_used().quantize(Decimal("0.01")),
                self._config.margin_budget,
                ", ".join(f"{t.exchange_order_id}:{t.status}:{t.purpose}" for t in all_orders),
            )

        # Clear rejection memory when calculated price changes
        if self._rejected_buy_price is not None and new_buy != self._rejected_buy_price:
            self._rejected_buy_price = None
        if self._rejected_sell_price is not None and new_sell != self._rejected_sell_price:
            self._rejected_sell_price = None

        # Separate analysis per side
        buy_entries = []
        sell_entries = []
        for tracked in active:
            if tracked.purpose != "entry":
                continue
            if tracked.side == OrderSide.BUY:
                buy_entries.append(tracked)
            else:
                sell_entries.append(tracked)

        # --- Buy side ---
        need_buy_action = False
        if new_buy:
            if not buy_entries:
                # Missing buy — place unless same price was just rejected
                if self._rejected_buy_price is None:
                    need_buy_action = True
            else:
                # Price changed — need to cancel and re-place
                for t in buy_entries:
                    if t.price != new_buy:
                        need_buy_action = True
                        break

        # --- Sell side ---
        need_sell_action = False
        if new_sell:
            if not sell_entries:
                if self._rejected_sell_price is None:
                    need_sell_action = True
            else:
                for t in sell_entries:
                    if t.price != new_sell:
                        need_sell_action = True
                        break

        size = self._config.order_size

        # Pre-check margin: skip if no orders to cancel AND can't afford new one
        if need_buy_action and not buy_entries and not self._can_afford_order(new_buy or _ZERO, size):
            need_buy_action = False
        if need_sell_action and not sell_entries and not self._can_afford_order(new_sell or _ZERO, size):
            need_sell_action = False

        if not need_buy_action and not need_sell_action:
            return

        logger.warning(
            "[sg] REQUOTE: buy=%s sell=%s need_buy=%s need_sell=%s "
            "buy_entries=%d sell_entries=%d bid=%s ask=%s pos=%s "
            "margin=$%s/$%s rej_buy=%s rej_sell=%s",
            new_buy, new_sell, need_buy_action, need_sell_action,
            len(buy_entries), len(sell_entries),
            self._best_bid, self._best_ask, self._pnl.net_position,
            self._margin_used().quantize(Decimal("0.01")),
            self._config.margin_budget,
            self._rejected_buy_price, self._rejected_sell_price,
        )

        # Cancel + replace ONLY the side(s) that need it
        if need_buy_action:
            for t in buy_entries:
                await self._cancel_tracked_order(t)
            self._tracker.clear_filled_and_cancelled()
            if self._can_afford_order(new_buy, size):
                await self._place_tracked_order(
                    OrderSide.BUY, new_buy, size, "entry",
                    taker=self._is_taker,
                )

        if need_sell_action:
            for t in sell_entries:
                await self._cancel_tracked_order(t)
            self._tracker.clear_filled_and_cancelled()
            if self._can_afford_order(new_sell, size):
                await self._place_tracked_order(
                    OrderSide.SELL, new_sell, size, "entry",
                    taker=self._is_taker,
                )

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
        if price <= _ZERO or qty <= _ZERO:
            logger.warning("[sg] SKIP order: price=%s qty=%s", price, qty)
            return None

        # Round to market increments
        price = _round_to_tick(price, self._tick_size)
        qty = _round_down_to_lot(qty, self._lot_size)

        if qty < self._min_order_size:
            logger.warning("[sg] SKIP order: qty %s < min %s", qty, self._min_order_size)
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
            self._tracker.confirm(cid, order.id)
            self._consecutive_errors = 0
            logger.warning(
                "[sg] ORDER: %s %s %s @ %s (id=%s, purpose=%s)",
                side.value, qty, self._config.market, price, order.id, purpose,
            )
            return tracked
        except Exception as exc:
            tracked.status = "cancelled"
            self._consecutive_errors += 1
            err = str(exc).lower()
            if "post" in err and "only" in err:
                logger.warning("[sg] PostOnly rejected: %s %s @ %s (would cross)", side.value, qty, price)
                # Remember rejected price to avoid retrying until market moves
                if purpose == "entry":
                    if side == OrderSide.BUY:
                        self._rejected_buy_price = price
                    else:
                        self._rejected_sell_price = price
            elif "size" in err and ("small" in err or "minimum" in err or "below" in err):
                logger.warning("[sg] Size rejected: %s (%s)", qty, exc)
            else:
                logger.warning("[sg] Order error: %s", exc)
            return None

    async def _cancel_tracked_order(self, tracked: TrackedOrder) -> None:
        if not tracked.exchange_order_id:
            return
        try:
            await self._connector.cancel_order(tracked.exchange_order_id)
            logger.warning(
                "[sg] Cancel OK: id=%s side=%s price=%s purpose=%s",
                tracked.exchange_order_id, tracked.side.value, tracked.price, tracked.purpose,
            )
        except Exception as exc:
            # Order may already be filled or cancelled
            err = str(exc).lower()
            if "not found" not in err and "already" not in err:
                logger.warning(
                    "[sg] Cancel FAILED: id=%s side=%s price=%s purpose=%s err=%s",
                    tracked.exchange_order_id, tracked.side.value, tracked.price,
                    tracked.purpose, exc,
                )
            else:
                logger.warning(
                    "[sg] Cancel benign error: id=%s err=%s",
                    tracked.exchange_order_id, exc,
                )
        self._tracker.on_cancel(tracked.exchange_order_id)

    async def _cancel_own_orders(self) -> int:
        """Cancel only orders belonging to this instance (by client_order_id prefix).

        Uses batch_cancel for efficiency (single API call).
        Returns the number of orders cancelled.
        """
        try:
            exchange_orders = await self._connector.get_open_orders(
                market=self._config.market,
            )
        except Exception as exc:
            logger.warning("[sg:%s] get_open_orders failed: %s", self._prefix, exc)
            return 0

        tracked_ids = self._tracker.get_all_active_ids()
        our_orders = [
            o for o in exchange_orders
            if (o.client_order_id and o.client_order_id.startswith(self._prefix))
            or o.id in tracked_ids
        ]

        if not our_orders:
            return 0

        order_ids = [o.id for o in our_orders]
        try:
            await self._connector.batch_cancel(order_ids)
            logger.warning(
                "[sg:%s] _cancel_own batch OK: %d orders [%s]",
                self._prefix, len(order_ids),
                ", ".join(order_ids),
            )
        except Exception as exc:
            logger.warning(
                "[sg:%s] _cancel_own batch FAILED: %s, falling back to individual",
                self._prefix, exc,
            )
            for o in our_orders:
                try:
                    await self._connector.cancel_order(o.id)
                except Exception:
                    pass

        for o in our_orders:
            self._tracker.on_cancel(o.id)
        return len(our_orders)

    # ------------------------------------------------------------------
    # Fill handling — ping-pong logic
    # ------------------------------------------------------------------

    async def _handle_fill(self, fill: OrderFill, tracked: TrackedOrder) -> None:
        """On fill: place counter-order at fill_price +/- tick (with margin check)."""
        self._consecutive_errors = 0

        # Check session stop loss
        if self._pnl.session_pnl < -self._config.session_stop_loss_usd:
            logger.warning("[sg] Session stop loss reached after fill")
            await self._signal_queue.put(StopSignal())
            return

        # Counter-order pricing
        if self._is_taker:
            # Taker: hit opposing BBO immediately
            if fill.side == OrderSide.BUY:
                counter_price = self._best_bid
                counter_side = OrderSide.SELL
            else:
                counter_price = self._best_ask
                counter_side = OrderSide.BUY
        else:
            # Maker: place 1 tick from fill price
            if fill.side == OrderSide.BUY:
                counter_price = fill.price + self._tick_size
                counter_side = OrderSide.SELL
            else:
                counter_price = fill.price - self._tick_size
                counter_side = OrderSide.BUY

        # Margin check — can we afford the counter order?
        if not self._can_afford_order(counter_price, fill.size):
            if self._config.chase_on_fill:
                await self._chase_exits(counter_side)
            return

        # Check drift before placing counter-order
        if (
            self._grid_center > _ZERO
            and self._mid_price > _ZERO
        ):
            drift_bps = (
                abs(self._mid_price - self._grid_center)
                / self._grid_center
                * _BPS
            )
            if drift_bps >= self._config.reset_threshold_bps:
                await self._signal_queue.put(
                    ResetSignal(reason=f"drift after fill {drift_bps:.1f}bps")
                )
                return

        # If there's already an exit at the same price+side, amend its size
        # instead of placing a duplicate (happens on partial fills).
        existing_exit = self._find_active_exit(counter_side, counter_price)
        if existing_exit and existing_exit.exchange_order_id:
            new_size = (existing_exit.qty - existing_exit.filled_qty) + fill.size
            try:
                await self._connector.amend_order(
                    existing_exit.exchange_order_id,
                    OrderAmend(size=new_size),
                )
                existing_exit.qty = existing_exit.filled_qty + new_size
                logger.warning(
                    "[sg] AMEND exit: id=%s price=%s size %s -> %s",
                    existing_exit.exchange_order_id, counter_price,
                    existing_exit.qty - fill.size, existing_exit.qty,
                )
                return
            except Exception as exc:
                logger.warning(
                    "[sg] Amend failed, placing new exit: %s", exc,
                )

        await self._place_tracked_order(
            counter_side, counter_price, fill.size, "exit",
            taker=self._is_taker,
        )

    def _find_active_exit(self, side: OrderSide, price: Decimal) -> TrackedOrder | None:
        """Find an active exit order at the given side and price."""
        for t in self._tracker.get_active_exits():
            if t.side == side and t.price == price:
                return t
        return None

    async def _chase_exits(self, side: OrderSide) -> None:
        """Move existing exit orders closer to market when at inventory limit."""
        exits = [o for o in self._tracker.get_active_exits() if o.side == side]
        if not exits:
            return

        if side == OrderSide.SELL:
            target_price = self._best_ask or exits[0].price
        else:
            target_price = self._best_bid or exits[0].price

        for ex in exits:
            is_worse = (
                (side == OrderSide.SELL and ex.price > target_price)
                or (side == OrderSide.BUY and ex.price < target_price)
            )
            if is_worse:
                remaining = ex.qty - ex.filled_qty
                if remaining <= _ZERO:
                    continue
                logger.warning(
                    "[sg] Chase exit: move %s %s @ %s → %s (remaining=%s)",
                    side.value, ex.exchange_order_id, ex.price, target_price, remaining,
                )
                await self._cancel_tracked_order(ex)
                await self._place_tracked_order(
                    side, target_price, remaining, "exit",
                )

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
            logger.debug("[sg] Drained %d stale signals after reset", drained)

    # ------------------------------------------------------------------
    # Reset logic
    # ------------------------------------------------------------------

    async def _execute_reset(self, reason: str) -> None:
        logger.warning("[sg] RESET: %s", reason)
        self._pnl.num_resets += 1

        try:
            self._sm.transition(BotState.RESETTING)
        except ValueError:
            return

        # Cancel our open orders
        await self._cancel_own_orders()

        # Give WS fills time to arrive before clearing tracker
        await asyncio.sleep(0.5)
        self._tracker.clear_filled_and_cancelled()

        # Unwind position if non-zero
        net_pos = self._pnl.net_position
        if abs(net_pos) > _ZERO:
            await self._unwind_position(net_pos)

        # Whipsaw protection (spec §7.5)
        now = time.monotonic()
        self._reset_timestamps = [t for t in self._reset_timestamps if now - t < 60]
        self._reset_timestamps.append(now)

        if len(self._reset_timestamps) > self._config.max_resets_per_minute:
            logger.warning(
                "[sg] Whipsaw: %d resets in 60s, pausing",
                len(self._reset_timestamps),
            )
            try:
                self._sm.transition(BotState.PAUSED)
            except ValueError:
                pass
            await asyncio.sleep(60)
            self._reset_timestamps.clear()
            if self._stop_event.is_set() or self._sm.is_terminal:
                return
            try:
                self._sm.transition(BotState.RUNNING)
            except ValueError:
                return
            self._grid_center = self._mid_price
            self._rejected_buy_price = None
            self._rejected_sell_price = None
            self._drain_signal_queue()
            await self._place_initial_grid()
            return  # Exit — don't continue the old reset flow

        # Cooldown
        cooldown_s = self._config.cooldown_after_reset_ms / 1000.0
        await asyncio.sleep(cooldown_s)

        if self._stop_event.is_set() or self._sm.is_terminal:
            return

        # Recenter grid
        self._grid_center = self._mid_price
        self._rejected_buy_price = None
        self._rejected_sell_price = None
        logger.warning("[sg] Grid recentered at %s", self._grid_center)

        try:
            self._sm.transition(BotState.RUNNING)
        except ValueError:
            return

        # Drain stale signals accumulated during reset
        self._drain_signal_queue()

        # Place new grid
        await self._place_initial_grid()

    # ------------------------------------------------------------------
    # Unwind
    # ------------------------------------------------------------------

    async def _unwind_position(
        self, position: Decimal, max_retries: int = 3,
    ) -> None:
        """Close open position via market or aggressive limit order."""
        if abs(position) <= _ZERO:
            return

        close_side = OrderSide.SELL if position > _ZERO else OrderSide.BUY
        close_size = abs(position)
        close_size = _round_down_to_lot(close_size, self._lot_size)

        if close_size < self._min_order_size:
            logger.warning("[sg] Position %s too small to unwind", position)
            return

        for attempt in range(max_retries):
            try:
                if self._config.unwind_mode == "AGGRESSIVE_LIMIT":
                    # Place limit order with offset
                    offset = self._mid_price * self._config.unwind_limit_offset_bps / _BPS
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
                if self._config.unwind_mode == "AGGRESSIVE_LIMIT":
                    price_est = price
                else:
                    price_est = self._mid_price
                self._tracker.register(cid, close_side, price_est, close_size, purpose="unwind")
                order = await self._connector.place_order(request)
                self._tracker.confirm(cid, order.id)
                logger.warning(
                    "[sg] UNWIND: %s %s @ %s (id=%s, attempt=%d)",
                    close_side.value, close_size,
                    self._config.unwind_mode, order.id, attempt + 1,
                )

                # Wait briefly for fill
                await asyncio.sleep(2.0)

                # Verify position closed
                positions = await self._connector.get_positions()
                real_pos = _signed_position(positions, self._config.market)
                self._pnl.net_position = real_pos

                if abs(real_pos) <= self._min_order_size:
                    logger.warning("[sg] Unwind complete: position=%s", real_pos)
                    return

                # Still has position, update for retry
                close_size = _round_down_to_lot(abs(real_pos), self._lot_size)
                close_side = OrderSide.SELL if real_pos > _ZERO else OrderSide.BUY
                logger.warning(
                    "[sg] Unwind partial: remaining=%s, retrying", real_pos,
                )

            except Exception as exc:
                logger.warning("[sg] Unwind attempt %d error: %s", attempt + 1, exc)
                if attempt < max_retries - 1:
                    await asyncio.sleep(1.0)

        logger.error("[sg] Unwind failed after %d attempts", max_retries)
        try:
            self._sm.transition(BotState.FATAL_ERROR)
        except ValueError:
            pass

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------

    async def _shutdown(self) -> None:
        if self._sm.is_terminal:
            return

        logger.warning("[sg] Shutting down")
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
        if self._config.close_on_stop:
            net_pos = self._pnl.net_position
            if abs(net_pos) > _ZERO:
                await self._unwind_position(net_pos)

        # Final stats
        logger.warning(
            "[sg] STOPPED: pnl=%s fees=%s volume=%s fills=%d resets=%d pos=%s",
            self._pnl.session_pnl, self._pnl.total_fees, self._pnl.total_volume,
            self._pnl.num_fills, self._pnl.num_resets, self._pnl.net_position,
        )

        try:
            self._sm.transition(BotState.STOPPED)
        except ValueError:
            pass

    # ------------------------------------------------------------------
    # Runtime state for UI
    # ------------------------------------------------------------------

    def _build_runtime_state(self) -> dict[str, Any]:
        active_orders = self._tracker.get_all_active()
        used = self._margin_used()
        margin_pct = (
            float(used / self._config.margin_budget * 100)
            if self._config.margin_budget > _ZERO
            else 0.0
        )
        now = time.monotonic()
        resets_last_min = len([t for t in self._reset_timestamps if now - t < 60])
        return {
            "strategy_type": "spread_grid",
            "state": self._sm.state.value,
            "mid_price": str(self._mid_price),
            "grid_center": str(self._grid_center),
            "best_bid": str(self._best_bid),
            "best_ask": str(self._best_ask),
            "net_position": str(self._pnl.net_position),
            "avg_entry_price": str(self._pnl.avg_entry_price),
            "realized_pnl": str(self._pnl.realized_pnl),
            "session_pnl": str(self._pnl.session_pnl),
            "total_fees": str(self._pnl.total_fees),
            "total_volume": str(self._pnl.total_volume),
            "num_fills": str(self._pnl.num_fills),
            "num_resets": str(self._pnl.num_resets),
            "active_orders": len(active_orders),
            "margin_used": str(used.quantize(Decimal("0.01"))),
            "margin_budget": str(self._config.margin_budget),
            "margin_pct": f"{margin_pct:.1f}",
            "consecutive_errors": str(self._consecutive_errors),
            "resets_last_minute": str(resets_last_min),
            "spacing_mode": "taker" if self._is_taker else "bba" if self._config.spacing_bps == Decimal("-1") else "fixed",
        }


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


async def run_spread_grid_strategy(
    connector: ExchangeConnector,
    config: SpreadGridConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()
    strategy = SpreadGridStrategy(connector, config, stop_event, on_state)
    await strategy.run()
