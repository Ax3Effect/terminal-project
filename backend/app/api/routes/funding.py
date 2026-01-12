from typing import Any

from fastapi import APIRouter

router = APIRouter(prefix="/funding", tags=["funding"])


@router.get("/opportunities", response_model=list[dict[str, Any]])
def list_opportunities() -> list[dict[str, Any]]:
    return []


@router.get("/rates", response_model=list[dict[str, Any]])
def list_rates() -> list[dict[str, Any]]:
    return []
