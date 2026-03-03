from __future__ import annotations

import uuid

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from starlette.concurrency import run_in_threadpool
from sqlmodel import Session

from app.api import deps
from app.core.config import settings
from app.core.db import engine
from app.models import ExchangeCredential
from app.streaming.terminal_trading import terminal_trading_stream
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


async def _authenticate_user(token: str, *, referral_code: str | None = None) -> str:
    def _sync_auth() -> str:
        with Session(engine) as session:
            user = deps.resolve_user_from_token(
                session, token, referral_code=referral_code
            )
            return str(user.id)

    return await run_in_threadpool(_sync_auth)


async def _resolve_owned_credential(
    user_id: str, credential_id: str
) -> tuple[str | None, str | None]:
    def _sync_lookup() -> tuple[str | None, str | None]:
        try:
            credential_uuid = uuid.UUID(str(credential_id))
        except Exception:
            return None, "Invalid credential_id"
        with Session(engine) as session:
            credential = session.get(ExchangeCredential, credential_uuid)
            if credential is None:
                return None, "Credential not found"
            if str(credential.user_id) != user_id:
                return None, "Not enough permissions"
            return str(credential.id), None

    return await run_in_threadpool(_sync_lookup)


@router.websocket("/trading")
async def trading_ws(websocket: WebSocket) -> None:
    token = _extract_token(websocket)
    await websocket.accept()
    if not token:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    try:
        user_id = await _authenticate_user(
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
                owned_credential_id, error = await _resolve_owned_credential(
                    user_id, credential_id
                )
                if error:
                    await websocket.send_json({"type": "error", "message": error})
                    continue
                credential_id = str(owned_credential_id)
                if active_credential == credential_id:
                    snapshot = trading_stream.snapshot_payload(credential_id)
                    if snapshot is not None:
                        await websocket.send_json(snapshot)
                    continue
                try:
                    await terminal_trading_stream.acquire(credential_id)
                except Exception:
                    await websocket.send_json(
                        {"type": "error", "message": "Trading stream unavailable"}
                    )
                    continue
                if active_credential and active_credential != credential_id:
                    await trading_stream.unsubscribe(active_credential, websocket)
                    await terminal_trading_stream.release(active_credential)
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
                owned_credential_id, error = await _resolve_owned_credential(
                    user_id, credential_id
                )
                if error:
                    await websocket.send_json({"type": "error", "message": error})
                    continue
                credential_id = str(owned_credential_id)
                if not active_credential:
                    try:
                        await terminal_trading_stream.acquire(credential_id)
                    except Exception:
                        await websocket.send_json(
                            {
                                "type": "error",
                                "message": "Trading stream unavailable",
                            }
                        )
                        continue
                    active_credential = credential_id
                    await trading_stream.subscribe(credential_id, websocket)
                elif active_credential != credential_id:
                    try:
                        await terminal_trading_stream.acquire(credential_id)
                    except Exception:
                        await websocket.send_json(
                            {
                                "type": "error",
                                "message": "Trading stream unavailable",
                            }
                        )
                        continue
                    await trading_stream.unsubscribe(active_credential, websocket)
                    await terminal_trading_stream.release(active_credential)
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
            await terminal_trading_stream.release(active_credential)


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
