from __future__ import annotations

import asyncio
import uuid
from unittest.mock import AsyncMock

import pytest

from app.mm_service import runner

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


async def test_heartbeat_loop_survives_transient_status_update_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bot_run_id = uuid.uuid4()
    stop_event = asyncio.Event()
    calls = 0

    async def _fake_update(_bot_run_id: uuid.UUID, _status: object, _error: str | None = None) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("transient db error")
        stop_event.set()

    async def _no_sleep(_seconds: float) -> None:
        return None

    monkeypatch.setattr("app.mm_service.runner._update_bot_status", _fake_update)
    monkeypatch.setattr("app.mm_service.runner.asyncio.sleep", _no_sleep)

    await runner._heartbeat_loop(bot_run_id, stop_event)

    assert calls >= 2


async def test_start_run_replaces_done_handle_and_cleans_up(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bot_run_id = uuid.uuid4()
    release = asyncio.Event()
    entered = asyncio.Event()

    old_task = asyncio.create_task(asyncio.sleep(0))
    await old_task
    runner._BOT_HANDLES[bot_run_id] = runner.BotHandle(
        task=old_task,
        stop_event=asyncio.Event(),
    )

    async def _fake_bot_loop(_bot_run_id: uuid.UUID, _stop_event: asyncio.Event) -> None:
        entered.set()
        await release.wait()

    monkeypatch.setattr("app.mm_service.runner._bot_loop", _fake_bot_loop)

    try:
        await runner.start_run(bot_run_id)
        await asyncio.wait_for(entered.wait(), timeout=1)

        assert bot_run_id in runner._BOT_HANDLES
        assert runner._BOT_HANDLES[bot_run_id].task is not old_task

        release.set()
        await asyncio.wait_for(runner._BOT_HANDLES[bot_run_id].task, timeout=1)
        assert bot_run_id not in runner._BOT_HANDLES
    finally:
        release.set()
        runner._BOT_HANDLES.pop(bot_run_id, None)


async def test_bot_loop_unhandled_exception_marks_run_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bot_run_id = uuid.uuid4()
    update_status = AsyncMock()

    class _BrokenSession:
        def __enter__(self):
            raise RuntimeError("session exploded")

        def __exit__(self, _exc_type, _exc, _tb):
            return False

    monkeypatch.setattr("app.mm_service.runner.Session", lambda _engine: _BrokenSession())
    monkeypatch.setattr("app.mm_service.runner._update_bot_status", update_status)

    await runner._bot_loop(bot_run_id, asyncio.Event())

    update_status.assert_awaited()
    args = update_status.await_args.args
    assert args[0] == bot_run_id
    assert args[1] == runner.BotStatus.ERROR
    assert "Runner crashed: session exploded" in args[2]
