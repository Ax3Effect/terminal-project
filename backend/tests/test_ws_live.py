"""
WS orderbook delta-consistency test for Extended and Ethereal.

Every 10s fetches REST orderbook snapshot and compares top-N levels
with the locally-accumulated WS book (snapshot + deltas).
If they diverge beyond tolerance — the delta logic is broken.

Usage (inside mm-bot or backend container):
  python -m tests.test_ws_live                          # both connectors, ETH-USD
  python -m tests.test_ws_live --market BTC-USD
  python -m tests.test_ws_live --extended-only
  python -m tests.test_ws_live --ethereal-only
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import time
from dataclasses import dataclass, field
from decimal import Decimal

from sqlmodel import Session, select

from app.core.db import engine
from app.exchanges.service import ExchangeService
from app.exchanges.types import OrderBook, OrderBookLevel
from app.models import Exchange, ExchangeCredential

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-7s  %(message)s",
    datefmt="%H:%M:%S",
)
for quiet in ("websockets", "urllib3", "httpcore", "httpx", "engineio",
              "socketio", "x10", "x10.utils", "x10.perpetual"):
    logging.getLogger(quiet).setLevel(logging.WARNING)
logger = logging.getLogger("delta_test")

CHECK_INTERVAL_S = 10.0   # REST poll interval
COMPARE_LEVELS = 5        # how many top levels to compare
TOLERANCE_BPS = 1.0       # per-level price tolerance


# ── helpers ──────────────────────────────────────────────────────────────

def _bps(a: Decimal, b: Decimal) -> float:
    if b == 0:
        return 0.0
    return abs(float((a - b) / b)) * 10_000


def _fmt_level(lvl: OrderBookLevel) -> str:
    return f"{lvl.price}x{lvl.size}"


def _compare_sides(
    ws_levels: list[OrderBookLevel],
    rest_levels: list[OrderBookLevel],
    side: str,
    n: int,
) -> list[str]:
    """Compare top-n levels. Returns list of mismatch descriptions."""
    errors: list[str] = []
    ws_top = ws_levels[:n]
    rest_top = rest_levels[:n]

    for i in range(min(n, max(len(ws_top), len(rest_top)))):
        ws_l = ws_top[i] if i < len(ws_top) else None
        rest_l = rest_top[i] if i < len(rest_top) else None

        if ws_l is None and rest_l is not None:
            errors.append(f"{side}[{i}] WS=MISSING  REST={_fmt_level(rest_l)}")
            continue
        if rest_l is None and ws_l is not None:
            errors.append(f"{side}[{i}] WS={_fmt_level(ws_l)}  REST=MISSING")
            continue
        assert ws_l is not None and rest_l is not None

        px_diff = _bps(ws_l.price, rest_l.price)
        if px_diff > TOLERANCE_BPS:
            errors.append(
                f"{side}[{i}] price: WS={ws_l.price} REST={rest_l.price} ({px_diff:.1f}bps)"
            )
        # qty can legitimately differ by a small amount due to timing
        if rest_l.size > 0:
            qty_pct = abs(float((ws_l.size - rest_l.size) / rest_l.size)) * 100
            if qty_pct > 20:  # 20% qty tolerance
                errors.append(
                    f"{side}[{i}] qty: WS={ws_l.size} REST={rest_l.size} ({qty_pct:.0f}%)"
                )
    return errors


@dataclass
class Stats:
    checks: int = 0
    passes: int = 0
    fails: int = 0
    ws_count: int = 0
    start: float = field(default_factory=time.time)


# ── per-connector test ───────────────────────────────────────────────────

async def run_test(slug: str, cred: ExchangeCredential, market: str):
    stats = Stats()
    svc = ExchangeService()
    last_ws_book: OrderBook | None = None

    async with svc.connector_for_credential(slug, cred) as conn:
        logger.info("[%s] connected", slug)

        # --- WS accumulator ---
        async def ws_loop():
            nonlocal last_ws_book
            async for book in conn.subscribe_orderbook(market):
                last_ws_book = book
                stats.ws_count += 1

        # --- REST checker every 10s ---
        async def rest_checker():
            await asyncio.sleep(5)  # let WS accumulate
            while True:
                await asyncio.sleep(CHECK_INTERVAL_S)
                if last_ws_book is None:
                    logger.warning("[%s] no WS data yet", slug)
                    continue

                try:
                    rest_book = await conn.get_orderbook(market, depth=COMPARE_LEVELS)
                except Exception as e:
                    logger.error("[%s] REST error: %s", slug, e)
                    continue

                stats.checks += 1
                ws_book = last_ws_book  # snapshot reference

                bid_errors = _compare_sides(ws_book.bids, rest_book.bids, "bid", COMPARE_LEVELS)
                ask_errors = _compare_sides(ws_book.asks, rest_book.asks, "ask", COMPARE_LEVELS)
                all_errors = bid_errors + ask_errors

                ws_bid = ws_book.bids[0].price if ws_book.bids else None
                ws_ask = ws_book.asks[0].price if ws_book.asks else None
                rest_bid = rest_book.bids[0].price if rest_book.bids else None
                rest_ask = rest_book.asks[0].price if rest_book.asks else None

                if not all_errors:
                    stats.passes += 1
                    logger.info(
                        "[%s] CHECK #%d OK  ws=[%s/%s] rest=[%s/%s]  ws_updates=%d",
                        slug, stats.checks, ws_bid, ws_ask, rest_bid, rest_ask, stats.ws_count,
                    )
                else:
                    stats.fails += 1
                    logger.error(
                        "[%s] CHECK #%d FAIL  ws=[%s/%s] rest=[%s/%s]  ws_updates=%d  mismatches:",
                        slug, stats.checks, ws_bid, ws_ask, rest_bid, rest_ask, stats.ws_count,
                    )
                    for err in all_errors:
                        logger.error("[%s]   %s", slug, err)

                # Summary line
                elapsed = time.time() - stats.start
                rate = stats.ws_count / elapsed if elapsed > 0 else 0
                logger.info(
                    "[%s] totals: %d/%d pass  %d fail  %.1f ws/s",
                    slug, stats.passes, stats.checks, stats.fails, rate,
                )

        tasks = [asyncio.create_task(ws_loop()), asyncio.create_task(rest_checker())]
        try:
            await asyncio.gather(*tasks)
        except asyncio.CancelledError:
            pass
        finally:
            elapsed = time.time() - stats.start
            logger.info(
                "[%s] FINAL: %d/%d pass  %d fail  %d ws updates in %.0fs",
                slug, stats.passes, stats.checks, stats.fails, stats.ws_count, elapsed,
            )


# ── credential loading ───────────────────────────────────────────────────

def get_credentials(session: Session, slugs: list[str]) -> list[tuple[str, ExchangeCredential]]:
    results = []
    for slug in slugs:
        exchange = session.exec(select(Exchange).where(Exchange.slug == slug)).first()
        if not exchange:
            logger.warning("Exchange '%s' not found, skipping", slug)
            continue
        cred = session.exec(
            select(ExchangeCredential)
            .where(ExchangeCredential.exchange_id == exchange.id)
            .order_by(ExchangeCredential.created_at.desc())  # type: ignore[union-attr]
        ).first()
        if not cred:
            logger.warning("No credentials for '%s', skipping", slug)
            continue
        logger.info("Loaded credential for %s: %s", slug, cred.id)
        results.append((slug, cred))
    return results


# ── main ─────────────────────────────────────────────────────────────────

async def run_all(creds: list[tuple[str, ExchangeCredential]], market: str):
    tasks = [asyncio.create_task(run_test(slug, cred, market)) for slug, cred in creds]
    await asyncio.gather(*tasks)


def main():
    parser = argparse.ArgumentParser(description="WS delta consistency test")
    parser.add_argument("--market", default="ETH-USD")
    parser.add_argument("--extended-only", action="store_true")
    parser.add_argument("--ethereal-only", action="store_true")
    args = parser.parse_args()

    slugs = (
        ["extended"] if args.extended_only else
        ["ethereal"] if args.ethereal_only else
        ["extended", "ethereal"]
    )
    logger.info("Connectors: %s  Market: %s  Interval: %ss  Levels: %d",
                slugs, args.market, CHECK_INTERVAL_S, COMPARE_LEVELS)

    with Session(engine) as session:
        creds = get_credentials(session, slugs)
    if not creds:
        raise SystemExit("No credentials found")

    try:
        asyncio.run(run_all(creds, args.market))
    except KeyboardInterrupt:
        logger.info("Stopped.")


if __name__ == "__main__":
    main()
