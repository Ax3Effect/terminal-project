from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from fastapi import HTTPException

from fastapi import APIRouter

router = APIRouter(prefix="/funding", tags=["funding"])

_LORIS_CACHE_TTL = timedelta(seconds=60)
_LORIS_CACHE: tuple[datetime, dict[str, Any]] | None = None


async def _fetch_loris_payload() -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=10.0) as client:
        response = await client.get(
            "https://api.loris.tools/funding",
            headers={"Accept": "application/json"},
        )
        response.raise_for_status()
        return response.json()


@router.get("")
async def get_funding() -> dict[str, Any]:
    global _LORIS_CACHE
    now = datetime.now(timezone.utc)
    if _LORIS_CACHE:
        cached_at, payload = _LORIS_CACHE
        if now - cached_at < _LORIS_CACHE_TTL:
            return payload
    try:
        payload = await _fetch_loris_payload()
    except httpx.HTTPStatusError as exc:  # pragma: no cover - upstream errors
        status = exc.response.status_code
        detail = exc.response.text or str(exc)
        raise HTTPException(status_code=status, detail=detail) from exc
    except httpx.RequestError as exc:  # pragma: no cover - upstream errors
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    _LORIS_CACHE = (now, payload)
    return payload


@router.get("/opportunities", response_model=list[dict[str, Any]])
def list_opportunities() -> list[dict[str, Any]]:
    return []


@router.get("/rates", response_model=list[dict[str, Any]])
def list_rates() -> list[dict[str, Any]]:
    return []
