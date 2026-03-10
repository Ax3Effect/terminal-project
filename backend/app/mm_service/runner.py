from __future__ import annotations

import asyncio
import logging
import os
import socket
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from sqlmodel import Session, select

from app.core.db import engine
from app.exchanges.service import ExchangeService
from app.mm_service.strategies.avellaneda import (
    AvellanedaStoikovConfig,
    run_avellaneda_strategy,
)
from app.mm_service.strategies.grid import GridStrategyConfig, run_grid_strategy
from app.mm_service.strategies.range_grid import RangeGridConfig, run_range_grid_strategy
from app.mm_service.strategies.hedged_mm import HedgedMMConfig, run_hedged_mm_strategy
from app.mm_service.strategies.spread_grid import SpreadGridConfig, run_spread_grid_strategy
from app.mm_service.strategies.scale import ScaleConfig, run_scale_strategy
from app.mm_service.strategies.chase import ChaseConfig, run_chase_strategy
from app.mm_service.strategies.twap import TWAPConfig, run_twap_strategy
from app.mm_service.strategies.vwap import VWAPConfig, run_vwap_strategy
from app.mm_service.strategies.delta_neutral import DeltaNeutralConfig, run_delta_neutral_strategy
from app.models import (
    BotRun,
    BotStatus,
    Exchange,
    ExchangeCredential,
    RiskState,
    Strategy,
    StrategyLeg,
    StrategyStatus,
)
from app.observability import record_mm_run_status

logger = logging.getLogger(__name__)


def _record_run_status_metric(
    *, strategy_type: str, status: BotStatus | str, reason: str
) -> None:
    status_label = status.value if isinstance(status, BotStatus) else str(status)
    record_mm_run_status(
        strategy_type=strategy_type,
        status=status_label,
        reason=reason,
    )


@dataclass
class BotHandle:
    task: asyncio.Task[None]
    stop_event: asyncio.Event


_BOT_HANDLES: dict[uuid.UUID, BotHandle] = {}
_WORKER_ID = os.getenv("MM_BOT_WORKER_ID") or socket.gethostname()
_RUNTIME_STATE_DEBOUNCE_SECONDS = 0.25
_PROCESS_SHUTTING_DOWN = False


@dataclass
class RuntimeStateAccumulator:
    pending_state: dict[str, Any] = field(default_factory=dict)
    flush_event: asyncio.Event = field(default_factory=asyncio.Event)
    stop_requested: bool = False
    worker_task: asyncio.Task[None] | None = None


_RUNTIME_STATE_ACCUMULATORS: dict[uuid.UUID, RuntimeStateAccumulator] = {}


# NOTE: _sync_ variants do the actual DB work. They run in a thread pool via
# run_in_executor so they never block the asyncio event loop. Blocking the
# event loop stalls ALL WS feeds (orderbook, account, trades) — the bot
# trades on stale data for the duration of the DB commit (1-20 ms each time).


def _update_bot_status_sync(
    bot_run_id: uuid.UUID, status: BotStatus, error: str | None = None
) -> None:
    if _PROCESS_SHUTTING_DOWN and status in (BotStatus.STOPPED, BotStatus.ERROR):
        return
    with Session(engine) as session:
        bot_run = session.get(BotRun, bot_run_id)
        if not bot_run:
            return
        bot_run.status = status
        bot_run.worker_id = _WORKER_ID
        if status == BotStatus.RUNNING:
            bot_run.last_heartbeat_at = datetime.now(timezone.utc)
        if status == BotStatus.STOPPED:
            bot_run.stopped_at = datetime.now(timezone.utc)
        if error:
            bot_run.error_message = error
        session.add(bot_run)
        session.commit()


def _update_runtime_state_sync(bot_run_id: uuid.UUID, state: dict[str, Any]) -> None:
    with Session(engine) as session:
        bot_run = session.get(BotRun, bot_run_id)
        if not bot_run:
            return
        runtime_state = dict(bot_run.runtime_state or {})
        runtime_state.update(state)
        runtime_state["updated_at"] = datetime.now(timezone.utc).isoformat()
        bot_run.runtime_state = runtime_state
        session.add(bot_run)
        session.commit()


async def _update_bot_status(
    bot_run_id: uuid.UUID, status: BotStatus, error: str | None = None
) -> None:
    loop = asyncio.get_running_loop()
    await loop.run_in_executor(None, _update_bot_status_sync, bot_run_id, status, error)


