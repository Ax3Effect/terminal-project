from __future__ import annotations

from contextlib import asynccontextmanager
import re
from typing import Any, List

from fastapi import APIRouter, HTTPException, Query
from x10.perpetual.candles import CandleModel
from x10.perpetual.configuration import MAINNET_CONFIG, TESTNET_CONFIG, EndpointConfig
from x10.perpetual.trading_client.markets_information_module import (
    MarketsInformationModule,
)
from x10.utils.http import get_url, send_get_request

from app.core.config import settings

router = APIRouter(prefix="/extended", tags=["extended"])


def _get_endpoint_config() -> EndpointConfig:
    env = settings.EXTENDED_EXCHANGE_ENV or "testnet"
    return TESTNET_CONFIG if env == "testnet" else MAINNET_CONFIG


@asynccontextmanager
async def _markets_module() -> MarketsInformationModule:
    module = MarketsInformationModule(_get_endpoint_config())
    try:
        yield module
    finally:
        await module.close_session()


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
        async with _markets_module() as module:
            response = await module.get_markets(market_names=market)
        return response.model_dump(mode="json", by_alias=True)
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)


@router.get("/info/markets/{market}/stats")
async def get_market_stats(market: str) -> dict[str, Any]:
    try:
        async with _markets_module() as module:
            response = await module.get_market_statistics(market_name=market)
        return response.model_dump(mode="json", by_alias=True)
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
                await module.get_session(), url, List[CandleModel]
            )
        return response.model_dump(mode="json", by_alias=True)
    except Exception as exc:  # pragma: no cover - upstream errors
        _raise_upstream_error(exc)
