import uuid
from datetime import datetime, timezone
from decimal import ROUND_DOWN, Decimal
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import (
    MmBotError,
    get_account_snapshot,
    get_trade_history,
    start_run,
    stop_run,
)
from app.exchanges.catalog import get_exchange_seed
from app.exchanges.exceptions import ExchangeError
from app.exchanges.service import ExchangeService
from app.models import (
    BotRun,
    BotStatus,
    Exchange,
    ExchangeCredential,
    Message,
    RiskState,
    Strategy,
    StrategyCreate,
    StrategyLeg,
    StrategyLegCreate,
    StrategyLegPublic,
    StrategyPublic,
    StrategyStatus,
    StrategySummary,
    StrategyUpdate,
)
from app.observability import record_strategy_start_validation

router = APIRouter(prefix="/strategies", tags=["strategies"])


class QuickStartStrategy(BaseModel):
    exchange_slug: str
    market: str
    budget: Decimal = Field(gt=0)
    name: str | None = None
    template_key: str | None = None
    levels: int = Field(default=6, ge=2, le=12)
    spacing_bps: Decimal = Field(default=Decimal("25"), gt=0)
    post_only: bool = True
    reduce_only: bool = False
    credential_id: uuid.UUID | None = None
    auto_start: bool = True


class StrategyValidateRequest(BaseModel):
    exchange_slug: str
    strategy_type: str
    config: dict[str, Any] = Field(default_factory=dict)
    credential_id: uuid.UUID | None = None


class StrategyValidateResponse(BaseModel):
    ok: bool
    message: str | None = None


def _get_exchange_by_slug(session: SessionDep, slug: str) -> Exchange:
    exchange = session.exec(select(Exchange).where(Exchange.slug == slug)).first()
    if exchange:
        return exchange
    seed = get_exchange_seed(slug)
    if seed is None:
        raise HTTPException(status_code=404, detail="Unknown exchange")
    exchange = Exchange(
        slug=seed["slug"],
        name=seed["name"],
        status=seed["status"],
        base_url=seed["base_url"],
    )
    session.add(exchange)
    session.commit()
    session.refresh(exchange)
    return exchange


def _round_down(value: Decimal, increment: Decimal | None) -> Decimal:
    if not increment or increment <= 0:
        return value
    return (value / increment).to_integral_value(rounding=ROUND_DOWN) * increment


def _normalize_market(market: str) -> str:
    raw = (
        market.replace("/", "-")
        .replace("_", "-")
        .replace("-PERP", "")
        .replace("PERP", "")
        .strip()
    )
    # Canonical form: lowercase DEX prefix, uppercase rest (e.g. "cash:USA500-USD")
    if ":" in raw:
        prefix, rest = raw.split(":", 1)
        return prefix.lower() + ":" + rest.upper()
    return raw.upper()


def _markets_match(left: str, right: str) -> bool:
    return _normalize_market(left) == _normalize_market(right)


def _is_stale_heartbeat(
    heartbeat_at: datetime | None, *, threshold_seconds: int = 45
) -> bool:
    if not heartbeat_at:
        return False
    now = datetime.now(timezone.utc)
    if heartbeat_at.tzinfo is None:
        heartbeat_at = heartbeat_at.replace(tzinfo=timezone.utc)
    return (now - heartbeat_at).total_seconds() > threshold_seconds


def _resolve_credential(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    exchange: Exchange,
    credential_id: uuid.UUID | None,
) -> ExchangeCredential | None:
    credential_statement = (
        select(ExchangeCredential)
        .where(ExchangeCredential.user_id == current_user.id)
        .where(ExchangeCredential.exchange_id == exchange.id)
    )
    if credential_id:
        credential_statement = credential_statement.where(
            ExchangeCredential.id == credential_id
        )
    return session.exec(credential_statement).first()


def _as_decimal(value: object, field: str) -> Decimal:
    try:
        return Decimal(str(value))
    except Exception as exc:  # pragma: no cover - validation guard
        raise HTTPException(status_code=400, detail=f"Invalid {field}") from exc


def _effective_market_min_order_size(market_info: Any) -> Decimal | None:
    candidates: list[Decimal] = []
    for raw_value in (
        getattr(market_info, "min_order_size", None),
        getattr(market_info, "lot_size", None),
    ):
        if raw_value is None:
            continue
        try:
            value = Decimal(str(raw_value))
        except Exception:
            continue
        if value > 0:
            candidates.append(value)
    if not candidates:
        return None
    return max(candidates)


def _hedged_validation_reason(detail: str, fallback: str) -> str:
    normalized = detail.strip().lower()
    if "missing maker market" in normalized or "missing taker market" in normalized:
        return "missing_leg_market"
    if "market not found on" in normalized:
        return "leg_market_not_found"
    if "target_volume_notional" in normalized:
        return "invalid_target_volume_notional"
    if "target_oi_notional" in normalized:
        return "invalid_target_oi_notional"
    if "session_hours" in normalized:
        return "invalid_session_hours"
    if "order_size" in normalized and "min_order_size" not in normalized:
        return "invalid_order_size"
    if "min_order_size" in normalized:
        return "invalid_min_order_size"
    if "margin" in normalized:
        return "invalid_margin"
    if "cooldown_seconds" in normalized:
        return "invalid_cooldown_seconds"
    if "unwind_timeout" in normalized:
        return "invalid_unwind_timeout"
    if "stop_loss_pct" in normalized:
        return "invalid_stop_loss_pct"
    if "buildup_side" in normalized:
        return "invalid_buildup_side"
    if "market_a" in normalized:
        return "invalid_market_a"
    if "market_b" in normalized:
        return "invalid_market_b"
    return fallback


def _json_safe_config(config: dict[str, Any]) -> dict[str, Any]:
    return jsonable_encoder(config, custom_encoder={Decimal: lambda value: str(value)})


def _format_duration(started_at: datetime | None) -> str:
    if not started_at:
        return "—"
    now = datetime.now(timezone.utc)
    if started_at.tzinfo is None:
        started_at = started_at.replace(tzinfo=timezone.utc)
    delta = now - started_at
    days = delta.days
    hours = delta.seconds // 3600
    minutes = (delta.seconds % 3600) // 60
    if days > 0:
        return f"{days}d {hours}h {minutes}m"
    if hours > 0:
        return f"{hours}h {minutes}m"
    return f"{minutes}m"


