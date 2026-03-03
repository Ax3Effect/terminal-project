from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterable
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_DOWN
import logging
import time
from typing import Any, Literal
import re

import httpx

from app.core.config import settings
from app.exchanges.base import ExchangeConnector
from app.exchanges.exceptions import (
    AuthenticationError,
    ExchangeError,
    MarketNotFoundError,
    NetworkError,
    OrderRejected,
)

import socketio

from app.exchanges.types import (
    AccountStreamUpdate,
    Balance,
    EtherealExchangeCredentials,
    ExchangeCapabilities,
    FeeSchedule,
    Market,
    Order,
    OrderAmend,
    OrderBook,
    OrderBookLevel,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    RateLimit,
    StopType,
    Ticker,
    TimeInForce,
    Trade,
)

logger = logging.getLogger(__name__)

class EtherealExchangeConnector(ExchangeConnector):
    DEFAULT_RPC_URLS = {
        "mainnet": "https://rpc.ethereal.trade/",
        "testnet": "https://rpc.etherealtest.net",
    }
    WS_URLS = {
        "mainnet": "https://ws.ethereal.trade",
        "testnet": "https://ws.etherealtest.net",
    }
    WS_NAMESPACE = "/v1/stream"
    MARKET_CACHE_TTL = timedelta(seconds=60)

    def __init__(
        self,
        credentials: EtherealExchangeCredentials,
        environment: Literal["testnet", "mainnet", "devnet", "local"] = "mainnet",
    ) -> None:
        super().__init__(name="ethereal", credentials=credentials)
        self.environment = environment
        self._client: Any | None = None
        # Protect expensive one-time lookups when callers run concurrent tasks.
        self._products_lock = asyncio.Lock()
        self._subaccount_lock = asyncio.Lock()
        self._markets_cache: list[Market] | None = None
        self._markets_cache_at: datetime | None = None
        self._products_cache: list[Any] | None = None
        self._products_cache_at: datetime | None = None
        self._products_by_ticker: dict[str, Any] | None = None
        self._products_by_display_ticker: dict[str, Any] | None = None
        self._products_by_id: dict[str, Any] | None = None
        self._products_by_symbol: dict[str, Any] | None = None
        self._subaccount_cache: tuple[str, str] | None = None

    @classmethod
    def from_settings(cls) -> "EtherealExchangeConnector":
        credentials = EtherealExchangeCredentials(
            api_key=settings.ETHEREAL_EXCHANGE_API_KEY or "",
            api_secret=None,
            address=settings.ETHEREAL_EXCHANGE_ADDRESS,
            private_key=settings.ETHEREAL_EXCHANGE_PRIVATE_KEY,
            subaccount_id=settings.ETHEREAL_EXCHANGE_SUBACCOUNT_ID,
            subaccount_name=settings.ETHEREAL_EXCHANGE_SUBACCOUNT_NAME,
            network="mainnet",
            rpc_url=str(settings.ETHEREAL_EXCHANGE_RPC_URL)
            if settings.ETHEREAL_EXCHANGE_RPC_URL
            else None,
            base_url=str(settings.ETHEREAL_EXCHANGE_BASE_URL)
            if settings.ETHEREAL_EXCHANGE_BASE_URL
            else None,
            archive_base_url=str(settings.ETHEREAL_EXCHANGE_ARCHIVE_BASE_URL)
            if settings.ETHEREAL_EXCHANGE_ARCHIVE_BASE_URL
            else None,
        )
        environment = credentials.network or "mainnet"
        return cls(credentials=credentials, environment=environment)

    def _network(self) -> str:
        # Ethereal integration is mainnet-only.
        network = (
            self.credentials.network
            or self.credentials.extra.get("network")
            or self.environment
            or "mainnet"
        )
        return "mainnet" if network != "mainnet" else network

    def _get_config_value(self, key: str) -> Any:
        value = getattr(self.credentials, key, None)
        if value:
            return value
        return self.credentials.extra.get(key)

    async def connect(self) -> None:
        if self._client is not None:
            return
        from ethereal import AsyncRESTClient
        from ethereal.constants import ARCHIVE_NETWORK_URLS, NETWORK_URLS

        config: dict[str, Any] = {
            "network": self._network(),
            "rate_limit_headers": True,
        }
        base_url = self._get_config_value("base_url")
        archive_base_url = self._get_config_value("archive_base_url")
        if base_url:
            config["base_url"] = base_url
        else:
            config["base_url"] = NETWORK_URLS.get(
                self._network(), NETWORK_URLS.get("mainnet")
            )
        if archive_base_url:
            config["archive_base_url"] = archive_base_url
        else:
            config["archive_base_url"] = ARCHIVE_NETWORK_URLS.get(
                self._network(), ARCHIVE_NETWORK_URLS.get("mainnet")
            )
        chain_config = self._build_chain_config()
        if chain_config:
            config["chain_config"] = chain_config
        try:
            self._client = await AsyncRESTClient.create(config)
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="connect") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal network error: {exc}") from exc

    async def close(self) -> None:
        if self._client is None:
            return
        close_method = getattr(self._client, "close", None)
        if close_method is not None:
            result = close_method()
            if hasattr(result, "__await__"):
                await result
        self._client = None
        self._subaccount_cache = None

    async def healthcheck(self) -> bool:
        if self._client is None:
            return False
        try:
            await self._load_products()
        except ExchangeError:
            return False
        return True

    def get_capabilities(self) -> ExchangeCapabilities:
        return ExchangeCapabilities(
            supports_batch=False,
            supports_amend=False,
            supports_ws=False,
            supports_ws_account=True,
            supports_subaccounts=True,
            supports_activity_points=False,
        )

    async def list_markets(self) -> list[Market]:
        return await self._load_markets()

    async def _load_products(self) -> list[Any]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        now = datetime.now(timezone.utc)
        if (
            self._products_cache
            and self._products_cache_at
            and now - self._products_cache_at < self.MARKET_CACHE_TTL
        ):
            return self._products_cache

        async with self._products_lock:
            now = datetime.now(timezone.utc)
            if (
                self._products_cache
                and self._products_cache_at
                and now - self._products_cache_at < self.MARKET_CACHE_TTL
            ):
                return self._products_cache

            try:
                products = await self._client.list_products()
            except httpx.HTTPStatusError as exc:
                raise self._map_http_error(exc, context="list products") from exc
            except httpx.RequestError as exc:
                raise NetworkError(f"Ethereal products network error: {exc}") from exc

            self._products_cache = products
            self._products_cache_at = now
            self._products_by_ticker = {}
            self._products_by_display_ticker = {}
            self._products_by_id = {}
            self._products_by_symbol = {}
            for product in products:
                ticker = str(getattr(product, "ticker", "") or "").upper()
                display = str(getattr(product, "display_ticker", "") or "").upper()
                if ticker:
                    self._products_by_ticker[ticker] = product
                if display:
                    self._products_by_display_ticker[display] = product
                product_id = str(getattr(product, "id", "") or "")
                if product_id:
                    self._products_by_id[product_id] = product
                for key in self._symbol_keys_for_product(product):
                    self._products_by_symbol[key] = product
            return products

    async def _load_markets(self) -> list[Market]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        now = datetime.now(timezone.utc)
        if (
            self._markets_cache
            and self._markets_cache_at
            and now - self._markets_cache_at < self.MARKET_CACHE_TTL
        ):
            return self._markets_cache
        products = await self._load_products()
        markets: list[Market] = []
        for product in products:
            market_symbol = self._market_symbol_for_product(product)
            product_id = str(getattr(product, "id", "") or "") or None
            display_ticker = str(getattr(product, "display_ticker", "") or "") or None
            ticker = str(getattr(product, "ticker", "") or "") or None
            aliases = [
                alias
                for alias in [
                    market_symbol,
                    display_ticker,
                    ticker,
                    product_id,
                ]
                if alias
            ]
            min_order_size = self._as_decimal(getattr(product, "min_quantity", None))
            order_size_step = self._as_decimal(getattr(product, "lot_size", None))
            max_leverage = self._as_decimal(getattr(product, "max_leverage", None))
            asset_precision = self._precision_from_step(
                order_size_step if order_size_step is not None else min_order_size
            )
            markets.append(
                Market(
                    symbol=market_symbol,
                    base_asset=str(product.base_token_name),
                    quote_asset=self._display_quote_asset(str(product.quote_token_name)),
                    tick_size=self._as_decimal(product.tick_size),
                    lot_size=self._as_decimal(product.lot_size),
                    min_notional=None,
                    exchange_market_id=product_id,
                    display_symbol=display_ticker or market_symbol,
                    aliases=list(dict.fromkeys(aliases)),
                    asset_precision=asset_precision,
                    min_order_size=min_order_size,
                    order_size_step=order_size_step,
                    max_leverage=max_leverage,
                    raw=product.model_dump(),
                )
            )
        self._markets_cache = markets
        self._markets_cache_at = now
        return markets

    async def _resolve_product(self, market: str) -> Any:
        await self._load_products()
        if self._products_by_ticker is None:
            raise ExchangeError("Ethereal products cache unavailable")
        key = self._normalize_symbol(market)
        product = None
        if self._products_by_symbol is not None:
            product = self._products_by_symbol.get(key)
        if product is None:
            product = self._products_by_ticker.get(key)
        if product is None and self._products_by_display_ticker is not None:
            product = self._products_by_display_ticker.get(key)
        if product is None:
            raise MarketNotFoundError(f"Ethereal market not found: {market}")
        return product

    async def _resolve_product_by_id(self, product_id: str) -> Any | None:
        await self._load_products()
        if self._products_by_id is None:
            return None
        return self._products_by_id.get(product_id)

    @staticmethod
    def _as_decimal(value: Any) -> Decimal | None:
        if value is None:
            return None
        try:
            return Decimal(str(value))
        except Exception:
            return None

    @classmethod
    def _precision_from_step(cls, value: Any) -> int | None:
        step = cls._as_decimal(value)
        if step is None or step <= 0:
            return None
        exponent = step.normalize().as_tuple().exponent
        return 0 if exponent >= 0 else abs(exponent)

    @staticmethod
    def _round_down(value: Decimal, step: Decimal | None) -> Decimal:
        if step is None or step == 0:
            return value
        return (value / step).to_integral_value(rounding=ROUND_DOWN) * step

    @classmethod
    def _apply_size_rules(
        cls,
        *,
        size: Decimal,
        min_size: Decimal | None,
        step: Decimal | None,
    ) -> Decimal:
        adjusted = cls._round_down(size, step)
        if min_size is not None and adjusted < min_size:
            raise ValueError("Order size below market minimum")
        if adjusted <= 0:
            raise ValueError("Order size is too small")
        return adjusted

    @classmethod
    def _apply_price_rules(
        cls,
        *,
        price: Decimal,
        tick_size: Decimal | None,
        min_price: Decimal | None,
        max_price: Decimal | None,
    ) -> Decimal:
        adjusted = cls._round_down(price, tick_size)
        if min_price is not None and adjusted < min_price:
            raise ValueError("Order price below market minimum")
        if max_price is not None and adjusted > max_price:
            raise ValueError("Order price above market maximum")
        if adjusted <= 0:
            raise ValueError("Order price is too small")
        return adjusted

    async def get_ticker(self, market: str) -> Ticker:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        product = await self._resolve_product(market)
        try:
            prices = await self._client.list_market_prices(product_ids=[product.id])
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="market prices") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal market prices network error: {exc}") from exc
        if not prices:
            raise ExchangeError(f"No market prices for {market}")
        data = prices[0]
        bid = self._as_decimal(getattr(data, "best_bid_price", None))
        ask = self._as_decimal(getattr(data, "best_ask_price", None))
        oracle = self._as_decimal(getattr(data, "oracle_price", None))
        if bid is None and ask is None and oracle is None:
            raise ExchangeError(f"No price data for {market}")
        last_price = ask or bid or oracle or Decimal("0")
        resolved_market = self._market_symbol_for_product(product)
        return Ticker(
            market=resolved_market or market,
            last_price=last_price,
            bid=bid,
            ask=ask,
            volume_24h=self._as_decimal(getattr(product, "volume24h", None)),
            raw=data.model_dump(),
        )

    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        product = await self._resolve_product(market)
        try:
            book = await self._client.get_market_liquidity(product_id=product.id)
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="orderbook") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal orderbook network error: {exc}") from exc
        bids = []
        asks = []
        for price, size in list(getattr(book, "bids", []) or [])[:depth]:
            price_dec = self._as_decimal(price)
            size_dec = self._as_decimal(size)
            if price_dec is None or size_dec is None:
                continue
            bids.append(OrderBookLevel(price=price_dec, size=size_dec))
        for price, size in list(getattr(book, "asks", []) or [])[:depth]:
            price_dec = self._as_decimal(price)
            size_dec = self._as_decimal(size)
            if price_dec is None or size_dec is None:
                continue
            asks.append(OrderBookLevel(price=price_dec, size=size_dec))
        resolved_market = self._market_symbol_for_product(product)
        return OrderBook(
            market=resolved_market or market,
            bids=bids,
            asks=asks,
            timestamp=datetime.now(timezone.utc),
            raw=book.model_dump(),
        )

    async def subscribe_tickers(self, markets: Iterable[str]) -> AsyncIterator[Ticker]:
        raise NotImplementedError

    async def subscribe_orderbook(
        self, market: str, depth: int = 20
    ) -> AsyncIterator[OrderBook]:
        """Stream orderbook via Ethereal Socket.IO BookDepth subscription."""
        if self._client is None:
            raise RuntimeError("Connector not connected.")

        product = await self._resolve_product(market)
        product_id = str(product.id)
        resolved_market = self._market_symbol_for_product(product) or market

        queue: asyncio.Queue[OrderBook] = asyncio.Queue()
        ns = self.WS_NAMESPACE
        ws_url = self.WS_URLS.get(self._network(), self.WS_URLS["mainnet"])

        # Local orderbook state: price → qty.  First msg = snapshot, rest = diffs.
        local_bids: dict[float, float] = {}
        local_asks: dict[float, float] = {}
        is_synced = False

        def _parse_levels(entries: Any) -> list[tuple[float, float]]:
            if not isinstance(entries, list):
                return []
            out: list[tuple[float, float]] = []
            for entry in entries:
                try:
                    if isinstance(entry, list) and len(entry) >= 2:
                        out.append((float(entry[0]), float(entry[1])))
                    elif isinstance(entry, dict):
                        px = float(entry.get("price") or entry.get("px") or 0)
                        qty = float(entry.get("quantity") or entry.get("qty") or entry.get("size") or 0)
                        out.append((px, qty))
                except Exception:
                    continue
            return out

        def _build_snapshot() -> OrderBook:
            sorted_bids = sorted(local_bids.items(), key=lambda x: x[0], reverse=True)[:depth]
            sorted_asks = sorted(local_asks.items(), key=lambda x: x[0])[:depth]
            return OrderBook(
                market=resolved_market,
                bids=[OrderBookLevel(price=Decimal(str(px)), size=Decimal(str(qty))) for px, qty in sorted_bids],
                asks=[OrderBookLevel(price=Decimal(str(px)), size=Decimal(str(qty))) for px, qty in sorted_asks],
                timestamp=datetime.now(timezone.utc),
            )

        sio = socketio.AsyncClient(
            reconnection=True,
            reconnection_attempts=0,
            reconnection_delay=1,
            reconnection_delay_max=30,
            logger=False,
            engineio_logger=False,
        )

        @sio.on("BookDepth", namespace=ns)
        async def _on_book_depth(data: Any) -> None:
            nonlocal is_synced
            if not isinstance(data, dict):
                return
            bid_levels = _parse_levels(data.get("bids") or data.get("b") or [])
            ask_levels = _parse_levels(data.get("asks") or data.get("a") or [])

            if not is_synced:
                local_bids.clear()
                local_asks.clear()
                for px, qty in bid_levels:
                    if qty > 0:
                        local_bids[px] = qty
                for px, qty in ask_levels:
                    if qty > 0:
                        local_asks[px] = qty
                is_synced = True
            else:
                for px, qty in bid_levels:
                    if qty <= 0:
                        local_bids.pop(px, None)
                    else:
                        local_bids[px] = qty
                for px, qty in ask_levels:
                    if qty <= 0:
                        local_asks.pop(px, None)
                    else:
                        local_asks[px] = qty

            await queue.put(_build_snapshot())

        @sio.on("exception", namespace=ns)
        async def _on_exception(data: Any) -> None:
            logger.warning("Ethereal WS orderbook exception: %s", data)

        try:
            await asyncio.wait_for(
                sio.connect(
                    ws_url,
                    socketio_path="socket.io",
                    namespaces=[ns],
                    transports=["websocket"],
                    wait=True,
                    wait_timeout=10,
                ),
                timeout=12,
            )
            await sio.emit(
                "subscribe",
                {"type": "BookDepth", "productId": product_id},
                namespace=ns,
            )
            logger.info("Ethereal WS orderbook subscribed (product=%s, market=%s)", product_id, resolved_market)

            while sio.connected:
                try:
                    book = await asyncio.wait_for(queue.get(), timeout=30.0)
                    yield book
                except asyncio.TimeoutError:
                    continue
        finally:
            try:
                await sio.disconnect()
            except Exception:
                pass

    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        raise NotImplementedError

    async def subscribe_orders(self, market: str | None = None) -> AsyncIterator[Order]:
        raise NotImplementedError

    async def subscribe_account(
        self, market: str | None = None
    ) -> AsyncIterator[AccountStreamUpdate]:
        """Stream account updates (fills, orders) via Ethereal Socket.IO WS."""
        subaccount_id, _ = await self._resolve_subaccount()

        product_id: str | None = None
        if market:
            product = await self._resolve_product(market)
            product_id = str(product.id)

        queue: asyncio.Queue[AccountStreamUpdate] = asyncio.Queue()
        ns = self.WS_NAMESPACE
        ws_url = self.WS_URLS.get(self._network(), self.WS_URLS["mainnet"])

        sio = socketio.AsyncClient(
            reconnection=True,
            reconnection_attempts=0,
            reconnection_delay=1,
            reconnection_delay_max=30,
            logger=False,
            engineio_logger=False,
        )

        @sio.on("OrderFill", namespace=ns)
        async def _on_order_fill(data: Any) -> None:
            fills_data = data.get("data", []) if isinstance(data, dict) else []
            fills: list[OrderFill] = []
            for f in fills_data:
                fill_product_id = str(f.get("productId", ""))
                if product_id and fill_product_id != product_id:
                    continue
                fill_market = market or ""
                if not fill_market and fill_product_id:
                    p = await self._resolve_product_by_id(fill_product_id)
                    fill_market = (
                        self._market_symbol_for_product(p) if p else fill_product_id
                    )
                fills.append(
                    OrderFill(
                        id=str(f.get("id", "")),
                        order_id=str(f.get("orderId", "")),
                        market=fill_market,
                        side=self._side_from_value(f.get("side")),
                        price=self._as_decimal(f.get("price")) or Decimal("0"),
                        size=self._as_decimal(f.get("filled")) or Decimal("0"),
                        fee_paid=self._as_decimal(f.get("feeUsd")),
                        fee_asset="USD",
                        timestamp=self._to_datetime_ms(f.get("createdAt")),
                        raw=f,
                    )
                )
            if fills:
                await queue.put(AccountStreamUpdate(fills=fills))

        @sio.on("OrderUpdate", namespace=ns)
        async def _on_order_update(data: Any) -> None:
            orders_data = data.get("data", []) if isinstance(data, dict) else []
            orders: list[Order] = []
            for o in orders_data:
                order_product_id = str(o.get("productId", ""))
                if product_id and order_product_id != product_id:
                    continue
                order_market = market or ""
                if not order_market and order_product_id:
                    p = await self._resolve_product_by_id(order_product_id)
                    order_market = (
                        self._market_symbol_for_product(p) if p else order_product_id
                    )
                price_val = self._as_decimal(o.get("price"))
                if price_val is not None and price_val == 0:
                    price_val = None
                orders.append(
                    Order(
                        id=str(o.get("id", "")),
                        client_order_id=o.get("clientOrderId"),
                        market=order_market,
                        side=self._side_from_value(o.get("side")),
                        order_type=(
                            OrderType.MARKET
                            if str(o.get("type", "")).upper() == "MARKET"
                            else OrderType.LIMIT
                        ),
                        status=self._map_order_status(o.get("status")),
                        price=price_val,
                        size=self._as_decimal(o.get("quantity")),
                        filled_size=self._as_decimal(o.get("filled")),
                        raw=o,
                    )
                )
            if orders:
                await queue.put(AccountStreamUpdate(orders=orders))

        @sio.on("exception", namespace=ns)
        async def _on_exception(data: Any) -> None:
            logger.warning("Ethereal WS account exception: %s", data)

        try:
            await asyncio.wait_for(
                sio.connect(
                    ws_url,
                    socketio_path="socket.io",
                    namespaces=[ns],
                    transports=["websocket"],
                    wait=True,
                    wait_timeout=10,
                ),
                timeout=12,
            )
            await sio.emit(
                "subscribe",
                {"type": "OrderFill", "subaccountId": subaccount_id},
                namespace=ns,
            )
            await sio.emit(
                "subscribe",
                {"type": "OrderUpdate", "subaccountId": subaccount_id},
                namespace=ns,
            )
            logger.info("Ethereal WS account stream connected (subaccount=%s)", subaccount_id)

            while sio.connected:
                try:
                    update = await asyncio.wait_for(queue.get(), timeout=30.0)
                    yield update
                except asyncio.TimeoutError:
                    continue
        finally:
            try:
                await sio.disconnect()
            except Exception:
                pass

    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        product = await self._resolve_product(market)
        try:
            trades = await self._client.list_trades(product_id=product.id, limit=limit)
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="trades") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal trades network error: {exc}") from exc
        results: list[Trade] = []
        resolved_market = self._market_symbol_for_product(product) or market
        for trade in trades or []:
            side_value = getattr(trade, "taker_side", None)
            side = self._side_from_value(side_value) if side_value is not None else None
            timestamp = self._to_datetime_ms(getattr(trade, "created_at", None))
            results.append(
                Trade(
                    id=str(trade.id),
                    market=resolved_market,
                    price=self._as_decimal(trade.price) or Decimal("0"),
                    size=self._as_decimal(trade.filled) or Decimal("0"),
                    side=side,
                    timestamp=timestamp,
                    raw=trade.model_dump(),
                )
            )
        return results

    async def get_balances(self) -> list[Balance]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        subaccount_id, _ = await self._resolve_subaccount()
        try:
            balances = await self._client.get_subaccount_balances(
                subaccount_id=subaccount_id
            )
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="balances") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal balances network error: {exc}") from exc
        results: list[Balance] = []
        for balance in balances or []:
            results.append(
                Balance(
                    asset=str(balance.token_name),
                    total=Decimal(str(balance.amount)),
                    available=Decimal(str(balance.available)),
                    raw=balance.model_dump(),
                )
            )
        return results

    async def get_positions(self) -> list[Position]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        subaccount_id, _ = await self._resolve_subaccount()
        try:
            positions = await self._client.list_positions(
                subaccount_id=subaccount_id, open=True
            )
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="positions") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal positions network error: {exc}") from exc
        product_ids = list(
            {str(getattr(position, "product_id", "") or "") for position in positions or []}
        )
        price_by_product: dict[str, Decimal] = {}
        if product_ids:
            try:
                prices = await self._client.list_market_prices(product_ids=product_ids)
            except Exception:
                prices = []
            for price in prices or []:
                product_id = str(getattr(price, "product_id", "") or "")
                if not product_id:
                    continue
                mark_price = (
                    self._as_decimal(getattr(price, "oracle_price", None))
                    or self._as_decimal(getattr(price, "best_bid_price", None))
                    or self._as_decimal(getattr(price, "best_ask_price", None))
                )
                if mark_price is not None:
                    price_by_product[product_id] = mark_price
        results: list[Position] = []
        for position in positions or []:
            product_id = str(position.product_id)
            product = await self._resolve_product_by_id(product_id)
            market = (
                self._market_symbol_for_product(product)
                if product is not None
                else self._normalize_market_symbol(product_id)
            )
            side = self._side_from_value(position.side)
            size = self._as_decimal(position.size) or Decimal("0")
            cost = self._as_decimal(getattr(position, "cost", None))
            increase_notional = (
                self._as_decimal(getattr(position, "total_increase_notional", None))
                or Decimal("0")
            )
            increase_qty = (
                self._as_decimal(getattr(position, "total_increase_quantity", None))
                or Decimal("0")
            )
            decrease_notional = (
                self._as_decimal(getattr(position, "total_decrease_notional", None))
                or Decimal("0")
            )
            decrease_qty = (
                self._as_decimal(getattr(position, "total_decrease_quantity", None))
                or Decimal("0")
            )
            entry_price: Decimal | None = None
            net_increase_qty = increase_qty - decrease_qty
            net_increase_notional = increase_notional - decrease_notional
            if net_increase_qty > 0 and net_increase_notional > 0:
                entry_price = net_increase_notional / net_increase_qty
            elif cost is not None and size != 0:
                try:
                    entry_price = abs(cost) / abs(size)
                except Exception:
                    entry_price = None
            mark_price = price_by_product.get(product_id)
            unrealized_pnl: Decimal | None = None
            if mark_price is not None and entry_price is not None and size != 0:
                direction = Decimal("1") if side == OrderSide.BUY else Decimal("-1")
                unrealized_pnl = (mark_price - entry_price) * abs(size) * direction
            results.append(
                Position(
                    market=market,
                    side=side,
                    size=size,
                    entry_price=entry_price,
                    mark_price=mark_price,
                    liquidation_price=self._as_decimal(position.liquidation_price),
                    funding_usd=self._as_decimal(getattr(position, "funding_usd", None)),
                    unrealized_pnl=unrealized_pnl,
                    raw=position.model_dump(),
                )
            )
        return results

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        subaccount_id, _ = await self._resolve_subaccount()
        product_ids = None
        if market:
            product = await self._resolve_product(market)
            product_ids = [product.id]
        try:
            orders = await self._client.list_orders(
                subaccount_id=subaccount_id,
                product_ids=product_ids,
                is_working=True,
            )
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="open orders") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal orders network error: {exc}") from exc
        results: list[Order] = []
        for order in orders or []:
            product = await self._resolve_product_by_id(str(order.product_id))
            order_market = (
                self._market_symbol_for_product(product)
                if product is not None
                else self._normalize_market_symbol(str(order.product_id))
            )
            status = self._map_order_status(order.status)
            order_type_value = str(getattr(order.type, "value", order.type)).upper()
            order_type = (
                OrderType.MARKET if order_type_value == "MARKET" else OrderType.LIMIT
            )
            price_value = self._as_decimal(order.price)
            if price_value is not None and price_value == 0:
                price_value = None
            results.append(
                Order(
                    id=str(order.id),
                    client_order_id=order.client_order_id,
                    market=order_market,
                side=self._side_from_value(order.side),
                    order_type=order_type,
                    status=status,
                    price=price_value,
                    size=self._as_decimal(order.quantity),
                    filled_size=self._as_decimal(order.filled),
                    time_in_force=self._map_time_in_force(getattr(order, "time_in_force", None)),
                    created_at=self._to_datetime_ms(order.created_at),
                    updated_at=self._to_datetime_ms(order.updated_at),
                    raw=order.model_dump(),
                )
            )
        return results

    async def get_order_history(
        self, market: str | None = None, status: str | None = None
    ) -> list[Order]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        subaccount_id, _ = await self._resolve_subaccount()
        product_ids = None
        if market:
            product = await self._resolve_product(market)
            product_ids = [product.id]
        try:
            orders = await self._client.list_orders(
                subaccount_id=subaccount_id,
                product_ids=product_ids,
            )
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="order history") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal order history network error: {exc}") from exc
        wanted_status = (status or "").strip().lower()
        if wanted_status == "all":
            wanted_status = ""
        results: list[Order] = []
        for order in orders or []:
            mapped_status = self._map_order_status(order.status)
            if wanted_status and mapped_status.value != wanted_status:
                continue
            product = await self._resolve_product_by_id(str(order.product_id))
            order_market = (
                self._market_symbol_for_product(product)
                if product is not None
                else self._normalize_market_symbol(str(order.product_id))
            )
            order_type_value = str(getattr(order.type, "value", order.type)).upper()
            order_type = (
                OrderType.MARKET if order_type_value == "MARKET" else OrderType.LIMIT
            )
            price_value = self._as_decimal(order.price)
            if price_value is not None and price_value == 0:
                price_value = None
            results.append(
                Order(
                    id=str(order.id),
                    client_order_id=order.client_order_id,
                    market=order_market,
                    side=self._side_from_value(order.side),
                    order_type=order_type,
                    status=mapped_status,
                    price=price_value,
                    size=self._as_decimal(order.quantity),
                    filled_size=self._as_decimal(order.filled),
                    time_in_force=self._map_time_in_force(
                        getattr(order, "time_in_force", None)
                    ),
                    created_at=self._to_datetime_ms(order.created_at),
                    updated_at=self._to_datetime_ms(order.updated_at),
                    raw=order.model_dump(),
                )
            )
        return results

    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        _ = since
        subaccount_id, _ = await self._resolve_subaccount()
        product_ids = None
        if market is not None:
            product = await self._resolve_product(market)
            product_ids = [product.id]
        try:
            fills = await self._client.list_fills(
                subaccount_id=subaccount_id,
                product_ids=product_ids,
            )
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="fills") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal fills network error: {exc}") from exc
        results: list[OrderFill] = []
        for fill in fills or []:
            product = await self._resolve_product_by_id(str(fill.product_id))
            fill_market = (
                self._market_symbol_for_product(product)
                if product is not None
                else self._normalize_market_symbol(str(fill.product_id))
            )
            if market is not None and fill_market != market:
                continue
            results.append(
                OrderFill(
                    id=str(fill.id),
                    order_id=str(fill.order_id),
                    market=fill_market,
                    side=self._side_from_value(fill.side),
                    price=self._as_decimal(fill.price) or Decimal("0"),
                    size=self._as_decimal(fill.filled) or Decimal("0"),
                    fee_paid=self._as_decimal(fill.fee_usd),
                    fee_asset="USD",
                    timestamp=self._to_datetime_ms(fill.created_at),
                    raw=fill.model_dump(),
                )
            )
        return results

    async def place_order(self, order: OrderRequest) -> Order:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        if order.size is None:
            raise ValueError("Order size is required.")
        started_at = time.perf_counter()
        phase_timings: dict[str, float] = {}
        outcome = "error"
        reason: str | None = None
        error_type: str | None = None
        try:
            self.assert_signing_ready()

            product_lookup_started_at = time.perf_counter()
            product = await self._resolve_product(order.market)
            phase_timings["product_lookup_ms"] = round(
                (time.perf_counter() - product_lookup_started_at) * 1000, 3
            )

            size_rules_started_at = time.perf_counter()
            size = self._as_decimal(order.size) or Decimal("0")
            size = self._apply_size_rules(
                size=size,
                min_size=self._as_decimal(product.min_quantity),
                step=self._as_decimal(product.lot_size),
            )
            phase_timings["size_rules_ms"] = round(
                (time.perf_counter() - size_rules_started_at) * 1000, 3
            )

            order_type = "MARKET" if order.order_type == OrderType.MARKET else "LIMIT"
            post_only = bool(order.post_only or order.order_type == OrderType.POST_ONLY)
            price_value: Decimal | None = None
            stop_price_value: Decimal | None = None
            stop_type_value: int | None = None
            time_in_force: str | None = None

            stop_rules_started_at = time.perf_counter()
            if order.stop_price is not None or order.stop_type is not None:
                if order.stop_price is None or order.stop_type is None:
                    raise ValueError(
                        "Both stop_price and stop_type are required for Ethereal stop orders."
                    )
                stop_price_value = self._as_decimal(order.stop_price) or Decimal("0")
                stop_price_value = self._apply_price_rules(
                    price=stop_price_value,
                    tick_size=self._as_decimal(product.tick_size),
                    min_price=self._as_decimal(product.min_price),
                    max_price=self._as_decimal(product.max_price),
                )
                stop_type_value = int(order.stop_type.value)
            elif order.take_profit is not None or order.stop_loss is not None:
                if order.take_profit is not None and order.stop_loss is not None:
                    raise ValueError(
                        "Ethereal supports one stop trigger per order; submit TP and SL as separate orders."
                    )
                trigger = order.take_profit or order.stop_loss
                if trigger is not None:
                    stop_price_value = self._as_decimal(trigger.trigger_price) or Decimal(
                        "0"
                    )
                    stop_price_value = self._apply_price_rules(
                        price=stop_price_value,
                        tick_size=self._as_decimal(product.tick_size),
                        min_price=self._as_decimal(product.min_price),
                        max_price=self._as_decimal(product.max_price),
                    )
                    stop_type_value = (
                        int(StopType.TAKE_PROFIT.value)
                        if order.take_profit is not None
                        else int(StopType.STOP_LOSS.value)
                    )
            phase_timings["stop_rules_ms"] = round(
                (time.perf_counter() - stop_rules_started_at) * 1000, 3
            )

            price_rules_started_at = time.perf_counter()
            if order_type == "LIMIT":
                if order.price is None:
                    raise ValueError("Order price is required.")
                price_value = self._as_decimal(order.price) or Decimal("0")
                price_value = self._apply_price_rules(
                    price=price_value,
                    tick_size=self._as_decimal(product.tick_size),
                    min_price=self._as_decimal(product.min_price),
                    max_price=self._as_decimal(product.max_price),
                )
                time_in_force = self._map_time_in_force_value(order.time_in_force)
            phase_timings["price_rules_ms"] = round(
                (time.perf_counter() - price_rules_started_at) * 1000, 3
            )

            signer_started_at = time.perf_counter()
            sender = self._resolve_signer()
            phase_timings["signer_resolve_ms"] = round(
                (time.perf_counter() - signer_started_at) * 1000, 3
            )

            subaccount_started_at = time.perf_counter()
            subaccount_id, subaccount_name = await self._resolve_subaccount()
            _ = subaccount_id
            phase_timings["subaccount_resolve_ms"] = round(
                (time.perf_counter() - subaccount_started_at) * 1000, 3
            )

            prepare_started_at = time.perf_counter()
            try:
                order_payload = await self._client.prepare_order(
                    sender=sender,
                    subaccount=subaccount_name,
                    onchain_id=product.onchain_id,
                    quantity=size,
                    price=price_value,
                    side=0 if order.side == OrderSide.BUY else 1,
                    order_type=order_type,
                    client_order_id=order.client_order_id,
                    time_in_force=time_in_force,
                    post_only=post_only if order_type == "LIMIT" else False,
                    reduce_only=order.reduce_only,
                    stop_price=stop_price_value,
                    stop_type=stop_type_value,
                    include_signature=True,
                )
            except ValueError:
                reason = "validation_error"
                error_type = "valueerror"
                raise
            phase_timings["prepare_order_ms"] = round(
                (time.perf_counter() - prepare_started_at) * 1000, 3
            )

            submit_started_at = time.perf_counter()
            try:
                created = await self._client.submit_order(order_payload)
            except httpx.HTTPStatusError as exc:
                reason = "exchange_http_error"
                error_type = exc.__class__.__name__.lower()
                raise self._map_http_error(exc, context="place order") from exc
            except httpx.RequestError as exc:
                reason = "network_error"
                error_type = exc.__class__.__name__.lower()
                raise NetworkError(f"Ethereal order network error: {exc}") from exc
            phase_timings["submit_order_ms"] = round(
                (time.perf_counter() - submit_started_at) * 1000, 3
            )

            result_value = getattr(created.result, "value", str(created.result))
            if result_value != "Ok":
                reason = "order_rejected"
                error_type = "orderrejected"
                raise OrderRejected(f"Ethereal order rejected: {result_value}")

            outcome = "success"
            reason = "ok"
            return Order(
                id=str(created.id),
                client_order_id=order.client_order_id,
                market=order.market,
                side=order.side,
                order_type=order.order_type,
                status=OrderStatus.SUBMITTED,
                price=price_value if order_type == "LIMIT" else None,
                size=size,
                filled_size=self._as_decimal(created.filled),
                time_in_force=order.time_in_force,
                raw=created.model_dump(),
            )
        except ValueError:
            if reason is None:
                reason = "validation_error"
                error_type = "valueerror"
            raise
        finally:
            logger.log(
                logging.ERROR if outcome == "error" else logging.INFO,
                "exchange.place_order",
                extra={
                    "event_name": "exchange_place_order",
                    "exchange_slug": self.name,
                    "market": order.market,
                    "side": order.side,
                    "order_type": order.order_type,
                    "reduce_only": order.reduce_only,
                    "post_only": order.post_only,
                    "outcome": outcome,
                    "reason": reason,
                    "error_type": error_type,
                    "duration_ms": round((time.perf_counter() - started_at) * 1000, 3),
                    **phase_timings,
                },
            )

    async def cancel_order(self, order_id: str, *, market: str | None = None) -> None:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        self.assert_signing_ready()
        sender = self._resolve_signer()
        _, subaccount_name = await self._resolve_subaccount()
        try:
            cancel_payload = await self._client.prepare_cancel_order(
                sender=sender,
                subaccount=subaccount_name,
                order_ids=[order_id],
                include_signature=True,
            )
            results = await self._client.cancel_order(cancel_payload)
        except httpx.HTTPStatusError as exc:
            raise self._map_http_error(exc, context="cancel order") from exc
        except httpx.RequestError as exc:
            raise NetworkError(f"Ethereal cancel network error: {exc}") from exc
        for result in results or []:
            result_value = getattr(result.result, "value", str(result.result))
            if result_value != "Ok":
                raise ExchangeError(f"Ethereal cancel failed: {result_value}")

    async def cancel_all(self, market: str | None = None) -> None:
        orders = await self.get_open_orders(market=market)
        for order in orders:
            await self.cancel_order(order.id)

    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        raise NotImplementedError

    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        placed: list[Order] = []
        for order in orders:
            placed.append(await self.place_order(order))
        return placed

    async def batch_cancel(self, order_ids: list[str]) -> None:
        for order_id in order_ids:
            await self.cancel_order(order_id)

    async def get_fees(self, market: str) -> FeeSchedule:
        product = await self._resolve_product(market)
        maker_fee = self._as_decimal(product.maker_fee) or Decimal("0")
        taker_fee = self._as_decimal(product.taker_fee) or Decimal("0")
        return FeeSchedule(
            maker_fee_bps=maker_fee * Decimal("10000"),
            taker_fee_bps=taker_fee * Decimal("10000"),
            raw=product.model_dump(),
        )

    async def get_rate_limits(self) -> list[RateLimit]:
        return [
            RateLimit(
                limit=60,
                remaining=None,
                reset_at=None,
                raw={"scope": "general", "interval": "1s", "source": "static"},
            )
        ]

    async def estimate_activity_points(self, order_or_fill: Order | OrderFill) -> int:
        _ = order_or_fill
        return 0

    def assert_signing_ready(self) -> None:
        private_key = self._get_config_value("private_key")
        if not private_key:
            raise AuthenticationError("Ethereal private key is required")
        try:
            from eth_account import Account

            # Validate key format early. The sender address can differ when using a linked signer.
            Account.from_key(str(private_key))
        except Exception as exc:
            raise AuthenticationError("Ethereal private key is invalid") from exc
        if self._client is None or getattr(self._client, "chain", None) is None:
            raise AuthenticationError(
                "Ethereal chain client unavailable; check RPC URL and private key"
            )

    def _build_chain_config(self) -> dict[str, Any] | None:
        rpc_url = self._get_config_value("rpc_url") or self._default_rpc_url()
        if not rpc_url:
            return None
        chain_config: dict[str, Any] = {"rpc_url": rpc_url, "network": self._network()}
        private_key = self._get_config_value("private_key")
        if private_key:
            chain_config["private_key"] = private_key
        else:
            # Read-only mode: allow an address-only chain client (no signing).
            address = self._get_config_value("address")
            if not address:
                return None
            chain_config["address"] = address
        return chain_config

    def _default_rpc_url(self) -> str | None:
        return self.DEFAULT_RPC_URLS.get(self._network())

    def _resolve_sender(self) -> str:
        address = self._get_config_value("address")
        if address:
            return str(address)
        chain = getattr(self._client, "chain", None)
        if chain and getattr(chain, "address", None):
            return str(chain.address)
        raise AuthenticationError("Ethereal address is required to sign orders")

    def _resolve_signer(self) -> str:
        chain = getattr(self._client, "chain", None)
        if chain and getattr(chain, "address", None):
            return str(chain.address)
        private_key = self._get_config_value("private_key")
        if private_key:
            try:
                from eth_account import Account

                return Account.from_key(str(private_key)).address
            except Exception:
                pass
        raise AuthenticationError("Ethereal signer address is required to sign orders")

    async def _resolve_subaccount(self) -> tuple[str, str]:
        if self._subaccount_cache is not None:
            return self._subaccount_cache
        async with self._subaccount_lock:
            if self._subaccount_cache is not None:
                return self._subaccount_cache

            subaccount_id = self._get_config_value("subaccount_id")
            subaccount_name = self._get_config_value("subaccount_name")
            if subaccount_name and not str(subaccount_name).startswith("0x"):
                subaccount_name = self._encode_subaccount_name(str(subaccount_name))
            if subaccount_id and subaccount_name:
                self._subaccount_cache = (str(subaccount_id), str(subaccount_name))
                return self._subaccount_cache

            sender = self._resolve_sender()
            if self._client is None:
                raise RuntimeError("Connector not connected.")
            try:
                subaccounts = await self._client.list_subaccounts(sender=sender)
            except httpx.HTTPStatusError as exc:
                raise self._map_http_error(exc, context="subaccounts") from exc
            except httpx.RequestError as exc:
                raise NetworkError(f"Ethereal subaccount network error: {exc}") from exc
            if not subaccounts:
                raise AuthenticationError("No Ethereal subaccounts found for sender address")

            if subaccount_id:
                match = next(
                    (item for item in subaccounts if str(item.id) == str(subaccount_id)),
                    None,
                )
            elif subaccount_name:
                match = next(
                    (item for item in subaccounts if str(item.name) == str(subaccount_name)),
                    None,
                )
            else:
                match = subaccounts[0]
            if match is None:
                match = subaccounts[0]
            resolved = (str(match.id), str(match.name))
            self._subaccount_cache = resolved
            return resolved

    @staticmethod
    def _encode_subaccount_name(value: str) -> str:
        from ethereal.rest.util import encode_account_name, ensure_bytes32_hex

        try:
            return ensure_bytes32_hex(value)
        except Exception:
            return encode_account_name(value)

    @staticmethod
    def _to_datetime_ms(value: Any) -> datetime | None:
        if value is None:
            return None
        try:
            ts = float(value)
            if ts > 1e12:
                ts = ts / 1000
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except Exception:
            return None

    @staticmethod
    def _map_time_in_force(value: Any) -> TimeInForce | None:
        if value is None:
            return None
        text = str(getattr(value, "value", value)).upper()
        if text == "IOC":
            return TimeInForce.IOC
        if text == "FOK":
            return TimeInForce.FOK
        return TimeInForce.GTC

    @staticmethod
    def _map_time_in_force_value(value: TimeInForce) -> str:
        if value == TimeInForce.IOC:
            return "IOC"
        if value == TimeInForce.FOK:
            return "FOK"
        return "GTD"

    @staticmethod
    def _map_order_status(status: Any) -> OrderStatus:
        text = str(getattr(status, "value", status)).upper()
        status_map = {
            "NEW": OrderStatus.OPEN,
            "PENDING": OrderStatus.QUEUED,
            "FILLED_PARTIAL": OrderStatus.PARTIAL,
            "FILLED": OrderStatus.FILLED,
            "CANCELED": OrderStatus.CANCELED,
            "EXPIRED": OrderStatus.CANCELED,
            "REJECTED": OrderStatus.REJECTED,
        }
        return status_map.get(text, OrderStatus.OPEN)

    @staticmethod
    def _side_from_value(value: Any) -> OrderSide:
        raw = getattr(value, "value", value)
        try:
            return OrderSide.BUY if int(raw) == 0 else OrderSide.SELL
        except Exception:
            text = str(raw).strip().upper()
            return OrderSide.BUY if text in {"BUY", "LONG", "BID"} else OrderSide.SELL

    @classmethod
    def _normalize_symbol(cls, value: str) -> str:
        return re.sub(r"[^A-Z0-9]", "", value.upper()).replace("PERP", "")

    @classmethod
    def _normalize_market_symbol(cls, value: str) -> str:
        raw = str(value or "").strip()
        if re.fullmatch(
            r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
            raw,
        ):
            return raw
        text = raw.upper().replace("_", "-").replace("/", "-")
        text = text.replace("-PERP", "").replace("PERP", "")
        text = re.sub(r"-+", "-", text).strip("-")
        if "-" in text:
            base, quote = text.split("-", 1)
            return f"{base}-{cls._display_quote_asset(quote)}"
        for quote in ("USDT", "USDC", "USDE", "USD", "BTC", "ETH"):
            if text.endswith(quote) and len(text) > len(quote):
                base = text[: -len(quote)]
                return f"{base}-{cls._display_quote_asset(quote)}"
        return text

    @classmethod
    def _display_quote_asset(cls, quote: str) -> str:
        upper = str(quote or "").upper()
        return "USD" if upper == "USDE" else upper

    @classmethod
    def _market_symbol_for_product(cls, product: Any) -> str:
        display = str(getattr(product, "display_ticker", "") or "")
        if display:
            return cls._normalize_market_symbol(display)
        base = str(getattr(product, "base_token_name", "") or "").upper()
        quote = str(getattr(product, "quote_token_name", "") or "").upper()
        if base and quote:
            return f"{base}-{cls._display_quote_asset(quote)}"
        ticker = str(getattr(product, "ticker", "") or "")
        if ticker:
            return cls._normalize_market_symbol(ticker)
        product_id = str(getattr(product, "id", "") or "")
        return cls._normalize_market_symbol(product_id)

    @classmethod
    def _quote_aliases(cls, quote: str) -> set[str]:
        aliases = {quote}
        if quote == "USDE":
            aliases.add("USD")
        if quote == "USD":
            aliases.add("USDE")
        return aliases

    @classmethod
    def _symbol_keys_for_product(cls, product: Any) -> set[str]:
        keys: set[str] = set()
        ticker = str(getattr(product, "ticker", "") or "").upper()
        display = str(getattr(product, "display_ticker", "") or "").upper()
        base = str(getattr(product, "base_token_name", "") or "").upper()
        quote = str(getattr(product, "quote_token_name", "") or "").upper()
        for item in (ticker, display):
            if item:
                keys.add(cls._normalize_symbol(item))
        if base and quote:
            for quote_alias in cls._quote_aliases(quote):
                for joiner in ("", "-", "/", "_"):
                    keys.add(cls._normalize_symbol(f"{base}{joiner}{quote_alias}"))
        return keys

    @staticmethod
    def _map_http_error(exc: httpx.HTTPStatusError, *, context: str) -> ExchangeError:
        status = exc.response.status_code
        detail = exc.response.text or str(exc)
        message = f"Ethereal {context} error ({status}): {detail}"
        if status in (401, 403):
            return AuthenticationError(message)
        return ExchangeError(message)
