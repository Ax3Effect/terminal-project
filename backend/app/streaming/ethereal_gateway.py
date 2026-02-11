from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine

import socketio

logger = logging.getLogger("app.streaming.ethereal_gateway")


EtherealEventCallback = Callable[[], Coroutine[Any, Any, None]]


@dataclass
class _BookState:
    bids: dict[float, float] = field(default_factory=dict)
    asks: dict[float, float] = field(default_factory=dict)
    is_synced: bool = False
    # Seconds since epoch (float). Ethereal emits ms timestamps.
    last_timestamp: float | None = None


@dataclass
class _TickerState:
    bid: float | None = None
    ask: float | None = None
    last_price: float | None = None
    last_timestamp: float | None = None


class EtherealGatewayPublicClient:
    """
    Socket.IO client for Ethereal public streams.

    We use one connection and multiplex subscriptions to avoid creating a WS per UI client.
    """

    WS_BASE_URL = "https://ws.ethereal.trade"
    SIO_NAMESPACE = "/v1/stream"

    def __init__(self) -> None:
        self._client = socketio.AsyncClient(
            reconnection=True,
            reconnection_attempts=0,  # keep trying
            reconnection_delay=1,
            reconnection_delay_max=30,
            logger=False,
            engineio_logger=False,
        )
        self._connect_lock = asyncio.Lock()
        self._connected = asyncio.Event()

        self._refcounts: dict[tuple[str, str], int] = {}
        self._callbacks: dict[tuple[str, str], dict[str, EtherealEventCallback]] = {}

        self._books: dict[str, _BookState] = {}
        self._tickers: dict[str, _TickerState] = {}
        self._seen_first_event: set[tuple[str, str]] = set()

        self._register_handlers()

    def _register_handlers(self) -> None:
        ns = self.SIO_NAMESPACE

        @self._client.event(namespace=ns)
        async def connect() -> None:  # noqa: N802 - socketio naming
            logger.info("Ethereal gateway connected")
            self._connected.set()
            await self._resubscribe_all()

        @self._client.event(namespace=ns)
        async def disconnect() -> None:  # noqa: N802 - socketio naming
            logger.warning("Ethereal gateway disconnected")
            self._connected.clear()

        @self._client.on("BookDepth", namespace=ns)
        async def on_book_depth(data: Any) -> None:
            await self._handle_book_depth(data)

        @self._client.on("MarketPrice", namespace=ns)
        async def on_market_price(data: Any) -> None:
            await self._handle_market_price(data)

        @self._client.on("exception", namespace=ns)
        async def on_exception(data: Any) -> None:
            # Server-side subscription validation errors show up here.
            logger.warning("Ethereal gateway exception: %s", data)

    async def ensure_connected(self) -> None:
        if self._connected.is_set():
            return
        async with self._connect_lock:
            if self._connected.is_set():
                return
            # Prefer websocket transport; Socket.IO path is /socket.io by default.
            logger.debug("Ethereal gateway connecting...")
            await asyncio.wait_for(
                self._client.connect(
                    self.WS_BASE_URL,
                    socketio_path="socket.io",
                    namespaces=[self.SIO_NAMESPACE],
                    transports=["websocket"],
                    wait=True,
                    wait_timeout=10,
                ),
                timeout=12,
            )
            # connect() awaits namespace connect, but guard anyway.
            self._connected.set()

    async def close(self) -> None:
        try:
            await self._client.disconnect()
        finally:
            self._connected.clear()

    async def subscribe_book_depth(
        self,
        product_id: str,
        *,
        on_update: EtherealEventCallback,
    ) -> Callable[[], Coroutine[Any, Any, None]]:
        return await self._subscribe(
            "BookDepth",
            product_id,
            {"type": "BookDepth", "productId": product_id},
            on_update=on_update,
        )

    async def subscribe_market_price(
        self,
        product_id: str,
        *,
        on_update: EtherealEventCallback,
    ) -> Callable[[], Coroutine[Any, Any, None]]:
        return await self._subscribe(
            "MarketPrice",
            product_id,
            {"type": "MarketPrice", "productId": product_id},
            on_update=on_update,
        )

    async def _subscribe(
        self,
        stream_type: str,
        product_id: str,
        payload: dict[str, Any],
        *,
        on_update: EtherealEventCallback,
    ) -> Callable[[], Coroutine[Any, Any, None]]:
        await self.ensure_connected()
        key = (stream_type, product_id)
        callback_id = f"cb-{time.time_ns()}"
        self._callbacks.setdefault(key, {})[callback_id] = on_update
        self._refcounts[key] = self._refcounts.get(key, 0) + 1
        if self._refcounts[key] == 1:
            logger.debug("Ethereal gateway subscribe %s %s", stream_type, product_id)
            await self._client.emit("subscribe", payload, namespace=self.SIO_NAMESPACE)

        async def _unsubscribe() -> None:
            callbacks = self._callbacks.get(key)
            if callbacks is not None:
                callbacks.pop(callback_id, None)
                if not callbacks:
                    self._callbacks.pop(key, None)

            current = self._refcounts.get(key, 0)
            if current <= 1:
                self._refcounts.pop(key, None)
                if self._connected.is_set():
                    await self._client.emit(
                        "unsubscribe",
                        {"type": stream_type, "productId": product_id},
                        namespace=self.SIO_NAMESPACE,
                    )
                # Drop cached state for this product/stream once nothing references it.
                if stream_type == "BookDepth":
                    self._books.pop(product_id, None)
                if stream_type == "MarketPrice":
                    self._tickers.pop(product_id, None)
            else:
                self._refcounts[key] = current - 1

            # If nothing is subscribed anymore, disconnect to save resources.
            if not self._refcounts and self._connected.is_set():
                try:
                    await self._client.disconnect()
                finally:
                    self._connected.clear()

        return _unsubscribe

    async def _resubscribe_all(self) -> None:
        if not self._connected.is_set():
            return
        for (stream_type, product_id), count in list(self._refcounts.items()):
            if count <= 0:
                continue
            # Re-emit subscribe to restore streams after reconnect.
            payload = {"type": stream_type, "productId": product_id}
            try:
                await self._client.emit("subscribe", payload, namespace=self.SIO_NAMESPACE)
            except Exception:
                logger.exception("Failed to resubscribe %s:%s", stream_type, product_id)

    async def _handle_book_depth(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        product_id = str(data.get("productId") or data.get("product_id") or "")
        if not product_id:
            return

        if ("BookDepth", product_id) not in self._seen_first_event:
            self._seen_first_event.add(("BookDepth", product_id))
            logger.debug("Ethereal gateway first BookDepth for %s", product_id)

        state = self._books.setdefault(product_id, _BookState())
        bids = data.get("bids") or data.get("b") or []
        asks = data.get("asks") or data.get("a") or []

        def _parse_side(entries: Any) -> list[tuple[float, float]]:
            if not isinstance(entries, list):
                return []
            out: list[tuple[float, float]] = []
            for entry in entries:
                try:
                    if isinstance(entry, list) and len(entry) >= 2:
                        px = float(entry[0])
                        qty = float(entry[1])
                    elif isinstance(entry, dict):
                        px = float(entry.get("px") or entry.get("price") or entry.get("p") or 0)
                        qty = float(
                            entry.get("qty")
                            or entry.get("size")
                            or entry.get("quantity")
                            or entry.get("q")
                            or 0
                        )
                    else:
                        continue
                    out.append((px, qty))
                except Exception:
                    continue
            return out

        bid_levels = _parse_side(bids)
        ask_levels = _parse_side(asks)

        # Ethereal sends a full snapshot as the first message; subsequent messages are diffs.
        # We treat "not yet synced" as snapshot and clear, otherwise apply diffs.
        if not state.is_synced:
            state.bids.clear()
            state.asks.clear()
            for px, qty in bid_levels:
                if qty > 0:
                    state.bids[px] = qty
            for px, qty in ask_levels:
                if qty > 0:
                    state.asks[px] = qty
            state.is_synced = True
        else:
            for px, qty in bid_levels:
                if qty <= 0:
                    state.bids.pop(px, None)
                else:
                    state.bids[px] = qty
            for px, qty in ask_levels:
                if qty <= 0:
                    state.asks.pop(px, None)
                else:
                    state.asks[px] = qty

        ts = data.get("timestamp")
        if ts is not None:
            try:
                ts_f = float(ts)
                # Ethereal timestamps are ms (e.g. 1770774547773).
                state.last_timestamp = ts_f / 1000 if ts_f > 1e10 else ts_f
            except Exception:
                pass

        await self._notify("BookDepth", product_id)

    async def _handle_market_price(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        product_id = str(data.get("productId") or data.get("product_id") or "")
        if not product_id:
            return

        if ("MarketPrice", product_id) not in self._seen_first_event:
            self._seen_first_event.add(("MarketPrice", product_id))
            logger.debug("Ethereal gateway first MarketPrice for %s", product_id)

        state = self._tickers.setdefault(product_id, _TickerState())

        def _num(value: Any) -> float | None:
            if value is None:
                return None
            try:
                f = float(value)
            except Exception:
                return None
            return f if f == f else None

        # Socket.IO MarketPrice payload (per Ethereal gateway docs) uses string fields:
        # bestBidPrice / bestAskPrice / oraclePrice / price24hAgo.
        bid = _num(
            data.get("bestBidPrice")
            or data.get("bidPx")
            or data.get("bid")
            or data.get("bid_price")
        )
        ask = _num(
            data.get("bestAskPrice")
            or data.get("askPx")
            or data.get("ask")
            or data.get("ask_price")
        )
        oracle = _num(data.get("oraclePrice") or data.get("oracle_price"))

        state.bid = bid if (bid is not None and bid > 0) else state.bid
        state.ask = ask if (ask is not None and ask > 0) else state.ask

        mid = None
        if state.bid and state.ask and state.bid > 0 and state.ask > 0:
            mid = (state.bid + state.ask) / 2
        # Prefer mid; fallback to oracle if we don't have both sides.
        state.last_price = mid or oracle or state.last_price

        ts = data.get("timestamp")
        if ts is not None:
            try:
                ts_f = float(ts)
                state.last_timestamp = ts_f / 1000 if ts_f > 1e10 else ts_f
            except Exception:
                pass

        await self._notify("MarketPrice", product_id)

    async def _notify(self, stream_type: str, product_id: str) -> None:
        key = (stream_type, product_id)
        callbacks = list(self._callbacks.get(key, {}).values())
        for cb in callbacks:
            try:
                await cb()
            except Exception:
                logger.exception("Ethereal callback failed for %s:%s", stream_type, product_id)

    def build_orderbook_snapshot(
        self, product_id: str, *, depth: int
    ) -> dict[str, Any] | None:
        state = self._books.get(product_id)
        if not state or not state.is_synced:
            return None

        bids = sorted(state.bids.items(), key=lambda it: it[0], reverse=True)[:depth]
        asks = sorted(state.asks.items(), key=lambda it: it[0])[:depth]

        best_bid = bids[0] if bids else None
        best_ask = asks[0] if asks else None
        spread = None
        spread_pct = None
        if best_bid and best_ask:
            spread = best_ask[0] - best_bid[0]
            if best_ask[0] != 0:
                spread_pct = spread / best_ask[0] * 100

        return {
            "bids": [{"price": px, "size": qty} for px, qty in bids],
            "asks": [{"price": px, "size": qty} for px, qty in asks],
            "bid": {"price": best_bid[0], "size": best_bid[1]} if best_bid else None,
            "ask": {"price": best_ask[0], "size": best_ask[1]} if best_ask else None,
            "spread": spread,
            "spread_pct": spread_pct,
            "market_timestamp": state.last_timestamp,
        }

    def build_top_of_book_snapshot(self, product_id: str) -> dict[str, Any] | None:
        state = self._books.get(product_id)
        if not state or not state.is_synced:
            return None
        best_bid = max(state.bids.items(), key=lambda it: it[0]) if state.bids else None
        best_ask = min(state.asks.items(), key=lambda it: it[0]) if state.asks else None
        spread = None
        spread_pct = None
        if best_bid and best_ask:
            spread = best_ask[0] - best_bid[0]
            if best_ask[0] != 0:
                spread_pct = spread / best_ask[0] * 100
        return {
            "bid": {"price": best_bid[0], "size": best_bid[1]} if best_bid else None,
            "ask": {"price": best_ask[0], "size": best_ask[1]} if best_ask else None,
            "spread": spread,
            "spread_pct": spread_pct,
            "market_timestamp": state.last_timestamp,
        }

    def build_ticker_snapshot(self, product_id: str) -> dict[str, Any] | None:
        state = self._tickers.get(product_id)
        if not state:
            return None
        bid = state.bid
        ask = state.ask
        mid = None
        if bid and ask and bid > 0 and ask > 0:
            mid = (bid + ask) / 2
        last_price = state.last_price or mid or bid or ask
        if not last_price:
            return None
        return {
            "last_price": last_price,
            "bid": bid,
            "ask": ask,
            "volume_24h": None,
            "market_timestamp": state.last_timestamp,
        }