def _market_symbol(market: str) -> str:
    if "/" in market:
        return market.split("/")[0]
    if "-" in market:
        return market.split("-")[0]
    return market or "—"


def _to_float(value: object) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def _format_number(value: float, decimals: int) -> str:
    return f"{value:,.{decimals}f}"


def _kill_switch_enabled(session: SessionDep) -> bool:
    state = session.exec(select(RiskState)).first()
    return bool(state and state.kill_switch)


def _trade_sort_key(trade: dict[str, Any]) -> tuple[int, str]:
    timestamp = trade.get("timestamp") or ""
    return (0, str(timestamp))


def _compute_realized_pnl(trades: list[dict[str, Any]], market: str) -> float:
    filtered = [
        trade
        for trade in trades
        if _markets_match(str(trade.get("market", "")), market)
    ]
    if not filtered:
        return 0.0
    filtered.sort(key=_trade_sort_key)
    position = 0.0
    avg_cost = 0.0
    realized = 0.0
    for trade in filtered:
        side = str(trade.get("side") or "").lower()
        price = _to_float(trade.get("price"))
        size = abs(_to_float(trade.get("size")))
        fee = _to_float(trade.get("fee_paid") or trade.get("feePaid"))
        if size == 0 or price == 0:
            continue
        if side == "buy":
            if position >= 0:
                new_pos = position + size
                avg_cost = ((avg_cost * position) + (price * size)) / new_pos if new_pos else 0.0
                position = new_pos
            else:
                closing = min(size, abs(position))
                realized += (avg_cost - price) * closing
                position += closing
                if size > closing:
                    remaining = size - closing
                    position = remaining
                    avg_cost = price
        elif side == "sell":
            if position <= 0:
                new_pos = position - size
                avg_cost = (
                    ((avg_cost * abs(position)) + (price * size)) / abs(new_pos)
                    if new_pos
                    else 0.0
                )
                position = new_pos
            else:
                closing = min(size, position)
                realized += (price - avg_cost) * closing
                position -= closing
                if size > closing:
                    remaining = size - closing
                    position = -remaining
                    avg_cost = price
        if fee:
            realized -= fee
    return realized


async def _validate_grid_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")
    try:
        levels = int(config.get("levels") or 0)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid levels for grid strategy") from exc
    if levels < 2 or levels > 12:
        raise HTTPException(status_code=400, detail="Invalid levels for grid strategy")
    spacing_bps = _as_decimal(
        config.get("spacing_bps", config.get("price_offset_bps", 0)),
        "spacing_bps",
    )
    if spacing_bps <= 0:
        raise HTTPException(status_code=400, detail="Invalid spacing_bps")
    order_size = _as_decimal(config.get("order_size", 0), "order_size")
    if order_size <= 0:
        raise HTTPException(status_code=400, detail="Invalid order_size")

    price_increment = config.get("price_increment")
    price_increment_dec = (
        _as_decimal(price_increment, "price_increment") if price_increment else None
    )
    if price_increment_dec is not None and price_increment_dec <= 0:
        raise HTTPException(status_code=400, detail="Invalid price_increment")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")

    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and order_size < min_order_size:
        raise HTTPException(
            status_code=400, detail="Order size below market minimum"
        )

    if (
        price_increment_dec is not None
        and market_info.tick_size
        and price_increment_dec < market_info.tick_size
    ):
        raise HTTPException(
            status_code=400, detail="price_increment below market tick size"
        )


async def _validate_avellaneda_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")

    order_size = _as_decimal(config.get("order_size", 0), "order_size")
    if order_size <= 0:
        raise HTTPException(status_code=400, detail="Invalid order_size")

    max_position = _as_decimal(config.get("max_position", 0), "max_position")
    if max_position <= 0:
        raise HTTPException(status_code=400, detail="Invalid max_position")

    gamma = _as_decimal(config.get("gamma", 0), "gamma")
    if gamma < Decimal("0.01") or gamma > Decimal("10"):
        raise HTTPException(
            status_code=400, detail="gamma must be between 0.01 and 10"
        )

    price_increment = config.get("price_increment")
    price_increment_dec = (
        _as_decimal(price_increment, "price_increment") if price_increment else None
    )
    if price_increment_dec is not None and price_increment_dec <= 0:
        raise HTTPException(status_code=400, detail="Invalid price_increment")

    try:
        cooldown = float(config.get("cooldown_seconds", 5))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid cooldown_seconds") from exc
    if cooldown < 1.0:
        raise HTTPException(
            status_code=400, detail="cooldown_seconds must be >= 1"
        )

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")

    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and order_size < min_order_size:
        raise HTTPException(
            status_code=400, detail="Order size below market minimum"
        )

    if (
        price_increment_dec is not None
        and market_info.tick_size
        and price_increment_dec < market_info.tick_size
    ):
        raise HTTPException(
            status_code=400, detail="price_increment below market tick size"
        )


