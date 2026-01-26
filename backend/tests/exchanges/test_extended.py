from __future__ import annotations

from decimal import Decimal

import pytest

from app.exchanges.extended import ExtendedExchangeConnector


def test_apply_size_rules_rounds_down() -> None:
    size = Decimal("1.23456")
    result = ExtendedExchangeConnector._apply_size_rules(
        size=size,
        min_size=Decimal("0.1"),
        step=Decimal("0.01"),
        precision=3,
    )
    assert result == Decimal("1.230")


def test_apply_size_rules_below_min_raises() -> None:
    with pytest.raises(ValueError):
        ExtendedExchangeConnector._apply_size_rules(
            size=Decimal("0.05"),
            min_size=Decimal("0.1"),
            step=Decimal("0.01"),
            precision=2,
        )


def test_apply_size_rules_zero_after_rounding_raises() -> None:
    with pytest.raises(ValueError):
        ExtendedExchangeConnector._apply_size_rules(
            size=Decimal("0.0004"),
            min_size=Decimal("0.0"),
            step=Decimal("0.001"),
            precision=6,
        )
