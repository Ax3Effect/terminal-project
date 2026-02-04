import asyncio
import logging
from datetime import datetime, timedelta, timezone

from app.collectors.base import BaseCollector
from app.config import settings

logger = logging.getLogger(__name__)

BASE_URL = "https://api.ethereal.trade/v1"

class EtherealCollector(BaseCollector):
    exchange_slug = "ethereal"

    def __init__(self) -> None:
        super().__init__()
        self.products: dict[str, str] = {}
        self.leverage_map: dict[str, float] = {}

    async def _discover_products(self) -> dict[str, str]:
        """Fetch products from /v1/product endpoint."""
        resp = await self.client.get(
            f"{BASE_URL}/product",
            params={"order": "asc", "orderBy": "createdAt"},
        )
        resp.raise_for_status()
        data = resp.json()
        products = {}
        for p in data.get("data", []):
            pid = p.get("id")
            symbol = p.get("displayTicker")
            if pid and symbol:
                products[symbol] = pid
                if "maxLeverage" in p:
                    self.leverage_map[symbol] = float(p["maxLeverage"])
        logger.info("Ethereal: discovered %d products from API", len(products))
        return products

    async def fetch_symbols(self) -> list[str]:
        self.products = await self._discover_products()
        return list(self.products.keys())

    async def _fetch_funding_page(
        self, product_id: str, range_: str, cursor: str | None = None
    ) -> tuple[list[tuple[datetime, float]], str | None]:
        params: dict[str, str | int] = {
            "productId": product_id,
            "range": range_,
            "orderBy": "createdAt",
            "order": "asc",
            "limit": 200,
        }
        if cursor:
            params["cursor"] = cursor

        resp = await self.client.get(f"{BASE_URL}/funding", params=params)
        resp.raise_for_status()
        payload = resp.json()

        rows: list[tuple[datetime, float]] = []
        for entry in payload.get("data", []):
            ts_raw = entry["createdAt"]
            if isinstance(ts_raw, (int, float)):
                if ts_raw > 1e12:
                    ts = datetime.fromtimestamp(ts_raw / 1000, tz=timezone.utc)
                else:
                    ts = datetime.fromtimestamp(ts_raw, tz=timezone.utc)
            else:
                ts = datetime.fromisoformat(str(ts_raw).replace("Z", "+00:00"))
            rate = float(entry["fundingRate1h"])
            rows.append((ts, rate))

        next_cursor = payload.get("nextCursor") if payload.get("hasNext") else None
        return rows, next_cursor

    async def backfill(self) -> None:
        exchange = await self.get_exchange()
        await self.fetch_symbols()
        logger.info("Ethereal: found %d products", len(self.products))

        now = datetime.now(timezone.utc)
        for sym, product_id in self.products.items():
            symbol_id = await self.get_or_create_symbol(sym)
            if sym in self.leverage_map:
                await self.upsert_leverage(exchange.id, symbol_id, self.leverage_map[sym])

            last_ts = await self.get_last_timestamp(exchange.id, symbol_id)
            if last_ts and last_ts > now - timedelta(hours=2):
                logger.info("Ethereal backfill: %s — skipped (data is fresh)", sym)
                continue

            total = 0
            cursor: str | None = None

            while True:
                try:
                    rows, cursor = await self._fetch_funding_page(
                        product_id, "MONTH", cursor
                    )
                    inserted = await self.upsert_rates(exchange.id, symbol_id, rows)
                    total += inserted
                except Exception:
                    logger.exception("Ethereal backfill error for %s", sym)
                    break

                if cursor is None:
                    break
                await asyncio.sleep(0.2)

            logger.info("Ethereal backfill: %s — %d rows inserted", sym, total)

    async def collect(self) -> None:
        exchange = await self.get_exchange()
        if not self.products:
            await self.fetch_symbols()

        for sym, product_id in self.products.items():
            symbol_id = await self.get_or_create_symbol(sym)
            if sym in self.leverage_map:
                await self.upsert_leverage(exchange.id, symbol_id, self.leverage_map[sym])

            try:
                rows, _ = await self._fetch_funding_page(product_id, "DAY")
                inserted = await self.upsert_rates(exchange.id, symbol_id, rows)
                if inserted:
                    logger.info(
                        "Fetched %d funding rates for %s from Ethereal", inserted, sym
                    )
            except Exception:
                logger.exception("Ethereal collect error for %s", sym)
            await asyncio.sleep(0.1)
