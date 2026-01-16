from __future__ import annotations

import uuid

from fastapi import Depends, FastAPI

from app.mm_service.runner import start_run, stop_run
from app.mm_service.security import require_mm_token
from app.mm_service.validation import validate_credential

app = FastAPI(title="terminal MM Bot")


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/runs/{bot_run_id}/start")
async def start_strategy(bot_run_id: uuid.UUID, _: None = Depends(require_mm_token)) -> dict[str, str]:
    await start_run(bot_run_id)
    return {"status": "started"}


@app.post("/runs/{bot_run_id}/stop")
async def stop_strategy(bot_run_id: uuid.UUID, _: None = Depends(require_mm_token)) -> dict[str, str]:
    await stop_run(bot_run_id)
    return {"status": "stopped"}


@app.post("/credentials/{credential_id}/validate")
async def validate_exchange_credential(
    credential_id: uuid.UUID,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await validate_credential(credential_id)
