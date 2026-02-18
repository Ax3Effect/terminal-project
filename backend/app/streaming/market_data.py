from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

import websockets
from fastapi import WebSocket

from app.exchanges.exceptions import MarketNotFoundError
from app.exchanges.service import ExchangeService
from app.observability import (
    dec_market_ws_connected,
    inc_market_ws_connected,
    observe_market_staleness,
    record_market_error,
    record_market_message,
    record_market_reconnect,
    set_market_active_subscribers,
    set_market_active_topics,
)
from app.streaming.ethereal_gateway import EtherealGatewayPublicClient

logger = logging.getLogger("app.streaming.market_data")

ALLOWED_CHANNELS = {"ticker", "top_of_book", "orderbook"}
EXCHANGE_ALIASES: dict[str, str] = {
    "extended": "extended",
    "ethereal": "ethereal",
    "variational": "variational-omni",
    "variational-omni": "variational-omni",
    "hyperliquid": "hyperliquid",
    "hl": "hyperliquid",
}
DEFAULT_DEPTH = 20
MIN_DEPTH = 1
MAX_DEPTH = 100
POLL_INTERVAL_BY_CHANNEL = {
    "ticker": 1.0,
    "top_of_book": 0.8,
    "orderbook": 0.8,
}
ETHEREAL_BOOK_POLL_INTERVAL_SECONDS = 0.4
EXTENDED_WS_BASE = "wss://api.starknet.extended.exchange"
EXTENDED_STALL_SNAPSHOT_SEC = 3.0


def _normalize_exchange(exchange: str) -> str:
    key = exchange.strip().lower()
    return EXCHANGE_ALIASES.get(key, key)


_EXCHANGE_PREFIXES = {alias.upper() for alias in EXCHANGE_ALIASES}


def _normalize_symbol(symbol: str) -> str:
    raw = symbol.strip()
    # Strip exchange prefix (e.g. "HYPERLIQUID:BTC-USD") but keep
    # HIP-3 DEX prefix with lowercase (e.g. "xyz:AAPL-USD").
    if ":" in raw:
        prefix, rest = raw.split(":", 1)
        if prefix.upper() in _EXCHANGE_PREFIXES:
            raw = rest.upper()
        else:
            # HIP-3 DEX prefix — lowercase prefix (API convention), uppercase asset
            raw = prefix.lower() + ":" + rest.upper()
    else:
        raw = raw.upper()
    raw = raw.replace("/", "-").replace("_", "-")
    raw = re.sub(r"-?PERP$", "", raw, flags=re.IGNORECASE)
    raw = re.sub(r"-{2,}", "-", raw)
    return raw.strip("-")


def _to_float(value: Decimal | None) -> float | None:
    if value is None:
        return None
    return float(value)


@dataclass(frozen=True, slots=True)
class MarketTopic:
    exchange: str
    symbol: str
    channel: str
    depth: int = DEFAULT_DEPTH

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "exchange": self.exchange,
            "symbol": self.symbol,
            "channel": self.channel,
        }
        if self.channel in {"top_of_book", "orderbook"}:
            payload["depth"] = self.depth
        return payload


@dataclass
class TopicState:
    subscribers: set[WebSocket] = field(default_factory=set)
    task: asyncio.Task[None] | None = None
    latest_payload: dict[str, Any] | None = None
    seq: int = 0


def build_market_topic(
    *,
    exchange: str,
    symbol: str,
    channel: str,
    depth: int = DEFAULT_DEPTH,
) -> MarketTopic:
    normalized_exchange = _normalize_exchange(exchange)
    if not normalized_exchange:
        raise ValueError("Exchange is required")

    normalized_symbol = _normalize_symbol(symbol)
    if not normalized_symbol:
        raise ValueError("Symbol is required")

    normalized_channel = channel.strip().lower()
    if normalized_channel not in ALLOWED_CHANNELS:
        raise ValueError(f"Unsupported channel: {channel}")

    normalized_depth = max(MIN_DEPTH, min(MAX_DEPTH, depth))
    if normalized_channel == "ticker":
        normalized_depth = DEFAULT_DEPTH

    return MarketTopic(
        exchange=normalized_exchange,
        symbol=normalized_symbol,
        channel=normalized_channel,
        depth=normalized_depth,
    )


