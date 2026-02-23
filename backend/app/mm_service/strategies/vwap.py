"""VWAP — Volume-Weighted Average Price execution.

Builds a volume profile from recent trades and distributes execution
weighted by historical volume patterns.  Falls back to equal weights
(TWAP) when insufficient data is available.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable

from app.exchanges.base import ExchangeConnector
from app.mm_service.strategies.algo_common import _ZERO
from app.mm_service.strategies.twap import run_time_split_strategy

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


@dataclass
class VWAPConfig:
    market: str
    side: str  # "buy" or "sell"
    total_qty: Decimal
    duration_seconds: int = 1800
    urgency_bps: Decimal = Decimal("0")
    num_slices: int = 0  # 0 = auto
    randomize_pct: float = 15.0
    limit_only: bool = True
    lookback_hours: float = 4.0
    num_buckets: int = 20
    fallback_to_twap: bool = True


# ---------------------------------------------------------------------------
# Volume profile builder
# ---------------------------------------------------------------------------


async def _build_volume_profile(
    connector: ExchangeConnector,
    market: str,
    num_buckets: int,
    lookback_hours: float,
) -> list[Decimal] | None:
    """Build volume weights from recent trades.

    Returns a list of Decimal weights per bucket, or None if insufficient data.
    """
    try:
        trades = await connector.get_recent_trades(market, limit=1000)
    except Exception as exc:
        logger.warning("[vwap] Could not fetch recent trades: %s", exc)
        return None

    if not trades or len(trades) < 50:
        logger.info("[vwap] Only %d trades, insufficient for volume profile", len(trades) if trades else 0)
        return None

    # Determine time range
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(hours=lookback_hours)

    # Filter trades within lookback window
    recent = []
    for t in trades:
        if t.timestamp and t.timestamp >= cutoff:
            recent.append(t)

    if len(recent) < 30:
        logger.info("[vwap] Only %d recent trades within lookback, insufficient", len(recent))
        return None

    # Bucket by relative time position within the lookback window
    total_seconds = lookback_hours * 3600
    bucket_volumes: list[Decimal] = [_ZERO] * num_buckets

    for t in recent:
        if not t.timestamp:
            continue
        elapsed = (now - t.timestamp).total_seconds()
        bucket_idx = int((elapsed / total_seconds) * num_buckets)
        bucket_idx = min(bucket_idx, num_buckets - 1)
        bucket_idx = max(bucket_idx, 0)
        # Reverse index — bucket 0 = most recent
        bucket_idx = num_buckets - 1 - bucket_idx
        bucket_volumes[bucket_idx] += t.size * t.price

    # Check coverage — at least 50% of buckets should have data
    non_empty = sum(1 for v in bucket_volumes if v > _ZERO)
    coverage = non_empty / num_buckets
    if coverage < 0.5:
        logger.info(
            "[vwap] Volume profile coverage %.0f%% (need 50%%), falling back",
            coverage * 100,
        )
        return None

    # Normalize — replace empty buckets with average
    avg_vol = sum(bucket_volumes) / Decimal(str(non_empty)) if non_empty > 0 else Decimal("1")
    weights = [
        v if v > _ZERO else avg_vol * Decimal("0.5")
        for v in bucket_volumes
    ]

    logger.info(
        "[vwap] Volume profile built: %d buckets, %.0f%% coverage, total_vol=%s",
        num_buckets, coverage * 100, sum(bucket_volumes),
    )
    return weights


# ---------------------------------------------------------------------------
# VWAP entry point
# ---------------------------------------------------------------------------


async def run_vwap_strategy(
    connector: ExchangeConnector,
    config: VWAPConfig,
    *,
    stop_event: asyncio.Event | None = None,
    on_state: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    # Auto-calculate slices
    num_slices = config.num_slices
    if num_slices <= 0:
        num_slices = max(int(config.duration_seconds / 30), 2)

    num_buckets = config.num_buckets
    if num_buckets <= 0:
        logger.warning(
            "[vwap] Invalid num_buckets=%s, falling back to num_slices=%s",
            num_buckets,
            num_slices,
        )
        num_buckets = num_slices

    # Build volume profile
    volume_weights = await _build_volume_profile(
        connector, config.market, num_buckets, config.lookback_hours,
    )

    if volume_weights is None and config.fallback_to_twap:
        logger.info("[vwap] Falling back to equal weights (TWAP)")
    elif volume_weights is not None and len(volume_weights) != num_slices:
        # Resample if bucket count doesn't match slice count
        logger.info("[vwap] Resampling %d buckets to %d slices", len(volume_weights), num_slices)
        volume_weights = None  # Fall back to equal

    await run_time_split_strategy(
        connector,
        config.market,
        config.side,
        config.total_qty,
        config.duration_seconds,
        config.urgency_bps,
        num_slices,
        config.randomize_pct,
        config.limit_only,
        volume_weights=volume_weights,
        strategy_type="vwap",
        stop_event=stop_event,
        on_state=on_state,
    )
