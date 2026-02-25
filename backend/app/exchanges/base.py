from __future__ import annotations

from abc import ABC, abstractmethod
from typing import AsyncIterator, Iterable

from app.exchanges.types import (
    AccountStreamUpdate,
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
    Position,
    RateLimit,
    Ticker,
    Trade,
)


class ExchangeConnector(ABC):
    def __init__(self, name: str, credentials: ExchangeCredentials) -> None:
        self.name = name
        self.credentials = credentials

    @abstractmethod
    async def connect(self) -> None:
        raise NotImplementedError

    @abstractmethod
    async def close(self) -> None:
        raise NotImplementedError

    @abstractmethod
    async def healthcheck(self) -> bool:
        raise NotImplementedError

    @abstractmethod
    def get_capabilities(self) -> ExchangeCapabilities:
        raise NotImplementedError

    @abstractmethod
    async def list_markets(self) -> list[Market]:
        raise NotImplementedError

    @abstractmethod
    async def get_ticker(self, market: str) -> Ticker:
        raise NotImplementedError

    @abstractmethod
    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        raise NotImplementedError

    @abstractmethod
    async def subscribe_tickers(self, markets: Iterable[str]) -> AsyncIterator[Ticker]:
        raise NotImplementedError

    @abstractmethod
    async def subscribe_orderbook(
        self, market: str, depth: int = 20
    ) -> AsyncIterator[OrderBook]:
        raise NotImplementedError

    @abstractmethod
    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        raise NotImplementedError

    @abstractmethod
    async def subscribe_orders(self, market: str | None = None) -> AsyncIterator[Order]:
        raise NotImplementedError

    async def subscribe_account(
        self, market: str | None = None
    ) -> AsyncIterator[AccountStreamUpdate]:
        """Stream account updates (fills, orders, positions) via WebSocket.

        Optional — only connectors with ``supports_ws_account`` implement this.
        Default raises ``NotImplementedError``.
        """
        raise NotImplementedError
        # Make the type checker happy — this is never reached.
        yield  # type: ignore[misc]  # pragma: no cover

    @abstractmethod
    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        raise NotImplementedError

    @abstractmethod
    async def get_balances(self) -> list[Balance]:
        raise NotImplementedError

    @abstractmethod
    async def get_positions(self) -> list[Position]:
        raise NotImplementedError

    @abstractmethod
    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        raise NotImplementedError

    async def get_order_history(
        self, market: str | None = None, status: str | None = None
    ) -> list[Order]:
        """Fetch historical orders.

        Optional — connectors can implement native history endpoints.
        Default raises ``NotImplementedError``.
        """
        raise NotImplementedError

    @abstractmethod
    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        raise NotImplementedError

    @abstractmethod
    async def place_order(self, order: OrderRequest) -> Order:
        raise NotImplementedError

    @abstractmethod
    async def cancel_order(self, order_id: str, *, market: str | None = None) -> None:
        raise NotImplementedError

    @abstractmethod
    async def cancel_all(self, market: str | None = None) -> None:
        raise NotImplementedError

    @abstractmethod
    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        raise NotImplementedError

    @abstractmethod
    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        raise NotImplementedError

    @abstractmethod
    async def batch_cancel(self, order_ids: list[str]) -> None:
        raise NotImplementedError

    @abstractmethod
    async def get_fees(self, market: str) -> FeeSchedule:
        raise NotImplementedError

    @abstractmethod
    async def get_rate_limits(self) -> list[RateLimit]:
        raise NotImplementedError

    @abstractmethod
    async def estimate_activity_points(self, order_or_fill: Order | OrderFill) -> int:
        raise NotImplementedError
