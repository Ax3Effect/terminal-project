import logging
from datetime import datetime, timezone

import httpx
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app import asset_map
from app.database import async_session
from app.models import Exchange, ExchangeSymbol, LiveRate, Symbol

logger = logging.getLogger(__name__)

EXTENDED_URL = "https://api.starknet.extended.exchange/api/v1"
ETHEREAL_URL = "https://api.ethereal.trade/v1"


class LiveCollector:
    def __init__(self) -> None:
        self.client = httpx.AsyncClient(timeout=30)

    async def close(self) -> None:
        await self.client.aclose()

    async def _get_exchange(self, slug: str) -> Exchange:
        async with async_session() as session:
            result = await session.execute(
                select(Exchange).where(Exchange.slug == slug)
            )
            return result.scalar_one()

    async def _get_or_create_symbol(self, name: str) -> int:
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

    async def _upsert_leverage(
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

    async def _upsert_live_rate(
        self, exchange_id: int, symbol_id: int, rate: float
    ) -> None:
        now = datetime.now(timezone.utc)
        async with async_session() as session:
            stmt = (
                insert(LiveRate)
                .values(
                    exchange_id=exchange_id,
                    symbol_id=symbol_id,
                    rate=rate,
                    updated_at=now,
                )
                .on_conflict_do_update(
                    index_elements=["exchange_id", "symbol_id"],
                    set_={"rate": rate, "updated_at": now},
                )
            )
            await session.execute(stmt)
            await session.commit()

    async def collect_extended(self) -> None:
        exchange = await self._get_exchange("extended")
        resp = await self.client.get(f"{EXTENDED_URL}/info/markets")
        resp.raise_for_status()
        data = resp.json()

        count = 0
        for m in data.get("data", []):
            name = m["name"]
            market_stats = m.get("marketStats") or {}
            if "fundingRate" not in market_stats:
                continue

            rate = float(market_stats["fundingRate"])
            symbol_id = await self._get_or_create_symbol(name)

            trading_cfg = m.get("tradingConfig") or {}
            if "maxLeverage" in trading_cfg:
                await self._upsert_leverage(
                    exchange.id, symbol_id, float(trading_cfg["maxLeverage"])
                )

            await self._upsert_live_rate(exchange.id, symbol_id, rate)
            count += 1

        logger.info("Live: Extended — upserted %d rates", count)

    async def collect_ethereal(self) -> None:
        exchange = await self._get_exchange("ethereal")
        resp = await self.client.get(
            f"{ETHEREAL_URL}/product",
            params={"order": "asc", "orderBy": "createdAt"},
        )
        resp.raise_for_status()
        data = resp.json()

        count = 0
        for p in data.get("data", []):
            symbol = p.get("displayTicker")
            if not symbol:
                continue

            funding_rate = p.get("fundingRate1h")
            if funding_rate is None:
                continue

            rate = float(funding_rate)
            symbol_id = await self._get_or_create_symbol(symbol)

            if "maxLeverage" in p:
                await self._upsert_leverage(
                    exchange.id, symbol_id, float(p["maxLeverage"])
                )

            await self._upsert_live_rate(exchange.id, symbol_id, rate)
            count += 1

        logger.info("Live: Ethereal — upserted %d rates", count)

    async def collect_all(self) -> None:
        for name, method in [
            ("Extended", self.collect_extended),
            ("Ethereal", self.collect_ethereal),
        ]:
            try:
                await method()
            except Exception:
                logger.exception("Live collection failed for %s", name)
