from datetime import datetime

from fastapi import APIRouter, Query
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.models import BotRun, BotStatus, DashboardSummary, PerformancePoint, PnLSnapshot, Strategy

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
        select(PnLSnapshot)
        .join(Strategy, Strategy.id == PnLSnapshot.strategy_id)
        .where(Strategy.user_id == current_user.id)
    )
    snapshots = list(session.exec(pnl_statement))
    latest_by_strategy: dict[str, PnLSnapshot] = {}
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
    range_key: str = Query(default="24h", pattern="^(24h|30d|all)$"),
) -> list[PerformancePoint]:
    _ = range_key
    now = datetime.utcnow()
    points = []
    for idx in range(6):
        label = now.replace(hour=idx * 4, minute=0, second=0, microsecond=0)
        points.append(
            PerformancePoint(
                time=label.strftime("%H:%M"),
                volume=0.0,
                pnl=0.0,
            )
        )
    return points
