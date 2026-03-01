from __future__ import annotations

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from starlette.concurrency import run_in_threadpool
from sqlmodel import Session

from app.api import deps
from app.core.config import settings
from app.core.db import engine
from app.streaming.trading import trading_stream

router = APIRouter(prefix="/ws", tags=["ws"])
internal_router = APIRouter(prefix="/internal", tags=["internal"])


def _extract_token(websocket: WebSocket) -> str | None:
    token = websocket.query_params.get("token")
    if token:
        return token
    auth_header = websocket.headers.get("authorization")
    if auth_header and auth_header.lower().startswith("bearer "):
        return auth_header.split(" ", 1)[1].strip()
    return None


async def _authenticate_user(token: str, *, referral_code: str | None = None) -> None:
    def _sync_auth() -> None:
        with Session(engine) as session:
            deps.resolve_user_from_token(
                session, token, referral_code=referral_code
            )

    await run_in_threadpool(_sync_auth)


@router.websocket("/trading")
async def trading_ws(websocket: WebSocket) -> None:
    token = _extract_token(websocket)
    await websocket.accept()
    if not token:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    try:
        await _authenticate_user(
            token,
            referral_code=websocket.headers.get("x-referral-code"),
        )
    except Exception:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    active_credential: str | None = None

    try:
        while True:
            message = await websocket.receive_json()
            msg_type = str(message.get("type", "")).strip()
            if msg_type == "ping":
                await websocket.send_json({"type": "pong"})
                continue
            if msg_type == "subscribe":
                credential_id = str(message.get("credential_id") or "").strip()
                if not credential_id:
                    await websocket.send_json(
                        {"type": "error", "message": "Missing credential_id"}
                    )
                    continue
                if active_credential and active_credential != credential_id:
                    await trading_stream.unsubscribe(active_credential, websocket)
                active_credential = credential_id
                await trading_stream.subscribe(credential_id, websocket)
                snapshot = trading_stream.snapshot_payload(credential_id)
                if snapshot is not None:
                    await websocket.send_json(snapshot)
                continue
            if msg_type == "resync":
                credential_id = str(message.get("credential_id") or "").strip()
                if not credential_id:
                    await websocket.send_json(
                        {"type": "error", "message": "Missing credential_id"}
                    )
                    continue
                if not active_credential:
                    active_credential = credential_id
                    await trading_stream.subscribe(credential_id, websocket)
                snapshot = trading_stream.snapshot_payload(credential_id)
                if snapshot is not None:
                    await websocket.send_json(snapshot)
                continue
            await websocket.send_json(
                {"type": "error", "message": f"Unsupported message type: {msg_type}"}
            )
    except WebSocketDisconnect:
        if active_credential:
            await trading_stream.unsubscribe(active_credential, websocket)


@internal_router.websocket("/trading-stream")
async def trading_stream_ingest(websocket: WebSocket) -> None:
    token = _extract_token(websocket)
    await websocket.accept()
    if settings.MM_BOT_TOKEN and token != settings.MM_BOT_TOKEN:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    try:
        while True:
            event = await websocket.receive_json()
            credential_id = str(event.get("credential_id") or "").strip()
            if not credential_id:
                await websocket.send_json(
                    {"type": "error", "message": "Missing credential_id"}
                )
                continue
            await trading_stream.publish(credential_id, event)
    except WebSocketDisconnect:
        return
