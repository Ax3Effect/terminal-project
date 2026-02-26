from __future__ import annotations

from datetime import datetime, timedelta
from threading import Lock

import sqlalchemy as sa
from fastapi import APIRouter
from sqlmodel import select

from app.api.deps import SessionDep
from app.models import OrderFill, PublicPlatformStats, Strategy, StrategyStatus, User, utcnow

router = APIRouter(prefix="/public", tags=["public"])

_PUBLIC_STATS_CACHE_TTL = timedelta(seconds=60)
_PUBLIC_STATS_CACHE: tuple[datetime, PublicPlatformStats] | None = None
_PUBLIC_STATS_CACHE_LOCK = Lock()


def _to_int(value: object) -> int:
    try:
        return int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0


def _to_float(value: object) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def _query_public_platform_stats(session: SessionDep) -> PublicPlatformStats:
    users_count = _to_int(session.exec(select(sa.func.count()).select_from(User)).one())
    deployed_count = _to_int(
        session.exec(
            select(sa.func.count())
            .select_from(Strategy)
            .where(Strategy.status != StrategyStatus.DRAFT)
        ).one()
    )
    total_volume = _to_float(
        session.exec(
            select(
                sa.func.coalesce(
                    sa.func.sum(sa.func.abs(OrderFill.price * OrderFill.size)),
                    0,
                )
            )
        ).one()
    )
    return PublicPlatformStats(
        registered_users=users_count,
        total_volume=total_volume,
        total_deployed_strategies=deployed_count,
    )


@router.get("/stats", response_model=PublicPlatformStats)
def get_public_platform_stats(session: SessionDep) -> PublicPlatformStats:
    global _PUBLIC_STATS_CACHE
    now = utcnow()
    with _PUBLIC_STATS_CACHE_LOCK:
        if _PUBLIC_STATS_CACHE is not None:
            cached_at, payload = _PUBLIC_STATS_CACHE
            if now - cached_at < _PUBLIC_STATS_CACHE_TTL:
                return payload

        payload = _query_public_platform_stats(session)
        _PUBLIC_STATS_CACHE = (now, payload)
        return payload