async def _validate_range_grid_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")

    order_size = _as_decimal(config.get("order_size", 0), "order_size")
    if order_size <= 0:
        raise HTTPException(status_code=400, detail="Invalid order_size")

    lower = config.get("lower_price")
    upper = config.get("upper_price")
    if lower is None or upper is None:
        raise HTTPException(status_code=400, detail="range_grid requires lower_price and upper_price")
    lower_dec = _as_decimal(lower, "lower_price")
    upper_dec = _as_decimal(upper, "upper_price")
    if lower_dec <= 0 or upper_dec <= 0:
        raise HTTPException(status_code=400, detail="Prices must be positive")
    if lower_dec >= upper_dec:
        raise HTTPException(status_code=400, detail="lower_price must be less than upper_price")

    try:
        num_levels = int(config.get("num_levels", 11))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid num_levels") from exc
    if num_levels < 3 or num_levels > 100:
        raise HTTPException(status_code=400, detail="num_levels must be between 3 and 100")

    direction = str(config.get("direction", "RANGE")).upper()
    if direction not in ("LONG", "RANGE", "SHORT"):
        raise HTTPException(status_code=400, detail="direction must be LONG, RANGE, or SHORT")

    # Stop loss (price-based, optional)
    sl_lower = config.get("stop_loss_lower")
    sl_upper = config.get("stop_loss_upper")
    if sl_lower is not None:
        sl_lower_dec = _as_decimal(sl_lower, "stop_loss_lower")
        if sl_lower_dec <= 0:
            raise HTTPException(status_code=400, detail="stop_loss_lower must be positive")
        if sl_lower_dec >= lower_dec:
            raise HTTPException(status_code=400, detail="stop_loss_lower must be below lower_price")
    if sl_upper is not None:
        sl_upper_dec = _as_decimal(sl_upper, "stop_loss_upper")
        if sl_upper_dec <= 0:
            raise HTTPException(status_code=400, detail="stop_loss_upper must be positive")
        if sl_upper_dec <= upper_dec:
            raise HTTPException(status_code=400, detail="stop_loss_upper must be above upper_price")

    margin = config.get("margin")
    if margin is not None:
        margin_dec = _as_decimal(margin, "margin")
        if margin_dec <= 0:
            raise HTTPException(status_code=400, detail="Invalid margin")

    try:
        margin_stop_pct = float(config.get("margin_stop_pct", 20))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid margin_stop_pct") from exc
    if margin_stop_pct <= 0 or margin_stop_pct > 100:
        raise HTTPException(status_code=400, detail="margin_stop_pct must be between 0 and 100")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")

    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and order_size < min_order_size:
        raise HTTPException(
            status_code=400, detail="Order size below market minimum"
        )


async def _validate_spread_grid_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")

    order_size = _as_decimal(config.get("order_size", 0), "order_size")
    if order_size <= 0:
        raise HTTPException(status_code=400, detail="Invalid order_size")

    spacing_bps = _as_decimal(config.get("spacing_bps", -1), "spacing_bps")
    # Allow -1 (Join BBA), -2 (Taker FOK) or positive values
    if spacing_bps not in (Decimal("-1"), Decimal("-2")) and spacing_bps <= 0:
        raise HTTPException(
            status_code=400, detail="spacing_bps must be -1 (Join BBA), -2 (Taker) or positive"
        )

    reset_threshold_bps = _as_decimal(config.get("reset_threshold_bps", 20), "reset_threshold_bps")
    if reset_threshold_bps <= 0:
        raise HTTPException(status_code=400, detail="reset_threshold_bps must be positive")
    # Only check reset_threshold > spacing in fixed-offset mode
    if spacing_bps > 0 and reset_threshold_bps <= spacing_bps:
        raise HTTPException(
            status_code=400, detail="reset_threshold_bps must be greater than spacing_bps"
        )

    session_stop_loss = _as_decimal(config.get("session_stop_loss_usd", 50), "session_stop_loss_usd")
    if session_stop_loss <= 0:
        raise HTTPException(status_code=400, detail="session_stop_loss_usd must be positive")

    margin_budget = _as_decimal(config.get("margin_budget", 50), "margin_budget")
    if margin_budget <= 0:
        raise HTTPException(status_code=400, detail="margin_budget must be positive")

    leverage = _as_decimal(config.get("leverage", 20), "leverage")
    if leverage <= 0:
        raise HTTPException(status_code=400, detail="leverage must be positive")

    unwind_mode = str(config.get("unwind_mode", "MARKET")).upper()
    if unwind_mode not in ("MARKET", "AGGRESSIVE_LIMIT"):
        raise HTTPException(
            status_code=400, detail="unwind_mode must be MARKET or AGGRESSIVE_LIMIT"
        )

    # min_spread_ticks (STP protection)
    try:
        min_spread_ticks = int(config.get("min_spread_ticks", 2))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid min_spread_ticks") from exc
    if min_spread_ticks < 0:
        raise HTTPException(status_code=400, detail="min_spread_ticks must be >= 0")
    if min_spread_ticks > 100:
        raise HTTPException(status_code=400, detail="min_spread_ticks must be <= 100")

    # Validate new Phase 2 fields
    try:
        max_resets = int(config.get("max_resets_per_minute", 5))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid max_resets_per_minute") from exc
    if max_resets < 1:
        raise HTTPException(status_code=400, detail="max_resets_per_minute must be >= 1")

    try:
        requote_ms = int(config.get("requote_interval_ms", 200))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid requote_interval_ms") from exc
    if requote_ms < 50:
        raise HTTPException(status_code=400, detail="requote_interval_ms must be >= 50")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")

    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and order_size < min_order_size:
        raise HTTPException(
            status_code=400, detail="Order size below market minimum"
        )


async def _validate_hedged_mm_config(
    config: dict[str, Any],
) -> None:
    market_a = config.get("market_a")
    market_b = config.get("market_b")
    if market_a is not None and not str(market_a).strip():
        raise HTTPException(status_code=400, detail="Invalid market_a")
    if market_b is not None and not str(market_b).strip():
        raise HTTPException(status_code=400, detail="Invalid market_b")

    target_volume = config.get("target_volume_notional")
    target_oi = config.get("target_oi_notional")
    session_hours = config.get("session_hours")

    if not target_volume or _as_decimal(target_volume, "target_volume_notional") <= 0:
        raise HTTPException(status_code=400, detail="Invalid target_volume_notional")
    if not target_oi or _as_decimal(target_oi, "target_oi_notional") <= 0:
        raise HTTPException(status_code=400, detail="Invalid target_oi_notional")
    try:
        session_hours_value = float(session_hours)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid session_hours")
    if session_hours_value <= 0:
        raise HTTPException(status_code=400, detail="Invalid session_hours")

    order_size = config.get("order_size")
    if order_size is not None and _as_decimal(order_size, "order_size") <= 0:
        raise HTTPException(status_code=400, detail="Invalid order_size")

    min_order_size = config.get("min_order_size")
    if min_order_size is not None and _as_decimal(min_order_size, "min_order_size") <= 0:
        raise HTTPException(status_code=400, detail="Invalid min_order_size")

    margin = config.get("margin")
    if margin is not None and _as_decimal(margin, "margin") <= 0:
        raise HTTPException(status_code=400, detail="Invalid margin")

    try:
        cooldown_seconds = float(config.get("cooldown_seconds", 2))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid cooldown_seconds")
    if cooldown_seconds < 0.1:
        raise HTTPException(
            status_code=400, detail="cooldown_seconds must be >= 0.1"
        )

    try:
        unwind_timeout = float(config.get("unwind_timeout", 60))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid unwind_timeout")
    if unwind_timeout < 1:
        raise HTTPException(status_code=400, detail="unwind_timeout must be >= 1")

    try:
        stop_loss_pct = float(config.get("stop_loss_pct", 75))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid stop_loss_pct")
    if stop_loss_pct <= 0 or stop_loss_pct > 100:
        raise HTTPException(
            status_code=400, detail="stop_loss_pct must be between 0 and 100"
        )

    buildup_side = str(config.get("buildup_side", "buy")).strip().lower()
    if buildup_side not in {"buy", "sell"}:
        raise HTTPException(
            status_code=400, detail="buildup_side must be either 'buy' or 'sell'"
        )


