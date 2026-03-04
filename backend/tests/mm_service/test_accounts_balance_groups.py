from __future__ import annotations

from decimal import Decimal

from app.mm_service.accounts import _build_balance_groups


def _to_decimal(value: str | int | float) -> Decimal:
    return Decimal(str(value))


def test_build_balance_groups_aggregates_usd_stables() -> None:
    balances = [
        {"asset": "USD", "total": "10", "available": "9"},
        {"asset": "USDC", "total": "100.5", "available": "80.25"},
        {"asset": "USDT", "total": "4", "available": "3.5"},
        {"asset": "BTC", "total": "1", "available": "1"},
    ]

    groups = _build_balance_groups("hyperliquid", balances)
    stable_group = next(g for g in groups if g["group_id"] == "USD_STABLE")

    assert _to_decimal(stable_group["total"]) == Decimal("114.5")
    assert _to_decimal(stable_group["available"]) == Decimal("92.75")
    assert {item["normalized_asset"] for item in stable_group["components"]} == {
        "USD",
        "USDC",
        "USDT",
    }


def test_build_balance_groups_normalizes_asset_case_and_sums_duplicates() -> None:
    balances = [
        {"asset": "USDe", "total": "5", "available": "4"},
        {"asset": "USDE", "total": "2", "available": "1.5"},
    ]

    groups = _build_balance_groups("ethereal", balances)
    stable_group = next(g for g in groups if g["group_id"] == "USD_STABLE")
    usde_component = next(
        item
        for item in stable_group["components"]
        if item["normalized_asset"] == "USDE"
    )

    assert _to_decimal(usde_component["total"]) == Decimal("7")
    assert _to_decimal(usde_component["available"]) == Decimal("5.5")
    assert _to_decimal(stable_group["total"]) == Decimal("7")
    assert _to_decimal(stable_group["available"]) == Decimal("5.5")
