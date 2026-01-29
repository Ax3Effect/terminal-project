from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Query
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import (
    BotRun,
    BotStatus,
    DashboardSummary,
    EquitySnapshot,
    PerformancePoint,
    Strategy,
)

router = APIRouter(prefix="/dashboard", tags=["dashboard"])


@router.get("/summary", response_model=DashboardSummary)
def get_summary(
    session: SessionDep, current_user: CurrentPrivyUser
) -> DashboardSummary:
    bots_statement = (
        select(BotRun)
        .join(Strategy, Strategy.id == BotRun.strategy_id)
        .where(Strategy.user_id == current_user.id)
        .where(BotRun.status == BotStatus.RUNNING)
    )
    active_bots = len(list(session.exec(bots_statement)))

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

    return DashboardSummary(
        total_equity=float(total_equity),
        total_unrealized=float(total_unrealized),
        total_realized=float(total_realized),
        active_bots=active_bots,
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

    buckets: dict[datetime, dict[str, float]] = {}
    for snap in snapshots:
        if range_key == "24h":
            bucket = snap.timestamp.replace(minute=0, second=0, microsecond=0)
            label = bucket.strftime("%H:%M")
        else:
            bucket = snap.timestamp.replace(hour=0, minute=0, second=0, microsecond=0)
            label = bucket.strftime("%b %d")
        pnl_value = float((snap.realized_pnl or 0) + (snap.unrealized_pnl or 0))
        equity_value = float(snap.equity or pnl_value)
        slot = buckets.setdefault(bucket, {"equity": 0.0, "pnl": 0.0, "label": label})
        slot["equity"] += equity_value
        slot["pnl"] += pnl_value

    points: list[PerformancePoint] = []
    for bucket in sorted(buckets):
        slot = buckets[bucket]
        points.append(
            PerformancePoint(
                time=str(slot["label"]),
                volume=0.0,
                pnl=slot["pnl"],
                equity=slot["equity"],
            )
        )
    return points