async def _validate_leg_market_exists(
    exchange_slug: str,
    credential: ExchangeCredential,
    market: str | None,
    role: str,
) -> None:
    market_name = str(market or "").strip()
    if not market_name:
        raise HTTPException(status_code=400, detail=f"Missing {role} market")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market_name)), None
    )
    if market_info is None:
        raise HTTPException(
            status_code=400,
            detail=f"{role} market not found on {exchange_slug}",
        )


async def _validate_scale_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")

    side = str(config.get("side") or "").strip().lower()
    if side not in ("buy", "sell"):
        raise HTTPException(status_code=400, detail="side must be 'buy' or 'sell'")

    total_qty = _as_decimal(config.get("total_qty", 0), "total_qty")
    if total_qty <= 0:
        raise HTTPException(status_code=400, detail="Invalid total_qty")

    price_from = _as_decimal(config.get("price_from", 0), "price_from")
    price_to = _as_decimal(config.get("price_to", 0), "price_to")
    if price_from <= 0 or price_to <= 0:
        raise HTTPException(status_code=400, detail="Prices must be positive")
    if price_from == price_to:
        raise HTTPException(status_code=400, detail="price_from and price_to must differ")

    try:
        num_orders = int(config.get("num_orders", 5))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid num_orders") from exc
    if num_orders < 2 or num_orders > 50:
        raise HTTPException(status_code=400, detail="num_orders must be between 2 and 50")

    distribution = str(config.get("distribution", "linear")).lower()
    if distribution not in ("linear", "ascending", "descending"):
        raise HTTPException(status_code=400, detail="distribution must be linear, ascending, or descending")

    skew = _as_decimal(config.get("skew", 50), "skew")
    if skew < 0 or skew > 100:
        raise HTTPException(status_code=400, detail="skew must be between 0 and 100")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")

    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size:
        qty_per_level = total_qty / Decimal(str(num_orders))
        if qty_per_level < min_order_size:
            raise HTTPException(
                status_code=400,
                detail=f"Per-level qty ({qty_per_level}) below market minimum ({min_order_size})"
            )


async def _validate_chase_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")

    side = str(config.get("side") or "").strip().lower()
    if side not in ("buy", "sell"):
        raise HTTPException(status_code=400, detail="side must be 'buy' or 'sell'")

    total_qty = _as_decimal(config.get("total_qty", 0), "total_qty")
    if total_qty <= 0:
        raise HTTPException(status_code=400, detail="Invalid total_qty")

    chase_distance_bps = _as_decimal(config.get("chase_distance_bps", 1), "chase_distance_bps")
    if chase_distance_bps < 0:
        raise HTTPException(status_code=400, detail="chase_distance_bps must be >= 0")

    max_deviation_bps = _as_decimal(config.get("max_deviation_bps", 50), "max_deviation_bps")
    if max_deviation_bps <= 0:
        raise HTTPException(status_code=400, detail="max_deviation_bps must be positive")

    try:
        retry_interval_ms = float(config.get("retry_interval_ms", 100))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid retry_interval_ms") from exc
    if retry_interval_ms <= 0:
        raise HTTPException(status_code=400, detail="retry_interval_ms must be positive")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")
    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and total_qty < min_order_size:
        raise HTTPException(
            status_code=400,
            detail=f"total_qty ({total_qty}) below market minimum ({min_order_size})",
        )


async def _validate_twap_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    market = str(config.get("market") or "").strip()
    if not market:
        raise HTTPException(status_code=400, detail="Missing market in strategy config")

    side = str(config.get("side") or "").strip().lower()
    if side not in ("buy", "sell"):
        raise HTTPException(status_code=400, detail="side must be 'buy' or 'sell'")

    total_qty = _as_decimal(config.get("total_qty", 0), "total_qty")
    if total_qty <= 0:
        raise HTTPException(status_code=400, detail="Invalid total_qty")

    try:
        duration = int(config.get("duration_seconds", 1800))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid duration_seconds") from exc
    if duration < 60 or duration > 86400:
        raise HTTPException(status_code=400, detail="duration_seconds must be between 60 and 86400")
    try:
        num_slices = int(config.get("num_slices", 0))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid num_slices") from exc
    if num_slices < 0 or num_slices > 500:
        raise HTTPException(status_code=400, detail="num_slices must be between 0 and 500")

    urgency_bps = _as_decimal(config.get("urgency_bps", 0), "urgency_bps")
    if urgency_bps < 0 or urgency_bps > Decimal("200"):
        raise HTTPException(status_code=400, detail="urgency_bps must be between 0 and 200")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange_slug, credential
        ) as connector:
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (entry for entry in markets if _markets_match(entry.symbol, market)), None
    )
    if market_info is None:
        raise HTTPException(status_code=400, detail="Unknown market")

    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and total_qty < min_order_size:
        raise HTTPException(
            status_code=400,
            detail=f"total_qty ({total_qty}) below market minimum ({min_order_size})",
        )

    effective_slices = num_slices if num_slices > 0 else max(int(duration / 30), 2)
    per_slice_qty = total_qty / Decimal(str(effective_slices))
    if market_info.lot_size:
        per_slice_qty = _round_down(per_slice_qty, market_info.lot_size)

    if per_slice_qty <= 0:
        raise HTTPException(
            status_code=400,
            detail="Per-slice qty rounds to zero; increase total_qty or reduce num_slices",
        )

    if min_order_size and per_slice_qty < min_order_size:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Per-slice qty ({per_slice_qty}) below market minimum "
                f"({min_order_size}); increase total_qty or reduce num_slices"
            ),
        )


