from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

from app.mm_service import runner

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


async def _run_with_patched_updater(
    fn: Callable[[list[dict[str, Any]]], "asyncio.Future[None]"] | Callable[[list[dict[str, Any]]], None],
) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []

    async def fake_update(_bot_run_id: uuid.UUID, state: dict[str, Any]) -> None:
        calls.append(dict(state))

    with patch(
        "app.mm_service.runner._update_runtime_state",
        new=AsyncMock(side_effect=fake_update),
    ):
        await fn(calls)

    return calls


async def test_runtime_state_updates_are_coalesced() -> None:
    bot_run_id = uuid.uuid4()

    async def scenario(_calls: list[dict[str, Any]]) -> None:
        try:
            runner._queue_runtime_state_update(bot_run_id, {"mid": "100", "sigma": "0.1"})
            runner._queue_runtime_state_update(bot_run_id, {"kappa": "1.7"})
            await asyncio.sleep(runner._RUNTIME_STATE_DEBOUNCE_SECONDS + 0.05)
        finally:
            await runner._drain_runtime_state_updates(bot_run_id)

    calls = await _run_with_patched_updater(scenario)
    assert len(calls) == 1
    assert calls[0]["mid"] == "100"
    assert calls[0]["sigma"] == "0.1"
    assert calls[0]["kappa"] == "1.7"
    assert bot_run_id not in runner._RUNTIME_STATE_ACCUMULATORS


async def test_runtime_state_latest_value_wins() -> None:
    bot_run_id = uuid.uuid4()

    async def scenario(_calls: list[dict[str, Any]]) -> None:
        try:
            runner._queue_runtime_state_update(bot_run_id, {"mid": "100", "status": "warming_up"})
            runner._queue_runtime_state_update(bot_run_id, {"mid": "101", "status": "quoting"})
            await asyncio.sleep(runner._RUNTIME_STATE_DEBOUNCE_SECONDS + 0.05)
        finally:
            await runner._drain_runtime_state_updates(bot_run_id)

    calls = await _run_with_patched_updater(scenario)
    assert len(calls) == 1
    assert calls[0]["mid"] == "101"
    assert calls[0]["status"] == "quoting"
    assert bot_run_id not in runner._RUNTIME_STATE_ACCUMULATORS
