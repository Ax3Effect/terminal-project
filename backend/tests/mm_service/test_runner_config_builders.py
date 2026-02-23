from __future__ import annotations

from decimal import Decimal

from app.mm_service.runner import _build_delta_neutral_config


def test_build_delta_neutral_config_normalizes_modes() -> None:
    cfg = _build_delta_neutral_config(
        {
            "total_qty": "1.5",
            "leg_a_mode": "MAKER",
            "leg_b_mode": "TaKeR",
            "maker_limit_offset_bps": "2",
            "maker_timeout_seconds": 10,
        }
    )
    assert cfg is not None
    assert cfg.leg_a_mode == "maker"
    assert cfg.leg_b_mode == "taker"
    assert cfg.maker_limit_offset_bps == Decimal("2")


def test_build_delta_neutral_config_rejects_invalid_values() -> None:
    assert _build_delta_neutral_config({"total_qty": "-1"}) is None
    assert _build_delta_neutral_config({"total_qty": "1", "leg_a_mode": "foo"}) is None
    assert (
        _build_delta_neutral_config(
            {"total_qty": "1", "maker_limit_offset_bps": "-1"}
        )
        is None
    )
    assert (
        _build_delta_neutral_config(
            {"total_qty": "1", "maker_timeout_seconds": 0}
        )
        is None
    )
