"""Range Grid Bot — Buy Low, Sell High in a fixed price corridor.

Places buy limit orders below current mid price and sell limit orders above
(when there is position to sell). On fill: places counter-order one grid step
away.

Boundary behaviour:
  Price < lower -> all buys filled -> full bag -> bot idles, waits.
  Price > upper -> all sells filled -> position 0 -> bot idles, waits.
  NO cancel / unwind on range exit -- just idle.

Stop loss (price-based): cancel_all + market close when mid hits user-specified
stop_loss_lower / stop_loss_upper.

Margin stop (emergency %): same unwind if total PnL loss exceeds
margin * margin_stop_pct / 100.

Architecture: inherits 5-task WS architecture from BaseGridStrategy
(orderbook WS + account WS + strategy loop + risk monitor + state reporter).
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    OrderFill,
    OrderSide,
)
from app.mm_service.strategies.base_grid import (
    _ZERO,
    BotState,
    TrackedOrder, StopSignal,
    _round_to_tick, _signed_position,
    BaseGridStrategy,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class RangeGridConfig:
    market: str
    order_size: Decimal
    lower_price: Decimal
    upper_price: Decimal
    num_levels: int = 11
    # Stop loss (price-based) -- full unwind when mid hits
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
    # Direction: "LONG" | "RANGE" | "SHORT"
    direction: str = "RANGE"
    # BaseGridStrategy compatibility
    close_on_stop: bool = True
    unwind_mode: str = "MARKET"
    unwind_limit_offset_bps: Decimal = Decimal("50")
    reconcile_interval_s: int = 60
    instance_id: str | None = None
    leverage: Decimal = Decimal("1")


# ---------------------------------------------------------------------------
# RangeGridStrategy — 5-task WS architecture via BaseGridStrategy
# ---------------------------------------------------------------------------


class RangeGridStrategy(BaseGridStrategy):

    _strategy_tag = "rg"

    def __init__(
        self,
        connector: ExchangeConnector,
        config: RangeGridConfig,
        stop_event: asyncio.Event,
        on_state: Callable[[dict[str, Any]], None] | None,
    ) -> None:
        super().__init__(connector, config, stop_event, on_state)
        self._grid_levels: list[Decimal] = []
        self._grid_step: Decimal = _ZERO
        self._min_level: Decimal = _ZERO
        self._max_level: Decimal = _ZERO
        self._virtual_grid_task: asyncio.Task | None = None

    # ------------------------------------------------------------------
    # Grid computation
    # ------------------------------------------------------------------

    def _compute_grid_levels(self) -> None:
        cfg = self._config
        if cfg.num_levels < 2:
            cfg.num_levels = 2
        self._grid_step = (
            (cfg.upper_price - cfg.lower_price) / Decimal(cfg.num_levels - 1)
        )
        self._grid_levels = [
            _round_to_tick(
                cfg.lower_price + self._grid_step * Decimal(i),
                self._tick_size,
            )
            for i in range(cfg.num_levels)
        ]
        self._min_level = self._grid_levels[0]
        self._max_level = self._grid_levels[-1]

    def _find_closest_level(self, price: Decimal) -> Decimal:
        return min(self._grid_levels, key=lambda lvl: abs(lvl - price))

    # ------------------------------------------------------------------
    # Initialization (override)
    # ------------------------------------------------------------------

    async def _initialize(self) -> None:
        await self._initialize_market()

        # Fallback to config values if exchange didn't provide
        if self._tick_size == Decimal("0.1") and self._config.tick_size != Decimal("0.1"):
            self._tick_size = self._config.tick_size
        if self._min_order_size == _ZERO and self._config.min_order_size:
            self._min_order_size = self._config.min_order_size

        self._compute_grid_levels()

        # Cancel stale orders from previous run
        n = await self._cancel_own_orders()
        if n:
            logger.warning("[rg:%s] Cancelled %d stale orders", self._prefix, n)

        # Validate
        if self._config.order_size < self._min_order_size:
            raise RuntimeError(
                f"order_size {self._config.order_size} < min_order_size {self._min_order_size}"
            )

        logger.info(
            "[rg] START: market=%s levels=%d step=%s range=[%s, %s] sl=[%s, %s]",
            self._config.market, self._config.num_levels, self._grid_step,
            self._config.lower_price, self._config.upper_price,
            self._config.stop_loss_lower, self._config.stop_loss_upper,
        )

        self._sm.transition(BotState.RUNNING)
        await self._place_initial_grid()
        # Virtual grid for LONG/SHORT
        if self._config.direction.upper() in ("LONG", "SHORT"):
            self._virtual_grid_task = asyncio.create_task(self._virtual_grid_loop())

    # ------------------------------------------------------------------
    # Initial grid placement
    # ------------------------------------------------------------------

    async def _place_initial_grid(self) -> None:
        mid = self._mid_price
        size = self._config.order_size
        direction = self._config.direction.upper()
        logger.info("[rg] Placing initial grid (%s): mid=%s pos=%s size=%s",
                    direction, mid, self._pnl.net_position, size)

        specs: list[tuple[OrderSide, Decimal, Decimal, str]] = []
        for level in self._grid_levels:
            if level < mid:
                if direction in ("RANGE", "LONG"):
                    specs.append((OrderSide.BUY, level, size, "entry"))
            elif level > mid:
                if direction in ("RANGE", "SHORT"):
                    specs.append((OrderSide.SELL, level, size, "entry"))

        await self._batch_place_tracked(specs)

    # ------------------------------------------------------------------
    # Virtual grid — LONG/SHORT level crossing
    # ------------------------------------------------------------------

    def _get_zone_index(self, price: Decimal) -> int:
        """Index of the largest grid level <= price. -1 if below all."""
        for i in range(len(self._grid_levels) - 1, -1, -1):
            if price >= self._grid_levels[i]:
                return i
        return -1

    def _has_active_order_at(self, side: OrderSide, price: Decimal) -> bool:
        """Check if there's an active order with given side and price."""
        return any(
            o.side == side and o.price == price
            for o in self._tracker.get_all_active()
        )

    async def _virtual_grid_loop(self) -> None:
        """Background loop: tracks price crossing virtual grid levels."""
        direction = self._config.direction.upper()
        last_zone = -1  # not yet initialized

        while not self._stop_event.is_set():
            await asyncio.sleep(0.5)

            if self._sm.state != BotState.RUNNING:
                continue

            mid = self._mid_price
            if mid == _ZERO:
                continue

            zone = self._get_zone_index(mid)

            if last_zone == -1:
                last_zone = zone
                continue

            try:
                if direction == "LONG" and zone > last_zone:
                    # Price moved UP through levels → BUY on crossed levels
                    for i in range(last_zone, zone):
                        if 0 <= i < len(self._grid_levels):
                            level = self._grid_levels[i]
                            if not self._has_active_order_at(OrderSide.BUY, level):
                                logger.info("[rg] Virtual grid: BUY at %s (price crossed up)", level)
                                await self._place_tracked_order(
                                    OrderSide.BUY, level, self._config.order_size,
                                    purpose="entry",
                                )
                    last_zone = zone

                elif direction == "SHORT" and zone < last_zone:
                    # Price moved DOWN through levels → SELL on crossed levels
                    for i in range(zone + 1, last_zone + 1):
                        if 0 <= i < len(self._grid_levels):
                            level = self._grid_levels[i]
                            if not self._has_active_order_at(OrderSide.SELL, level):
                                logger.info("[rg] Virtual grid: SELL at %s (price crossed down)", level)
                                await self._place_tracked_order(
                                    OrderSide.SELL, level, self._config.order_size,
                                    purpose="entry",
                                )
                    last_zone = zone
            except Exception as exc:
                logger.error("[rg] Virtual grid error: %s", exc, exc_info=True)

    # ------------------------------------------------------------------
    # Fill handling — ping-pong on grid levels (override)
    # ------------------------------------------------------------------

    async def _on_fill(self, fill: OrderFill, tracked: TrackedOrder) -> None:
        self._consecutive_errors = 0

        # Only place counter-order when fully filled
        if tracked.status != "filled":
            return

        fill_level = self._find_closest_level(fill.price)

        if fill.side == OrderSide.BUY:
            counter_price = _round_to_tick(
                fill_level + self._grid_step, self._tick_size,
            )
            if counter_price <= self._max_level:
                await self._place_tracked_order(
                    OrderSide.SELL, counter_price, self._config.order_size,
                    purpose="exit",
                )
        else:  # SELL
            counter_price = _round_to_tick(
                fill_level - self._grid_step, self._tick_size,
            )
            if counter_price >= self._min_level:
                await self._place_tracked_order(
                    OrderSide.BUY, counter_price, self._config.order_size,
                    purpose="entry",
                )

    # ------------------------------------------------------------------
    # Risk check — price stop loss + margin stop (override)
    # ------------------------------------------------------------------

    async def _on_risk_check(self) -> None:
        mid = self._mid_price
        cfg = self._config

        # Price-based stop loss
        if cfg.stop_loss_lower and mid <= cfg.stop_loss_lower:
            logger.warning("[rg] STOP LOSS: mid=%s <= sl_lower=%s", mid, cfg.stop_loss_lower)
            await self._signal_queue.put(StopSignal())
            return

        if cfg.stop_loss_upper and mid >= cfg.stop_loss_upper:
            logger.warning("[rg] STOP LOSS: mid=%s >= sl_upper=%s", mid, cfg.stop_loss_upper)
            await self._signal_queue.put(StopSignal())
            return

        # Margin stop (emergency %)
        if cfg.margin and cfg.margin > _ZERO:
            unrealized = _ZERO
            if self._pnl.net_position != _ZERO and mid > _ZERO:
                unrealized = self._pnl.net_position * (mid - self._pnl.avg_entry_price)
            total_pnl = self._pnl.realized_pnl + unrealized - self._pnl.total_fees
            loss_limit = (
                cfg.margin * Decimal(str(cfg.margin_stop_pct)) / Decimal("100")
            )
            if total_pnl < _ZERO and abs(total_pnl) > loss_limit:
                logger.warning("[rg] MARGIN STOP: pnl=%s limit=-%s", total_pnl, loss_limit)
                await self._signal_queue.put(StopSignal())
                return

    # ------------------------------------------------------------------
    # Runtime state for UI (override)
    # ------------------------------------------------------------------

    def _build_runtime_state(self) -> dict[str, Any]:
        unrealized = _ZERO
        if self._pnl.net_position != _ZERO and self._mid_price > _ZERO:
            unrealized = self._pnl.net_position * (
                self._mid_price - self._pnl.avg_entry_price
            )
        total_pnl = self._pnl.realized_pnl + unrealized - self._pnl.total_fees
        state_val = self._sm.state.value
        result: dict[str, Any] = {
            "strategy_type": "range_grid",
            "state": state_val,
            "status": state_val,
            "position": str(self._pnl.net_position),
            "avg_entry": str(self._pnl.avg_entry_price),
            "realized_pnl": str(self._pnl.realized_pnl),
            "unrealized_pnl": str(unrealized),
            "total_pnl": str(total_pnl),
            "total_fees": str(self._pnl.total_fees),
            "volume": str(self._pnl.total_volume),
            "num_fills": str(self._pnl.num_fills),
            "mid_price": str(self._mid_price),
            "active_orders": str(len(self._tracker.get_all_active())),
            "grid_step": str(self._grid_step),
            "num_levels": str(self._config.num_levels),
            "lower_price": str(self._config.lower_price),
            "upper_price": str(self._config.upper_price),
            "direction": self._config.direction.upper(),
        }
        if self._fatal_error:
            result["error"] = self._fatal_error
        return result


# ---------------------------------------------------------------------------
# Entry point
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
    strategy = RangeGridStrategy(connector, config, stop_event, on_state)
    await strategy.run()