async def _validate_vwap_config(
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    # VWAP shares most validation with TWAP
    await _validate_twap_config(exchange_slug, credential, config)

    try:
        lookback_hours = float(config.get("lookback_hours", 4))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid lookback_hours") from exc
    if lookback_hours < 0.5 or lookback_hours > 168:
        raise HTTPException(status_code=400, detail="lookback_hours must be between 0.5 and 168")

    try:
        num_buckets = int(config.get("num_buckets", 20))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid num_buckets") from exc
    if num_buckets < 1 or num_buckets > 500:
        raise HTTPException(status_code=400, detail="num_buckets must be between 1 and 500")


async def _validate_delta_neutral_config(
    config: dict[str, Any],
) -> None:
    total_qty = _as_decimal(config.get("total_qty", 0), "total_qty")
    if total_qty <= 0:
        raise HTTPException(status_code=400, detail="Invalid total_qty")

    leg_a_mode = str(config.get("leg_a_mode", "taker")).lower()
    leg_b_mode = str(config.get("leg_b_mode", "taker")).lower()
    if leg_a_mode not in ("maker", "taker"):
        raise HTTPException(status_code=400, detail="leg_a_mode must be 'maker' or 'taker'")
    if leg_b_mode not in ("maker", "taker"):
        raise HTTPException(status_code=400, detail="leg_b_mode must be 'maker' or 'taker'")

    try:
        timeout = float(config.get("maker_timeout_seconds", 30))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid maker_timeout_seconds") from exc
    if timeout < 1:
        raise HTTPException(status_code=400, detail="maker_timeout_seconds must be >= 1")

    maker_limit_offset_bps = _as_decimal(
        config.get("maker_limit_offset_bps", 1), "maker_limit_offset_bps"
    )
    if maker_limit_offset_bps < 0:
        raise HTTPException(
            status_code=400, detail="maker_limit_offset_bps must be >= 0"
        )


async def _validate_strategy_config(
    strategy_type: str,
    exchange_slug: str,
    credential: ExchangeCredential,
    config: dict[str, Any],
) -> None:
    normalized_strategy_type = (strategy_type or "grid").strip().lower()
    if normalized_strategy_type == "grid":
        await _validate_grid_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "range_grid":
        await _validate_range_grid_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "avellaneda":
        await _validate_avellaneda_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "spread_grid":
        await _validate_spread_grid_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "hedged_mm":
        await _validate_hedged_mm_config(config)
    elif normalized_strategy_type == "scale":
        await _validate_scale_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "chase":
        await _validate_chase_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "twap":
        await _validate_twap_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "vwap":
        await _validate_vwap_config(exchange_slug, credential, config)
    elif normalized_strategy_type == "delta_neutral":
        await _validate_delta_neutral_config(config)
    else:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported strategy_type: {strategy_type}",
        )


