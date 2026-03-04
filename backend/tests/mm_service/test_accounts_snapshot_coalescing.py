from __future__ import annotations

import asyncio
import uuid

import pytest

from app.mm_service import accounts as accounts_module


@pytest.fixture(autouse=True)
def _reset_in_flight_snapshot_tasks() -> None:
    accounts_module._IN_FLIGHT_SNAPSHOT_TASKS.clear()


def test_get_account_snapshot_coalesces_concurrent_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    credential_id = uuid.uuid4()
    calls = {"count": 0}
    started: asyncio.Event | None = None
    release: asyncio.Event | None = None

    async def _fake_load(loaded_id: uuid.UUID) -> dict[str, object]:
        assert started is not None
        assert release is not None
        assert loaded_id == credential_id
        calls["count"] += 1
        started.set()
        await release.wait()
        return {"ok": True, "marker": calls["count"]}

    monkeypatch.setattr(accounts_module, "_load_account_snapshot", _fake_load)

    async def _run() -> list[dict[str, object]]:
        nonlocal started, release
        started = asyncio.Event()
        release = asyncio.Event()
        tasks = [
            asyncio.create_task(accounts_module.get_account_snapshot(credential_id))
            for _ in range(5)
        ]
        await started.wait()
        release.set()
        results = await asyncio.gather(*tasks)
        await asyncio.sleep(0)
        return results

    results = asyncio.run(_run())

    assert calls["count"] == 1
    assert results == [{"ok": True, "marker": 1}] * 5
    assert credential_id not in accounts_module._IN_FLIGHT_SNAPSHOT_TASKS


def test_cancelled_caller_does_not_drop_shared_snapshot_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    credential_id = uuid.uuid4()
    calls = {"count": 0}
    started: asyncio.Event | None = None
    release: asyncio.Event | None = None

    async def _fake_load(loaded_id: uuid.UUID) -> dict[str, object]:
        assert started is not None
        assert release is not None
        assert loaded_id == credential_id
        calls["count"] += 1
        started.set()
        await release.wait()
        return {"ok": True}

    monkeypatch.setattr(accounts_module, "_load_account_snapshot", _fake_load)

    async def _run() -> dict[str, object]:
        nonlocal started, release
        started = asyncio.Event()
        release = asyncio.Event()
        first = asyncio.create_task(accounts_module.get_account_snapshot(credential_id))
        await started.wait()
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first

        second = asyncio.create_task(accounts_module.get_account_snapshot(credential_id))
        release.set()
        result = await second
        await asyncio.sleep(0)
        return result

    result = asyncio.run(_run())

    assert calls["count"] == 1
    assert result == {"ok": True}
    assert credential_id not in accounts_module._IN_FLIGHT_SNAPSHOT_TASKS