async def _update_runtime_state(bot_run_id: uuid.UUID, state: dict[str, Any]) -> None:
    loop = asyncio.get_running_loop()
    await loop.run_in_executor(None, _update_runtime_state_sync, bot_run_id, state)


async def _runtime_state_worker(
    bot_run_id: uuid.UUID, accumulator: RuntimeStateAccumulator
) -> None:
    try:
        while True:
            await accumulator.flush_event.wait()
            accumulator.flush_event.clear()

            # Coalesce bursts from hot strategy loops into one DB write.
            await asyncio.sleep(_RUNTIME_STATE_DEBOUNCE_SECONDS)

            state_to_flush = dict(accumulator.pending_state)
            accumulator.pending_state.clear()
            if state_to_flush:
                try:
                    await _update_runtime_state(bot_run_id, state_to_flush)
                except Exception as exc:  # pragma: no cover - runtime guard
                    logger.warning("runtime state flush failed for %s: %s", bot_run_id, exc)

            if (
                accumulator.stop_requested
                and not accumulator.pending_state
                and not accumulator.flush_event.is_set()
            ):
                return
    except asyncio.CancelledError:
        return
    finally:
        current = _RUNTIME_STATE_ACCUMULATORS.get(bot_run_id)
        if current is accumulator:
            _RUNTIME_STATE_ACCUMULATORS.pop(bot_run_id, None)


def _queue_runtime_state_update(bot_run_id: uuid.UUID, state: dict[str, Any]) -> None:
    accumulator = _RUNTIME_STATE_ACCUMULATORS.get(bot_run_id)
    if accumulator is None:
        accumulator = RuntimeStateAccumulator()
        accumulator.worker_task = asyncio.create_task(
            _runtime_state_worker(bot_run_id, accumulator)
        )
        _RUNTIME_STATE_ACCUMULATORS[bot_run_id] = accumulator
    accumulator.pending_state.update(state)
    accumulator.flush_event.set()


async def _drain_runtime_state_updates(bot_run_id: uuid.UUID) -> None:
    accumulator = _RUNTIME_STATE_ACCUMULATORS.get(bot_run_id)
    if accumulator is None:
        return
    accumulator.stop_requested = True
    accumulator.flush_event.set()
    if accumulator.worker_task is not None and not accumulator.worker_task.done():
        try:
            await accumulator.worker_task
        except asyncio.CancelledError:
            pass


def mark_process_started() -> None:
    global _PROCESS_SHUTTING_DOWN
    _PROCESS_SHUTTING_DOWN = False


async def prepare_for_shutdown(grace_timeout_seconds: float = 10.0) -> None:
    global _PROCESS_SHUTTING_DOWN
    _PROCESS_SHUTTING_DOWN = True

    handles = list(_BOT_HANDLES.items())
    if not handles:
        return

    for _, handle in handles:
        handle.stop_event.set()

    tasks = [handle.task for _, handle in handles]
    done, pending = await asyncio.wait(tasks, timeout=grace_timeout_seconds)

    for task in pending:
        task.cancel()
    for task in pending:
        try:
            await task
        except asyncio.CancelledError:
            pass

    for bot_run_id, handle in handles:
        if handle.task.done():
            _BOT_HANDLES.pop(bot_run_id, None)


def _to_decimal(value: Any) -> Decimal | None:
    if value is None:
        return None
    try:
        return Decimal(str(value))
    except Exception:
        return None


def _build_mm_config(config: dict[str, Any]) -> GridStrategyConfig | None:
    market = config.get("market")
    order_size = _to_decimal(config.get("order_size"))
    if not market or not order_size:
        return None
    spacing_bps = _to_decimal(
        config.get("spacing_bps", config.get("price_offset_bps", 30))
    ) or Decimal("30")
    reprice_tolerance_bps = _to_decimal(config.get("reprice_tolerance_bps", 5)) or Decimal(
        "5"
    )
    price_increment = _to_decimal(config.get("price_increment"))
    return GridStrategyConfig(
        market=str(market),
        levels=int(config.get("levels", 6)),
        spacing_bps=spacing_bps,
        order_size=order_size,
        reprice_tolerance_bps=reprice_tolerance_bps,
        post_only=bool(config.get("post_only", True)),
        reduce_only=bool(config.get("reduce_only", False)),
        price_increment=price_increment,
        cooldown_seconds=float(config.get("cooldown_seconds", 8)),
    )