class MarketDataBroker:
    def __init__(self, exchange_service: ExchangeService | None = None) -> None:
        self._exchange_service = exchange_service or ExchangeService()
        self._lock = asyncio.Lock()
        self._topics: dict[MarketTopic, TopicState] = {}
        self._ws_topics: dict[WebSocket, set[MarketTopic]] = {}
        self._ethereal_gateway = EtherealGatewayPublicClient()
        self._ethereal_products_by_symbol: dict[str, str] = {}
        self._ethereal_products_loaded_at: float = 0.0
        self._ethereal_products_lock = asyncio.Lock()
        self._topic_metric_counts: dict[tuple[str, str], int] = {}
        set_market_active_subscribers(0)

    def _refresh_activity_metrics_locked(self) -> None:
        counts: dict[tuple[str, str], int] = {}
        for topic, state in self._topics.items():
            if not state.subscribers:
                continue
            key = (topic.exchange, topic.channel)
            counts[key] = counts.get(key, 0) + 1

        for (exchange, channel), count in counts.items():
            set_market_active_topics(exchange=exchange, channel=channel, count=count)

        stale_keys = set(self._topic_metric_counts) - set(counts)
        for exchange, channel in stale_keys:
            set_market_active_topics(exchange=exchange, channel=channel, count=0)

        self._topic_metric_counts = counts
        set_market_active_subscribers(len(self._ws_topics))

    async def subscribe(
        self, websocket: WebSocket, topics: list[MarketTopic]
    ) -> list[dict[str, Any]]:
        snapshots: list[dict[str, Any]] = []
        topics_to_start: list[MarketTopic] = []

        async with self._lock:
            ws_topics = self._ws_topics.setdefault(websocket, set())
            for topic in topics:
                state = self._topics.get(topic)
                if state is None:
                    state = TopicState()
                    self._topics[topic] = state
                    topics_to_start.append(topic)
                ws_topics.add(topic)
                state.subscribers.add(websocket)
                if state.latest_payload is not None:
                    snapshots.append(state.latest_payload)

            for topic in topics_to_start:
                state = self._topics.get(topic)
                if state is None:
                    continue
                if state.task is not None and not state.task.done():
                    continue
                state.task = asyncio.create_task(
                    self._run_topic(topic),
                    name=f"market-data:{topic.exchange}:{topic.symbol}:{topic.channel}",
                )
            self._refresh_activity_metrics_locked()

        return snapshots

    async def unsubscribe(
        self, websocket: WebSocket, topics: list[MarketTopic] | None = None
    ) -> None:
        async with self._lock:
            ws_topics = self._ws_topics.get(websocket)
            if not ws_topics:
                return

            topics_to_remove = set(ws_topics if topics is None else topics)

            for topic in topics_to_remove:
                if topic not in ws_topics:
                    continue
                ws_topics.discard(topic)
                state = self._topics.get(topic)
                if state is None:
                    continue
                state.subscribers.discard(websocket)
                if not state.subscribers:
                    if state.task is not None and not state.task.done():
                        state.task.cancel()
                    self._topics.pop(topic, None)

            if not ws_topics:
                self._ws_topics.pop(websocket, None)
            self._refresh_activity_metrics_locked()

    async def _run_topic(self, topic: MarketTopic) -> None:
        task = asyncio.current_task()
        try:
            if topic.exchange == "ethereal" and topic.channel in {
                "ticker",
                "top_of_book",
                "orderbook",
            }:
                await self._run_ethereal_topic(topic)
                return
            if topic.exchange == "extended" and topic.channel in {
                "orderbook",
                "top_of_book",
            }:
                await self._run_extended_orderbook_topic(topic)
                return

            while True:
                async with self._lock:
                    state = self._topics.get(topic)
                    if state is None or not state.subscribers:
                        return

                try:
                    data = await self._fetch_topic_data(topic)
                    payload = await self._build_payload(topic, data)
                    await self._broadcast(topic, payload)
                except asyncio.CancelledError:
                    raise
                except MarketNotFoundError as exc:
                    record_market_error(
                        exchange=topic.exchange,
                        channel=topic.channel,
                        stage="market_not_found",
                    )
                    # Permanent condition (unsupported symbol on that exchange). Broadcast once then stop
                    # the topic to avoid hammering the exchange and spamming logs.
                    logger.info(
                        "Market data topic disabled (market not found) for %s:%s:%s: %s",
                        topic.exchange,
                        topic.symbol,
                        topic.channel,
                        exc,
                    )
                    await self._broadcast(
                        topic,
                        {
                            "type": "market_data_error",
                            "exchange": topic.exchange,
                            "symbol": topic.symbol,
                            "channel": topic.channel,
                            "message": str(exc),
                            "ts": time.time(),
                        },
                    )
                    return
                except Exception as exc:
                    record_market_error(
                        exchange=topic.exchange,
                        channel=topic.channel,
                        stage="run_topic",
                    )
                    logger.exception(
                        "Market data stream error for %s:%s:%s",
                        topic.exchange,
                        topic.symbol,
                        topic.channel,
                    )
                    await self._broadcast(
                        topic,
                        {
                            "type": "market_data_error",
                            "exchange": topic.exchange,
                            "symbol": topic.symbol,
                            "channel": topic.channel,
                            "message": str(exc),
                            "ts": time.time(),
                        },
                    )
                    await asyncio.sleep(1.5)
                    continue

                await asyncio.sleep(self._poll_interval(topic))
        finally:
            async with self._lock:
                state = self._topics.get(topic)
                if state is not None and state.task is task:
                    state.task = None

    async def _run_ethereal_topic(self, topic: MarketTopic) -> None:
        reconnect_delay = 0.5
        try:
            product_id = await self._resolve_ethereal_product_id(topic.symbol)
        except MarketNotFoundError as exc:
            # Same behavior as the polling path: broadcast once and stop the topic.
            await self._broadcast(
                topic,
                {
                    "type": "market_data_error",
                    "exchange": topic.exchange,
                    "symbol": topic.symbol,
                    "channel": topic.channel,
                    "message": str(exc),
                    "ts": time.time(),
                },
            )
            return

        while True:
            async with self._lock:
                state = self._topics.get(topic)
                if state is None or not state.subscribers:
                    return

            try:
                await self._run_ethereal_session(topic, product_id)
                reconnect_delay = 0.5
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                record_market_error(
                    exchange=topic.exchange,
                    channel=topic.channel,
                    stage="ethereal_stream",
                )
                logger.exception(
                    "Ethereal WS stream error for %s:%s:%s",
                    topic.exchange,
                    topic.symbol,
                    topic.channel,
                )
                await self._broadcast(
                    topic,
                    {
                        "type": "market_data_error",
                        "exchange": topic.exchange,
                        "symbol": topic.symbol,
                        "channel": topic.channel,
                        "message": str(exc),
                        "ts": time.time(),
                    },
                )
                record_market_reconnect(exchange=topic.exchange, channel=topic.channel)

            await asyncio.sleep(reconnect_delay)
            reconnect_delay = min(reconnect_delay * 2, 5.0)

    async def _run_ethereal_session(self, topic: MarketTopic, product_id: str) -> None:
        inc_market_ws_connected(exchange=topic.exchange, channel=topic.channel)
        queue: asyncio.Queue[None] = asyncio.Queue(maxsize=1)

        async def on_update() -> None:
            # Coalesce bursts; if the queue is full, it means a newer update is already pending.
            if queue.full():
                return
            try:
                queue.put_nowait(None)
            except asyncio.QueueFull:
                return

        try:
            if topic.channel in {"orderbook", "top_of_book"}:
                unsubscribe = await self._ethereal_gateway.subscribe_book_depth(
                    product_id, on_update=on_update
                )
                try:
                    while True:
                        async with self._lock:
                            state = self._topics.get(topic)
                            if state is None or not state.subscribers:
                                return

                        await queue.get()
                        if topic.channel == "orderbook":
                            data = self._ethereal_gateway.build_orderbook_snapshot(
                                product_id, depth=topic.depth
                            )
                        else:
                            data = self._ethereal_gateway.build_top_of_book_snapshot(product_id)
                        if data is None:
                            continue
                        payload = await self._build_payload(topic, data)
                        await self._broadcast(topic, payload)
                finally:
                    await unsubscribe()
                return

            if topic.channel == "ticker":
                unsubscribe = await self._ethereal_gateway.subscribe_market_price(
                    product_id, on_update=on_update
                )
                try:
                    while True:
                        async with self._lock:
                            state = self._topics.get(topic)
                            if state is None or not state.subscribers:
                                return

                        await queue.get()
                        data = self._ethereal_gateway.build_ticker_snapshot(product_id)
                        if data is None:
                            continue
                        payload = await self._build_payload(topic, data)
                        await self._broadcast(topic, payload)
                finally:
                    await unsubscribe()
                return
        finally:
            dec_market_ws_connected(exchange=topic.exchange, channel=topic.channel)

    @staticmethod
    def _poll_interval(topic: MarketTopic) -> float:
        if topic.exchange == "ethereal" and topic.channel in {"top_of_book", "orderbook"}:
            return ETHEREAL_BOOK_POLL_INTERVAL_SECONDS
        return POLL_INTERVAL_BY_CHANNEL.get(topic.channel, 1.0)

    async def _run_extended_orderbook_topic(self, topic: MarketTopic) -> None:
        reconnect_delay = 0.5
        while True:
            async with self._lock:
                state = self._topics.get(topic)
                if state is None or not state.subscribers:
                    return

            try:
                await self._run_extended_orderbook_session(topic)
                reconnect_delay = 0.5
            except asyncio.CancelledError:
                raise
            except Exception:
                record_market_error(
                    exchange=topic.exchange,
                    channel=topic.channel,
                    stage="extended_stream",
                )
                logger.exception(
                    "Extended orderbook stream error for %s:%s",
                    topic.symbol,
                    topic.channel,
                )
                await self._broadcast_snapshot_fallback(topic)
                record_market_reconnect(exchange=topic.exchange, channel=topic.channel)

            await asyncio.sleep(reconnect_delay)
            reconnect_delay = min(reconnect_delay * 2, 5.0)

    async def _run_extended_orderbook_session(self, topic: MarketTopic) -> None:
        ws_url = (
            f"{EXTENDED_WS_BASE}/stream.extended.exchange/v1/orderbooks/{topic.symbol}"
        )
        bids: dict[float, float] = {}
        asks: dict[float, float] = {}
        last_seq: int | None = None
        update_event = asyncio.Event()
        reader_error: BaseException | None = None
        need_reconnect = False
        last_market_ts: float | None = None

        async with websockets.connect(
            ws_url,
            max_size=2**22,
            ping_interval=20,
            ping_timeout=20,
        ) as ws:
            inc_market_ws_connected(exchange=topic.exchange, channel=topic.channel)

            async def _reader() -> None:
                nonlocal last_seq, reader_error, need_reconnect, last_market_ts
                try:
                    while True:
                        raw = await ws.recv()
                        if isinstance(raw, bytes):
                            raw = raw.decode("utf-8", errors="replace")
                        if raw == "ping":
                            await ws.send("pong")
                            continue

                        try:
                            event = json.loads(raw)
                        except json.JSONDecodeError:
                            continue

                        etype = str(event.get("type") or "").upper()
                        seq_raw = event.get("seq")
                        seq = int(seq_raw) if isinstance(seq_raw, int | float | str) else None
                        data = event.get("data")
                        if not isinstance(data, dict):
                            continue

                        if etype == "SNAPSHOT":
                            b_levels = data.get("b") or []
                            a_levels = data.get("a") or []
                            is_full = len(b_levels) > 2 or len(a_levels) > 2
                            if is_full:
                                bids.clear()
                                asks.clear()
                            elif last_seq is not None and seq is not None and seq != last_seq + 1:
                                need_reconnect = True
                                update_event.set()
                                return
                            self._apply_extended_orderbook_levels(
                                levels=b_levels, side_levels=bids, is_delta=False,
                            )
                            self._apply_extended_orderbook_levels(
                                levels=a_levels, side_levels=asks, is_delta=False,
                            )
                            if seq is not None:
                                last_seq = seq
                        elif etype == "DELTA":
                            if last_seq is not None and seq is not None and seq != last_seq + 1:
                                need_reconnect = True
                                update_event.set()
                                return
                            self._apply_extended_orderbook_levels(
                                levels=data.get("b"), side_levels=bids, is_delta=True,
                            )
                            self._apply_extended_orderbook_levels(
                                levels=data.get("a"), side_levels=asks, is_delta=True,
                            )
                            if seq is not None:
                                last_seq = seq
                        else:
                            continue

                        last_market_ts = self._normalize_market_ts(event.get("ts"))
                        update_event.set()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    reader_error = exc
                    update_event.set()

            reader_task = asyncio.create_task(_reader())
            try:
                while True:
                    # Check subscribers before blocking
                    async with self._lock:
                        state = self._topics.get(topic)
                        if state is None or not state.subscribers:
                            return

                    try:
                        await asyncio.wait_for(
                            update_event.wait(),
                            timeout=EXTENDED_STALL_SNAPSHOT_SEC,
                        )
                    except asyncio.TimeoutError:
                        await self._broadcast_snapshot_fallback(topic)
                        continue

                    update_event.clear()

                    if reader_error is not None:
                        raise reader_error
                    if need_reconnect:
                        raise RuntimeError(
                            f"Extended orderbook seq gap for {topic.symbol}"
                        )
                    if not bids and not asks:
                        continue

                    payload_data = self._serialize_orderbook_from_levels(
                        topic=topic,
                        bids=bids,
                        asks=asks,
                        market_timestamp=last_market_ts,
                    )
                    payload = await self._build_payload(topic, payload_data)
                    await self._broadcast(topic, payload)
            finally:
                reader_task.cancel()
                try:
                    await reader_task
                except asyncio.CancelledError:
                    pass
                dec_market_ws_connected(exchange=topic.exchange, channel=topic.channel)

    async def _broadcast_snapshot_fallback(self, topic: MarketTopic) -> None:
        try:
            data = await self._fetch_topic_data(topic)
            payload = await self._build_payload(topic, data)
            await self._broadcast(topic, payload)
        except asyncio.CancelledError:
            raise
        except Exception:
            record_market_error(
                exchange=topic.exchange,
                channel=topic.channel,
                stage="snapshot_fallback",
            )
            logger.exception(
                "Extended snapshot fallback failed for %s:%s",
                topic.symbol,
                topic.channel,
            )

    @staticmethod
    def _apply_extended_orderbook_levels(
        *,
        levels: Any,
        side_levels: dict[float, float],
        is_delta: bool,
    ) -> None:
        if not isinstance(levels, list):
            return

        for entry in levels:
            if not isinstance(entry, dict):
                continue
            try:
                price = float(entry.get("p", 0))
                # 'c' is always absolute size (snapshot & delta).
                # 'q' is absolute in snapshots but additive in deltas.
                c_val = entry.get("c")
                if c_val is not None:
                    qty = float(c_val)
                else:
                    qty = float(entry.get("q", 0))
                    if is_delta:
                        qty = side_levels.get(price, 0.0) + qty
            except (TypeError, ValueError):
                continue

            if qty <= 1e-8:
                side_levels.pop(price, None)
            else:
                side_levels[price] = qty

    @staticmethod
    def _normalize_market_ts(value: Any) -> float | None:
        if value is None:
            return None
        try:
            ts = float(value)
        except (TypeError, ValueError):
            return None
        if ts > 1e12:
            return ts / 1000
        if ts > 1e10:
            return ts / 1000
        return ts

    def _serialize_orderbook_from_levels(
        self,
        *,
        topic: MarketTopic,
        bids: dict[float, float],
        asks: dict[float, float],
        market_timestamp: float | None,
    ) -> dict[str, Any]:
        sorted_bids = sorted(bids.items(), key=lambda item: item[0], reverse=True)[
            : topic.depth
        ]
        sorted_asks = sorted(asks.items(), key=lambda item: item[0])[: topic.depth]

        best_bid = sorted_bids[0] if sorted_bids else None
        best_ask = sorted_asks[0] if sorted_asks else None
        spread = None
        spread_pct = None
        if best_bid and best_ask:
            spread = best_ask[0] - best_bid[0]
            if best_ask[0] != 0:
                spread_pct = spread / best_ask[0] * 100

        if topic.channel == "top_of_book":
            return {
                "bid": (
                    {"price": best_bid[0], "size": best_bid[1]} if best_bid else None
                ),
                "ask": (
                    {"price": best_ask[0], "size": best_ask[1]} if best_ask else None
                ),
                "spread": spread,
                "spread_pct": spread_pct,
                "market_timestamp": market_timestamp,
            }

        return {
            "bids": [
                {
                    "price": price,
                    "size": size,
                }
                for price, size in sorted_bids
            ],
            "asks": [
                {
                    "price": price,
                    "size": size,
                }
                for price, size in sorted_asks
            ],
            "bid": {"price": best_bid[0], "size": best_bid[1]} if best_bid else None,
            "ask": {"price": best_ask[0], "size": best_ask[1]} if best_ask else None,
            "spread": spread,
            "spread_pct": spread_pct,
            "market_timestamp": market_timestamp,
        }

    async def _fetch_topic_data(self, topic: MarketTopic) -> dict[str, Any]:
        async with self._exchange_service.connector(topic.exchange) as connector:
            if topic.channel == "ticker":
                ticker = await connector.get_ticker(topic.symbol)
                return {
                    "last_price": _to_float(ticker.last_price),
                    "bid": _to_float(ticker.bid),
                    "ask": _to_float(ticker.ask),
                    "volume_24h": _to_float(ticker.volume_24h),
                    "market_timestamp": (
                        ticker.timestamp.timestamp() if ticker.timestamp else None
                    ),
                }

            orderbook = await connector.get_orderbook(topic.symbol, depth=topic.depth)
            best_bid = orderbook.bids[0] if orderbook.bids else None
            best_ask = orderbook.asks[0] if orderbook.asks else None
            spread = None
            spread_pct = None
            if best_bid and best_ask:
                spread = float(best_ask.price - best_bid.price)
                if best_ask.price != 0:
                    spread_pct = spread / float(best_ask.price) * 100

            if topic.channel == "top_of_book":
                return {
                    "bid": (
                        {
                            "price": _to_float(best_bid.price),
                            "size": _to_float(best_bid.size),
                        }
                        if best_bid
                        else None
                    ),
                    "ask": (
                        {
                            "price": _to_float(best_ask.price),
                            "size": _to_float(best_ask.size),
                        }
                        if best_ask
                        else None
                    ),
                    "spread": spread,
                    "spread_pct": spread_pct,
                    "market_timestamp": (
                        orderbook.timestamp.timestamp() if orderbook.timestamp else None
                    ),
                }

            return {
                "bids": [
                    {
                        "price": _to_float(level.price),
                        "size": _to_float(level.size),
                    }
                    for level in orderbook.bids
                ],
                "asks": [
                    {
                        "price": _to_float(level.price),
                        "size": _to_float(level.size),
                    }
                    for level in orderbook.asks
                ],
                "bid": (
                    {
                        "price": _to_float(best_bid.price),
                        "size": _to_float(best_bid.size),
                    }
                    if best_bid
                    else None
                ),
                "ask": (
                    {
                        "price": _to_float(best_ask.price),
                        "size": _to_float(best_ask.size),
                    }
                    if best_ask
                    else None
                ),
                "spread": spread,
                "spread_pct": spread_pct,
                "market_timestamp": (
                    orderbook.timestamp.timestamp() if orderbook.timestamp else None
                ),
            }

    async def _resolve_ethereal_product_id(self, symbol: str) -> str:
        now = time.time()
        # Refresh periodically to pick up new listings, but keep it relatively infrequent.
        if self._ethereal_products_by_symbol and now - self._ethereal_products_loaded_at < 300:
            product_id = self._ethereal_products_by_symbol.get(symbol)
            if product_id:
                return product_id

        async with self._ethereal_products_lock:
            now = time.time()
            if self._ethereal_products_by_symbol and now - self._ethereal_products_loaded_at < 300:
                product_id = self._ethereal_products_by_symbol.get(symbol)
                if product_id:
                    return product_id

            async with self._exchange_service.connector("ethereal") as connector:
                markets = await connector.list_markets()
            mapping: dict[str, str] = {}
            for market in markets or []:
                try:
                    product_id = market.exchange_market_id
                    if not product_id:
                        raw = market.raw or {}
                        product_id = raw.get("id")
                    if product_id:
                        mapping[str(market.symbol)] = str(product_id)
                except Exception:
                    continue

            self._ethereal_products_by_symbol = mapping
            self._ethereal_products_loaded_at = now

            resolved = mapping.get(symbol)
            if not resolved:
                raise MarketNotFoundError(f"Ethereal market not found: {symbol}")
            return resolved

    async def _build_payload(
        self, topic: MarketTopic, data: dict[str, Any]
    ) -> dict[str, Any]:
        async with self._lock:
            state = self._topics.get(topic)
            if state is None:
                raise RuntimeError("Topic is no longer active")
            state.seq += 1
            payload = {
                "type": "market_data",
                "exchange": topic.exchange,
                "symbol": topic.symbol,
                "channel": topic.channel,
                "seq": state.seq,
                "ts": time.time(),
                "data": data,
            }
            if topic.channel in {"top_of_book", "orderbook"}:
                payload["depth"] = topic.depth
            state.latest_payload = payload
            market_timestamp_raw = data.get("market_timestamp")
            if isinstance(market_timestamp_raw, int | float):
                observe_market_staleness(
                    exchange=topic.exchange,
                    channel=topic.channel,
                    market_timestamp=float(market_timestamp_raw),
                )
            return payload

    async def _broadcast(self, topic: MarketTopic, payload: dict[str, Any]) -> None:
        async with self._lock:
            state = self._topics.get(topic)
            if state is None:
                return
            subscribers = list(state.subscribers)

        record_market_message(exchange=topic.exchange, channel=topic.channel)

        disconnected: list[WebSocket] = []
        for websocket in subscribers:
            try:
                await websocket.send_json(payload)
            except Exception:
                disconnected.append(websocket)

        for websocket in disconnected:
            await self.unsubscribe(websocket, None)


market_data_stream = MarketDataBroker()
