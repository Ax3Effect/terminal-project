from __future__ import annotations

from collections.abc import AsyncIterator, Iterable

from app.exchanges.base import ExchangeConnector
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
    Position,
    RateLimit,
    Ticker,
    Trade,
)


class VariationalOmniConnector(ExchangeConnector):
    def __init__(self, credentials: ExchangeCredentials) -> None:
        super().__init__(name="variational-omni", credentials=credentials)

    async def connect(self) -> None:
        return None

    async def close(self) -> None:
        return None

    async def healthcheck(self) -> bool:
        return False

    def get_capabilities(self) -> ExchangeCapabilities:
        return ExchangeCapabilities(supports_ws=False)

    async def list_markets(self) -> list[Market]:
        raise NotImplementedError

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

    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        raise NotImplementedError

    async def get_balances(self) -> list[Balance]:
        raise NotImplementedError

    async def get_positions(self) -> list[Position]:
        raise NotImplementedError

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        raise NotImplementedError

    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        raise NotImplementedError

    async def place_order(self, order: OrderRequest) -> Order:
        raise NotImplementedError

    async def cancel_order(self, order_id: str) -> None:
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