def _build_avellaneda_config(config: dict[str, Any]) -> AvellanedaStoikovConfig | None:
    market = config.get("market")
    order_size = _to_decimal(config.get("order_size"))
    max_position = _to_decimal(config.get("max_position"))
    gamma = _to_decimal(config.get("gamma"))
    max_drawdown = float(config.get("max_drawdown", 0))
    # In auto-risk mode, gamma can fall back to gamma_min
    if max_drawdown > 0:
        if not gamma or gamma <= 0:
            gamma = _to_decimal(config.get("gamma_min")) or Decimal("0.01")
    if not market or not order_size or not max_position or not gamma or gamma <= 0:
        return None
    return AvellanedaStoikovConfig(
        market=str(market),
        order_size=order_size,
        max_position=max_position,
        gamma=gamma,
        kappa=_to_decimal(config.get("kappa")) or Decimal("1.5"),
        min_spread_bps=_to_decimal(config.get("min_spread_bps")) or Decimal("5"),
        max_spread_bps=_to_decimal(config.get("max_spread_bps")) or Decimal("500"),
        post_only=bool(config.get("post_only", True)),
        reduce_only=bool(config.get("reduce_only", False)),
        price_increment=_to_decimal(config.get("price_increment")),
        cooldown_seconds=float(config.get("cooldown_seconds", 5)),
        max_consecutive_errors=int(config.get("max_consecutive_errors", 5)),
        horizon_hours=float(config.get("horizon_hours", 24)),
        reprice_threshold_bps=_to_decimal(config.get("reprice_threshold_bps")) or Decimal("2"),
        taper_start_pct=_to_decimal(config.get("taper_start_pct")) or Decimal("0.5"),
        fee_accounting=bool(config.get("fee_accounting", False)),
        filled_order_delay=float(config.get("filled_order_delay", 0)),
        order_levels=int(config.get("order_levels", 1)),
        level_spacing_bps=_to_decimal(config.get("level_spacing_bps")) or Decimal("10"),
        hanging_orders=bool(config.get("hanging_orders", False)),
        hanging_max_spread_bps=_to_decimal(config.get("hanging_max_spread_bps")) or Decimal("0"),
        dynamic_kappa=bool(config.get("dynamic_kappa", False)),
        kappa_window_seconds=float(config.get("kappa_window_seconds", 60)),
        order_optimization=bool(config.get("order_optimization", False)),
        use_websocket=bool(config.get("use_websocket", False)),
        decaying_t=bool(config.get("decaying_t", False)),
        warmup_samples=int(config.get("warmup_samples", 20)),
        min_horizon_hours=float(config.get("min_horizon_hours", 1.0)),
        ws_recalc_threshold_bps=float(config.get("ws_recalc_threshold_bps", 1.0)),
        panic_cancel_bps=float(config.get("panic_cancel_bps", 0)),
        max_drawdown=max_drawdown,
        session_duration_seconds=float(config.get("session_duration_seconds", 0)),
        gamma_min=_to_decimal(config.get("gamma_min")) or Decimal("0.01"),
        gamma_max=_to_decimal(config.get("gamma_max")) or Decimal("1.0"),
    )


def _build_range_grid_config(config: dict[str, Any]) -> RangeGridConfig | None:
    market = config.get("market")
    order_size = _to_decimal(config.get("order_size"))
    lower_price = _to_decimal(config.get("lower_price"))
    upper_price = _to_decimal(config.get("upper_price"))
    if not market or not order_size or not lower_price or not upper_price:
        return None
    return RangeGridConfig(
        market=str(market),
        order_size=order_size,
        lower_price=lower_price,
        upper_price=upper_price,
        num_levels=int(config.get("num_levels", 11)),
        stop_loss_lower=_to_decimal(config.get("stop_loss_lower")),
        stop_loss_upper=_to_decimal(config.get("stop_loss_upper")),
        margin=_to_decimal(config.get("margin")),
        margin_stop_pct=float(config.get("margin_stop_pct", 20)),
        tick_size=_to_decimal(config.get("tick_size")) or Decimal("0.1"),
        min_order_size=_to_decimal(config.get("min_order_size")),
        post_only=bool(config.get("post_only", True)),
        cooldown_seconds=float(config.get("cooldown_seconds", 2)),
        max_consecutive_errors=int(config.get("max_consecutive_errors", 10)),
        close_on_stop=bool(config.get("close_on_stop", True)),
        unwind_mode=str(config.get("unwind_mode", "MARKET")).upper(),
        unwind_limit_offset_bps=_to_decimal(config.get("unwind_limit_offset_bps")) or Decimal("50"),
        reconcile_interval_s=int(config.get("reconcile_interval_s", 60)),
        instance_id=config.get("instance_id"),
        leverage=_to_decimal(config.get("leverage")) or Decimal("1"),
        direction=str(config.get("direction", "RANGE")).upper(),
    )


