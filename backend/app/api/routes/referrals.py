from typing import Any

from fastapi import APIRouter

router = APIRouter(prefix="/referrals", tags=["referrals"])

MOCK_TIERS = [
    {"name": "SQUAD I", "min_vol": "$0", "kickback": 10, "perks": ["Basic Routing"]},
    {
        "name": "SQUAD II",
        "min_vol": "$100k",
        "kickback": 20,
        "perks": ["Priority Execution", "Zero Fees"],
    },
    {
        "name": "SQUAD III",
        "min_vol": "$1M",
        "kickback": 30,
        "perks": ["Custom RPC", "API Access"],
    },
]

MOCK_CODES = [
    {"code": "CENT-XM92-KL21", "status": "active", "generated_at": "2025-10-12"},
    {"code": "CENT-992A-MMX2", "status": "used", "generated_at": "2025-10-10"},
]


@router.get("/tiers", response_model=list[dict[str, Any]])
def list_tiers() -> list[dict[str, Any]]:
    return MOCK_TIERS


@router.get("/codes", response_model=list[dict[str, Any]])
def list_codes() -> list[dict[str, Any]]:
    return MOCK_CODES


@router.post("/codes", response_model=dict[str, Any])
def create_code() -> dict[str, Any]:
    return {"code": "CENT-NEWC-ODE1", "status": "active", "generated_at": "2026-01-07"}
