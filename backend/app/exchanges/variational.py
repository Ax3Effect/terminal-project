from __future__ import annotations

from collections.abc import AsyncIterator, Iterable
import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from typing import Any

import httpx
import websockets

from app.exchanges.base import ExchangeConnector
from app.exchanges.exceptions import AuthenticationError, ExchangeError, NetworkError
from app.exchanges.types import (
    Balance,
    ExchangeCapabilities,
    ExchangeCredentials,
    FeeSchedule,
    Market,
    Order,
    OrderAmend,
    OrderBook,
    OrderFill,
    OrderRequest,
    OrderSide,
    Position,
    RateLimit,
    Ticker,
    Trade,
)


def _as_decimal(value: Any) -> Decimal | None:
    if value is None:
        return None
    try:
        return Decimal(str(value))
    except Exception:
        return None


def _coerce_side(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip().lower()
    if text in {"long", "buy", "bid"}:
        return "buy"
    if text in {"short", "sell", "ask"}:
        return "sell"
    return None


class VariationalOmniConnector(ExchangeConnector):
    PORTFOLIO_WS_URL = (
        "wss://omni-ws-server.prod.ap-northeast-1.variational.io/portfolio"
    )
    STATS_URL = "https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats"
    MARKET_CACHE_TTL = timedelta(seconds=60)
    SNAPSHOT_TIMEOUT = 5.0

    def __init__(self, credentials: ExchangeCredentials) -> None:
        super().__init__(name="variational-omni", credentials=credentials)
        self._ws: websockets.WebSocketClientProtocol | None = None
        self._snapshot: dict[str, Any] | None = None
        self._snapshot_at: datetime | None = None
        self._market_cache: list[Market] | None = None
        self._market_cache_at: datetime | None = None
        self._connect_lock = asyncio.Lock()

    def _claims(self) -> str:
        claims = self.credentials.api_key or ""
        if not claims:
            claims = str(self.credentials.extra.get("claims", ""))
        if not claims:
            raise AuthenticationError("Variational claims token missing")
        return claims

    def _ws_url(self) -> str:
        override = self.credentials.extra.get("ws_url") or self.credentials.extra.get(
            "portfolio_ws_url"
        )
        return str(override or self.PORTFOLIO_WS_URL)

    async def connect(self) -> None:
        if self._ws and not self._ws.closed:
            return
        async with self._connect_lock:
            if self._ws and not self._ws.closed:
                return
            try:
                self._ws = await websockets.connect(
                    self._ws_url(),
                    ping_interval=20,
                    ping_timeout=20,
                )
            except Exception as exc:
                raise NetworkError(f"Variational websocket connection failed: {exc}") from exc
            try:
                await self._authenticate()
            except Exception:
                await self.close()
                raise

    async def close(self) -> None:
        if self._ws is None:
            return
        try:
            await self._ws.close()
        except Exception:
            pass
        self._ws = None
        self._snapshot = None
        self._snapshot_at = None

    async def healthcheck(self) -> bool:
        if self._ws and not self._ws.closed:
            return True
        try:
            await self.connect()
            return self._ws is not None and not self._ws.closed
        except (AuthenticationError, ExchangeError, NetworkError):
            return False
        finally:
            await self.close()

    def get_capabilities(self) -> ExchangeCapabilities:
        return ExchangeCapabilities(
            supports_ws=True,
            supports_batch=False,
            supports_amend=False,
            supports_subaccounts=False,
            supports_activity_points=False,
        )

    async def _authenticate(self) -> None:
        if self._ws is None:
            raise ExchangeError("Variational websocket not connected")
        payload = {"claims": self._claims()}
        await self._ws.send(json.dumps(payload))
        await self._receive_snapshot(timeout=self.SNAPSHOT_TIMEOUT)
        if self._snapshot is None:
            raise ExchangeError("Variational did not return a portfolio snapshot")

    async def _receive_snapshot(self, timeout: float) -> None:
        if self._ws is None:
            raise ExchangeError("Variational websocket not connected")
        for _ in range(5):
            try:
                message = await asyncio.wait_for(self._ws.recv(), timeout=timeout)
            except asyncio.TimeoutError as exc:
                raise ExchangeError("Timed out waiting for Variational portfolio") from exc
            data = self._parse_message(message)
            if not data:
                continue
            if "pool_portfolio_result" in data or "positions" in data:
                self._snapshot = data
                self._snapshot_at = datetime.now(timezone.utc)
                return
            error = self._extract_error(data)
            if error:
                if self._is_auth_error(error, data):
                    raise AuthenticationError(error)
                raise ExchangeError(error)
        raise ExchangeError("Variational portfolio snapshot not found")

    @staticmethod
    def _parse_message(message: Any) -> dict[str, Any] | None:
        if isinstance(message, bytes):
            try:
                message = message.decode("utf-8")
            except Exception:
                return None
        if isinstance(message, str):
            try:
                data = json.loads(message)
            except json.JSONDecodeError:
                return None
        elif isinstance(message, dict):
            data = message
        else:
            return None
        if not isinstance(data, dict):
            return None
        return data

    @staticmethod
    def _extract_error(data: dict[str, Any]) -> str | None:
        for key in ("error", "message", "reason", "detail"):
            value = data.get(key)
            if value:
                return str(value)
        return None

    @staticmethod
    def _is_auth_error(message: str, data: dict[str, Any]) -> bool:
        text = message.lower()
        if any(token in text for token in ("auth", "claim", "token", "unauthorized")):
            return True
        code = data.get("code") or data.get("status")
        return str(code) in {"401", "403"}

    async def _ensure_snapshot(self) -> dict[str, Any]:
        if self._ws is None or self._ws.closed:
            await self.connect()
        if self._snapshot is None:
            await self._receive_snapshot(timeout=self.SNAPSHOT_TIMEOUT)
        if self._snapshot is None:
            raise ExchangeError("Variational portfolio snapshot unavailable")
        return self._snapshot

    async def list_markets(self) -> list[Market]:
        now = datetime.now(timezone.utc)
        if (
            self._market_cache
            and self._market_cache_at
            and now - self._market_cache_at < self.MARKET_CACHE_TTL
        ):
            return self._market_cache
        try:
            payload = await self._fetch_market_stats()
        except httpx.HTTPStatusError as exc:
            detail = exc.response.text or str(exc)
            raise ExchangeError(
                f"Variational market stats error: {detail}"
            ) from exc
        except httpx.RequestError as exc:
            raise NetworkError(
                f"Variational market stats network error: {exc}"
            ) from exc
        listings = payload.get("listings", [])
        markets: list[Market] = []
        if isinstance(listings, list):
            for entry in listings:
                if not isinstance(entry, dict):
                    continue
                ticker = entry.get("ticker")
                if not ticker:
                    continue
                symbol = str(ticker)
                aliases = [symbol]
                markets.append(
                    Market(
                        symbol=symbol,
                        base_asset=symbol,
                        quote_asset="USD",
                        tick_size=None,
                        lot_size=None,
                        min_notional=None,
                        exchange_market_id=str(entry.get("id") or "") or None,
                        display_symbol=str(entry.get("display_ticker") or symbol),
                        aliases=aliases,
                        asset_precision=(
                            int(entry["asset_precision"])
                            if isinstance(entry.get("asset_precision"), (int, float))
                            else None
                        ),
                        min_order_size=_as_decimal(
                            entry.get("min_order_size") or entry.get("minOrderSize")
                        ),
                        order_size_step=_as_decimal(
                            entry.get("min_order_size_change")
                            or entry.get("minOrderSizeChange")
                            or entry.get("lot_size")
                            or entry.get("lotSize")
                        ),
                        max_leverage=_as_decimal(
                            entry.get("max_leverage") or entry.get("maxLeverage")
                        ),
                        raw=entry,
                    )
                )
        self._market_cache = markets
        self._market_cache_at = now
        return markets

    async def _fetch_market_stats(self) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(
                self.STATS_URL,
                headers={"Accept": "application/json"},
            )
            response.raise_for_status()
            data = response.json()
        if not isinstance(data, dict):
            raise ExchangeError("Variational market stats payload invalid")
        return data

    async def get_ticker(self, market: str) -> Ticker:
        raise NotImplementedError

    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        raise NotImplementedError

    async def subscribe_tickers(self, markets: Iterable[str]) -> AsyncIterator[Ticker]:
        raise NotImplementedError

    async def subscribe_orderbook(
        self, market: str, depth: int = 20
    ) -> AsyncIterator[OrderBook]:
        raise NotImplementedError

    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        raise NotImplementedError

    async def subscribe_orders(self, market: str | None = None) -> AsyncIterator[Order]:
        raise NotImplementedError

    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        raise NotImplementedError

    async def get_balances(self) -> list[Balance]:
        snapshot = await self._ensure_snapshot()
        portfolio = snapshot.get("pool_portfolio_result") or {}
        if not isinstance(portfolio, dict):
            return []
        balance_value = (
            portfolio.get("balance")
            or portfolio.get("equity")
            or portfolio.get("total")
        )
        total = _as_decimal(balance_value)
        if total is None:
            return []
        available_value = (
            portfolio.get("available_balance")
            or portfolio.get("available")
            or portfolio.get("free")
            or balance_value
        )
        available = _as_decimal(available_value)
        asset = (
            portfolio.get("asset")
            or portfolio.get("currency")
            or portfolio.get("collateral")
            or "USD"
        )
        return [
            Balance(
                asset=str(asset),
                total=total,
                available=available or total,
                raw={
                    "portfolio": portfolio,
                    "published_at": snapshot.get("published_at"),
                },
            )
        ]

    async def get_positions(self) -> list[Position]:
        snapshot = await self._ensure_snapshot()
        raw_positions = snapshot.get("positions") or []
        if not isinstance(raw_positions, list):
            return []
        positions: list[Position] = []
        for item in raw_positions:
            if not isinstance(item, dict):
                continue
            market = (
                item.get("market")
                or item.get("symbol")
                or item.get("instrument")
                or item.get("instrument_name")
            )
            size_value = (
                item.get("size")
                or item.get("position")
                or item.get("qty")
                or item.get("quantity")
            )
            size = _as_decimal(size_value)
            if not market or size is None:
                continue
            side_value = (
                item.get("side")
                or item.get("direction")
                or item.get("position_side")
            )
            side = _coerce_side(side_value)
            if side is None:
                side = "sell" if size < 0 else "buy"
            size = abs(size)
            entry_price = _as_decimal(
                item.get("entry_price")
                or item.get("avg_entry_price")
                or item.get("entryPrice")
                or item.get("avgEntryPrice")
                or item.get("average_price")
            )
            mark_price = _as_decimal(
                item.get("mark_price")
                or item.get("markPrice")
                or item.get("index_price")
                or item.get("mark")
            )
            liquidation_price = _as_decimal(
                item.get("liquidation_price") or item.get("liquidationPrice")
            )
            unrealized_pnl = _as_decimal(
                item.get("unrealized_pnl")
                or item.get("upnl")
                or item.get("unrealizedPnl")
            )
            positions.append(
                Position(
                    market=str(market),
                    side=OrderSide.BUY if side == "buy" else OrderSide.SELL,
                    size=size,
                    entry_price=entry_price,
                    mark_price=mark_price,
                    liquidation_price=liquidation_price,
                    unrealized_pnl=unrealized_pnl,
                    raw=item,
                )
            )
        return positions

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        raise NotImplementedError

    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        raise NotImplementedError

    async def place_order(self, order: OrderRequest) -> Order:
        raise NotImplementedError

    async def cancel_order(self, order_id: str, *, market: str | None = None) -> None:
        raise NotImplementedError

    async def cancel_all(self, market: str | None = None) -> None:
        raise NotImplementedError

    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        raise NotImplementedError

    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        raise NotImplementedError

    async def batch_cancel(self, order_ids: list[str]) -> None:
        raise NotImplementedError

    async def get_fees(self, market: str) -> FeeSchedule:
        raise NotImplementedError

    async def get_rate_limits(self) -> list[RateLimit]:
        raise NotImplementedError

    async def estimate_activity_points(self, order_or_fill: Order | OrderFill) -> int:
        raise NotImplementedError