def _build_hedged_mm_config(config: dict[str, Any]) -> HedgedMMConfig | None:
    market_a = config.get("market_a")
    market_b = config.get("market_b")
    target_volume = _to_decimal(config.get("target_volume_notional"))
    target_oi = _to_decimal(config.get("target_oi_notional"))
    session_hours = config.get("session_hours")
    if not market_a or not market_b or not target_volume or not target_oi or not session_hours:
        return None
    return HedgedMMConfig(
        market_a=str(market_a),
        market_b=str(market_b),
        target_volume_notional=target_volume,
        target_oi_notional=target_oi,
        session_hours=float(session_hours),
        order_size=_to_decimal(config.get("order_size")),
        min_order_size=_to_decimal(config.get("min_order_size")),
        tick_size=_to_decimal(config.get("tick_size")) or Decimal("0.1"),
        margin=_to_decimal(config.get("margin")),
        stop_loss_pct=float(config.get("stop_loss_pct", 75)),
        buildup_side=str(config.get("buildup_side", "buy")),
        cooldown_seconds=float(config.get("cooldown_seconds", 2)),
        unwind_timeout=float(config.get("unwind_timeout", 60)),
    )


def _build_spread_grid_config(config: dict[str, Any]) -> SpreadGridConfig | None:
    market = config.get("market")
    order_size = _to_decimal(config.get("order_size"))
    if not market or not order_size:
        return None
    # spacing_bps: allow -1 (Join BBA), so use _to_decimal directly
    spacing_raw = _to_decimal(config.get("spacing_bps"))
    spacing_bps = spacing_raw if spacing_raw is not None else Decimal("-1")
    return SpreadGridConfig(
        market=str(market),
        order_size=order_size,
        spacing_bps=spacing_bps,
        reset_threshold_bps=_to_decimal(config.get("reset_threshold_bps")) or Decimal("20"),
        min_spread_ticks=int(config.get("min_spread_ticks", 2)),
        chase_on_fill=bool(config.get("chase_on_fill", True)),
        margin_budget=_to_decimal(config.get("margin_budget")) or Decimal("50"),
        leverage=_to_decimal(config.get("leverage")) or Decimal("20"),
        session_stop_loss_usd=_to_decimal(config.get("session_stop_loss_usd")) or Decimal("50"),
        max_resets_per_minute=int(config.get("max_resets_per_minute", 5)),
        close_on_stop=bool(config.get("close_on_stop", True)),
        unwind_mode=str(config.get("unwind_mode", "MARKET")).upper(),
        unwind_limit_offset_bps=_to_decimal(config.get("unwind_limit_offset_bps")) or Decimal("50"),
        requote_interval_ms=int(config.get("requote_interval_ms", 200)),
        cooldown_after_reset_ms=int(config.get("cooldown_after_reset_ms", 1000)),
        reconcile_interval_s=int(config.get("reconcile_interval_s", 60)),
        max_consecutive_errors=int(config.get("max_consecutive_errors", 10)),
    )


def _build_scale_config(config: dict[str, Any]) -> ScaleConfig | None:
    market = config.get("market")
    side = config.get("side")
    total_qty = _to_decimal(config.get("total_qty"))
    price_from = _to_decimal(config.get("price_from"))
    price_to = _to_decimal(config.get("price_to"))
    if not market or not side or not total_qty or not price_from or not price_to:
        return None
    return ScaleConfig(
        market=str(market),
        side=str(side),
        total_qty=total_qty,
        price_from=price_from,
        price_to=price_to,
        num_orders=int(config.get("num_orders", 5)),
        distribution=str(config.get("distribution", "linear")),
        skew=_to_decimal(config.get("skew")) or Decimal("50"),
        post_only=bool(config.get("post_only", True)),
    )


def _build_chase_config(config: dict[str, Any]) -> ChaseConfig | None:
    market = config.get("market")
    side = config.get("side")
    total_qty = _to_decimal(config.get("total_qty"))
    if not market or not side or not total_qty:
        return None
    return ChaseConfig(
        market=str(market),
        side=str(side),
        total_qty=total_qty,
        chase_distance_bps=_to_decimal(config.get("chase_distance_bps")) or Decimal("1"),
        max_deviation_bps=_to_decimal(config.get("max_deviation_bps")) or Decimal("50"),
        retry_interval_ms=float(config.get("retry_interval_ms", 100)),
        post_only=bool(config.get("post_only", True)),
    )