@router.get("", response_model=list[StrategyPublic])
def list_strategies(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[StrategyPublic]:
    statement = select(Strategy).where(Strategy.user_id == current_user.id)
    return list(session.exec(statement))


@router.get("/summary", response_model=list[StrategySummary])
async def list_strategy_summary(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    credential_id: uuid.UUID | None = None,
) -> list[StrategySummary]:
    statement = select(Strategy).where(Strategy.user_id == current_user.id)
    if credential_id:
        statement = statement.where(Strategy.credential_id == credential_id)
    strategies = list(session.exec(statement))
    if not strategies:
        return []
    exchange_ids = {strategy.exchange_id for strategy in strategies}
    exchanges = list(
        session.exec(select(Exchange).where(Exchange.id.in_(exchange_ids)))
    )
    exchange_lookup = {exchange.id: exchange for exchange in exchanges}
    strategy_ids = [strategy.id for strategy in strategies]
    runs = list(
        session.exec(
            select(BotRun)
            .where(BotRun.strategy_id.in_(strategy_ids))
            .order_by(BotRun.created_at.desc())
        )
    )
    latest_run: dict[uuid.UUID, BotRun] = {}
    for run in runs:
        if run.strategy_id not in latest_run:
            latest_run[run.strategy_id] = run

    snapshot_by_credential: dict[uuid.UUID, dict[str, Any]] = {}
    trades_by_credential: dict[uuid.UUID, list[dict[str, Any]]] = {}
    if credential_id:
        try:
            snapshot_by_credential[credential_id] = await get_account_snapshot(
                str(credential_id)
            )
        except MmBotError:
            snapshot_by_credential[credential_id] = {"ok": False}
        try:
            trade_response = await get_trade_history(str(credential_id))
            trades_by_credential[credential_id] = (
                trade_response.get("items", []) if trade_response.get("ok") else []
            )
        except MmBotError:
            trades_by_credential[credential_id] = []
    else:
        for strategy in strategies:
            if not strategy.credential_id:
                continue
            if strategy.credential_id in snapshot_by_credential:
                continue
            try:
                snapshot_by_credential[strategy.credential_id] = await get_account_snapshot(
                    str(strategy.credential_id)
                )
            except MmBotError:
                snapshot_by_credential[strategy.credential_id] = {"ok": False}
            try:
                trade_response = await get_trade_history(str(strategy.credential_id))
                trades_by_credential[strategy.credential_id] = (
                    trade_response.get("items", []) if trade_response.get("ok") else []
                )
            except MmBotError:
                trades_by_credential[strategy.credential_id] = []
    response: list[StrategySummary] = []
    for strategy in strategies:
        run = latest_run.get(strategy.id)
        status = "Stopped"
        stale_run = False
        last_heartbeat_at = None
        if run:
            if run.status == BotStatus.RUNNING:
                heartbeat = run.last_heartbeat_at or run.started_at
                last_heartbeat_at = run.last_heartbeat_at or run.started_at
                stale_run = _is_stale_heartbeat(heartbeat)
                status = "Paused" if stale_run else "Running"
            elif run.status == BotStatus.ERROR:
                status = "Paused"
            elif run.status == BotStatus.STOPPED:
                status = "Stopped"
        exchange = exchange_lookup.get(strategy.exchange_id)
        exchange_slug = exchange.slug if exchange else "unknown"
        exchange_name = exchange.name if exchange else "Unknown Exchange"
        base_status = (
            strategy.status.value
            if hasattr(strategy.status, "value")
            else str(strategy.status)
        )
        lifecycle_status = base_status
        if run and run.status == BotStatus.RUNNING and not stale_run:
            lifecycle_status = "active"
        elif run and (run.status == BotStatus.ERROR or stale_run):
            lifecycle_status = "error"
        market = str(
            strategy.config.get("market")
            or strategy.config.get("market_a")
            or ""
        )
        symbol = _market_symbol(market)
        token_value = 0.0
        notional_value = 0.0
        snapshot = (
            snapshot_by_credential.get(strategy.credential_id)
            if strategy.credential_id
            else None
        )
        if snapshot and snapshot.get("ok"):
            positions = snapshot.get("positions", []) or []
            matched = [
                pos
                for pos in positions
                if _markets_match(str(pos.get("market", "")), market)
            ]
            if matched:
                total_size = 0.0
                weighted_mark = 0.0
                total_weight = 0.0
                for pos in matched:
                    size = _to_float(pos.get("size"))
                    mark_price = _to_float(
                        pos.get("mark_price") or pos.get("entry_price")
                    )
                    total_size += size
                    total_weight += abs(size)
                    weighted_mark += abs(size) * mark_price
                avg_mark = (
                    weighted_mark / total_weight if total_weight else 0.0
                )
                token_value = abs(total_size)
                notional_value = abs(total_size) * avg_mark

        # Per-strategy PnL from runtime_state (tracked by the bot itself)
        rs = run.runtime_state if run else {}
        total_pnl_value = _to_float(
            rs.get("total_pnl") or rs.get("session_pnl") or 0
        )
        margin_base = _to_float(
            strategy.config.get("margin")
            or strategy.config.get("margin_budget")
            or 0
        )
        pnl_percent = (
            (total_pnl_value / margin_base) * 100
            if margin_base
            else (
                (total_pnl_value / notional_value) * 100
                if notional_value
                else 0.0
            )
        )
        pnl_is_positive = total_pnl_value >= 0
        pnl_value_str = f"{'+' if pnl_is_positive else '-'}${_format_number(abs(total_pnl_value), 2)}"
        pnl_percent_str = f"{'+' if pnl_is_positive else '-'}{abs(pnl_percent):.2f}%"
        response.append(
            StrategySummary(
                id=strategy.id,
                name=strategy.name,
                exchange_slug=exchange_slug,
                exchange_name=exchange_name,
                status=status,
                market=market or "—",
                lifecycle_status=lifecycle_status,
                inventory={
                    "token": _format_number(token_value, 4),
                    "symbol": symbol,
                    "usd": _format_number(notional_value, 2),
                },
                error_message=(
                    run.error_message
                    if run and run.status == BotStatus.ERROR
                    else "Heartbeat stale"
                    if stale_run
                    else None
                ),
                pnl={
                    "value": pnl_value_str,
                    "percent": pnl_percent_str,
                    "isPositive": pnl_is_positive,
                },
                uptime=_format_duration(run.started_at if run else None),
                last_heartbeat_at=last_heartbeat_at,
                is_stale=stale_run,
                strategy_type=strategy.strategy_type or "",
                runtime_state=run.runtime_state if run else {},
                created_at=strategy.created_at,
                config=_json_safe_config(strategy.config or {}),
            )
        )
    return response


@router.post("/validate", response_model=StrategyValidateResponse)
async def validate_strategy_config(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    payload: StrategyValidateRequest,
) -> StrategyValidateResponse:
    exchange = _get_exchange_by_slug(session, payload.exchange_slug)
    credential = _resolve_credential(
        session, current_user, exchange, payload.credential_id
    )
    if not credential:
        raise HTTPException(status_code=400, detail="Missing exchange credentials")
    if _kill_switch_enabled(session):
        raise HTTPException(status_code=403, detail="Kill switch active")
    await _validate_strategy_config(
        payload.strategy_type, exchange.slug, credential, payload.config or {}
    )
    return StrategyValidateResponse(ok=True, message="Config is valid")


@router.post("", response_model=StrategyPublic)
def create_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_in: StrategyCreate,
) -> StrategyPublic:
    exchange = _get_exchange_by_slug(session, strategy_in.exchange_slug)
    if strategy_in.credential_id:
        credential = session.get(ExchangeCredential, strategy_in.credential_id)
        if (
            not credential
            or credential.user_id != current_user.id
            or credential.exchange_id != exchange.id
        ):
            raise HTTPException(status_code=400, detail="Invalid credential")
    strategy = Strategy(
        user_id=current_user.id,
        exchange_id=exchange.id,
        name=strategy_in.name,
        template_key=strategy_in.template_key,
        strategy_type=strategy_in.strategy_type,
        credential_id=strategy_in.credential_id,
        config=_json_safe_config(strategy_in.config),
        status=StrategyStatus.DRAFT,
    )
    session.add(strategy)
    session.commit()
    session.refresh(strategy)
    return strategy


@router.post("/{strategy_id}/legs", response_model=StrategyLegPublic)
def create_strategy_leg(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
    leg_in: StrategyLegCreate,
) -> StrategyLegPublic:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    exchange = _get_exchange_by_slug(session, leg_in.exchange_slug)
    if leg_in.credential_id:
        credential = session.get(ExchangeCredential, leg_in.credential_id)
        if (
            not credential
            or credential.user_id != current_user.id
            or credential.exchange_id != exchange.id
        ):
            raise HTTPException(status_code=400, detail="Invalid credential")
    leg = StrategyLeg(
        strategy_id=strategy.id,
        exchange_id=exchange.id,
        credential_id=leg_in.credential_id,
        market=leg_in.market,
        role=leg_in.role,
    )
    session.add(leg)
    session.commit()
    session.refresh(leg)
    return leg


