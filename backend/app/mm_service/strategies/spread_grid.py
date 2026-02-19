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
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from enum import Enum
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    AccountStreamUpdate,
    OrderBook,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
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
    max_inventory: Decimal = Decimal("50")
    session_stop_loss_usd: Decimal = Decimal("50")
    max_resets_per_minute: int = 5
    close_on_stop: bool = True
    latency_warning_ms: int = 500
    unwind_mode: str = "MARKET"  # MARKET | AGGRESSIVE_LIMIT
    unwind_limit_offset_bps: Decimal = Decimal("50")
    requote_interval_ms: int = 200
    cooldown_after_reset_ms: int = 1000
    funding_dodge: bool = False
    funding_dodge_seconds: int = 30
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
        logger.info("[sg] state: %s -> %s", self._state.value, new_state.value)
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

        # Phase 2: requote throttle
        self._last_requote_at: float = 0.0

        # Phase 2: whipsaw protection
        self._reset_timestamps: list[float] = []

        # Phase 2: latency monitor
        self._latency_samples: deque[float] = deque(maxlen=200)
        self._latency_p99: float = 0.0

        # Phase 2: WS disconnect retry counters
        self._ws_ob_retries: int = 0
        self._ws_account_retries: int = 0

        # Phase 2: funding dodge flag
        self._funding_dodge_active: bool = False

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
            logger.info("[sg] Cancelled")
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
        logger.info("[sg] Initializing: market=%s", self._config.market)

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

        # Cancel any stale orders
        try:
            await self._connector.cancel_all(market=self._config.market)
            logger.info("[sg] Cancelled stale orders")
        except Exception as exc:
            logger.warning("[sg] Could not cancel stale orders: %s", exc)

        # Load existing position
        try:
            positions = await self._connector.get_positions()
            net_pos = _signed_position(positions, self._config.market)
            if net_pos != _ZERO:
                # Use ticker to estimate avg entry (best effort)
                ticker = await self._connector.get_ticker(self._config.market)
                est_price = ticker.last_price
                self._pnl.set_initial_position(net_pos, est_price)
                logger.info("[sg] Initial position: %s @ ~%s", net_pos, est_price)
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
            logger.warning(
                "[sg] spacing_bps (%s) >= reset_threshold_bps (%s) — grid will reset immediately",
                self._config.spacing_bps, self._config.reset_threshold_bps,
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

        logger.info(
            "[sg] Init complete: mid=%s tick=%s lot=%s fee=%sbps",
            self._mid_price, self._tick_size, self._lot_size, self._maker_fee_bps,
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

                    # BBA requote: when Join BBA mode + RUNNING
                    if (
                        self._sm.can_trade
                        and self._config.spacing_bps == Decimal("-1")
                    ):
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
                        try:
                            await self._connector.cancel_all(market=self._config.market)
                        except Exception:
                            pass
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
            logger.info("[sg] No WS account support, account_loop inactive")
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

                        logger.info(
                            "[sg] FILL: %s %s @ %s (order=%s, fee=%s)",
                            fill.side.value, fill.size, fill.price,
                            fill.order_id, fee,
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
                            self._tracker.on_cancel(order.id)

                    backoff = 1.0
                    self._ws_account_retries = 0

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[sg] account_loop error: %s", exc)
                if not self._sm.is_terminal:
                    # Cancel all orders on disconnect (spec §9.4)
                    if self._sm.can_trade:
                        try:
                            await self._connector.cancel_all(market=self._config.market)
                        except Exception:
                            pass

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
                    # Trust exchange position
                    self._pnl.net_position = real_pos

                # Reconcile open orders
                exchange_orders = await self._connector.get_open_orders(
                    market=self._config.market
                )
                exchange_ids = {o.id for o in exchange_orders}
                tracked_ids = self._tracker.get_all_active_ids()

                # Cancel orphan exchange orders (not in tracker)
                for o in exchange_orders:
                    if o.id not in tracked_ids:
                        logger.warning("[sg] Orphan order %s, cancelling", o.id)
                        try:
                            await self._connector.cancel_order(o.id)
                        except Exception:
                            pass

                # Mark tracker orders as cancelled if missing from exchange
                for tracked in self._tracker.get_all_active():
                    if (
                        tracked.exchange_order_id
                        and tracked.exchange_order_id not in exchange_ids
                    ):
                        self._tracker.on_cancel(tracked.exchange_order_id)

                self._tracker.clear_filled_and_cancelled()

                # Check session stop loss
                if self._pnl.session_pnl < -self._config.session_stop_loss_usd:
                    logger.warning(
                        "[sg] Session stop loss hit: pnl=%s limit=-%s",
                        self._pnl.session_pnl, self._config.session_stop_loss_usd,
                    )
                    await self._signal_queue.put(StopSignal())
                    return

                # Funding dodge (spec §9.2)
                await self._check_funding_dodge()

                # Latency monitor (spec §9.3)
                self._check_latency_stats()

            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning("[sg] risk_monitor error: %s", exc)

    # ------------------------------------------------------------------
    # Funding dodge (spec §9.2)
    # ------------------------------------------------------------------

    async def _check_funding_dodge(self) -> None:
        if not self._config.funding_dodge:
            return
        now = datetime.now(timezone.utc)
        funding_hours = [0, 8, 16]  # Standard perp funding times
        all_far = True
        for hour in funding_hours:
            funding_time = now.replace(hour=hour, minute=0, second=0, microsecond=0)
            if funding_time <= now:
                funding_time += timedelta(hours=8)
            seconds_until = (funding_time - now).total_seconds()
            if 0 < seconds_until <= self._config.funding_dodge_seconds:
                all_far = False
                # NOTE: If net_position == 0, we skip the dodge. If position appears
                # before funding but after this check, dodge won't fire until the next
                # reconcile cycle. Acceptable: reconcile_interval_s (~60s) vs
                # funding_dodge_seconds (~30s) makes this a narrow window.
                if self._funding_dodge_active or self._pnl.net_position == _ZERO:
                    break
                self._funding_dodge_active = True
                logger.info(
                    "[sg] Funding dodge: %ds until funding, pos=%s",
                    int(seconds_until), self._pnl.net_position,
                )
                await self._signal_queue.put(ResetSignal(reason="funding_dodge"))
                return
        if all_far and self._funding_dodge_active:
            self._funding_dodge_active = False

    # ------------------------------------------------------------------
    # Latency monitor (spec §9.3)
    # ------------------------------------------------------------------

    def _check_latency_stats(self) -> None:
        if len(self._latency_samples) < 5:
            return
        recent = sorted(self._latency_samples)
        p99_idx = int(len(recent) * 0.99)
        p99 = recent[min(p99_idx, len(recent) - 1)]
        self._latency_p99 = p99
        if p99 > self._config.latency_warning_ms:
            logger.warning(
                "[sg] HIGH LATENCY: P99=%.0fms (threshold=%dms)",
                p99, self._config.latency_warning_ms,
            )

    # ------------------------------------------------------------------
    # State reporter — periodic state emission
    # ------------------------------------------------------------------

    async def _state_reporter_loop(self) -> None:
        while not self._stop_event.is_set() and not self._sm.is_terminal:
            self._report_state()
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
            # Join BBA mode — place at best bid/ask
            buy_price = self._best_bid
            sell_price = self._best_ask
        elif self._config.spacing_bps > _ZERO:
            # Fixed offset mode
            offset = self._grid_center * self._config.spacing_bps / _BPS
            buy_price = _round_to_tick(self._grid_center - offset, self._tick_size)
            sell_price = _round_to_tick(self._grid_center + offset, self._tick_size)
        else:
            raise ValueError(f"Invalid spacing_bps: {self._config.spacing_bps}")

        if buy_price is None or buy_price <= _ZERO or sell_price is None or sell_price <= _ZERO:
            return None, None

        # STP check — per spec §7.1: prioritize side reducing position
        min_spread = self._tick_size * self._config.min_spread_ticks
        if sell_price - buy_price < min_spread:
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
        """Place buy + sell orders around grid center (with inventory check)."""
        buy_price, sell_price = self._calculate_order_prices()
        net_pos = self._pnl.net_position
        max_inv = self._config.max_inventory

        # Place buy if adding order_size won't exceed max inventory
        if buy_price and net_pos + self._config.order_size <= max_inv:
            await self._place_tracked_order(
                OrderSide.BUY, buy_price, self._config.order_size, "entry",
            )

        # Place sell if subtracting order_size won't exceed max inventory
        if sell_price and net_pos - self._config.order_size >= -max_inv:
            await self._place_tracked_order(
                OrderSide.SELL, sell_price, self._config.order_size, "entry",
            )

    async def _handle_requote(self) -> None:
        """BBA requote: cancel stale entry orders and re-place at current BBO.

        Also detects missing entry orders (e.g. after a completed ping-pong
        round-trip) and re-places them so the bot never sits idle.
        """
        new_buy, new_sell = self._calculate_order_prices()
        active = self._tracker.get_all_active()

        # Check which entry sides are present and whether prices are stale
        has_buy_entry = False
        has_sell_entry = False
        needs_replace = False

        for tracked in active:
            if tracked.purpose != "entry":
                continue
            if tracked.side == OrderSide.BUY:
                has_buy_entry = True
                if new_buy and tracked.price != new_buy:
                    needs_replace = True
            elif tracked.side == OrderSide.SELL:
                has_sell_entry = True
                if new_sell and tracked.price != new_sell:
                    needs_replace = True

        # Missing entry orders → need to place them
        if new_buy and not has_buy_entry:
            needs_replace = True
        if new_sell and not has_sell_entry:
            needs_replace = True

        if not needs_replace:
            return

        # Cancel old entry orders
        for tracked in active:
            if tracked.purpose == "entry":
                await self._cancel_tracked_order(tracked)

        self._tracker.clear_filled_and_cancelled()

        # Re-place at current prices
        await self._place_initial_grid()

    async def _place_tracked_order(
        self,
        side: OrderSide,
        price: Decimal,
        qty: Decimal,
        purpose: str = "entry",
        *,
        reduce_only: bool = False,
        post_only: bool = True,
    ) -> TrackedOrder | None:
        if price <= _ZERO or qty <= _ZERO:
            return None

        # Round to market increments
        price = _round_to_tick(price, self._tick_size)
        qty = _round_down_to_lot(qty, self._lot_size)

        if qty < self._min_order_size:
            logger.debug("[sg] Skipping order: qty %s < min %s", qty, self._min_order_size)
            return None

        cid = uuid.uuid4().hex[:16]
        tracked = self._tracker.register(cid, side, price, qty, purpose)

        order_type = OrderType.POST_ONLY if post_only else OrderType.LIMIT
        request = OrderRequest(
            market=self._config.market,
            side=side,
            order_type=order_type,
            price=price,
            size=qty,
            client_order_id=cid,
            post_only=post_only,
            reduce_only=reduce_only,
        )

        try:
            order = await self._connector.place_order(request)
            self._tracker.confirm(cid, order.id)
            self._consecutive_errors = 0
            # Collect latency sample
            if tracked.ack_latency_ms is not None:
                self._latency_samples.append(tracked.ack_latency_ms)
            logger.info(
                "[sg] ORDER: %s %s %s @ %s (id=%s, purpose=%s)",
                side.value, qty, self._config.market, price, order.id, purpose,
            )
            return tracked
        except Exception as exc:
            tracked.status = "cancelled"
            self._consecutive_errors += 1
            err = str(exc).lower()
            if "post" in err and "only" in err:
                logger.info("[sg] PostOnly rejected (would cross)")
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
        except Exception as exc:
            # Order may already be filled or cancelled
            err = str(exc).lower()
            if "not found" not in err and "already" not in err:
                logger.warning("[sg] Cancel error for %s: %s", tracked.exchange_order_id, exc)
        self._tracker.on_cancel(tracked.exchange_order_id)

    # ------------------------------------------------------------------
    # Fill handling — ping-pong logic
    # ------------------------------------------------------------------

    async def _handle_fill(self, fill: OrderFill, tracked: TrackedOrder) -> None:
        """On fill: place counter-order at fill_price +/- tick (with BBO floor)."""
        self._consecutive_errors = 0

        net_pos = self._pnl.net_position
        max_inv = self._config.max_inventory

        # Check session stop loss
        if self._pnl.session_pnl < -self._config.session_stop_loss_usd:
            logger.warning("[sg] Session stop loss reached after fill")
            await self._signal_queue.put(StopSignal())
            return

        # Counter-order pricing at fill_price +/- tick (always maker)
        if fill.side == OrderSide.BUY:
            counter_price = fill.price + self._tick_size
            counter_side = OrderSide.SELL
            # Would this sell push short beyond limit?
            would_be = net_pos - fill.size
            if would_be < _ZERO and abs(would_be) > max_inv:
                logger.info("[sg] Skip counter-sell: would exceed max short inventory (%s)", would_be)
                if self._config.chase_on_fill:
                    await self._chase_exits(OrderSide.SELL)
                return
        else:
            counter_price = fill.price - self._tick_size
            counter_side = OrderSide.BUY
            would_be = net_pos + fill.size
            if would_be > _ZERO and abs(would_be) > max_inv:
                logger.info("[sg] Skip counter-buy: would exceed max long inventory (%s)", would_be)
                if self._config.chase_on_fill:
                    await self._chase_exits(OrderSide.BUY)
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

        # Chase on fill: cancel existing exit on same side if new price is better
        if self._config.chase_on_fill:
            existing_exits = [
                o for o in self._tracker.get_active_exits()
                if o.side == counter_side
            ]
            for old_exit in existing_exits:
                is_worse = (
                    (counter_side == OrderSide.SELL and old_exit.price > counter_price)
                    or (counter_side == OrderSide.BUY and old_exit.price < counter_price)
                )
                if is_worse:
                    logger.info(
                        "[sg] Chase: cancel old exit %s @ %s, new @ %s",
                        old_exit.exchange_order_id, old_exit.price, counter_price,
                    )
                    await self._cancel_tracked_order(old_exit)

        await self._place_tracked_order(
            counter_side, counter_price, fill.size, "exit",
        )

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
                logger.info(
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
        logger.info("[sg] RESET: %s", reason)
        self._pnl.num_resets += 1

        try:
            self._sm.transition(BotState.RESETTING)
        except ValueError:
            return

        # Cancel all open orders
        try:
            await self._connector.cancel_all(market=self._config.market)
        except Exception as exc:
            logger.warning("[sg] cancel_all during reset: %s", exc)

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
        logger.info("[sg] Grid recentered at %s", self._grid_center)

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
            logger.info("[sg] Position %s too small to unwind", position)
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
                        client_order_id=uuid.uuid4().hex[:16],
                    )
                else:
                    # Market order
                    request = OrderRequest(
                        market=self._config.market,
                        side=close_side,
                        order_type=OrderType.MARKET,
                        size=close_size,
                        reduce_only=True,
                        client_order_id=uuid.uuid4().hex[:16],
                    )

                cid = request.client_order_id
                if self._config.unwind_mode == "AGGRESSIVE_LIMIT":
                    price_est = price
                else:
                    price_est = self._mid_price
                self._tracker.register(cid, close_side, price_est, close_size, purpose="unwind")
                order = await self._connector.place_order(request)
                self._tracker.confirm(cid, order.id)
                logger.info(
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
                    logger.info("[sg] Unwind complete: position=%s", real_pos)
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

        logger.info("[sg] Shutting down")
        try:
            self._sm.transition(BotState.STOPPING)
        except ValueError:
            pass

        # Cancel all orders
        try:
            await self._connector.cancel_all(market=self._config.market)
        except Exception as exc:
            logger.warning("[sg] cancel_all during shutdown: %s", exc)

        # Give WS fills time to arrive before clearing tracker
        await asyncio.sleep(0.5)
        self._tracker.clear_filled_and_cancelled()

        # Unwind if configured
        if self._config.close_on_stop:
            net_pos = self._pnl.net_position
            if abs(net_pos) > _ZERO:
                await self._unwind_position(net_pos)

        # Final stats
        logger.info(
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
        inv_pct = (
            float(abs(self._pnl.net_position) / self._config.max_inventory * 100)
            if self._config.max_inventory > _ZERO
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
            "inventory_pct": f"{inv_pct:.1f}",
            "consecutive_errors": str(self._consecutive_errors),
            "latency_p99_ms": f"{self._latency_p99:.0f}",
            "resets_last_minute": str(resets_last_min),
            "spacing_mode": "bba" if self._config.spacing_bps == Decimal("-1") else "fixed",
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