def _build_twap_config(config: dict[str, Any]) -> TWAPConfig | None:
    market = config.get("market")
    side = config.get("side")
    total_qty = _to_decimal(config.get("total_qty"))
    if not market or not side or not total_qty:
        return None
    return TWAPConfig(
        market=str(market),
        side=str(side),
        total_qty=total_qty,
        duration_seconds=int(config.get("duration_seconds", 1800)),
        urgency_bps=_to_decimal(config.get("urgency_bps")) or Decimal("0"),
        num_slices=int(config.get("num_slices", 0)),
        randomize_pct=float(config.get("randomize_pct", 15.0)),
        limit_only=bool(config.get("limit_only", True)),
    )


def _build_vwap_config(config: dict[str, Any]) -> VWAPConfig | None:
    market = config.get("market")
    side = config.get("side")
    total_qty = _to_decimal(config.get("total_qty"))
    if not market or not side or not total_qty:
        return None
    return VWAPConfig(
        market=str(market),
        side=str(side),
        total_qty=total_qty,
        duration_seconds=int(config.get("duration_seconds", 1800)),
        urgency_bps=_to_decimal(config.get("urgency_bps")) or Decimal("0"),
        num_slices=int(config.get("num_slices", 0)),
        randomize_pct=float(config.get("randomize_pct", 15.0)),
        limit_only=bool(config.get("limit_only", True)),
        lookback_hours=float(config.get("lookback_hours", 4.0)),
        num_buckets=int(config.get("num_buckets", 20)),
        fallback_to_twap=bool(config.get("fallback_to_twap", True)),
    )


def _build_delta_neutral_config(config: dict[str, Any]) -> DeltaNeutralConfig | None:
    total_qty = _to_decimal(config.get("total_qty"))
    if not total_qty or total_qty <= Decimal("0"):
        return None
    leg_a_mode = str(config.get("leg_a_mode", "taker")).strip().lower()
    leg_b_mode = str(config.get("leg_b_mode", "taker")).strip().lower()
    if leg_a_mode not in {"maker", "taker"} or leg_b_mode not in {"maker", "taker"}:
        return None
    maker_limit_offset_bps = _to_decimal(config.get("maker_limit_offset_bps"))
    if maker_limit_offset_bps is None:
        maker_limit_offset_bps = Decimal("1")
    if maker_limit_offset_bps < Decimal("0"):
        return None
    try:
        maker_timeout_seconds = float(config.get("maker_timeout_seconds", 30))
    except (TypeError, ValueError):
        return None
    if maker_timeout_seconds <= 0:
        return None
    return DeltaNeutralConfig(
        total_qty=total_qty,
        leg_a_mode=leg_a_mode,
        leg_b_mode=leg_b_mode,
        maker_limit_offset_bps=maker_limit_offset_bps,
        maker_timeout_seconds=maker_timeout_seconds,
        unwind_on_partial=bool(config.get("unwind_on_partial", True)),
    )


async def _heartbeat_loop(bot_run_id: uuid.UUID, stop_event: asyncio.Event) -> None:
    while not stop_event.is_set():
        try:
            await _update_bot_status(bot_run_id, BotStatus.RUNNING)
        except Exception as exc:  # pragma: no cover - runtime guard
            logger.warning("heartbeat update failed for %s: %s", bot_run_id, exc)
        await asyncio.sleep(10)


