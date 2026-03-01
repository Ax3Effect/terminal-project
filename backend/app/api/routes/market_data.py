from __future__ import annotations

from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from sqlmodel import Session
from starlette.concurrency import run_in_threadpool

from app.api import deps
from app.core.db import engine
from app.streaming.market_data import (
    DEFAULT_DEPTH,
    MarketTopic,
    build_market_topic,
    market_data_stream,
)

router = APIRouter(prefix="/ws", tags=["ws"])

DEFAULT_CHANNELS = ("ticker", "top_of_book")
GUEST_MARKET_DATA_TOKEN = "guest"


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


def _is_guest_market_data_token(token: str) -> bool:
    return token == GUEST_MARKET_DATA_TOKEN


def _parse_depth(value: Any) -> int:
    if value is None:
        return DEFAULT_DEPTH
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Depth must be an integer") from exc


def _parse_channels(value: Any) -> list[str]:
    if value is None:
        return list(DEFAULT_CHANNELS)
    if isinstance(value, str):
        channels = [value]
    elif isinstance(value, list):
        channels = [str(item) for item in value]
    else:
        raise ValueError("Channels must be a string or list of strings")

    normalized = [channel.strip() for channel in channels if channel.strip()]
    if not normalized:
        raise ValueError("At least one channel is required")
    return normalized


def _build_topics_from_message(
    message: dict[str, Any], *, require_target: bool
) -> list[MarketTopic]:
    topics_raw = message.get("topics")

    topic_specs: list[dict[str, Any]]
    if topics_raw is None:
        topic_specs = [message]
    elif isinstance(topics_raw, list):
        topic_specs = []
        for raw_topic in topics_raw:
            if not isinstance(raw_topic, dict):
                raise ValueError("Each topic must be an object")
            topic_specs.append(raw_topic)
    else:
        raise ValueError("Topics must be a list")

    topics: list[MarketTopic] = []
    for spec in topic_specs:
        exchange_value = spec.get("exchange", message.get("exchange"))
        symbol_value = spec.get("symbol", message.get("symbol"))

        if exchange_value is None or symbol_value is None:
            if require_target:
                raise ValueError("Exchange and symbol are required")
            continue

        channels_value = spec.get("channels")
        if channels_value is None:
            channels_value = spec.get("channel")
        if channels_value is None:
            channels_value = message.get("channels", message.get("channel"))

        depth_value = spec.get("depth", message.get("depth"))
        depth = _parse_depth(depth_value)
        channels = _parse_channels(channels_value)

        for channel in channels:
            topics.append(
                build_market_topic(
                    exchange=str(exchange_value),
                    symbol=str(symbol_value),
                    channel=channel,
                    depth=depth,
                )
            )

    deduped: list[MarketTopic] = []
    seen: set[MarketTopic] = set()
    for topic in topics:
        if topic in seen:
            continue
        seen.add(topic)
        deduped.append(topic)

    if require_target and not deduped:
        raise ValueError("At least one topic is required")
    return deduped


@router.websocket("/market-data")
async def market_data_ws(websocket: WebSocket) -> None:
    token = _extract_token(websocket)
    await websocket.accept()
    if not token:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    if not _is_guest_market_data_token(token):
        try:
            await _authenticate_user(
                token,
                referral_code=websocket.headers.get("x-referral-code"),
            )
        except Exception:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return

    try:
        while True:
            raw_message = await websocket.receive_json()
            if not isinstance(raw_message, dict):
                await websocket.send_json(
                    {"type": "error", "message": "Message must be a JSON object"}
                )
                continue

            message = raw_message
            msg_type = str(message.get("type", "")).strip().lower()

            if msg_type == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            if msg_type == "subscribe":
                try:
                    topics = _build_topics_from_message(message, require_target=True)
                except ValueError as exc:
                    await websocket.send_json({"type": "error", "message": str(exc)})
                    continue

                snapshots = await market_data_stream.subscribe(websocket, topics)
                await websocket.send_json(
                    {
                        "type": "subscribed",
                        "topics": [topic.to_dict() for topic in topics],
                    }
                )
                for payload in snapshots:
                    await websocket.send_json(payload)
                continue

            if msg_type == "unsubscribe":
                if bool(message.get("all")):
                    await market_data_stream.unsubscribe(websocket, None)
                    await websocket.send_json({"type": "unsubscribed", "all": True})
                    continue

                try:
                    topics = _build_topics_from_message(message, require_target=False)
                except ValueError as exc:
                    await websocket.send_json({"type": "error", "message": str(exc)})
                    continue

                if not topics:
                    await market_data_stream.unsubscribe(websocket, None)
                    await websocket.send_json({"type": "unsubscribed", "all": True})
                    continue

                await market_data_stream.unsubscribe(websocket, topics)
                await websocket.send_json(
                    {
                        "type": "unsubscribed",
                        "topics": [topic.to_dict() for topic in topics],
                    }
                )
                continue

            await websocket.send_json(
                {"type": "error", "message": f"Unsupported message type: {msg_type}"}
            )
    except WebSocketDisconnect:
        return
    finally:
        await market_data_stream.unsubscribe(websocket, None)
