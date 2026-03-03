from __future__ import annotations

from collections.abc import AsyncIterator, Iterable
import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_UP
import logging
import time
from typing import Any, Literal

from app.core.config import settings
from app.exchanges.base import ExchangeConnector
from app.exchanges.exceptions import ExchangeError
from app.exchanges.types import (
    AccountStreamUpdate,
    Balance,
    ExchangeCapabilities,
    ExtendedExchangeCredentials,
    FeeSchedule,
    Market,
    Order,
    OrderAmend,
    OrderBook,
    OrderBookLevel,
    OrderFill,
    OrderRequest,
    OrderStatus,
    OrderSide,
    OrderTpSlTrigger,
    OrderType,
    Position,
    RateLimit,
    Ticker,
    TpSlType,
    TimeInForce,
    Trade,
    TriggerOrderPriceType,
    TriggerPriceType,
)

logger = logging.getLogger("app.exchanges.extended")

class ExtendedExchangeConnector(ExchangeConnector):
    MARKET_IOC_SLIPPAGE_BPS_LADDER: tuple[int, ...] = (75, 100, 125)
    MARKET_IOC_RETRYABLE_ERROR = "no liquidity at that price"

    def __init__(
        self,
        credentials: ExtendedExchangeCredentials,
        environment: Literal["testnet", "mainnet"] = "testnet",
    ) -> None:
        super().__init__(name="extended", credentials=credentials)
        self.environment = environment
        self._client: Any | None = None
        self._config: Any | None = None
        self._markets_cache: list[Market] | None = None
        self._markets_cache_at: datetime | None = None
        # O(1) lookup by symbol — rebuilt when _markets_cache refreshes.
        # Avoids linear scan in place_order hot path (called N times per cycle).
        self._market_info_by_symbol: dict[str, Market] = {}

    @classmethod
    def from_settings(cls) -> "ExtendedExchangeConnector":
        credentials = ExtendedExchangeCredentials(
            api_key=settings.EXTENDED_EXCHANGE_API_KEY or "",
            api_secret=None,
            public_key=settings.EXTENDED_EXCHANGE_PUBLIC_KEY or "",
            private_key=settings.EXTENDED_EXCHANGE_PRIVATE_KEY or "",
            vault=settings.EXTENDED_EXCHANGE_VAULT or 0,
        )
        environment = settings.EXTENDED_EXCHANGE_ENV or "testnet"
        return cls(credentials=credentials, environment=environment)

    async def connect(self) -> None:
        from x10.perpetual.accounts import StarkPerpetualAccount
        from x10.perpetual.configuration import MAINNET_CONFIG, TESTNET_CONFIG
        from x10.perpetual.trading_client import PerpetualTradingClient

        config = TESTNET_CONFIG if self.environment == "testnet" else MAINNET_CONFIG
        account = StarkPerpetualAccount(
            vault=self.credentials.vault,
            private_key=self.credentials.private_key,
            public_key=self.credentials.public_key,
            api_key=self.credentials.api_key,
        )
        client_factory = getattr(PerpetualTradingClient, "create", None)
        client = (
            client_factory(config, account)
            if callable(client_factory)
            else PerpetualTradingClient(config, account)
        )
        if hasattr(client, "__await__"):
            client = await client
        self._client = client
        self._config = config

    async def close(self) -> None:
        if self._client is None:
            return
        close_method = getattr(self._client, "close", None)
        if close_method is not None:
            result = close_method()
            if hasattr(result, "__await__"):
                await result
        self._client = None

    async def healthcheck(self) -> bool:
        return self._client is not None

    def get_capabilities(self) -> ExchangeCapabilities:
        return ExchangeCapabilities(
            supports_batch=False,
            supports_amend=False,
            supports_ws=True,
            supports_ws_orders=True,
            supports_ws_trades=True,
            supports_ws_account=True,
            supports_subaccounts=False,
            supports_activity_points=False,
        )

    async def list_markets(self) -> list[Market]:
        return await self._load_markets()

    async def _load_markets(self) -> list[Market]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        now = datetime.now(timezone.utc)
        if (
            self._markets_cache
            and self._markets_cache_at
            and now - self._markets_cache_at < timedelta(seconds=60)
        ):
            return self._markets_cache
        response = await self._client.markets_info.get_markets()
        markets: list[Market] = []
        for market in response.data or []:
            trading_config = getattr(market, "trading_config", None)
            markets.append(
                Market(
                    symbol=market.name,
                    base_asset=market.asset_name,
                    quote_asset=market.collateral_asset_name,
                    tick_size=getattr(trading_config, "min_price_change", None),
                    lot_size=getattr(trading_config, "min_order_size_change", None),
                    min_notional=None,
                    exchange_market_id=market.name,
                    display_symbol=market.name,
                    aliases=[market.name],
                    asset_precision=getattr(market, "asset_precision", None),
                    min_order_size=getattr(trading_config, "min_order_size", None),
                    order_size_step=getattr(trading_config, "min_order_size_change", None),
                    max_leverage=getattr(trading_config, "max_leverage", None),
                    raw=market.model_dump(),
                )
            )
        self._markets_cache = markets
        self._markets_cache_at = now
        self._market_info_by_symbol = {m.symbol: m for m in markets}
        return markets

    @staticmethod
    def _as_decimal(value: Any) -> Decimal | None:
        if value is None:
            return None
        try:
            return Decimal(str(value))
        except Exception:
            return None

    @staticmethod
    def _as_datetime_ms(value: Any) -> datetime | None:
        if value is None:
            return None
        try:
            ts = float(value) / 1000.0
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except Exception:
            return None

    @staticmethod
    def _map_order_status(value: Any) -> OrderStatus:
        status_map = {
            "NEW": OrderStatus.OPEN,
            "PARTIALLY_FILLED": OrderStatus.PARTIAL,
            "FILLED": OrderStatus.FILLED,
            "CANCELLED": OrderStatus.CANCELED,
            "CANCELED": OrderStatus.CANCELED,
            "EXPIRED": OrderStatus.CANCELED,
            "REJECTED": OrderStatus.REJECTED,
        }
        status_value = str(value or "").upper()
        return status_map.get(status_value, OrderStatus.OPEN)

    @staticmethod
    def _map_order_type(value: Any) -> OrderType:
        order_type_value = str(value or "").upper()
        return OrderType.LIMIT if order_type_value == "LIMIT" else OrderType.MARKET

    @staticmethod
    def _round_down(value: Decimal, step: Decimal | None) -> Decimal:
        if step is None or step == 0:
            return value
        return (value / step).to_integral_value(rounding=ROUND_DOWN) * step

    @staticmethod
    def _round_by_side(
        value: Decimal,
        step: Decimal | None,
        *,
        side: OrderSide,
    ) -> Decimal:
        if step is None or step <= 0:
            return value
        rounding = ROUND_UP if side == OrderSide.BUY else ROUND_DOWN
        return (value / step).to_integral_value(rounding=rounding) * step

    @classmethod
    def _apply_size_rules(
        cls,
        *,
        size: Decimal,
        min_size: Decimal | None,
        step: Decimal | None,
        precision: int | None,
    ) -> Decimal:
        adjusted = cls._round_down(size, step)
        if precision is not None:
            quant = Decimal(1) / (Decimal(10) ** precision)
            adjusted = adjusted.quantize(quant, rounding=ROUND_DOWN)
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
        side: OrderSide,
    ) -> Decimal:
        adjusted = cls._round_by_side(price, tick_size, side=side)
        if adjusted <= 0:
            raise ValueError("Order price is too small")
        return adjusted

    @classmethod
    def _is_retryable_market_reject(cls, exc: Exception) -> bool:
        return cls.MARKET_IOC_RETRYABLE_ERROR in str(exc).lower()

    @classmethod
    def _protected_market_price(
        cls,
        *,
        reference: Decimal,
        side: OrderSide,
        slippage_bps: int,
        tick_size: Decimal | None,
    ) -> Decimal:
        bps = Decimal(slippage_bps) / Decimal("10000")
        multiplier = Decimal("1") + bps if side == OrderSide.BUY else Decimal("1") - bps
        protected = reference * multiplier
        return cls._round_by_side(protected, tick_size, side=side)

    async def _resolve_market_ioc_price(
        self,
        *,
        order: OrderRequest,
        slippage_bps: int,
        tick_size: Decimal | None,
    ) -> Decimal:
        ticker = await self.get_ticker(order.market)
        quote_reference = ticker.ask if order.side == OrderSide.BUY else ticker.bid
        reference = quote_reference or ticker.last_price or order.price
        if reference is None or reference <= 0:
            raise ExchangeError(
                f"Cannot determine market IOC price for {order.market}: missing quote."
            )
        protected = self._protected_market_price(
            reference=Decimal(reference),
            side=order.side,
            slippage_bps=slippage_bps,
            tick_size=tick_size,
        )
        if protected <= 0:
            raise ExchangeError(
                f"Cannot determine market IOC price for {order.market}: invalid protected price."
            )
        return protected

    @staticmethod
    def _resolve_tpsl_type(order: OrderRequest) -> Any | None:
        if order.take_profit is None and order.stop_loss is None:
            return None

        from x10.perpetual.orders import OrderTpslType as X10OrderTpslType

        tp_sl_type = order.tp_sl_type or TpSlType.ORDER
        if tp_sl_type == TpSlType.ORDER:
            return X10OrderTpslType.ORDER
        if tp_sl_type == TpSlType.POSITION:
            raise ValueError(
                "Extended tpSlType=position is not supported by the current SDK."
            )
        raise ValueError(f"Unsupported tpSlType: {tp_sl_type}")

    @staticmethod
    def _build_tpsl_trigger(trigger: OrderTpSlTrigger | None) -> Any | None:
        if trigger is None:
            return None

        from x10.perpetual.order_object import OrderTpslTriggerParam
        from x10.perpetual.orders import (
            OrderPriceType as X10OrderPriceType,
            OrderTriggerPriceType as X10OrderTriggerPriceType,
        )

        trigger_price_type_map = {
            TriggerPriceType.LAST: X10OrderTriggerPriceType.LAST,
            TriggerPriceType.MARK: X10OrderTriggerPriceType.MARK,
            TriggerPriceType.INDEX: X10OrderTriggerPriceType.INDEX,
        }
        x10_trigger_price_type = trigger_price_type_map.get(trigger.trigger_price_type)
        if x10_trigger_price_type is None:
            raise ValueError(
                f"Unsupported TP/SL triggerPriceType: {trigger.trigger_price_type}"
            )

        if trigger.price_type == TriggerOrderPriceType.MARKET:
            raise ValueError(
                "Extended TP/SL priceType=market is not supported by the current SDK."
            )
        if trigger.price_type != TriggerOrderPriceType.LIMIT:
            raise ValueError(f"Unsupported TP/SL priceType: {trigger.price_type}")

        execution_price = (
            Decimal(trigger.price)
            if trigger.price is not None
            else Decimal(trigger.trigger_price)
        )
        return OrderTpslTriggerParam(
            trigger_price=Decimal(trigger.trigger_price),
            trigger_price_type=x10_trigger_price_type,
            price=execution_price,
            price_type=X10OrderPriceType.LIMIT,
        )

    async def get_ticker(self, market: str) -> Ticker:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        stats = await self._client.markets_info.get_market_statistics(market_name=market)
        data = stats.data
        if data is None:
            raise ExchangeError(f"No market stats for {market}")
        return Ticker(
            market=market,
            last_price=data.last_price,
            bid=data.bid_price,
            ask=data.ask_price,
            volume_24h=data.daily_volume,
            raw=data.model_dump(),
        )

    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        snapshot = await self._client.markets_info.get_orderbook_snapshot(
            market_name=market
        )
        data = snapshot.data
        if data is None:
            raise ExchangeError(f"No orderbook snapshot for {market}")
        bids = [
            OrderBookLevel(price=level.price, size=level.qty)
            for level in data.bid[:depth]
        ]
        asks = [
            OrderBookLevel(price=level.price, size=level.qty)
            for level in data.ask[:depth]
        ]
        return OrderBook(
            market=market,
            bids=bids,
            asks=asks,
            timestamp=datetime.now(timezone.utc),
            raw=data.model_dump(),
        )

    async def subscribe_tickers(self, markets: Iterable[str]) -> AsyncIterator[Ticker]:
        market_list = list(markets)
        if not market_list:
            return
        async for book in self.subscribe_orderbook(market_list[0]):
            best_bid = book.bids[0] if book.bids else None
            best_ask = book.asks[0] if book.asks else None
            if best_bid is None and best_ask is None:
                continue
            yield Ticker(
                market=book.market,
                last_price=(best_bid.price if best_bid else best_ask.price),
                bid=best_bid.price if best_bid else None,
                ask=best_ask.price if best_ask else None,
                timestamp=book.timestamp,
            )

    async def subscribe_orderbook(
        self, market: str, depth: int = 20
    ) -> AsyncIterator[OrderBook]:
        """Stream orderbook via raw WS with background reader.

        A background task processes WS messages as fast as possible (just dict
        updates — no sorting or Decimal conversions).  The generator yields
        OrderBook snapshots only when the consumer is ready, always reflecting
        the latest accumulated state.  This prevents the WS book from lagging
        behind at high message rates (30+ msg/s on Extended).
        """
        if self._config is None:
            raise RuntimeError("Connector not connected.")

        import json
        import websockets
        from app.streaming.market_data import MarketDataBroker
        _apply = MarketDataBroker._apply_extended_orderbook_levels

        ws_url = f"{self._config.stream_url}/orderbooks/{market}"
        logger.warning("Extended WS orderbook connecting to %s", ws_url)

        while True:
            bids: dict[float, float] = {}
            asks: dict[float, float] = {}
            last_seq: int | None = None
            update_event = asyncio.Event()
            reader_error: BaseException | None = None
            need_reconnect = False

            try:
                async with websockets.connect(
                    ws_url, max_size=2**22, ping_interval=20, ping_timeout=20,
                ) as ws:
                    logger.warning("Extended WS orderbook connected for %s", market)

                    async def _reader() -> None:
                        nonlocal last_seq, reader_error, need_reconnect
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
                                seq = int(seq_raw) if isinstance(seq_raw, (int, float, str)) else None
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
                                    _apply(levels=b_levels, side_levels=bids, is_delta=False)
                                    _apply(levels=a_levels, side_levels=asks, is_delta=False)
                                    if seq is not None:
                                        last_seq = seq
                                elif etype == "DELTA":
                                    if last_seq is not None and seq is not None and seq != last_seq + 1:
                                        need_reconnect = True
                                        update_event.set()
                                        return
                                    _apply(levels=data.get("b"), side_levels=bids, is_delta=True)
                                    _apply(levels=data.get("a"), side_levels=asks, is_delta=True)
                                    if seq is not None:
                                        last_seq = seq
                                else:
                                    continue

                                update_event.set()
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:
                            reader_error = exc
                            update_event.set()

                    reader_task = asyncio.create_task(_reader())
                    try:
                        while True:
                            await update_event.wait()
                            update_event.clear()

                            if reader_error is not None:
                                raise reader_error
                            if need_reconnect:
                                logger.warning(
                                    "Extended orderbook seq gap for %s, reconnecting", market,
                                )
                                break
                            if not bids and not asks:
                                continue

                            sorted_bids = sorted(bids.items(), key=lambda x: x[0], reverse=True)[:depth]
                            sorted_asks = sorted(asks.items(), key=lambda x: x[0])[:depth]
                            yield OrderBook(
                                market=market,
                                bids=[
                                    OrderBookLevel(price=Decimal(str(px)), size=Decimal(str(qty)))
                                    for px, qty in sorted_bids
                                ],
                                asks=[
                                    OrderBookLevel(price=Decimal(str(px)), size=Decimal(str(qty)))
                                    for px, qty in sorted_asks
                                ],
                                timestamp=datetime.now(timezone.utc),
                            )
                    finally:
                        reader_task.cancel()
                        try:
                            await reader_task
                        except asyncio.CancelledError:
                            pass
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Extended WS orderbook error for %s: %s", market, exc)
            await asyncio.sleep(1)


    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        if self._config is None:
            raise RuntimeError("Connector not connected.")
        from x10.perpetual.stream_client import PerpetualStreamClient

        stream_client = PerpetualStreamClient(api_url=self._config.stream_url)
        try:
            async with stream_client.subscribe_to_public_trades(market) as stream:
                while True:
                    try:
                        msg = await stream.recv()
                    except Exception:
                        break
                    data = getattr(msg, "data", None) or []
                    for trade in data:
                        price = getattr(trade, "price", None)
                        size = (
                            getattr(trade, "qty", None)
                            or getattr(trade, "size", None)
                            or getattr(trade, "amount", None)
                        )
                        side_value = getattr(trade, "side", None)
                        side = None
                        if side_value is not None:
                            side = (
                                OrderSide.BUY
                                if str(side_value).upper() == "BUY"
                                else OrderSide.SELL
                            )
                        timestamp_value = (
                            getattr(trade, "timestamp", None)
                            or getattr(trade, "created_time", None)
                        )
                        timestamp = None
                        if timestamp_value is not None:
                            try:
                                ts = float(timestamp_value)
                                if ts > 1e12:
                                    ts = ts / 1000
                                timestamp = datetime.fromtimestamp(ts, tz=timezone.utc)
                            except Exception:
                                timestamp = None
                        raw = (
                            trade.model_dump()
                            if hasattr(trade, "model_dump")
                            else getattr(trade, "__dict__", {})
                        )
                        yield Trade(
                            id=str(getattr(trade, "id", "") or f"{market}-ws"),
                            market=market,
                            price=price,
                            size=size,
                            side=side,
                            timestamp=timestamp,
                            raw=raw,
                        )
        finally:
            close_method = getattr(stream_client, "close", None)
            if close_method is not None:
                result = close_method()
                if hasattr(result, "__await__"):
                    await result

    async def subscribe_orders(self, market: str | None = None) -> AsyncIterator[Order]:
        if self._config is None:
            raise RuntimeError("Connector not connected.")
        from x10.perpetual.stream_client import PerpetualStreamClient

        stream_client = PerpetualStreamClient(api_url=self._config.stream_url)
        try:
            async with stream_client.subscribe_to_account_updates(
                self.credentials.api_key
            ) as stream:
                while True:
                    try:
                        msg = await stream.recv()
                    except Exception as exc:
                        logger.warning("Extended orders WS disconnected: %s", exc)
                        raise
                    # msg is WrappedStreamResponse — actual data is in msg.data
                    account_data = getattr(msg, "data", None)
                    if account_data is None:
                        continue
                    orders_data = getattr(account_data, "orders", None) or []
                    if not isinstance(orders_data, list):
                        orders_data = [orders_data]
                    for order in orders_data:
                        order_market = getattr(order, "market", None)
                        if market and order_market and str(order_market) != market:
                            continue
                        status_map = {
                            "NEW": OrderStatus.OPEN,
                            "PARTIALLY_FILLED": OrderStatus.PARTIAL,
                            "FILLED": OrderStatus.FILLED,
                            "CANCELLED": OrderStatus.CANCELED,
                            "EXPIRED": OrderStatus.CANCELED,
                            "REJECTED": OrderStatus.REJECTED,
                        }
                        status_value = str(getattr(order, "status", "")).upper()
                        status = status_map.get(status_value)
                        if status is None:
                            continue
                        yield Order(
                            id=str(getattr(order, "id", "")),
                            client_order_id=getattr(order, "external_id", None),
                            market=str(order_market or ""),
                            side=OrderSide.BUY
                            if str(getattr(order, "side", "")).upper() == "BUY"
                            else OrderSide.SELL,
                            order_type=OrderType.LIMIT
                            if str(getattr(order, "type", "")).upper() == "LIMIT"
                            else OrderType.MARKET,
                            status=status,
                            price=self._as_decimal(getattr(order, "price", None)),
                            size=self._as_decimal(getattr(order, "qty", None)),
                            filled_size=self._as_decimal(
                                getattr(order, "filled_qty", None)
                            ),
                            time_in_force=TimeInForce.GTC,
                            raw=order.model_dump()
                            if hasattr(order, "model_dump")
                            else getattr(order, "__dict__", {}),
                        )
        finally:
            close_method = getattr(stream_client, "close", None)
            if close_method is not None:
                result = close_method()
                if hasattr(result, "__await__"):
                    await result

    async def subscribe_account(
        self, market: str | None = None
    ) -> AsyncIterator[AccountStreamUpdate]:
        """Yield account stream updates with orders, fills, and positions.

        Processes all event types from the single account WS connection.
        """
        if self._config is None:
            raise RuntimeError("Connector not connected.")
        from x10.perpetual.stream_client import PerpetualStreamClient

        stream_client = PerpetualStreamClient(api_url=self._config.stream_url)
        try:
            async with stream_client.subscribe_to_account_updates(
                self.credentials.api_key
            ) as stream:
                while True:
                    try:
                        msg = await stream.recv()
                    except Exception as exc:
                        logger.warning("Extended account WS disconnected: %s", exc)
                        raise

                    # msg is WrappedStreamResponse — actual data is in msg.data
                    account_data = getattr(msg, "data", None)
                    if account_data is None:
                        continue

                    logger.debug(
                        "account_stream: type=%s orders=%d trades=%d positions=%d",
                        getattr(msg, "type", "?"),
                        len(getattr(account_data, "orders", None) or []),
                        len(getattr(account_data, "trades", None) or []),
                        len(getattr(account_data, "positions", None) or []),
                    )

                    update = AccountStreamUpdate()

                    # --- Orders ---
                    orders_data = getattr(account_data, "orders", None) or []
                    if not isinstance(orders_data, list):
                        orders_data = [orders_data]
                    for order in orders_data:
                        order_market = getattr(order, "market", None)
                        if market and order_market and str(order_market) != market:
                            continue
                        status_map = {
                            "NEW": OrderStatus.OPEN,
                            "PARTIALLY_FILLED": OrderStatus.PARTIAL,
                            "FILLED": OrderStatus.FILLED,
                            "CANCELLED": OrderStatus.CANCELED,
                            "EXPIRED": OrderStatus.CANCELED,
                            "REJECTED": OrderStatus.REJECTED,
                        }
                        status_value = str(getattr(order, "status", "")).upper()
                        status = status_map.get(status_value)
                        if status is None:
                            continue
                        update.orders.append(
                            Order(
                                id=str(getattr(order, "id", "")),
                                client_order_id=getattr(order, "external_id", None),
                                market=str(order_market or ""),
                                side=OrderSide.BUY
                                if str(getattr(order, "side", "")).upper() == "BUY"
                                else OrderSide.SELL,
                                order_type=OrderType.LIMIT
                                if str(getattr(order, "type", "")).upper() == "LIMIT"
                                else OrderType.MARKET,
                                status=status,
                                price=self._as_decimal(getattr(order, "price", None)),
                                size=self._as_decimal(getattr(order, "qty", None)),
                                filled_size=self._as_decimal(
                                    getattr(order, "filled_qty", None)
                                ),
                                time_in_force=TimeInForce.GTC,
                                raw=order.model_dump()
                                if hasattr(order, "model_dump")
                                else getattr(order, "__dict__", {}),
                            )
                        )

                    # --- Trades (fills) ---
                    trades_data = getattr(account_data, "trades", None) or []
                    if not isinstance(trades_data, list):
                        trades_data = [trades_data]
                    for trade in trades_data:
                        trade_market = getattr(trade, "market", None)
                        if market and trade_market and str(trade_market) != market:
                            continue
                        update.fills.append(
                            OrderFill(
                                id=str(getattr(trade, "id", "")),
                                order_id=str(getattr(trade, "order_id", "")),
                                market=str(trade_market or ""),
                                side=OrderSide.BUY
                                if str(getattr(trade, "side", "")).upper() == "BUY"
                                else OrderSide.SELL,
                                price=self._as_decimal(getattr(trade, "price", None))
                                or Decimal("0"),
                                size=self._as_decimal(getattr(trade, "qty", None))
                                or Decimal("0"),
                                fee_paid=self._as_decimal(getattr(trade, "fee", None)),
                                timestamp=self._parse_ws_timestamp(
                                    getattr(trade, "created_time", None)
                                ),
                                raw=trade.model_dump()
                                if hasattr(trade, "model_dump")
                                else getattr(trade, "__dict__", {}),
                            )
                        )

                    # --- Positions ---
                    positions_data = getattr(account_data, "positions", None) or []
                    if not isinstance(positions_data, list):
                        positions_data = [positions_data]
                    for position in positions_data:
                        pos_market = getattr(position, "market", None)
                        if market and pos_market and str(pos_market) != market:
                            continue
                        side_value = str(getattr(position, "side", "")).upper()
                        side = OrderSide.BUY if side_value == "LONG" else OrderSide.SELL
                        update.positions.append(
                            Position(
                                market=str(pos_market or ""),
                                side=side,
                                size=self._as_decimal(getattr(position, "size", None))
                                or Decimal("0"),
                                entry_price=self._as_decimal(
                                    getattr(position, "open_price", None)
                                ),
                                mark_price=self._as_decimal(
                                    getattr(position, "mark_price", None)
                                ),
                                liquidation_price=self._as_decimal(
                                    getattr(position, "liquidation_price", None)
                                ),
                                unrealized_pnl=self._as_decimal(
                                    getattr(position, "unrealised_pnl", None)
                                ),
                                raw=position.model_dump()
                                if hasattr(position, "model_dump")
                                else getattr(position, "__dict__", {}),
                            )
                        )

                    if update.orders or update.fills or update.positions:
                        yield update
        finally:
            close_method = getattr(stream_client, "close", None)
            if close_method is not None:
                result = close_method()
                if hasattr(result, "__await__"):
                    await result

    @staticmethod
    def _parse_ws_timestamp(value: Any) -> datetime | None:
        if value is None:
            return None
        try:
            ts = float(value)
            if ts > 1e12:
                ts = ts / 1000
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except Exception:
            return None

    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        if self._config is None:
            raise RuntimeError("Connector not connected.")
        from x10.perpetual.stream_client import PerpetualStreamClient

        stream_client = PerpetualStreamClient(api_url=self._config.stream_url)
        trades: list[Trade] = []
        try:
            async with stream_client.subscribe_to_public_trades(market) as stream:
                try:
                    msg = await asyncio.wait_for(stream.recv(), timeout=3.0)
                except asyncio.TimeoutError:
                    return []
                data = getattr(msg, "data", None) or []
                for trade in data[:limit]:
                    price = getattr(trade, "price", None)
                    size = (
                        getattr(trade, "qty", None)
                        or getattr(trade, "size", None)
                        or getattr(trade, "amount", None)
                    )
                    side_value = getattr(trade, "side", None)
                    side = None
                    if side_value is not None:
                        side = (
                            OrderSide.BUY
                            if str(side_value).upper() == "BUY"
                            else OrderSide.SELL
                        )
                    timestamp_value = (
                        getattr(trade, "timestamp", None)
                        or getattr(trade, "created_time", None)
                    )
                    timestamp = None
                    if timestamp_value is not None:
                        try:
                            ts = float(timestamp_value)
                            if ts > 1e12:
                                ts = ts / 1000
                            timestamp = datetime.fromtimestamp(ts, tz=timezone.utc)
                        except Exception:
                            timestamp = None
                    raw = (
                        trade.model_dump()
                        if hasattr(trade, "model_dump")
                        else getattr(trade, "__dict__", {})
                    )
                    trades.append(
                        Trade(
                            id=str(getattr(trade, "id", "") or f"{market}-{len(trades)}"),
                            market=market,
                            price=price,
                            size=size,
                            side=side,
                            timestamp=timestamp,
                            raw=raw,
                        )
                    )
        finally:
            close_method = getattr(stream_client, "close", None)
            if close_method is not None:
                result = close_method()
                if hasattr(result, "__await__"):
                    await result
        return trades

    async def get_balances(self) -> list[Balance]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        response = await self._client.account.get_balance()
        balance = response.data
        if balance is None:
            return []
        return [
            Balance(
                asset=balance.collateral_name,
                total=balance.balance,
                available=balance.available_for_trade,
                raw=balance.model_dump(),
            )
        ]

    async def get_positions(self) -> list[Position]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        response = await self._client.account.get_positions()
        positions: list[Position] = []
        for position in response.data or []:
            side_value = str(position.side).upper()
            side = OrderSide.BUY if side_value == "LONG" else OrderSide.SELL
            positions.append(
                Position(
                    market=position.market,
                    side=side,
                    size=position.size,
                    entry_price=position.open_price,
                    mark_price=position.mark_price,
                    liquidation_price=position.liquidation_price,
                    unrealized_pnl=position.unrealised_pnl,
                    raw=position.model_dump(),
                )
            )
        return positions

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        market_names = [market] if market else None
        response = await self._client.account.get_open_orders(market_names=market_names)
        orders: list[Order] = []
        for order in response.data or []:
            orders.append(
                Order(
                    id=str(order.id),
                    client_order_id=order.external_id,
                    market=order.market,
                    side=OrderSide.BUY
                    if str(order.side).upper() == "BUY"
                    else OrderSide.SELL,
                    order_type=self._map_order_type(getattr(order, "type", None)),
                    status=self._map_order_status(getattr(order, "status", None)),
                    price=order.price,
                    size=order.qty,
                    filled_size=order.filled_qty,
                    time_in_force=TimeInForce.GTC,
                    raw=order.model_dump(),
                )
            )
        return orders

    async def get_order_history(
        self, market: str | None = None, status: str | None = None
    ) -> list[Order]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        market_names = [market] if market else None
        response = await self._client.account.get_orders_history(
            market_names=market_names,
            limit=100,
        )
        wanted_status = (status or "").strip().lower()
        if wanted_status == "all":
            wanted_status = ""
        orders: list[Order] = []
        for order in response.data or []:
            mapped_status = self._map_order_status(getattr(order, "status", None))
            if wanted_status and mapped_status.value != wanted_status:
                continue
            orders.append(
                Order(
                    id=str(getattr(order, "id", "")),
                    client_order_id=getattr(order, "external_id", None),
                    market=str(getattr(order, "market", "") or ""),
                    side=OrderSide.BUY
                    if str(getattr(order, "side", "")).upper() == "BUY"
                    else OrderSide.SELL,
                    order_type=self._map_order_type(getattr(order, "type", None)),
                    status=mapped_status,
                    price=self._as_decimal(getattr(order, "price", None)),
                    size=self._as_decimal(getattr(order, "qty", None)),
                    filled_size=self._as_decimal(getattr(order, "filled_qty", None)),
                    time_in_force=TimeInForce.GTC,
                    created_at=self._as_datetime_ms(getattr(order, "created_time", None)),
                    updated_at=self._as_datetime_ms(getattr(order, "updated_time", None)),
                    raw=order.model_dump()
                    if hasattr(order, "model_dump")
                    else getattr(order, "__dict__", {}),
                )
            )
        return orders

    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        market_names = [market] if market else None
        if settings.MM_BOT_DEBUG:
            logger.debug("x10.get_trades market=%s", market)
        try:
            response = await self._client.account.get_trades(market_names=market_names)
        except Exception:
            if settings.MM_BOT_DEBUG:
                logger.exception("x10.get_trades failed market=%s", market)
            raise
        fills: list[OrderFill] = []
        for trade in response.data or []:
            fills.append(
                OrderFill(
                    id=str(trade.id),
                    order_id=str(trade.order_id),
                    market=trade.market,
                    side=OrderSide.BUY
                    if str(trade.side).upper() == "BUY"
                    else OrderSide.SELL,
                    price=trade.price,
                    size=trade.qty,
                    fee_paid=trade.fee,
                    timestamp=datetime.fromtimestamp(
                        trade.created_time / 1000, tz=timezone.utc
                    ),
                    raw=trade.model_dump(),
                )
            )
        return fills

    async def place_order(self, order: OrderRequest) -> Order:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        if order.size is None:
            raise ValueError("Order size is required.")
        from x10.perpetual.orders import (
            OrderSide as X10OrderSide,
            TimeInForce as X10TimeInForce,
        )

        if settings.MM_BOT_DEBUG:
            logger.debug(
                "x10.place_order market=%s side=%s type=%s size=%s price=%s",
                order.market,
                order.side,
                order.order_type,
                order.size,
                order.price,
            )

        try:
            started_at = time.perf_counter()
            phase_timings: dict[str, float | int] = {}
            outcome = "error"
            reason: str | None = None
            error_type: str | None = None

            order_price: Decimal
            if order.order_type == OrderType.MARKET:
                time_in_force = TimeInForce.IOC
                order_price = Decimal("0")
            else:
                if order.price is None:
                    raise ValueError("Order price is required.")
                time_in_force = order.time_in_force
                order_price = Decimal(order.price)

            if time_in_force == TimeInForce.FOK:
                raise ValueError("FOK is not supported on Extended.")

            time_in_force_map = {
                TimeInForce.GTC: X10TimeInForce.GTT,
                TimeInForce.IOC: X10TimeInForce.IOC,
            }
            x10_time_in_force = time_in_force_map.get(time_in_force, X10TimeInForce.GTT)

            side = X10OrderSide.BUY if order.side == OrderSide.BUY else X10OrderSide.SELL
            post_only = order.post_only or order.order_type == OrderType.POST_ONLY
            external_id = order.client_order_id
            tp_sl_type = self._resolve_tpsl_type(order)
            take_profit = self._build_tpsl_trigger(order.take_profit)
            stop_loss = self._build_tpsl_trigger(order.stop_loss)
            normalized_size = Decimal(order.size)
            market_info: Market | None = None

            market_lookup_started_at = time.perf_counter()
            try:
                market_info = self._market_info_by_symbol.get(order.market)
                if market_info is None:
                    markets = await self._load_markets()
                    market_info = self._market_info_by_symbol.get(order.market)
                    if market_info is None:
                        market_info = next(
                            (item for item in markets if item.symbol == order.market),
                            None,
                        )
                        if market_info is not None:
                            self._market_info_by_symbol[order.market] = market_info
                if market_info:
                    min_size = market_info.min_order_size
                    step = market_info.order_size_step or market_info.lot_size
                    precision = market_info.asset_precision
                    if min_size is None or step is None or precision is None:
                        raw = market_info.raw or {}
                        trading = raw.get("trading_config") or raw.get("tradingConfig") or {}
                        if min_size is None:
                            min_size = self._as_decimal(
                                trading.get("min_order_size") or trading.get("minOrderSize")
                            )
                        if step is None:
                            step = self._as_decimal(
                                trading.get("min_order_size_change")
                                or trading.get("minOrderSizeChange")
                            )
                        if precision is None:
                            precision_val = raw.get(
                                "asset_precision", raw.get("assetPrecision")
                            )
                            precision = (
                                int(precision_val) if precision_val is not None else None
                            )
                    normalized_size = self._apply_size_rules(
                        size=Decimal(order.size),
                        min_size=min_size,
                        step=step,
                        precision=precision,
                    )
            except ValueError:
                reason = "validation_error"
                error_type = "valueerror"
                raise
            except Exception:
                reason = "size_normalization_error"
                error_type = "exception"
                if settings.MM_BOT_DEBUG:
                    logger.exception("x10.place_order size normalization failed")
            finally:
                phase_timings["market_lookup_ms"] = round(
                    (time.perf_counter() - market_lookup_started_at) * 1000, 3
                )

            tick_size = market_info.tick_size if market_info else None
            price_rules_started_at = time.perf_counter()
            try:
                if order.order_type != OrderType.MARKET:
                    order_price = self._apply_price_rules(
                        price=order_price,
                        tick_size=tick_size,
                        side=order.side,
                    )
            except ValueError:
                reason = "validation_error"
                error_type = "valueerror"
                raise
            finally:
                phase_timings["price_rules_ms"] = round(
                    (time.perf_counter() - price_rules_started_at) * 1000, 3
                )

            amount = normalized_size
            exchange_submit_started_at = time.perf_counter()
            try:
                if order.order_type == OrderType.MARKET:
                    placed_order = None
                    last_error: Exception | None = None
                    retry_count = 0
                    price_discovery_ms = 0.0
                    for slippage_bps in self.MARKET_IOC_SLIPPAGE_BPS_LADDER:
                        ioc_price_started_at = time.perf_counter()
                        order_price = await self._resolve_market_ioc_price(
                            order=order,
                            slippage_bps=slippage_bps,
                            tick_size=tick_size,
                        )
                        price_discovery_ms += (
                            time.perf_counter() - ioc_price_started_at
                        ) * 1000
                        try:
                            placed_order = await self._client.place_order(
                                market_name=order.market,
                                amount_of_synthetic=amount,
                                price=order_price,
                                side=side,
                                post_only=False,
                                reduce_only=order.reduce_only,
                                external_id=external_id,
                                time_in_force=x10_time_in_force,
                                tp_sl_type=tp_sl_type,
                                take_profit=take_profit,
                                stop_loss=stop_loss,
                            )
                            break
                        except Exception as exc:
                            retry_count += 1
                            last_error = exc
                            if (
                                not self._is_retryable_market_reject(exc)
                                or slippage_bps
                                == self.MARKET_IOC_SLIPPAGE_BPS_LADDER[-1]
                            ):
                                raise
                            if settings.MM_BOT_DEBUG:
                                logger.warning(
                                    "x10.market_ioc retry market=%s side=%s slippage_bps=%s reason=%s",
                                    order.market,
                                    order.side,
                                    slippage_bps,
                                    exc,
                                )
                    phase_timings["market_ioc_price_ms"] = round(price_discovery_ms, 3)
                    phase_timings["retry_count"] = retry_count
                    if placed_order is None:
                        if last_error is not None:
                            raise last_error
                        raise ExchangeError("Extended market order placement failed.")
                else:
                    placed_order = await self._client.place_order(
                        market_name=order.market,
                        amount_of_synthetic=amount,
                        price=Decimal(order_price),
                        side=side,
                        post_only=post_only,
                        reduce_only=order.reduce_only,
                        time_in_force=x10_time_in_force,
                        external_id=external_id,
                        tp_sl_type=tp_sl_type,
                        take_profit=take_profit,
                        stop_loss=stop_loss,
                    )
                    phase_timings["retry_count"] = 0
            except Exception:
                reason = "exchange_submit_error"
                error_type = "exception"
                if settings.MM_BOT_DEBUG:
                    logger.exception(
                        "x10.place_order failed market=%s side=%s type=%s",
                        order.market,
                        order.side,
                        order.order_type,
                    )
                raise
            finally:
                phase_timings["exchange_submit_ms"] = round(
                    (time.perf_counter() - exchange_submit_started_at) * 1000, 3
                )

            placed_data = placed_order.data if hasattr(placed_order, "data") else None
            if placed_data is None:
                reason = "missing_order_data"
                raise ExchangeError("Extended order placement returned no data.")

            outcome = "success"
            reason = "ok"
            return Order(
                id=str(placed_data.id),
                client_order_id=external_id,
                market=order.market,
                side=order.side,
                order_type=order.order_type,
                status=OrderStatus.SUBMITTED,
                price=order_price,
                size=normalized_size,
                time_in_force=time_in_force,
                raw=placed_order.model_dump() if hasattr(placed_order, "model_dump") else {},
            )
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
        await self._client.orders.cancel_order(order_id=int(order_id))

    async def cancel_all(self, market: str | None = None) -> None:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        markets = [market] if market else None
        await self._client.orders.mass_cancel(markets=markets, cancel_all=True)

    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        raise NotImplementedError

    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        placed: list[Order] = []
        for order in orders:
            placed.append(await self.place_order(order))
        return placed

    async def batch_cancel(self, order_ids: list[str]) -> None:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        await self._client.orders.mass_cancel(order_ids=[int(oid) for oid in order_ids])

    async def get_fees(self, market: str) -> FeeSchedule:
        if self._client is None:
            raise RuntimeError("Connector not connected.")
        response = await self._client.account.get_fees(market_names=[market])
        data = response.data or []
        if not data:
            raise ExchangeError(f"No fee data for {market}")
        fee = data[0]
        return FeeSchedule(
            maker_fee_bps=fee.maker_fee_rate * Decimal("10000"),
            taker_fee_bps=fee.taker_fee_rate * Decimal("10000"),
            raw=fee.model_dump(),
        )

    async def get_rate_limits(self) -> list[RateLimit]:
        return [
            RateLimit(
                limit=60,
                remaining=None,
                reset_at=None,
                raw={
                    "scope": "general",
                    "interval": "1s",
                    "source": "static",
                },
            )
        ]

    async def estimate_activity_points(self, order_or_fill: Order | OrderFill) -> int:
        _ = order_or_fill
        return 0
