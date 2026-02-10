from __future__ import annotations

from datetime import datetime
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Query

from app.core.config import settings

router = APIRouter(prefix="/funding", tags=["funding"])

async def _funding_get(
    path: str, params: dict[str, str | int | float | None] | None = None
) -> Any:
    timeout = settings.FUNDING_SERVICE_TIMEOUT_SECONDS
    async with httpx.AsyncClient(timeout=timeout) as client:
        url = f"{settings.FUNDING_SERVICE_URL.rstrip('/')}{path}"
        try:
            response = await client.get(
                url,
                params=params,
                headers={"Accept": "application/json"},
            )
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            detail = exc.response.text or str(exc)
            raise HTTPException(status_code=status, detail=detail) from exc
        except httpx.RequestError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
    return response.json()


@router.get("")
async def get_funding() -> dict[str, Any]:
    payload = await _funding_get("/api/v1/rates/latest")
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=502, detail="Invalid funding payload")


@router.get("/exchanges", response_model=list[dict[str, Any]])
async def list_exchanges() -> list[dict[str, Any]]:
    payload = await _funding_get("/api/v1/exchanges")
    if isinstance(payload, list):
        return payload
    raise HTTPException(status_code=502, detail="Invalid exchanges payload")


@router.get("/symbols", response_model=list[dict[str, Any]])
async def list_symbols() -> list[dict[str, Any]]:
    payload = await _funding_get("/api/v1/symbols")
    if isinstance(payload, list):
        return payload
    raise HTTPException(status_code=502, detail="Invalid symbols payload")


@router.get("/rates/latest")
async def get_latest_rates() -> dict[str, Any]:
    payload = await _funding_get("/api/v1/rates/latest")
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=502, detail="Invalid latest rates payload")


@router.get("/rates/history")
async def get_history(
    exchange: str = Query(..., description="Exchange slug"),
    symbol: str = Query(..., description="Symbol name, e.g. BTC-USD"),
    from_: datetime = Query(..., alias="from", description="Start datetime (ISO)"),
    to: datetime = Query(..., description="End datetime (ISO)"),
) -> dict[str, Any]:
    payload = await _funding_get(
        "/api/v1/rates/history",
        params={
            "exchange": exchange,
            "symbol": symbol,
            "from": from_.isoformat(),
            "to": to.isoformat(),
        },
    )
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=502, detail="Invalid history payload")


@router.get("/rates/spread")
async def get_spread(symbol: str = Query(..., description="Canonical symbol name")) -> dict[str, Any]:
    payload = await _funding_get("/api/v1/rates/spread", params={"symbol": symbol})
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=502, detail="Invalid spread payload")


@router.get("/rates/avg-apr")
async def get_avg_apr() -> dict[str, Any]:
    payload = await _funding_get("/api/v1/rates/avg-apr")
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=502, detail="Invalid avg-apr payload")


@router.get("/health")
async def funding_health() -> dict[str, Any]:
    payload = await _funding_get("/health")
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=502, detail="Invalid funding health payload")
