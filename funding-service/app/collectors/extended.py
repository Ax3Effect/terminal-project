import asyncio
import logging
from datetime import datetime, timedelta, timezone

from app.collectors.base import BaseCollector
from app.config import settings

logger = logging.getLogger(__name__)

BASE_URL = "https://api.starknet.extended.exchange/api/v1"
WINDOW_DAYS = 7


class ExtendedCollector(BaseCollector):
    exchange_slug = "extended"

    def __init__(self) -> None:
        super().__init__()
        self.leverage_map: dict[str, float] = {}

    async def fetch_symbols(self) -> list[str]:
        resp = await self.client.get(f"{BASE_URL}/info/markets")
        resp.raise_for_status()
        data = resp.json()
        symbols = []
        for m in data.get("data", []):
            name = m["name"]
            symbols.append(name)
            trading_cfg = m.get("tradingConfig") or {}
            if "maxLeverage" in trading_cfg:
                self.leverage_map[name] = float(trading_cfg["maxLeverage"])
        return symbols

    async def _fetch_funding_window(
        self, market: str, start_ms: int, end_ms: int
    ) -> list[tuple[datetime, float]]:
        resp = await self.client.get(
            f"{BASE_URL}/info/{market}/funding",
            params={"startTime": start_ms, "endTime": end_ms},
        )
        resp.raise_for_status()
        payload = resp.json()
        rows: list[tuple[datetime, float]] = []
        for entry in payload.get("data", []):
            ts = datetime.fromtimestamp(entry["T"] / 1000, tz=timezone.utc)
            rate = float(entry["f"])
            rows.append((ts, rate))
        return rows

    async def backfill(self) -> None:
        exchange = await self.get_exchange()
        symbols = await self.fetch_symbols()
        logger.info("Extended: found %d markets", len(symbols))

        now = datetime.now(timezone.utc)
        default_start = now - timedelta(days=settings.BACKFILL_DAYS)

        for sym in symbols:
            symbol_id = await self.get_or_create_symbol(sym)
            if sym in self.leverage_map:
                await self.upsert_leverage(exchange.id, symbol_id, self.leverage_map[sym])
            total = 0
            last_ts = await self.get_last_timestamp(exchange.id, symbol_id)
            start = last_ts if last_ts and last_ts > default_start else default_start
            window_start = start
            while window_start < now:
                window_end = min(window_start + timedelta(days=WINDOW_DAYS), now)
                try:
                    rows = await self._fetch_funding_window(
                        sym,
                        int(window_start.timestamp() * 1000),
                        int(window_end.timestamp() * 1000),
                    )
                    inserted = await self.upsert_rates(exchange.id, symbol_id, rows)
                    total += inserted
                except Exception:
                    logger.exception("Extended backfill error for %s window %s", sym, window_start)
                window_start = window_end
                await asyncio.sleep(0.2)  # rate-limit

            logger.info("Extended backfill: %s — %d rows inserted", sym, total)

    async def collect(self) -> None:
        exchange = await self.get_exchange()
        symbols = await self.fetch_symbols()

        now = datetime.now(timezone.utc)

        for sym in symbols:
            symbol_id = await self.get_or_create_symbol(sym)
            if sym in self.leverage_map:
                await self.upsert_leverage(exchange.id, symbol_id, self.leverage_map[sym])
            last_ts = await self.get_last_timestamp(exchange.id, symbol_id)
            start_ms = (
                int(last_ts.timestamp() * 1000)
                if last_ts
                else int((now - timedelta(hours=1)).timestamp() * 1000)
            )
            end_ms = int(now.timestamp() * 1000)

            try:
                rows = await self._fetch_funding_window(sym, start_ms, end_ms)
                inserted = await self.upsert_rates(exchange.id, symbol_id, rows)
                if inserted:
                    logger.info(
                        "Fetched %d funding rates for %s from Extended", inserted, sym
                    )
            except Exception:
                logger.exception("Extended collect error for %s", sym)
            await asyncio.sleep(0.1)
