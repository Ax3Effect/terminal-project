"""Hedged MM — maker on A, instant hedge on B.

Two phases with adaptive pacing:

Phase 1 — OI Buildup (first 5% of session):
  Accumulate target OI on A, hedging each fill on B.
  Escalates if behind schedule: larger orders, price at mid, 1s reprice.

Phase 2 — Volume Churn (remaining 95%):
  Round-trip trades (sell→buy→sell…) to generate volume.
  Adapts pace to hit volume target by session end.

Urgency system:
  urgency = time_consumed% / progress%
  > 1.5 → moderate: improve bid/ask by spread/4, 2x size
  > 3.0 → high: improve by spread/2, 3x size, fast reprice
  > 5.0 → critical: best +1 tick (never crosses spread), 5x size, 1s reprice
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
)
from app.observability import (
    observe_hedged_mm_fill_wait,
    record_hedged_mm_ws_fill_event,
)

logger = logging.getLogger(__name__)

_ZERO = Decimal("0")
_TWO = Decimal("2")

# Urgency thresholds
_URGENT = 1.5
_VERY_URGENT = 3.0
_CRITICAL = 5.0


# ---------------------------------------------------------------------------
# Config & State
# ---------------------------------------------------------------------------


@dataclass
class HedgedMMConfig:
    market_a: str
    market_b: str
    target_volume_notional: Decimal
    target_oi_notional: Decimal
    session_hours: float
    order_size: Decimal | None = None
    min_order_size: Decimal | None = None
    tick_size: Decimal = Decimal("0.1")
    margin: Decimal | None = None         # allocated margin for the strategy
    stop_loss_pct: float = 75.0           # stop when total cost eats this % of margin
    buildup_time_pct: float = 0.05      # 5% of session for OI buildup
    cooldown_seconds: float = 2.0
    buildup_side: str = "buy"           # "buy" (long) or "sell" (short)
    max_consecutive_errors: int = 10
    hedge_max_retries: int = 5
    fill_poll_interval: float = 0.5
    unwind_timeout: float = 60.0


@dataclass
class _Ticker:
    bid: Decimal
    ask: Decimal
    mid: Decimal


@dataclass
class _State:
    position_a: Decimal = _ZERO
    position_b: Decimal = _ZERO
    volume_a: float = 0.0
    volume_b: float = 0.0
    phase: str = "buildup"
    ticker_a: _Ticker | None = None
    ticker_b: _Ticker | None = None
    cycle: int = 0
    seen_fill_ids_a: set[str] = field(default_factory=set)
    consecutive_errors: int = 0
    consecutive_no_fills: int = 0
    # Cost tracking — spread + fees reduce the user's allocated margin
    total_spread_cost: Decimal = _ZERO   # cumulative A↔B spread cost
    total_fees_a: Decimal = _ZERO        # cumulative maker fees
    total_fees_b: Decimal = _ZERO        # cumulative taker fees
    last_fill_price_a: Decimal = _ZERO
    # WebSocket fill stream
    fill_queue: asyncio.Queue[OrderFill | tuple[str, str]] = field(
        default_factory=asyncio.Queue
    )
    ws_active: bool = False
    pending_order_id: str | None = None
    tracked_order_ids_a: set[str] = field(default_factory=set)


# ---------------------------------------------------------------------------
# Urgency system — drives all adaptive behaviour
# ---------------------------------------------------------------------------


def _urgency(elapsed: float, deadline: float, done: float, target: float) -> float:
    """Ratio of time consumed vs progress made.  >1 = behind schedule."""
    if target <= 0 or done >= target:
        return 0.0
    time_pct = min(elapsed / deadline, 1.0) if deadline > 0 else 1.0
    progress_pct = done / target
    if progress_pct < 0.001:
        return max(time_pct * 10, 1.0)
    return time_pct / progress_pct


def _adaptive_fill_timeout(urg: float) -> float:
    if urg >= _CRITICAL:
        return 1.0
    if urg >= _VERY_URGENT:
        return 2.0
    if urg >= _URGENT:
        return 4.0
    return 6.0


def _adaptive_cooldown(base: float, urg: float) -> float:
    if urg >= _CRITICAL:
        return 0.3
    if urg >= _VERY_URGENT:
        return max(base * 0.25, 0.5)
    if urg >= _URGENT:
        return max(base * 0.5, 0.8)
    return base


def _adaptive_size_multiplier(urg: float) -> Decimal:
    if urg >= _CRITICAL:
        return Decimal("5")
    if urg >= _VERY_URGENT:
        return Decimal("3")
    if urg >= _URGENT:
        return Decimal("2")
    return Decimal("1")


# ---------------------------------------------------------------------------
# Price computation — higher urgency → more aggressive placement
# ---------------------------------------------------------------------------


def _maker_price(
    ticker: _Ticker, side: OrderSide, urg: float, tick_size: Decimal,
) -> Decimal:
    bid, ask = ticker.bid, ticker.ask
    spread = ask - bid if ask > bid else _ZERO

    if side == OrderSide.BUY:
        if urg >= _CRITICAL:
            price = bid + tick_size
        elif urg >= _VERY_URGENT:
            price = bid + spread / _TWO
        elif urg >= _URGENT:
            price = bid + max(spread / Decimal("4"), tick_size)
        else:
            return bid  # Normal: join queue
        # If would cross spread, fall back to best bid
        return price if price < ask else bid
    else:
        if urg >= _CRITICAL:
            price = ask - tick_size
        elif urg >= _VERY_URGENT:
            price = ask - spread / _TWO
        elif urg >= _URGENT:
            price = ask - max(spread / Decimal("4"), tick_size)
        else:
            return ask  # Normal: join queue
        # If would cross spread, fall back to best ask
        return price if price > bid else ask


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


async def _fetch_ticker(connector: ExchangeConnector, market: str) -> _Ticker:
    t = await connector.get_ticker(market)
    bid = t.bid or t.last_price
    ask = t.ask or t.last_price
    return _Ticker(bid=bid, ask=ask, mid=(bid + ask) / _TWO)


async def _get_position(connector: ExchangeConnector, market: str) -> Decimal:
    for p in await connector.get_positions():
        if p.market == market:
            sign = Decimal("1") if p.side == OrderSide.BUY else Decimal("-1")
            return p.size * sign
    return _ZERO


# ---------------------------------------------------------------------------
# Order placement
# ---------------------------------------------------------------------------


async def _place_maker(
    connector: ExchangeConnector,
    config: HedgedMMConfig,
    state: _State,
    side: OrderSide,
    size: Decimal,
    price: Decimal,
) -> str | None:
    if price <= _ZERO or size <= _ZERO:
        logger.debug("[hmm] #%d skip maker: price=%s size=%s", state.cycle, price, size)
        return None

    request = OrderRequest(
        market=config.market_a,
        side=side,
        order_type=OrderType.POST_ONLY,
        price=price,
        size=size,
        client_order_id=uuid.uuid4().hex[:16],
        post_only=True,
    )
    try:
        order = await connector.place_order(request)
        logger.info("[hmm] #%d MAKER %s %s @ %s (id=%s)",
                    state.cycle, side.value, size, price, order.id)
        return order.id
    except Exception as exc:
        err = str(exc).lower()
        if "post" in err and "only" in err:
            logger.info("[hmm] #%d PostOnly rejected (would cross)", state.cycle)
        elif "size" in err and ("small" in err or "minimum" in err or "below" in err):
            logger.warning("[hmm] #%d Size rejected: %s (%s)", state.cycle, size, exc)
        else:
            logger.warning("[hmm] #%d Maker error: %s", state.cycle, exc)
        return None


async def _wait_for_fill(
    connector: ExchangeConnector,
    config: HedgedMMConfig,
    state: _State,
    order_id: str,
    timeout: float,
) -> Decimal:
    wait_started_at = time.monotonic()
    start = wait_started_at
    filled = _ZERO
    result = "timeout"

    while time.monotonic() - start < timeout:
        await asyncio.sleep(config.fill_poll_interval)

        try:
            fills = await connector.get_fills(market=config.market_a)
        except Exception as exc:
            logger.warning("[hmm] get_fills: %s", exc)
            continue

        for f in fills:
            if f.order_id != order_id or f.id in state.seen_fill_ids_a:
                continue
            state.seen_fill_ids_a.add(f.id)
            filled += f.size
            sign = f.size if f.side == OrderSide.BUY else -f.size
            state.position_a += sign
            state.volume_a += float(f.size * f.price)
            state.last_fill_price_a = f.price
            if f.fee_paid:
                state.total_fees_a += f.fee_paid
            logger.info("[hmm] #%d FILL A: %s %s @ %s fee=%s",
                        state.cycle, f.side.value, f.size, f.price,
                        f.fee_paid or "0")

        if filled > _ZERO:
            result = "filled"
            break

        # Order vanished? Final fill check for race condition.
        try:
            open_orders = await connector.get_open_orders(market=config.market_a)
            if not any(o.id == order_id for o in open_orders):
                try:
                    for f in await connector.get_fills(market=config.market_a):
                        if f.order_id == order_id and f.id not in state.seen_fill_ids_a:
                            state.seen_fill_ids_a.add(f.id)
                            filled += f.size
                            sign = f.size if f.side == OrderSide.BUY else -f.size
                            state.position_a += sign
                            state.volume_a += float(f.size * f.price)
                            state.last_fill_price_a = f.price
                            if f.fee_paid:
                                state.total_fees_a += f.fee_paid
                            logger.info("[hmm] #%d FILL A (late): %s %s @ %s fee=%s",
                                        state.cycle, f.side.value, f.size, f.price,
                                        f.fee_paid or "0")
                except Exception:
                    pass
                if filled > _ZERO:
                    result = "filled"
                else:
                    result = "terminal"
                break
        except Exception:
            pass

    observe_hedged_mm_fill_wait(
        mode="rest",
        result=result,
        duration_seconds=time.monotonic() - wait_started_at,
    )
    return filled


async def _place_hedge(
    connector: ExchangeConnector,
    config: HedgedMMConfig,
    state: _State,
    side: OrderSide,
    size: Decimal,
    fill_price_a: Decimal = _ZERO,
) -> Decimal:
    if size <= _ZERO:
        return _ZERO

    request = OrderRequest(
        market=config.market_b,
        side=side,
        order_type=OrderType.MARKET,
        size=size,
        client_order_id=uuid.uuid4().hex[:16],
    )
    mid_b = state.ticker_b.mid if state.ticker_b else _ZERO

    for attempt in range(config.hedge_max_retries):
        try:
            order = await connector.place_order(request)
            filled = order.filled_size or size
            sign = filled if side == OrderSide.BUY else -filled
            state.position_b += sign
            state.volume_b += float(filled * mid_b)

            # Track spread cost: |fill_price_a - mid_b| per unit
            if fill_price_a > _ZERO and mid_b > _ZERO:
                spread_cost = abs(fill_price_a - mid_b) * filled
                state.total_spread_cost += spread_cost
                logger.info("[hmm] #%d spread_cost: this=%s total=%s",
                            state.cycle, spread_cost, state.total_spread_cost)

            # Fetch fills from B to get actual fees
            try:
                b_fills = await connector.get_fills(market=config.market_b)
                for f in b_fills:
                    if f.order_id == order.id and f.fee_paid:
                        state.total_fees_b += f.fee_paid
            except Exception:
                pass

            total_cost = state.total_spread_cost + state.total_fees_a + state.total_fees_b
            logger.info("[hmm] #%d HEDGE %s %s (filled=%s) cost: spread=%s fees_a=%s fees_b=%s total=%s",
                        state.cycle, side.value, size, filled,
                        state.total_spread_cost, state.total_fees_a,
                        state.total_fees_b, total_cost)
            return filled
        except Exception as exc:
            logger.warning("[hmm] Hedge attempt %d: %s", attempt, exc)
            if attempt < config.hedge_max_retries - 1:
                await asyncio.sleep(0.5)

    return _ZERO


async def _cancel_order(connector: ExchangeConnector, order_id: str) -> None:
    try:
        await connector.cancel_order(order_id)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# WebSocket fill listener
# ---------------------------------------------------------------------------


async def _ws_fill_listener(
    connector: ExchangeConnector,
    config: HedgedMMConfig,
    state: _State,
    stop_event: asyncio.Event,
) -> None:
    """Background task: stream fills via subscribe_account WebSocket.

    Fills matching ``state.pending_order_id`` are pushed into
    ``state.fill_queue`` for instant hedge triggering.
    """
    if not connector.get_capabilities().supports_ws_account:
        return

    state.ws_active = True
    logger.info("[hmm] WS fill listener started")
    try:
        async for update in connector.subscribe_account(config.market_a):
            if stop_event.is_set():
                return

            for fill in update.fills:
                record_hedged_mm_ws_fill_event(event="received")
                if fill.id in state.seen_fill_ids_a:
                    record_hedged_mm_ws_fill_event(event="dropped_duplicate")
                    continue
                if fill.order_id not in state.tracked_order_ids_a:
                    record_hedged_mm_ws_fill_event(event="dropped_untracked")
                    continue

                state.seen_fill_ids_a.add(fill.id)
                record_hedged_mm_ws_fill_event(event="accepted_tracked")
                sign = fill.size if fill.side == OrderSide.BUY else -fill.size
                state.position_a += sign
                state.volume_a += float(fill.size * fill.price)
                state.last_fill_price_a = fill.price
                if fill.fee_paid:
                    state.total_fees_a += fill.fee_paid
                logger.info(
                    "[hmm] #%d WS FILL: %s %s @ %s fee=%s (order=%s)",
                    state.cycle, fill.side.value, fill.size, fill.price,
                    fill.fee_paid or "0", fill.order_id,
                )
                await state.fill_queue.put(fill)

            # Track order cancellations/rejections so main loop can stop waiting
            for order in update.orders:
                if order.status not in (OrderStatus.OPEN, OrderStatus.PARTIAL):
                    state.tracked_order_ids_a.discard(order.id)
                    if state.pending_order_id and order.id == state.pending_order_id:
                        # Order is terminal (filled/cancelled/rejected) —
                        # push an order-bound sentinel so stale events are ignored.
                        record_hedged_mm_ws_fill_event(event="terminal_event")
                        await state.fill_queue.put(("terminal", order.id))

    except asyncio.CancelledError:
        return
    except Exception as exc:
        logger.warning("[hmm] WS fill listener error: %s", exc)
    finally:
        state.ws_active = False
        logger.info("[hmm] WS fill listener stopped")


async def _wait_for_fill_ws(
    state: _State,
    order_id: str,
    timeout: float,
) -> Decimal:
    """Wait for fills via the WebSocket queue. Returns total filled size."""
    wait_started_at = time.monotonic()
    filled = _ZERO
    deadline = time.monotonic() + timeout
    result = "timeout"

    state.pending_order_id = order_id

    try:
        # Loop until we find our fill or timeout
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                item = await asyncio.wait_for(
                    state.fill_queue.get(), timeout=remaining,
                )
            except asyncio.TimeoutError:
                break

            if isinstance(item, OrderFill):
                if item.order_id != order_id:
                    continue
                filled += item.size
                result = "filled"
                break  # Got a fill — drain partials below

            # Order-bound terminal sentinel (cancelled/rejected/filled elsewhere).
            if item[0] == "terminal" and item[1] == order_id:
                result = "terminal"
                break

        # Drain any additional partial fills already queued
        while True:
            try:
                item = state.fill_queue.get_nowait()
                if isinstance(item, OrderFill):
                    if item.order_id == order_id:
                        filled += item.size
            except asyncio.QueueEmpty:
                break
    finally:
        state.pending_order_id = None
        if filled > _ZERO:
            result = "filled"
        observe_hedged_mm_fill_wait(
            mode="ws",
            result=result,
            duration_seconds=time.monotonic() - wait_started_at,
        )

    return filled


# ---------------------------------------------------------------------------
# Reconciliation — fix drift between tracked and real positions
# ---------------------------------------------------------------------------


async def _reconcile(
    connector_a: ExchangeConnector,
    connector_b: ExchangeConnector,
    config: HedgedMMConfig,
    state: _State,
) -> None:
    try:
        real_a = await _get_position(connector_a, config.market_a)
        real_b = await _get_position(connector_b, config.market_b)
    except Exception as exc:
        logger.warning("[hmm] Reconcile fetch: %s", exc)
        return

    if real_a != state.position_a:
        logger.warning("[hmm] DRIFT A: tracked=%s real=%s", state.position_a, real_a)
        state.position_a = real_a
    if real_b != state.position_b:
        logger.warning("[hmm] DRIFT B: tracked=%s real=%s", state.position_b, real_b)
        state.position_b = real_b

    net = state.position_a + state.position_b
    if abs(net) > Decimal("0.0001"):
        hedge_side = OrderSide.SELL if net > _ZERO else OrderSide.BUY
        logger.warning("[hmm] RECONCILE net=%s → %s %s", net, hedge_side.value, abs(net))
        await _place_hedge(connector_b, config, state, hedge_side, abs(net))


# ---------------------------------------------------------------------------
# Close all positions at session end
# ---------------------------------------------------------------------------


async def _unwind(
    connector_a: ExchangeConnector,
    connector_b: ExchangeConnector,
    config: HedgedMMConfig,
    state: _State,
) -> None:
    """Unwind positions: limit close on A (repricing every 5s), market close on B."""
    logger.info("[hmm] UNWIND start")

    # 1. Cancel all open orders on A
    try:
        await connector_a.cancel_all(market=config.market_a)
    except Exception as exc:
        logger.warning("[hmm] cancel_all A: %s", exc)

    # 2. Refresh positions
    try:
        pos_a = await _get_position(connector_a, config.market_a)
    except Exception as exc:
        logger.warning("[hmm] unwind get_position A: %s", exc)
        pos_a = state.position_a

    # --- Close A with repricing limit order loop ---
    if abs(pos_a) > _ZERO:
        close_side = OrderSide.SELL if pos_a > _ZERO else OrderSide.BUY
        close_size = abs(pos_a)
        filled_a = _ZERO
        unwind_start = time.monotonic()
        reprice_interval = 5.0
        market_fallback_timeout = config.unwind_timeout

        while filled_a < close_size:
            elapsed = time.monotonic() - unwind_start
            remaining_size = close_size - filled_a

            # Fallback: market order after timeout
            if elapsed >= market_fallback_timeout:
                logger.info("[hmm] unwind A: limit timeout (%.0fs), market closing %s",
                            elapsed, remaining_size)
                try:
                    await connector_a.place_order(OrderRequest(
                        market=config.market_a,
                        side=close_side,
                        order_type=OrderType.MARKET,
                        size=remaining_size,
                        reduce_only=True,
                    ))
                except Exception as exc:
                    logger.error("[hmm] unwind market A failed: %s", exc)
                break

            # Escalating urgency: 0→1.5→3→5 over the timeout window
            urg = min(elapsed / market_fallback_timeout * _CRITICAL, _CRITICAL)

            try:
                ticker_a = await _fetch_ticker(connector_a, config.market_a)
            except Exception as exc:
                logger.warning("[hmm] unwind ticker A: %s", exc)
                await asyncio.sleep(1.0)
                continue

            price = _maker_price(ticker_a, close_side, urg, config.tick_size)
            order_id = await _place_maker(
                connector_a, config, state, close_side, remaining_size, price,
            )

            if order_id:
                state.tracked_order_ids_a.add(order_id)
                logger.info("[hmm] unwind A: limit %s %s @ %s (urg=%.1f, elapsed=%.0fs)",
                            close_side.value, remaining_size, price, urg, elapsed)
                # Wait for fill with reprice interval as timeout
                wait_time = min(reprice_interval, market_fallback_timeout - elapsed)
                if state.ws_active:
                    fill = await _wait_for_fill_ws(state, order_id, wait_time)
                else:
                    fill = await _wait_for_fill(
                        connector_a, config, state, order_id, wait_time,
                    )
                filled_a += fill
                await _cancel_order(connector_a, order_id)
                state.tracked_order_ids_a.discard(order_id)
            else:
                await asyncio.sleep(1.0)

        if filled_a > _ZERO:
            logger.info("[hmm] unwind A: total filled %s", filled_a)

        # Hedge A fills on B with market
        if filled_a > _ZERO:
            hedge_side = OrderSide.BUY if close_side == OrderSide.SELL else OrderSide.SELL
            await _place_hedge(connector_b, config, state, hedge_side, filled_a)

    # --- Close remaining B with market (taker) + reduce_only ---
    try:
        pos_b = await _get_position(connector_b, config.market_b)
    except Exception as exc:
        logger.warning("[hmm] unwind get_position B: %s", exc)
        pos_b = state.position_b

    if abs(pos_b) > _ZERO:
        close_side = OrderSide.SELL if pos_b > _ZERO else OrderSide.BUY
        try:
            await connector_b.place_order(OrderRequest(
                market=config.market_b,
                side=close_side,
                order_type=OrderType.MARKET,
                size=abs(pos_b),
                reduce_only=True,
            ))
            logger.info("[hmm] unwind B: %s %s", close_side.value, abs(pos_b))
        except Exception as exc:
            logger.error("[hmm] unwind B failed: %s", exc)


# ---------------------------------------------------------------------------
# State snapshot for runtime_state / UI
# ---------------------------------------------------------------------------


def _snapshot(
    state: _State, config: HedgedMMConfig, elapsed: float, urg: float,
) -> dict[str, Any]:
    total_vol = state.volume_a + state.volume_b
    target_vol = float(config.target_volume_notional)
    mid_a = float(state.ticker_a.mid) if state.ticker_a else 0.0
    oi = abs(float(state.position_a)) * mid_a
    target_oi = float(config.target_oi_notional)
    total_cost = state.total_spread_cost + state.total_fees_a + state.total_fees_b
    margin_used_pct = (
        float(total_cost / config.margin * 100) if config.margin and config.margin > 0
        else 0.0
    )
    return {
        "phase": state.phase,
        "position_a": str(state.position_a),
        "position_b": str(state.position_b),
        "oi_notional": f"{oi:.2f}",
        "oi_pct": f"{oi / target_oi * 100:.0f}" if target_oi > 0 else "0",
        "volume_done": f"{total_vol:.2f}",
        "volume_pct": f"{total_vol / target_vol * 100:.1f}" if target_vol > 0 else "0",
        "urgency": f"{urg:.1f}",
        "cycle": str(state.cycle),
        "elapsed": str(int(elapsed)),
        "no_fills": str(state.consecutive_no_fills),
        "fill_mode": "ws" if state.ws_active else "rest",
        "total_cost": str(total_cost),
        "spread_cost": str(state.total_spread_cost),
        "fees_a": str(state.total_fees_a),
        "fees_b": str(state.total_fees_b),
        "margin": str(config.margin) if config.margin else "none",
        "margin_used_pct": f"{margin_used_pct:.1f}",
        "stop_loss_pct": str(config.stop_loss_pct),
    }


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------


async def run_hedged_mm_strategy(
    connector_a: ExchangeConnector,
    connector_b: ExchangeConnector,
    config: HedgedMMConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    if stop_event is None:
        stop_event = asyncio.Event()

    state = _State()
    session_start = time.monotonic()
    session_seconds = config.session_hours * 3600
    session_end = session_start + session_seconds
    buildup_seconds = session_seconds * config.buildup_time_pct
    buildup_deadline = session_start + buildup_seconds

    target_oi = float(config.target_oi_notional)
    target_vol = float(config.target_volume_notional)
    last_reconcile = 0.0

    logger.info(
        "[hmm] START: A=%s B=%s oi=$%s vol=$%s session=%.1fh buildup=%.0fs",
        config.market_a, config.market_b,
        config.target_oi_notional, config.target_volume_notional,
        config.session_hours, buildup_seconds,
    )

    ws_task: asyncio.Task | None = None

    try:
        # Cancel any stale orders left from a previous run / restart
        try:
            await connector_a.cancel_all(market=config.market_a)
            logger.info("[hmm] Cancelled stale orders on A (%s)", config.market_a)
        except Exception as exc:
            logger.warning("[hmm] Could not cancel stale orders on A: %s", exc)

        # Initial prices
        state.ticker_a = await _fetch_ticker(connector_a, config.market_a)
        state.ticker_b = await _fetch_ticker(connector_b, config.market_b)
        logger.info("[hmm] Prices: A=%s B=%s", state.ticker_a.mid, state.ticker_b.mid)

        # Seed state from real exchange positions (survives restarts)
        try:
            state.position_a = await _get_position(connector_a, config.market_a)
            state.position_b = await _get_position(connector_b, config.market_b)
            logger.info(
                "[hmm] Initial positions: A=%s B=%s",
                state.position_a, state.position_b,
            )
        except Exception as exc:
            logger.warning("[hmm] Could not seed positions: %s", exc)

        # Fetch market info for tick_size / min_order_size
        try:
            markets = await connector_a.list_markets()
            market_info = next(
                (m for m in markets if m.symbol == config.market_a), None,
            )
            if market_info:
                if market_info.tick_size:
                    config.tick_size = market_info.tick_size
                if market_info.min_order_size:
                    config.min_order_size = market_info.min_order_size
                logger.info(
                    "[hmm] Market info: tick_size=%s min_order_size=%s",
                    config.tick_size, config.min_order_size,
                )
        except Exception as exc:
            logger.warning("[hmm] Could not fetch market info: %s", exc)

        # Start WS fill listener if connector supports it
        if connector_a.get_capabilities().supports_ws_account:
            ws_task = asyncio.create_task(
                _ws_fill_listener(connector_a, config, state, stop_event)
            )
            # Give the WS a moment to connect
            await asyncio.sleep(0.5)

        # Live order tracking — avoid cancel+replace when price hasn't moved
        live_order_id: str | None = None
        live_order_price: Decimal = _ZERO
        live_order_side: OrderSide = OrderSide.BUY

        while not stop_event.is_set():
            state.cycle += 1
            now = time.monotonic()
            elapsed = now - session_start
            total_vol = state.volume_a + state.volume_b

            # --- Exit conditions ---
            if now >= session_end:
                logger.info("[hmm] Session timeout (%.0fs)", elapsed)
                break
            if total_vol >= target_vol:
                logger.info("[hmm] Volume target reached: $%.2f", total_vol)
                break
            if config.margin and config.margin > _ZERO:
                total_cost = state.total_spread_cost + state.total_fees_a + state.total_fees_b
                margin_limit = config.margin * Decimal(str(config.stop_loss_pct)) / Decimal("100")
                if total_cost >= margin_limit:
                    logger.warning(
                        "[hmm] Margin stop: cost=%s limit=%s (%.0f%% of $%s margin)",
                        total_cost, margin_limit, config.stop_loss_pct, config.margin,
                    )
                    break

            # --- Refresh tickers ---
            try:
                state.ticker_a = await _fetch_ticker(connector_a, config.market_a)
                state.ticker_b = await _fetch_ticker(connector_b, config.market_b)
            except Exception as exc:
                logger.warning("[hmm] Ticker error: %s", exc)
                state.consecutive_errors += 1
                if state.consecutive_errors > config.max_consecutive_errors:
                    logger.error("[hmm] Too many errors, stopping")
                    break
                await asyncio.sleep(1.0)
                continue
            state.consecutive_errors = 0

            mid_a = state.ticker_a.mid
            if mid_a <= _ZERO:
                await asyncio.sleep(1.0)
                continue

            # --- Reconcile every 30s ---
            if now - last_reconcile > 30.0:
                await _reconcile(connector_a, connector_b, config, state)
                last_reconcile = now

            # --- Determine phase ---
            oi_notional = abs(float(state.position_a)) * float(mid_a)
            oi_reached = oi_notional >= target_oi

            # Allow extra 10% of session for late OI buildup
            buildup_window_over = now > buildup_deadline + session_seconds * 0.10

            if not oi_reached and not buildup_window_over:
                # ==================== PHASE 1: OI BUILDUP ====================
                state.phase = "buildup"
                buildup_elapsed = now - session_start
                urg = _urgency(buildup_elapsed, buildup_seconds, oi_notional, target_oi)

                # Order size: 10% of OI target, scaled by urgency
                base_size = (config.target_oi_notional * Decimal("0.10")) / mid_a
                order_size = base_size * _adaptive_size_multiplier(urg)

                # Don't overshoot — cap at remaining OI
                remaining_oi_tokens = max(
                    (Decimal(str(target_oi - oi_notional))) / mid_a,
                    _ZERO,
                )
                if order_size > remaining_oi_tokens and remaining_oi_tokens > _ZERO:
                    order_size = remaining_oi_tokens

                # User-specified minimum
                if config.order_size and config.order_size > order_size:
                    order_size = config.order_size

                maker_side = OrderSide.BUY if config.buildup_side == "buy" else OrderSide.SELL
                hedge_side = OrderSide.SELL if maker_side == OrderSide.BUY else OrderSide.BUY
                # Enforce min_order_size
                if config.min_order_size and order_size < config.min_order_size:
                    order_size = config.min_order_size

                fill_timeout = _adaptive_fill_timeout(urg)
                cooldown = _adaptive_cooldown(config.cooldown_seconds, urg)
                price = _maker_price(state.ticker_a, maker_side, urg, config.tick_size)

                logger.debug(
                    "[hmm] #%d BUILDUP urg=%.1f oi=$%.0f/$%.0f size=%s timeout=%.1f cd=%.1f",
                    state.cycle, urg, oi_notional, target_oi,
                    order_size, fill_timeout, cooldown,
                )

            else:
                # ==================== PHASE 2: VOLUME CHURN ====================
                state.phase = "churn"
                churn_start = max(buildup_deadline, session_start)
                churn_elapsed = now - churn_start
                churn_time = max(session_end - churn_start, 1.0)
                remaining_vol = max(target_vol - total_vol, 0.0)
                remaining_time = max(session_end - now, 1.0)
                urg = _urgency(churn_elapsed, churn_time, total_vol, target_vol)

                # Compute pace-based size:
                # each cycle = fill_timeout + cooldown ≈ cycle_time
                est_cycle = _adaptive_fill_timeout(urg) + _adaptive_cooldown(
                    config.cooldown_seconds, urg
                )
                remaining_cycles = max(remaining_time / est_cycle, 1.0)
                # Each fill generates 2x volume (A+B)
                pace_notional = Decimal(str(remaining_vol / remaining_cycles / 2))
                order_size = pace_notional / mid_a

                # Floor: at least 5% of OI target per order
                floor = (config.target_oi_notional * Decimal("0.05")) / mid_a
                if order_size < floor:
                    order_size = floor

                # Scale by urgency
                order_size = order_size * _adaptive_size_multiplier(urg)

                # Cap at OI target (don't build massive position)
                oi_target_tokens = config.target_oi_notional / mid_a
                if order_size > oi_target_tokens:
                    order_size = oi_target_tokens

                # User-specified minimum
                if config.order_size and config.order_size > order_size:
                    order_size = config.order_size

                # Enforce min_order_size
                if config.min_order_size and order_size < config.min_order_size:
                    order_size = config.min_order_size

                # Direction: churn around the OI target position
                if config.buildup_side == "buy":
                    # Long mode: position near +OI target → sell, else → buy
                    if state.position_a >= oi_target_tokens * Decimal("0.9"):
                        maker_side = OrderSide.SELL
                        hedge_side = OrderSide.BUY
                        order_size = min(order_size, state.position_a)
                        if config.min_order_size and state.position_a < config.min_order_size:
                            maker_side = OrderSide.BUY
                            hedge_side = OrderSide.SELL
                            order_size = max(order_size, config.min_order_size)
                    else:
                        maker_side = OrderSide.BUY
                        hedge_side = OrderSide.SELL
                        # Cap: don't overshoot OI target
                        room = max(oi_target_tokens - state.position_a, _ZERO)
                        if room > _ZERO and order_size > room:
                            order_size = room
                else:
                    # Short mode: position near -OI target → buy (close), else → sell
                    if state.position_a <= -(oi_target_tokens * Decimal("0.9")):
                        maker_side = OrderSide.BUY
                        hedge_side = OrderSide.SELL
                        order_size = min(order_size, abs(state.position_a))
                        if config.min_order_size and abs(state.position_a) < config.min_order_size:
                            maker_side = OrderSide.SELL
                            hedge_side = OrderSide.BUY
                            order_size = max(order_size, config.min_order_size)
                    else:
                        maker_side = OrderSide.SELL
                        hedge_side = OrderSide.BUY
                        # Cap: don't overshoot OI target (short = negative position)
                        room = max(oi_target_tokens - abs(state.position_a), _ZERO)
                        if room > _ZERO and order_size > room:
                            order_size = room

                fill_timeout = _adaptive_fill_timeout(urg)
                cooldown = _adaptive_cooldown(config.cooldown_seconds, urg)
                price = _maker_price(state.ticker_a, maker_side, urg, config.tick_size)

                logger.debug(
                    "[hmm] #%d CHURN urg=%.1f vol=$%.0f/$%.0f size=%s %s timeout=%.1f",
                    state.cycle, urg, total_vol, target_vol,
                    order_size, maker_side.value, fill_timeout,
                )

            # --- Emit state ---
            if on_state:
                on_state(_snapshot(state, config, elapsed, urg))

            # --- Place or keep maker order ---
            need_new_order = (
                live_order_id is None
                or price != live_order_price
                or maker_side != live_order_side
            )

            if need_new_order:
                if live_order_id is not None:
                    await _cancel_order(connector_a, live_order_id)
                    state.tracked_order_ids_a.discard(live_order_id)
                    live_order_id = None

                order_id = await _place_maker(
                    connector_a, config, state, maker_side, order_size, price,
                )
                if order_id is None:
                    state.consecutive_no_fills += 1
                    await asyncio.sleep(cooldown)
                    continue

                live_order_id = order_id
                state.tracked_order_ids_a.add(order_id)
                live_order_price = price
                live_order_side = maker_side

            # --- Wait for fill ---
            if state.ws_active:
                filled = await _wait_for_fill_ws(state, live_order_id, fill_timeout)
            else:
                filled = await _wait_for_fill(
                    connector_a, config, state, live_order_id, fill_timeout,
                )

            if filled > _ZERO:
                # --- Fill: cancel remainder, hedge, reset ---
                await _cancel_order(connector_a, live_order_id)
                state.tracked_order_ids_a.discard(live_order_id)
                live_order_id = None
                state.consecutive_no_fills = 0
                await _place_hedge(
                    connector_b, config, state, hedge_side, filled,
                    fill_price_a=state.last_fill_price_a,
                )
            else:
                state.consecutive_no_fills += 1
                # Check if order vanished (canceled externally / expired)
                if live_order_id is not None:
                    try:
                        open_orders = await connector_a.get_open_orders(
                            market=config.market_a,
                        )
                        if not any(o.id == live_order_id for o in open_orders):
                            state.tracked_order_ids_a.discard(live_order_id)
                            live_order_id = None
                    except Exception:
                        state.tracked_order_ids_a.discard(live_order_id)
                        live_order_id = None

            await asyncio.sleep(cooldown)

    except asyncio.CancelledError:
        logger.info("[hmm] Cancelled")
    except Exception as exc:
        logger.error("[hmm] Fatal: %s", exc, exc_info=True)
    finally:
        if ws_task is not None:
            ws_task.cancel()
            try:
                await ws_task
            except (asyncio.CancelledError, Exception):
                pass
        await _unwind(connector_a, connector_b, config, state)
        state.phase = "stopped"
        elapsed = time.monotonic() - session_start
        total_vol = state.volume_a + state.volume_b
        logger.info(
            "[hmm] DONE: vol=$%.2f pos_a=%s pos_b=%s cycles=%d elapsed=%ds",
            total_vol, state.position_a, state.position_b,
            state.cycle, int(elapsed),
        )
        if on_state:
            on_state(_snapshot(state, config, elapsed, 0.0))