@router.post("/quick-start", response_model=BotRun)
async def quick_start_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    payload: QuickStartStrategy,
) -> BotRun:
    exchange = _get_exchange_by_slug(session, payload.exchange_slug)
    normalized_market = _normalize_market(payload.market)
    credential = _resolve_credential(
        session, current_user, exchange, payload.credential_id
    )
    if not credential:
        raise HTTPException(status_code=400, detail="Missing exchange credentials")

    exchange_service = ExchangeService()
    try:
        async with exchange_service.connector_for_credential(
            exchange.slug, credential
        ) as connector:
            ticker = await connector.get_ticker(normalized_market)
            markets = await connector.list_markets()
    except (ExchangeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    market_info = next(
        (market for market in markets if market.symbol == normalized_market), None
    )
    price = Decimal(ticker.last_price)
    levels = int(payload.levels)
    total_levels = levels * 2
    notional_per_order = payload.budget / Decimal(total_levels)
    raw_size = notional_per_order / price if price else Decimal("0")
    order_size = _round_down(raw_size, market_info.lot_size if market_info else None)
    if order_size <= 0:
        raise HTTPException(status_code=400, detail="Computed order size is too small")
    min_order_size = _effective_market_min_order_size(market_info)
    if min_order_size and order_size < min_order_size:
        raise HTTPException(
            status_code=400,
            detail="Computed order size below market minimum; increase budget or reduce levels",
        )

    strategy_config = {
        "market": normalized_market,
        "levels": levels,
        "spacing_bps": payload.spacing_bps,
        "order_size": order_size,
        "reprice_tolerance_bps": 5,
        "post_only": payload.post_only,
        "reduce_only": payload.reduce_only,
        "price_increment": market_info.tick_size if market_info else None,
        "cooldown_seconds": 8,
        "dry_run": False,
    }
    await _validate_strategy_config(
        "grid", exchange.slug, credential, strategy_config
    )
    name = payload.name or f"Grid MM {normalized_market}"

    strategy = Strategy(
        user_id=current_user.id,
        exchange_id=exchange.id,
        name=name,
        template_key=payload.template_key,
        strategy_type="grid",
        credential_id=credential.id,
        config=_json_safe_config(strategy_config),
        status=StrategyStatus.DRAFT,
    )
    session.add(strategy)
    session.commit()
    session.refresh(strategy)

    if not payload.auto_start:
        bot_run = BotRun(
            strategy_id=strategy.id,
            status=BotStatus.STOPPED,
            started_at=None,
        )
        session.add(bot_run)
        session.commit()
        session.refresh(bot_run)
        return bot_run

    bot_run = BotRun(
        strategy_id=strategy.id,
        status=BotStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
        last_heartbeat_at=datetime.now(timezone.utc),
    )
    strategy.status = StrategyStatus.ACTIVE
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(bot_run)
    session.add(strategy)
    session.commit()
    session.refresh(bot_run)
    try:
        await start_run(str(bot_run.id))
    except MmBotError as exc:
        bot_run.status = BotStatus.ERROR
        bot_run.error_message = str(exc)
        strategy.status = StrategyStatus.PAUSED
        strategy.updated_at = datetime.now(timezone.utc)
        session.add(bot_run)
        session.add(strategy)
        session.commit()
        raise HTTPException(status_code=502, detail="MM bot unavailable") from exc
    return bot_run


@router.patch("/{strategy_id}", response_model=StrategyPublic)
def update_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
    strategy_in: StrategyUpdate,
) -> StrategyPublic:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    if _kill_switch_enabled(session):
        raise HTTPException(status_code=403, detail="Kill switch active")
    update_data = strategy_in.model_dump(exclude_unset=True)
    if "config" in update_data and update_data["config"] is not None:
        update_data["config"] = _json_safe_config(update_data["config"])
    if "credential_id" in update_data and update_data["credential_id"]:
        credential = session.get(ExchangeCredential, update_data["credential_id"])
        if (
            not credential
            or credential.user_id != current_user.id
            or credential.exchange_id != strategy.exchange_id
        ):
            raise HTTPException(status_code=400, detail="Invalid credential")
    strategy.sqlmodel_update(update_data)
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(strategy)
    session.commit()
    session.refresh(strategy)
    return strategy


