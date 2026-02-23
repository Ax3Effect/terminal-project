from __future__ import annotations

import pytest
from fastapi import HTTPException

from app.api.routes.strategies import _validate_delta_neutral_config

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


def _config(**overrides: object) -> dict[str, object]:
    cfg: dict[str, object] = {
        "total_qty": "1",
        "leg_a_mode": "maker",
        "leg_b_mode": "taker",
        "maker_timeout_seconds": 30,
        "maker_limit_offset_bps": "1",
    }
    cfg.update(overrides)
    return cfg


@pytest.mark.parametrize("offset", ["-0.1", "-1"])
async def test_validate_delta_neutral_rejects_negative_maker_offset(offset: str) -> None:
    with pytest.raises(HTTPException) as exc_info:
        await _validate_delta_neutral_config(_config(maker_limit_offset_bps=offset))
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "maker_limit_offset_bps must be >= 0"
