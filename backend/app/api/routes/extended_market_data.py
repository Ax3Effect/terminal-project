from __future__ import annotations

import re
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Query
from x10.perpetual.candles import CandleModel
from x10.perpetual.configuration import MAINNET_CONFIG, TESTNET_CONFIG, EndpointConfig
from x10.perpetual.trading_client.markets_information_module import (
    MarketsInformationModule,
)
from x10.utils.http import get_url, send_get_request

from app.core.config import settings

router = APIRouter(prefix="/extended", tags=["extended"])

_MARKETS_CACHE_TTL = timedelta(seconds=60)
_MARKET_STATS_CACHE_TTL = timedelta(seconds=15)
_MARKETS_CACHE: dict[tuple[str, ...] | None, tuple[datetime, dict[str, Any]]] = {}
_MARKET_STATS_CACHE: dict[str, tuple[datetime, dict[str, Any]]] = {}

# Global module instance for connection reuse
_GLOBAL_MODULE: MarketsInformationModule | None = None


def _get_endpoint_config() -> EndpointConfig:
    env = settings.EXTENDED_EXCHANGE_ENV or "testnet"
    return TESTNET_CONFIG if env == "testnet" else MAINNET_CONFIG


def _get_module() -> MarketsInformationModule:
    """Get or create a global module instance for connection pooling."""
    global _GLOBAL_MODULE
    if _GLOBAL_MODULE is None:
        _GLOBAL_MODULE = MarketsInformationModule(_get_endpoint_config())
    return _GLOBAL_MODULE


@asynccontextmanager
async def _markets_module() -> MarketsInformationModule:
    """Legacy context manager - now just returns the global module."""
    yield _get_module()


def _raise_upstream_error(exc: Exception) -> None:
    message = str(exc)
    match = re.search(r"code (\\d{3})", message)
    status_code = int(match.group(1)) if match else 502
    raise HTTPException(status_code=status_code, detail=message) from exc


@router.get("/info/markets")
async def get_markets(
    market: list[str] | None = Query(default=None),
) -> dict[str, Any]:
    try:
        cache_key = tuple(sorted(market)) if market else None
        now = datetime.now(timezone.utc)
        cached = _MARKETS_CACHE.get(cache_key)
        if cached:
            cached_at, payload = cached
            if now - cached_at < _MARKETS_CACHE_TTL:
                return payload
        async with _markets_module() as module:
            response = await module.get_markets(market_names=market)
        payload = response.model_dump(mode="json", by_alias=True)
        _MARKETS_CACHE[cache_key] = (now, payload)
        return payload
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)


@router.get("/info/markets/{market}/stats")
async def get_market_stats(market: str) -> dict[str, Any]:
    try:
        cache_key = market.upper()
        now = datetime.now(timezone.utc)
        cached = _MARKET_STATS_CACHE.get(cache_key)
        if cached:
            cached_at, payload = cached
            if now - cached_at < _MARKET_STATS_CACHE_TTL:
                return payload
        async with _markets_module() as module:
            response = await module.get_market_statistics(market_name=market)
        payload = response.model_dump(mode="json", by_alias=True)
        _MARKET_STATS_CACHE[cache_key] = (now, payload)
        return payload
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)


@router.get("/info/markets/{market}/orderbook")
async def get_market_orderbook(market: str) -> dict[str, Any]:
    try:
        async with _markets_module() as module:
            response = await module.get_orderbook_snapshot(market_name=market)
        return response.model_dump(mode="json", by_alias=True)
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)


@router.get("/info/{market}/funding")
async def get_market_funding(
    market: str,
    start_time: int | None = Query(default=None, alias="startTime"),
    end_time: int | None = Query(default=None, alias="endTime"),
) -> dict[str, Any]:
    try:
        config = _get_endpoint_config()
        url = get_url(
            f"{config.api_base_url}/info/<market>/funding",
            market=market,
            query={
                "startTime": start_time,
                "endTime": end_time,
            },
        )
        async with httpx.AsyncClient(timeout=20.0) as client:
            response = await client.get(url)
            response.raise_for_status()
        return response.json()
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)


@router.get("/info/candles/{market}/trades")
async def get_trade_candles(
    market: str,
    interval: str | None = Query(default=None),
    start_time: int | None = Query(default=None, alias="startTime"),
    end_time: int | None = Query(default=None, alias="endTime"),
    limit: int | None = Query(default=None),
) -> dict[str, Any]:
    try:
        config = _get_endpoint_config()
        async with _markets_module() as module:
            url = get_url(
                f"{config.api_base_url}/info/candles/<market>/<candle_type>",
                market=market,
                candle_type="trades",
                query={
                    "interval": interval,
                    "startTime": start_time,
                    "endTime": end_time,
                    "limit": limit,
                },
            )
            response = await send_get_request(
                await module.get_session(), url, list[CandleModel]
            )
        return response.model_dump(mode="json", by_alias=True)
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)
