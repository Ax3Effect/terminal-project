import abc
import logging
from datetime import datetime, timezone

import httpx
from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert

from app import asset_map
from app.database import async_session
from app.models import Exchange, ExchangeSymbol, FundingRate, Symbol

logger = logging.getLogger(__name__)


class BaseCollector(abc.ABC):
    """Abstract base for exchange funding rate collectors."""

    exchange_slug: str

    def __init__(self) -> None:
        self.client = httpx.AsyncClient(timeout=30)

    async def close(self) -> None:
        await self.client.aclose()

    # ------------------------------------------------------------------
    # DB helpers
    # ------------------------------------------------------------------

    async def get_exchange(self) -> Exchange:
        async with async_session() as session:
            result = await session.execute(
                select(Exchange).where(Exchange.slug == self.exchange_slug)
            )
            return result.scalar_one()

    async def get_or_create_symbol(self, name: str) -> int:
        base_asset = name.split("-")[0]
        canonical, multiplier = asset_map.resolve(base_asset)
        async with async_session() as session:
            stmt = (
                insert(Symbol)
                .values(
                    name=name,
                    base_asset=base_asset,
                    canonical=canonical,
                    multiplier=multiplier,
                )
                .on_conflict_do_update(
                    index_elements=["name"],
                    set_={"canonical": canonical, "multiplier": multiplier},
                )
                .returning(Symbol.id)
            )
            result = await session.execute(stmt)
            await session.commit()
            return result.scalar_one()

    async def upsert_rates(
        self, exchange_id: int, symbol_id: int, rows: list[tuple[datetime, float]]
    ) -> int:
        if not rows:
            return 0
        async with async_session() as session:
            values = [
                {
                    "timestamp": ts,
                    "exchange_id": exchange_id,
                    "symbol_id": symbol_id,
                    "rate": rate,
                }
                for ts, rate in rows
            ]
            stmt = (
                insert(FundingRate)
                .values(values)
                .on_conflict_do_nothing(
                    constraint="funding_rates_pkey"
                )
            )
            result = await session.execute(stmt)
            await session.commit()
            return result.rowcount  # type: ignore[return-value]

    async def upsert_leverage(
        self, exchange_id: int, symbol_id: int, max_leverage: float
    ) -> None:
        async with async_session() as session:
            stmt = (
                insert(ExchangeSymbol)
                .values(
                    exchange_id=exchange_id,
                    symbol_id=symbol_id,
                    max_leverage=max_leverage,
                )
                .on_conflict_do_update(
                    index_elements=["exchange_id", "symbol_id"],
                    set_={"max_leverage": max_leverage},
                )
            )
            await session.execute(stmt)
            await session.commit()

    async def get_last_timestamp(self, exchange_id: int, symbol_id: int) -> datetime | None:
        async with async_session() as session:
            result = await session.execute(
                text(
                    "SELECT MAX(timestamp) FROM funding_rates "
                    "WHERE exchange_id = :eid AND symbol_id = :sid"
                ),
                {"eid": exchange_id, "sid": symbol_id},
            )
            return result.scalar_one_or_none()

    # ------------------------------------------------------------------
    # Interface
    # ------------------------------------------------------------------

    @abc.abstractmethod
    async def fetch_symbols(self) -> list[str]:
        """Return list of symbol names like ['BTC-USD', 'ETH-USD']."""

    @abc.abstractmethod
    async def backfill(self) -> None:
        """Fetch historical funding rates and store them."""

    @abc.abstractmethod
    async def collect(self) -> None:
        """Fetch latest funding rates (incremental)."""
