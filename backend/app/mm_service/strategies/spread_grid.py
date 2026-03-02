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
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    OrderAmend,
    OrderFill,
    OrderSide,
    OrderStatus,
)
from app.mm_service.strategies.base_grid import (
    _ZERO, _BPS,
    BotState,
    TrackedOrder,
    ResetSignal, StopSignal, RequoteSignal,
    _round_to_tick, _signed_position,
    BaseGridStrategy,
)

logger = logging.getLogger(__name__)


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
    exit_offset_ticks: int = 1
    max_consecutive_errors: int = 10
    instance_id: str | None = None


# ---------------------------------------------------------------------------
# SpreadGridStrategy
# ---------------------------------------------------------------------------


class SpreadGridStrategy(BaseGridStrategy):

    _strategy_tag = "sg"

    def __init__(
        self,
        connector: ExchangeConnector,
        config: SpreadGridConfig,
        stop_event: asyncio.Event,
        on_state: Callable[[dict[str, Any]], None] | None,
    ) -> None:
        super().__init__(connector, config, stop_event, on_state)

        # Spread-specific state
        self._grid_center: Decimal = _ZERO

        # Requote throttle
        self._last_requote_at: float = 0.0

        # Whipsaw protection
        self._reset_timestamps: list[float] = []

    @property
    def _is_taker(self) -> bool:
        return self._config.spacing_bps == Decimal("-2")

    # ------------------------------------------------------------------
    # Margin-based inventory gating
    # ------------------------------------------------------------------

    def _margin_used(self) -> Decimal:
        """Margin frozen by open position + position-increasing orders.

        Position-reducing orders (exit sell when long, exit buy when short)
        don't consume additional margin — they free it.  When flat, worst
        case is one side fills, so we take ``max(buy_margin, sell_margin)``.

        This model is self-correcting with tracker drift: even when
        ``filled_qty`` is under-counted (WS fills delayed), the remaining
        qty on the increasing side + position margin sums to the correct
        total committed exposure.
        """
        pos = self._pnl.net_position

        # Position margin
        total = _ZERO
        abs_pos = abs(pos)
        if abs_pos > _ZERO:
            price = (
                self._pnl.avg_entry_price
                if self._pnl.avg_entry_price > _ZERO
                else self._mid_price
            )
            total += price * abs_pos / self._config.leverage

        # Active order margin — split by side
        buy_margin = _ZERO
        sell_margin = _ZERO
        for t in self._tracker.get_all_active():
            remaining = t.qty - t.filled_qty
            if remaining <= _ZERO:
                continue
            order_margin = t.price * remaining / self._config.leverage
            if t.side == OrderSide.BUY:
                buy_margin += order_margin
            else:
                sell_margin += order_margin

        # Only position-increasing orders consume margin
        if pos > _ZERO:
            total += buy_margin      # buys increase long; sells reduce it
        elif pos < _ZERO:
            total += sell_margin     # sells increase short; buys reduce it
        else:
            total += max(buy_margin, sell_margin)  # flat: worst-case one side

        return total

    def _can_afford_order(
        self, price: Decimal, qty: Decimal, side: OrderSide | None = None,
    ) -> bool:
        """Check if a new order fits within margin budget.

        Position-reducing orders (sell when long, buy when short) are free
        only up to the *remaining* reducible qty — i.e. position minus
        already-pending reducing orders on that side.  Beyond that the
        order flips position and needs margin like any increasing order.
        """
        if price <= _ZERO or qty <= _ZERO:
            return False

        net_new_qty = qty
        if side is not None:
            pos = self._pnl.net_position
            if side == OrderSide.SELL and pos > _ZERO:
                # How much of the long is already covered by pending sells?
                pending_sells = self._tracker.pending_exposure(OrderSide.SELL)
                reducible = max(_ZERO, pos - pending_sells)
                net_new_qty = max(_ZERO, qty - reducible)
            elif side == OrderSide.BUY and pos < _ZERO:
                pending_buys = self._tracker.pending_exposure(OrderSide.BUY)
                reducible = max(_ZERO, abs(pos) - pending_buys)
                net_new_qty = max(_ZERO, qty - reducible)

        if net_new_qty <= _ZERO:
            return True  # fully reducing — frees margin

        used = self._margin_used()
        cost = price * net_new_qty / self._config.leverage
        ok = used + cost <= self._config.margin_budget
        if not ok:
            logger.warning(
                "[sg] MARGIN_BLOCK: used=$%s + new=$%s > budget=$%s (side=%s pos=%s)",
                used.quantize(Decimal("0.01")),
                cost.quantize(Decimal("0.01")),
                self._config.margin_budget,
                side.value if side else "?",
                self._pnl.net_position,
            )
        return ok

    # ------------------------------------------------------------------
    # Initialization (override)
    # ------------------------------------------------------------------

    async def _initialize(self) -> None:
        # Base: market info, fees, position seed, initial mid price
        await self._initialize_market()
        self._grid_center = self._mid_price

        # Cancel stale orders from a previous run of this instance
        n = await self._cancel_own_orders()
        if n:
            logger.warning("[sg:%s] Cancelled %d stale orders", self._prefix, n)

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
        # Estimate max loss per reset for risk warning
        max_pos = self._config.margin_budget * self._config.leverage / self._mid_price if self._mid_price > _ZERO else _ZERO
        if max_pos > _ZERO:
            max_loss_per_reset = (
                max_pos * self._mid_price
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
    # Orderbook tick hook — drift detection + requote (override)
    # ------------------------------------------------------------------

    async def _on_orderbook_tick(self) -> None:
        # Check for drift
        if self._sm.can_trade and self._grid_center > _ZERO:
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

        # Requote: re-place missing/stale entry orders
        if self._sm.can_trade:
            now = time.monotonic()
            elapsed_ms = (now - self._last_requote_at) * 1000
            if elapsed_ms >= self._config.requote_interval_ms:
                self._last_requote_at = now
                await self._signal_queue.put(RequoteSignal())

    # ------------------------------------------------------------------
    # Account orders hook — rejection memory (override)
    # ------------------------------------------------------------------

    async def _on_account_orders(self, update: Any) -> None:
        for order in update.orders:
            if order.status in (OrderStatus.CANCELED, OrderStatus.REJECTED):
                tracked = self._tracker.on_cancel(order.id)
                if tracked:
                    logger.warning(
                        "[sg] CANCEL via WS: %s %s @ %s (id=%s, cid=%s, purpose=%s, reason=%s)",
                        tracked.side.value, tracked.qty, tracked.price,
                        order.id, order.client_order_id, tracked.purpose,
                        order.status.value,
                    )
                    if (
                        order.status == OrderStatus.REJECTED
                        and tracked.purpose == "entry"
                    ):
                        if tracked.side == OrderSide.BUY:
                            self._rejected_buy_price = tracked.price
                        else:
                            self._rejected_sell_price = tracked.price

    # ------------------------------------------------------------------
    # Strategy signal hook — reset + requote (override)
    # ------------------------------------------------------------------

    async def _on_signal(self, signal: Any) -> None:
        if isinstance(signal, ResetSignal):
            if self._sm.can_trade or self._sm.state == BotState.PAUSED:
                await self._execute_reset(signal.reason)
        elif isinstance(signal, RequoteSignal):
            if self._sm.can_trade:
                await self._handle_requote()

    # ------------------------------------------------------------------
    # Fill handling — ping-pong (override, replaces base _on_fill)
    # ------------------------------------------------------------------

    async def _on_fill(self, fill: OrderFill, tracked: TrackedOrder) -> None:
        await self._handle_fill(fill, tracked)

    # ------------------------------------------------------------------
    # Risk check — order reconciliation + session stop loss (override)
    # ------------------------------------------------------------------

    async def _on_risk_check(self) -> None:
        # Reconcile open orders (from WS cache)
        exchange_orders = [
            o for o in self._ws_open_orders
            if o.market == self._config.market
        ]
        exchange_ids = {o.id for o in exchange_orders}
        tracked_ids = self._tracker.get_all_active_ids()

        if len(exchange_orders) != len(self._tracker.get_all_active()):
            logger.error(
                "[sg] INVENTORY_MISMATCH: exchange=%d tracker=%d "
                "exchange_oids=%s tracker_dump=[%s]",
                len(exchange_orders), len(self._tracker.get_all_active()),
                {o.id for o in exchange_orders},
                "; ".join(
                    f"eid={t.exchange_order_id} st={t.status} p={t.purpose}"
                    for t in self._tracker._orders.values()
                ),
            )

        # Cancel orphan orders
        for o in exchange_orders:
            if o.id in tracked_ids:
                continue
            logger.warning("[sg] ORPHAN: oid=%s — cancelling", o.id)
            try:
                await self._connector.cancel_order(o.id)
            except Exception:
                pass

        # Mark tracker orders as cancelled if missing from exchange
        now = time.monotonic()
        for tracked in self._tracker.get_all_active():
            if (
                tracked.exchange_order_id
                and tracked.exchange_order_id not in exchange_ids
            ):
                age = now - tracked.created_at
                if age < 15.0:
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

        # Reconcile unknown orders
        for tracked in self._tracker.get_all_active():
            if tracked.status != "unknown":
                continue
            age = now - tracked.created_at
            matched = False
            for o in exchange_orders:
                if (
                    o.id not in tracked_ids
                    and o.side == tracked.side
                    and o.price == tracked.price
                    and o.size == tracked.qty
                ):
                    logger.warning(
                        "[sg] RECOVER_UNKNOWN: cid=%s matched oid=%s",
                        tracked.client_order_id, o.id,
                    )
                    self._tracker.confirm(tracked.client_order_id, o.id)
                    self._session_oids.add(o.id)
                    tracked_ids.add(o.id)
                    matched = True
                    break
            if not matched and age > 30.0:
                logger.warning(
                    "[sg] EXPIRE_UNKNOWN: cid=%s age=%.1fs — not on exchange",
                    tracked.client_order_id, age,
                )
                tracked.status = "cancelled"

        # Expire stale pending orders
        for tracked in self._tracker.get_all_active():
            if tracked.exchange_order_id is not None or tracked.status != "pending":
                continue
            if (now - tracked.created_at) > 30.0:
                logger.warning(
                    "[sg] EXPIRE_PENDING: cid=%s age=%.1fs",
                    tracked.client_order_id, now - tracked.created_at,
                )
                tracked.status = "cancelled"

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

    # ------------------------------------------------------------------
    # State report hook — stale price guard (override)
    # ------------------------------------------------------------------

    async def _on_state_report(self) -> None:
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

    # ------------------------------------------------------------------
    # Price calculation
    # ------------------------------------------------------------------

    def _calculate_order_prices(self) -> tuple[Decimal | None, Decimal | None]:
        """Calculate buy and sell prices based on grid center and spacing."""
        if self._config.spacing_bps == Decimal("-1"):
            # Join BBA — passive maker behind BBO, never enters the spread.
            # When spread > 1 tick: place 1 tick behind BBO for safety.
            # When spread <= 1 tick (no spread): join queue at BBO as fallback.
            spread = self._best_ask - self._best_bid
            if spread > self._tick_size:
                buy_price = self._best_bid - self._tick_size
                sell_price = self._best_ask + self._tick_size
            else:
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

        if buy_price and self._can_afford_order(buy_price, size, OrderSide.BUY):
            await self._place_tracked_order(
                OrderSide.BUY, buy_price, size, "entry",
                taker=self._is_taker,
            )

        if sell_price and self._can_afford_order(sell_price, size, OrderSide.SELL):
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
        if not hasattr(self, '_last_requote_debug') or now - self._last_requote_debug > 30.0:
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
            elif not self._is_taker:
                # Price changed — need to cancel and re-place (maker only).
                # Taker FOK orders fill instantly; if still "open" in tracker,
                # it means WS fill hasn't arrived yet — don't cancel+replace.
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
            elif not self._is_taker:
                for t in sell_entries:
                    if t.price != new_sell:
                        need_sell_action = True
                        break

        size = self._config.order_size

        # Pre-check margin: skip if no orders to cancel AND can't afford new one
        if need_buy_action and not buy_entries and not self._can_afford_order(new_buy or _ZERO, size, OrderSide.BUY):
            need_buy_action = False
        if need_sell_action and not sell_entries and not self._can_afford_order(new_sell or _ZERO, size, OrderSide.SELL):
            need_sell_action = False

        if not need_buy_action and not need_sell_action:
            # Taker mode: FOK orders complete instantly but stay in tracker
            # as filled/cancelled.  Periodically clean them up.
            if self._is_taker and len(all_orders) > 4:
                self._tracker.clear_filled_and_cancelled()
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
            if self._can_afford_order(new_buy, size, OrderSide.BUY):
                await self._place_tracked_order(
                    OrderSide.BUY, new_buy, size, "entry",
                    taker=self._is_taker,
                )

        if need_sell_action:
            for t in sell_entries:
                await self._cancel_tracked_order(t)
            self._tracker.clear_filled_and_cancelled()
            if self._can_afford_order(new_sell, size, OrderSide.SELL):
                await self._place_tracked_order(
                    OrderSide.SELL, new_sell, size, "entry",
                    taker=self._is_taker,
                )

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

        # Taker mode: FOK fills arrive as many partials (e.g. 18×0.004 for
        # a 0.072 order).  Wait until the tracker marks the order fully
        # filled, then place ONE counter for the full qty.
        if self._is_taker and tracked.status != "filled":
            return

        # Counter-order qty: full order size in taker, individual fill in maker
        counter_qty = tracked.qty if self._is_taker else fill.size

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
            # Maker: place N ticks from fill price
            exit_offset = self._tick_size * self._config.exit_offset_ticks
            if fill.side == OrderSide.BUY:
                counter_price = fill.price + exit_offset
                counter_side = OrderSide.SELL
            else:
                counter_price = fill.price - exit_offset
                counter_side = OrderSide.BUY

        # Margin check — can we afford the counter order?
        if not self._can_afford_order(counter_price, counter_qty, counter_side):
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

        # In taker mode (FOK), exits fill instantly — nothing on book to amend.
        # In maker mode, try to amend existing exit at same price to avoid duplicates.
        if not self._is_taker:
            existing_exit = self._find_active_exit(counter_side, counter_price)
            if existing_exit and existing_exit.exchange_order_id:
                new_size = (existing_exit.qty - existing_exit.filled_qty) + counter_qty
                try:
                    await self._connector.amend_order(
                        existing_exit.exchange_order_id,
                        OrderAmend(size=new_size),
                    )
                    existing_exit.qty = existing_exit.filled_qty + new_size
                    logger.warning(
                        "[sg] AMEND exit: id=%s price=%s size %s -> %s",
                        existing_exit.exchange_order_id, counter_price,
                        existing_exit.qty - counter_qty, existing_exit.qty,
                    )
                    return
                except Exception as exc:
                    # Order gone from exchange — clean up tracker
                    err = str(exc).lower()
                    if "not found" in err:
                        self._tracker.on_cancel(existing_exit.exchange_order_id)
                    logger.warning(
                        "[sg] Amend failed, placing new exit: %s", exc,
                    )

        await self._place_tracked_order(
            counter_side, counter_price, counter_qty, "exit",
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
        state_val = self._sm.state.value
        result: dict[str, Any] = {
            "strategy_type": "spread_grid",
            "state": state_val,
            "status": state_val,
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
        if self._fatal_error:
            result["error"] = self._fatal_error
        return result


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
