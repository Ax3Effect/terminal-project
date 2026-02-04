"""
Standalone collector process.
Run: python -m app.collectors.scheduler
"""

import asyncio
import logging

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from sqlalchemy import text

from app.collectors.ethereal import EtherealCollector
from app.collectors.extended import ExtendedCollector
from app.collectors.live import LiveCollector
from app.config import settings
from app.database import engine

logging.basicConfig(
    level=getattr(logging, settings.LOG_LEVEL),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


async def wait_for_db(retries: int = 30, delay: float = 2.0) -> None:
    for i in range(retries):
        try:
            async with engine.connect() as conn:
                await conn.execute(text("SELECT 1"))
            logger.info("Database is ready")
            return
        except Exception:
            logger.info("Waiting for database... (%d/%d)", i + 1, retries)
            await asyncio.sleep(delay)
    raise RuntimeError("Database not reachable after retries")


async def run_migrations() -> None:
    import subprocess
    logger.info("Running alembic migrations...")
    subprocess.run(
        ["alembic", "-c", "alembic.ini", "upgrade", "head"],
        check=True,
    )
    logger.info("Migrations complete")


historical_collectors = [ExtendedCollector(), EtherealCollector()]
live_collector = LiveCollector()


async def backfill_all() -> None:
    logger.info("Starting backfill for all exchanges...")
    for c in historical_collectors:
        try:
            await c.backfill()
        except Exception:
            logger.exception("Backfill failed for %s", c.exchange_slug)
    logger.info("Backfill complete")


async def collect_historical() -> None:
    logger.info("Running historical collection...")
    for c in historical_collectors:
        try:
            await c.collect()
        except Exception:
            logger.exception("Historical collection failed for %s", c.exchange_slug)


async def collect_live() -> None:
    await live_collector.collect_all()


async def main() -> None:
    await wait_for_db()
    await run_migrations()
    await backfill_all()

    # Initial live collection so /latest has data immediately
    await collect_live()

    scheduler = AsyncIOScheduler()
    scheduler.add_job(
        collect_live,
        "interval",
        seconds=settings.LIVE_INTERVAL_SECONDS,
        id="live",
        max_instances=1,
    )
    scheduler.add_job(
        collect_historical,
        "interval",
        minutes=settings.HISTORY_INTERVAL_MINUTES,
        id="historical",
        max_instances=1,
    )
    scheduler.start()
    logger.info(
        "Scheduler started — live every %ds, historical every %dm",
        settings.LIVE_INTERVAL_SECONDS,
        settings.HISTORY_INTERVAL_MINUTES,
    )

    try:
        while True:
            await asyncio.sleep(3600)
    except (KeyboardInterrupt, SystemExit):
        logger.info("Shutting down...")
        scheduler.shutdown()
        for c in historical_collectors:
            await c.close()
        await live_collector.close()


if __name__ == "__main__":
    asyncio.run(main())
