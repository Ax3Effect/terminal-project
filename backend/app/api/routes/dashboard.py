from datetime import datetime, timedelta, timezone

import sqlalchemy as sa
from fastapi import APIRouter, Query
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import (
    BotRun,
    BotStatus,
    DashboardSummary,
    EquitySnapshot,
    OrderFill,
    OrderIntent,
    PerformancePoint,
    Strategy,
)

router = APIRouter(prefix="/dashboard", tags=["dashboard"])


def _to_float(value: object) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def _bucket_timestamp(timestamp: datetime, range_key: str) -> datetime:
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)

    if range_key == "24h":
        return timestamp.replace(minute=0, second=0, microsecond=0)
    if range_key == "7d":
        bucket_hour = (timestamp.hour // 6) * 6
        return timestamp.replace(
            hour=bucket_hour,
            minute=0,
            second=0,
            microsecond=0,
        )
    return timestamp.replace(hour=0, minute=0, second=0, microsecond=0)


@router.get(
    "/summary",
    response_model=DashboardSummary,
    response_model_by_alias=True,
)
def get_summary(
    session: SessionDep, current_user: CurrentPrivyUser
) -> DashboardSummary:
    now = datetime.now(timezone.utc)
    bots_statement = (
        select(sa.func.count())
        .select_from(BotRun)
        .join(Strategy, Strategy.id == BotRun.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .where(BotRun.status == BotStatus.RUNNING)
    )
    active_bots = int(session.exec(bots_statement).one())

    pnl_statement = (
        select(EquitySnapshot)
        .join(Strategy, Strategy.id == EquitySnapshot.strategy_id)
        .where(Strategy.user_id == current_user.id)
    )
    snapshots = list(session.exec(pnl_statement))
    latest_by_strategy: dict[str, EquitySnapshot] = {}
    for snap in snapshots:
        key = str(snap.strategy_id)
        existing = latest_by_strategy.get(key)
        if existing is None or snap.timestamp > existing.timestamp:
            latest_by_strategy[key] = snap
    total_realized = sum((s.realized_pnl or 0) for s in latest_by_strategy.values())
    total_unrealized = sum(
        (s.unrealized_pnl or 0) for s in latest_by_strategy.values()
    )
    total_equity = sum((s.equity or 0) for s in latest_by_strategy.values())
    volume_24h_statement = (
        select(
            sa.func.coalesce(
                sa.func.sum(sa.func.abs(OrderFill.price * OrderFill.size)),
                0,
            )
        )
        .select_from(OrderFill)
        .join(OrderIntent, OrderIntent.id == OrderFill.order_intent_id)
        .join(Strategy, Strategy.id == OrderIntent.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .where(OrderFill.timestamp >= now - timedelta(hours=24))
    )
    volume_24h = _to_float(session.exec(volume_24h_statement).one())

    return DashboardSummary(
        total_equity=float(total_equity),
        total_unrealized=float(total_unrealized),
        total_realized=float(total_realized),
        active_bots=active_bots,
        volume_24h=volume_24h,
    )


@router.get("/performance", response_model=list[PerformancePoint])
def get_performance(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    range_key: str = Query(default="24h", pattern="^(24h|7d|30d|all)$"),
) -> list[PerformancePoint]:
    now = datetime.now(timezone.utc)
    start_time: datetime | None = None
    if range_key == "24h":
        start_time = now - timedelta(hours=24)
    elif range_key == "7d":
        start_time = now - timedelta(days=7)
    elif range_key == "30d":
        start_time = now - timedelta(days=30)

    statement = (
        select(EquitySnapshot)
        .join(Strategy, Strategy.id == EquitySnapshot.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .order_by(EquitySnapshot.timestamp)
    )
    if start_time is not None:
        statement = statement.where(EquitySnapshot.timestamp >= start_time)
    snapshots = list(session.exec(statement))

    fills_statement = (
        select(OrderFill)
        .join(OrderIntent, OrderIntent.id == OrderFill.order_intent_id)
        .join(Strategy, Strategy.id == OrderIntent.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .order_by(OrderFill.timestamp)
    )
    if start_time is not None:
        fills_statement = fills_statement.where(OrderFill.timestamp >= start_time)
    fills = list(session.exec(fills_statement))

    bucket_snapshots: dict[datetime, dict[str, EquitySnapshot]] = {}
    for snap in snapshots:
        bucket = _bucket_timestamp(snap.timestamp, range_key)
        bucket_items = bucket_snapshots.setdefault(bucket, {})
        bucket_items[str(snap.strategy_id)] = snap

    buckets: dict[datetime, dict[str, float]] = {}
    for bucket, strategy_snapshots in bucket_snapshots.items():
        equity_total = 0.0
        pnl_total = 0.0
        for snap in strategy_snapshots.values():
            pnl_value = float((snap.realized_pnl or 0) + (snap.unrealized_pnl or 0))
            equity_value = float(snap.equity or pnl_value)
            equity_total += equity_value
            pnl_total += pnl_value
        buckets[bucket] = {
            "equity": equity_total,
            "pnl": pnl_total,
            "volume": 0.0,
        }

    for fill in fills:
        bucket = _bucket_timestamp(fill.timestamp, range_key)
        slot = buckets.setdefault(bucket, {"equity": 0.0, "pnl": 0.0, "volume": 0.0})
        slot["volume"] += _to_float(fill.price) * abs(_to_float(fill.size))

    points: list[PerformancePoint] = []
    for bucket in sorted(buckets):
        slot = buckets[bucket]
        points.append(
            PerformancePoint(
                time=bucket.isoformat(),
                volume=slot["volume"],
                pnl=slot["pnl"],
                equity=slot["equity"],
            )
        )
    return points