async def _bot_loop(bot_run_id: uuid.UUID, stop_event: asyncio.Event) -> None:
    exchange_service = ExchangeService()
    try:
        with Session(engine) as session:
            bot_run = session.get(BotRun, bot_run_id)
            if not bot_run:
                return
            strategy = session.get(Strategy, bot_run.strategy_id)
            if not strategy:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing strategy")
                return
            risk_state = session.exec(select(RiskState)).first()
            if risk_state and risk_state.kill_switch:
                bot_run.status = BotStatus.STOPPED
                bot_run.error_message = "Kill switch active"
                bot_run.stopped_at = datetime.now(timezone.utc)
                strategy.status = StrategyStatus.PAUSED
                strategy.updated_at = datetime.now(timezone.utc)
                session.add(bot_run)
                session.add(strategy)
                session.commit()
                return
            has_legs = (
                session.exec(select(StrategyLeg).where(StrategyLeg.strategy_id == strategy.id))
                .first()
                is not None
            )
            strategy_config = strategy.config or {}
            dry_run = bool(strategy_config.get("dry_run", False))
            strategy_type = (strategy.strategy_type or "grid").lower()
            exchange = session.get(Exchange, strategy.exchange_id)
            if not exchange:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing exchange")
                return
            credential: ExchangeCredential | None = None
            requires_strategy_credential = not (
                strategy_type in ("hedged_mm", "delta_neutral") and has_legs
            )
            if requires_strategy_credential:
                credential_statement = (
                    select(ExchangeCredential)
                    .where(ExchangeCredential.user_id == strategy.user_id)
                    .where(ExchangeCredential.exchange_id == exchange.id)
                )
                if strategy.credential_id:
                    credential_statement = credential_statement.where(
                        ExchangeCredential.id == strategy.credential_id
                    )
                credential = session.exec(credential_statement).first()
                if not credential:
                    await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                    return

        if dry_run:
            await _heartbeat_loop(bot_run_id, stop_event)
            return

        if strategy_type == "hedged_mm" and has_legs:
            await _run_hedged_mm(
                bot_run_id, stop_event, exchange_service, strategy, strategy_config
            )
        elif strategy_type == "delta_neutral" and has_legs:
            await _run_delta_neutral(
                bot_run_id, stop_event, exchange_service, strategy, strategy_config
            )
        elif has_legs:
            _record_run_status_metric(
                strategy_type=strategy_type,
                status=BotStatus.ERROR,
                reason="unsupported_strategy_legs",
            )
            await _update_bot_status(bot_run_id, BotStatus.ERROR, "Strategy legs not supported")
            return
        elif strategy_type in ("hedged_mm", "delta_neutral"):
            _record_run_status_metric(
                strategy_type=strategy_type,
                status=BotStatus.ERROR,
                reason="missing_strategy_legs",
            )
            await _update_bot_status(
                bot_run_id, BotStatus.ERROR, f"{strategy_type} requires strategy legs"
            )
            return
        elif strategy_type == "avellaneda":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            as_config = _build_avellaneda_config(strategy_config)
            if as_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_avellaneda_strategy(
                        connector,
                        as_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "range_grid":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            rg_config = _build_range_grid_config(strategy_config)
            if rg_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            _queue_runtime_state_update(
                bot_run_id,
                {
                    "strategy_type": "range_grid",
                    "status": "initializing",
                    "state": "initializing",
                },
            )
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_range_grid_strategy(
                        connector,
                        rg_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "spread_grid":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            sg_config = _build_spread_grid_config(strategy_config)
            if sg_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_spread_grid_strategy(
                        connector,
                        sg_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "scale":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            sc_config = _build_scale_config(strategy_config)
            if sc_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_scale_strategy(
                        connector,
                        sc_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "chase":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            ch_config = _build_chase_config(strategy_config)
            if ch_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_chase_strategy(
                        connector,
                        ch_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "twap":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            tw_config = _build_twap_config(strategy_config)
            if tw_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_twap_strategy(
                        connector,
                        tw_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "vwap":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            vw_config = _build_vwap_config(strategy_config)
            if vw_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_vwap_strategy(
                        connector,
                        vw_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        elif strategy_type == "grid":
            if credential is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Missing credentials")
                return
            mm_config = _build_mm_config(strategy_config)
            if mm_config is None:
                await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid strategy config")
                return
            heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
            try:
                async with exchange_service.connector_for_credential(
                    exchange.slug, credential
                ) as connector:
                    await run_grid_strategy(
                        connector,
                        mm_config,
                        stop_event=stop_event,
                        on_state=lambda state: _queue_runtime_state_update(
                            bot_run_id, state
                        ),
                    )
            except Exception as exc:  # pragma: no cover - runtime guard
                await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
                return
            finally:
                stop_event.set()
                heartbeat_task.cancel()
        else:
            _record_run_status_metric(
                strategy_type=strategy_type,
                status=BotStatus.ERROR,
                reason="strategy_not_implemented",
            )
            await _update_bot_status(
                bot_run_id,
                BotStatus.ERROR,
                f"Strategy not implemented: {strategy_type}",
            )
            return

        _record_run_status_metric(
            strategy_type=strategy_type,
            status=BotStatus.STOPPED,
            reason="completed",
        )
        await _update_bot_status(bot_run_id, BotStatus.STOPPED)
    except Exception as exc:  # pragma: no cover - runtime guard
        logger.error("run loop crashed for %s: %s", bot_run_id, exc, exc_info=True)
        await _update_bot_status(bot_run_id, BotStatus.ERROR, f"Runner crashed: {exc}")
    finally:
        await _drain_runtime_state_updates(bot_run_id)


async def _run_bot_task(bot_run_id: uuid.UUID, stop_event: asyncio.Event) -> None:
    try:
        await _bot_loop(bot_run_id, stop_event)
    finally:
        _BOT_HANDLES.pop(bot_run_id, None)


async def _run_hedged_mm(
    bot_run_id: uuid.UUID,
    stop_event: asyncio.Event,
    exchange_service: ExchangeService,
    strategy: Strategy,
    strategy_config: dict[str, Any],
) -> None:
    """Resolve legs and run hedged MM strategy with two connectors."""
    # Resolve legs from DB
    with Session(engine) as session:
        legs = list(
            session.exec(
                select(StrategyLeg).where(StrategyLeg.strategy_id == strategy.id)
            )
        )
        maker_leg = next((leg for leg in legs if leg.role == "maker"), None)
        taker_leg = next((leg for leg in legs if leg.role == "taker"), None)
        if not maker_leg or not taker_leg:
            _record_run_status_metric(
                strategy_type="hedged_mm",
                status=BotStatus.ERROR,
                reason="missing_maker_or_taker_leg",
            )
            await _update_bot_status(
                bot_run_id, BotStatus.ERROR, "hedged_mm needs maker and taker legs"
            )
            return
        if not maker_leg.credential_id or not taker_leg.credential_id:
            _record_run_status_metric(
                strategy_type="hedged_mm",
                status=BotStatus.ERROR,
                reason="missing_leg_credentials",
            )
            await _update_bot_status(
                bot_run_id, BotStatus.ERROR, "hedged_mm legs missing credentials"
            )
            return
        if maker_leg.credential_id == taker_leg.credential_id:
            _record_run_status_metric(
                strategy_type="hedged_mm",
                status=BotStatus.ERROR,
                reason="same_maker_taker_credential",
            )
            await _update_bot_status(
                bot_run_id,
                BotStatus.ERROR,
                "hedged_mm maker and taker credentials must differ",
            )
            return
        maker_market = str(maker_leg.market or "").strip()
        taker_market = str(taker_leg.market or "").strip()
        if not maker_market or not taker_market:
            _record_run_status_metric(
                strategy_type="hedged_mm",
                status=BotStatus.ERROR,
                reason="missing_leg_markets",
            )
            await _update_bot_status(
                bot_run_id,
                BotStatus.ERROR,
                "hedged_mm legs missing markets",
            )
            return

        maker_cred = session.get(ExchangeCredential, maker_leg.credential_id)
        taker_cred = session.get(ExchangeCredential, taker_leg.credential_id)
        maker_exchange = session.get(Exchange, maker_leg.exchange_id)
        taker_exchange = session.get(Exchange, taker_leg.exchange_id)

    if not maker_cred or not taker_cred or not maker_exchange or not taker_exchange:
        _record_run_status_metric(
            strategy_type="hedged_mm",
            status=BotStatus.ERROR,
            reason="missing_leg_credentials_or_exchange",
        )
        await _update_bot_status(
            bot_run_id, BotStatus.ERROR, "hedged_mm credentials or exchanges not found"
        )
        return

    # Legs are the source of truth for leg exchange/market routing.
    runtime_config = dict(strategy_config)
    runtime_config["market_a"] = maker_market
    runtime_config["market_b"] = taker_market
    hmm_config = _build_hedged_mm_config(runtime_config)
    if hmm_config is None:
        _record_run_status_metric(
            strategy_type="hedged_mm",
            status=BotStatus.ERROR,
            reason="invalid_runtime_config",
        )
        await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid hedged_mm config")
        return

    heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
    try:
        async with exchange_service.connector_for_credential(
            maker_exchange.slug, maker_cred
        ) as connector_a, exchange_service.connector_for_credential(
            taker_exchange.slug, taker_cred
        ) as connector_b:
            await run_hedged_mm_strategy(
                connector_a,
                connector_b,
                hmm_config,
                stop_event=stop_event,
                on_state=lambda state: _queue_runtime_state_update(
                    bot_run_id, state
                ),
            )
    except Exception as exc:  # pragma: no cover - runtime guard
        logger.error("hedged_mm error: %s", exc, exc_info=True)
        _record_run_status_metric(
            strategy_type="hedged_mm",
            status=BotStatus.ERROR,
            reason="runtime_exception",
        )
        await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
        return
    finally:
        stop_event.set()
        heartbeat_task.cancel()


async def _run_delta_neutral(
    bot_run_id: uuid.UUID,
    stop_event: asyncio.Event,
    exchange_service: ExchangeService,
    strategy: Strategy,
    strategy_config: dict[str, Any],
) -> None:
    """Resolve legs and run delta-neutral strategy with two connectors."""
    with Session(engine) as session:
        legs = list(
            session.exec(
                select(StrategyLeg).where(StrategyLeg.strategy_id == strategy.id)
            )
        )
        long_leg = next((l for l in legs if l.role in ("long", "maker")), None)
        short_leg = next((l for l in legs if l.role in ("short", "taker")), None)
        if not long_leg or not short_leg:
            await _update_bot_status(
                bot_run_id, BotStatus.ERROR, "delta_neutral needs long and short legs"
            )
            return
        if not long_leg.credential_id or not short_leg.credential_id:
            await _update_bot_status(
                bot_run_id, BotStatus.ERROR, "delta_neutral legs missing credentials"
            )
            return

        long_market = str(long_leg.market or "").strip()
        short_market = str(short_leg.market or "").strip()
        if not long_market or not short_market:
            await _update_bot_status(
                bot_run_id, BotStatus.ERROR, "delta_neutral legs missing markets"
            )
            return

        long_cred = session.get(ExchangeCredential, long_leg.credential_id)
        short_cred = session.get(ExchangeCredential, short_leg.credential_id)
        long_exchange = session.get(Exchange, long_leg.exchange_id)
        short_exchange = session.get(Exchange, short_leg.exchange_id)

    if not long_cred or not short_cred or not long_exchange or not short_exchange:
        await _update_bot_status(
            bot_run_id, BotStatus.ERROR, "delta_neutral credentials or exchanges not found"
        )
        return

    dn_config = _build_delta_neutral_config(strategy_config)
    if dn_config is None:
        await _update_bot_status(bot_run_id, BotStatus.ERROR, "Invalid delta_neutral config")
        return

    heartbeat_task = asyncio.create_task(_heartbeat_loop(bot_run_id, stop_event))
    try:
        async with exchange_service.connector_for_credential(
            long_exchange.slug, long_cred
        ) as connector_a, exchange_service.connector_for_credential(
            short_exchange.slug, short_cred
        ) as connector_b:
            await run_delta_neutral_strategy(
                connector_a,
                connector_b,
                dn_config,
                market_a=long_market,
                market_b=short_market,
                exchange_a=long_exchange.slug,
                exchange_b=short_exchange.slug,
                stop_event=stop_event,
                on_state=lambda state: _queue_runtime_state_update(
                    bot_run_id, state
                ),
            )
    except Exception as exc:  # pragma: no cover - runtime guard
        logger.error("delta_neutral error: %s", exc, exc_info=True)
        await _update_bot_status(bot_run_id, BotStatus.ERROR, str(exc))
        return
    finally:
        stop_event.set()
        heartbeat_task.cancel()


async def start_run(bot_run_id: uuid.UUID) -> None:
    existing = _BOT_HANDLES.get(bot_run_id)
    if existing is not None:
        if existing.task.done():
            _BOT_HANDLES.pop(bot_run_id, None)
        else:
            return
    if bot_run_id in _BOT_HANDLES:
        return
    stop_event = asyncio.Event()
    task = asyncio.create_task(_run_bot_task(bot_run_id, stop_event))
    _BOT_HANDLES[bot_run_id] = BotHandle(task=task, stop_event=stop_event)


async def recover_runs(stale_after_seconds: int = 30) -> None:
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=stale_after_seconds)
    with Session(engine) as session:
        runs = list(
            session.exec(select(BotRun).where(BotRun.status == BotStatus.RUNNING))
        )
    for run in runs:
        if run.id in _BOT_HANDLES:
            continue
        if run.worker_id not in (None, _WORKER_ID):
            if run.last_heartbeat_at and run.last_heartbeat_at > cutoff:
                continue
        await start_run(run.id)


async def stop_run(bot_run_id: uuid.UUID) -> None:
    handle = _BOT_HANDLES.get(bot_run_id)
    if not handle:
        return
    handle.stop_event.set()
    await handle.task
    _BOT_HANDLES.pop(bot_run_id, None)