@router.post("/{strategy_id}/start", response_model=BotRun)
async def start_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
) -> BotRun:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    legs = list(
        session.exec(select(StrategyLeg).where(StrategyLeg.strategy_id == strategy.id))
    )
    if legs:
        for leg in legs:
            if not leg.credential_id:
                raise HTTPException(
                    status_code=400,
                    detail="Missing exchange credentials for strategy legs",
                )
            credential = session.get(ExchangeCredential, leg.credential_id)
            if not credential or credential.user_id != current_user.id:
                raise HTTPException(status_code=400, detail="Invalid credential")
            if credential.exchange_id != leg.exchange_id:
                raise HTTPException(
                    status_code=400, detail="Credential exchange mismatch"
                )
    else:
        credential_statement = (
            select(ExchangeCredential)
            .where(ExchangeCredential.user_id == current_user.id)
            .where(ExchangeCredential.exchange_id == strategy.exchange_id)
        )
        if strategy.credential_id:
            credential_statement = credential_statement.where(
                ExchangeCredential.id == strategy.credential_id
            )
        credential = session.exec(credential_statement).first()
        if credential is None:
            raise HTTPException(status_code=400, detail="Missing exchange credentials")
        exchange = session.get(Exchange, strategy.exchange_id)
        if not exchange:
            raise HTTPException(status_code=400, detail="Unknown exchange")
        await _validate_strategy_config(
            strategy.strategy_type, exchange.slug, credential, strategy.config or {}
        )
    if legs:
        strategy_type = (strategy.strategy_type or "").strip().lower()
        if strategy_type == "hedged_mm":
            maker_leg = next((leg for leg in legs if leg.role == "maker"), None)
            taker_leg = next((leg for leg in legs if leg.role == "taker"), None)
            if not maker_leg or not taker_leg:
                record_strategy_start_validation(
                    strategy_type="hedged_mm",
                    reason="missing_maker_or_taker_leg",
                )
                raise HTTPException(
                    status_code=400,
                    detail="hedged_mm requires maker and taker legs",
                )
            if maker_leg.credential_id == taker_leg.credential_id:
                record_strategy_start_validation(
                    strategy_type="hedged_mm",
                    reason="same_maker_taker_credential",
                )
                raise HTTPException(
                    status_code=400,
                    detail="hedged_mm maker and taker credentials must differ",
                )
            maker_credential = (
                session.get(ExchangeCredential, maker_leg.credential_id)
                if maker_leg.credential_id
                else None
            )
            taker_credential = (
                session.get(ExchangeCredential, taker_leg.credential_id)
                if taker_leg.credential_id
                else None
            )
            maker_exchange = session.get(Exchange, maker_leg.exchange_id)
            taker_exchange = session.get(Exchange, taker_leg.exchange_id)
            if (
                maker_credential is None
                or taker_credential is None
                or maker_exchange is None
                or taker_exchange is None
            ):
                record_strategy_start_validation(
                    strategy_type="hedged_mm",
                    reason="missing_leg_credentials_or_exchange",
                )
                raise HTTPException(
                    status_code=400,
                    detail="hedged_mm credentials or exchanges not found",
                )
            # hedged_mm validates at strategy level, not per-leg
            try:
                await _validate_hedged_mm_config(strategy.config or {})
            except HTTPException as exc:
                record_strategy_start_validation(
                    strategy_type="hedged_mm",
                    reason=_hedged_validation_reason(
                        str(exc.detail), "invalid_hedged_config"
                    ),
                )
                raise
            try:
                await _validate_leg_market_exists(
                    maker_exchange.slug, maker_credential, maker_leg.market, "maker"
                )
            except HTTPException as exc:
                record_strategy_start_validation(
                    strategy_type="hedged_mm",
                    reason=_hedged_validation_reason(
                        str(exc.detail), "invalid_maker_market"
                    ),
                )
                raise
            try:
                await _validate_leg_market_exists(
                    taker_exchange.slug, taker_credential, taker_leg.market, "taker"
                )
            except HTTPException as exc:
                record_strategy_start_validation(
                    strategy_type="hedged_mm",
                    reason=_hedged_validation_reason(
                        str(exc.detail), "invalid_taker_market"
                    ),
                )
                raise
        elif strategy_type == "delta_neutral":
            long_leg = next((leg for leg in legs if leg.role in ("long", "maker")), None)
            short_leg = next((leg for leg in legs if leg.role in ("short", "taker")), None)
            if not long_leg or not short_leg:
                raise HTTPException(
                    status_code=400,
                    detail="delta_neutral requires long and short legs",
                )
            long_credential = (
                session.get(ExchangeCredential, long_leg.credential_id)
                if long_leg.credential_id
                else None
            )
            short_credential = (
                session.get(ExchangeCredential, short_leg.credential_id)
                if short_leg.credential_id
                else None
            )
            long_exchange = session.get(Exchange, long_leg.exchange_id)
            short_exchange = session.get(Exchange, short_leg.exchange_id)
            if (
                long_credential is None
                or short_credential is None
                or long_exchange is None
                or short_exchange is None
            ):
                raise HTTPException(
                    status_code=400,
                    detail="delta_neutral credentials or exchanges not found",
                )
            await _validate_delta_neutral_config(strategy.config or {})
            await _validate_leg_market_exists(
                long_exchange.slug, long_credential, long_leg.market, "long"
            )
            await _validate_leg_market_exists(
                short_exchange.slug, short_credential, short_leg.market, "short"
            )
        else:
            for leg in legs:
                if not leg.credential_id:
                    continue
                credential = session.get(ExchangeCredential, leg.credential_id)
                if not credential:
                    continue
                exchange = session.get(Exchange, leg.exchange_id)
                if not exchange:
                    continue
                leg_config = dict(strategy.config or {})
                if leg.market:
                    leg_config["market"] = leg.market
                await _validate_strategy_config(
                    strategy.strategy_type, exchange.slug, credential, leg_config
                )
    bot_run = BotRun(
        strategy_id=strategy.id,
        status=BotStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
        last_heartbeat_at=datetime.now(timezone.utc),
    )
    strategy.status = StrategyStatus.ACTIVE
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(bot_run)
    session.add(strategy)
    session.commit()
    session.refresh(bot_run)
    try:
        await start_run(str(bot_run.id))
    except MmBotError as exc:
        bot_run.status = BotStatus.ERROR
        bot_run.error_message = str(exc)
        strategy.status = StrategyStatus.PAUSED
        strategy.updated_at = datetime.now(timezone.utc)
        session.add(bot_run)
        session.add(strategy)
        session.commit()
        raise HTTPException(status_code=502, detail="MM bot unavailable") from exc
    return bot_run


@router.post("/{strategy_id}/stop", response_model=BotRun)
async def stop_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
) -> BotRun:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    bot_run = session.exec(
        select(BotRun)
        .where(BotRun.strategy_id == strategy.id)
        .where(BotRun.status == BotStatus.RUNNING)
        .order_by(BotRun.created_at.desc())
    ).first()
    if bot_run is None:
        raise HTTPException(status_code=400, detail="No running bot found")
    try:
        await stop_run(str(bot_run.id))
    except MmBotError as exc:
        raise HTTPException(status_code=502, detail="MM bot unavailable") from exc
    bot_run.status = BotStatus.STOPPED
    bot_run.stopped_at = datetime.now(timezone.utc)
    strategy.status = StrategyStatus.PAUSED
    strategy.updated_at = datetime.now(timezone.utc)
    session.add(bot_run)
    session.add(strategy)
    session.commit()
    session.refresh(bot_run)
    return bot_run


@router.delete("/{strategy_id}", response_model=Message)
async def delete_strategy(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    strategy_id: uuid.UUID,
) -> Message:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    running = session.exec(
        select(BotRun)
        .where(BotRun.strategy_id == strategy.id)
        .where(BotRun.status == BotStatus.RUNNING)
    ).first()
    if running is not None:
        try:
            await stop_run(str(running.id))
        except MmBotError as exc:
            raise HTTPException(
                status_code=502,
                detail="MM bot unavailable; stop strategy before deleting",
            ) from exc
        running.status = BotStatus.STOPPED
        running.stopped_at = datetime.now(timezone.utc)
        session.add(running)
    if strategy.status == StrategyStatus.ACTIVE:
        strategy.status = StrategyStatus.PAUSED
        strategy.updated_at = datetime.now(timezone.utc)
        session.add(strategy)
    session.delete(strategy)
    session.commit()
    return Message(message="deleted")
