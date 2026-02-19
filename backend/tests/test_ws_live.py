"""
WS orderbook delta-consistency test for Extended and Ethereal.

Extended: snapshot-to-snapshot (pure WS, no REST).
  Connects to raw WS, accumulates deltas using the production
  _apply_extended_orderbook_levels function, then when the next full
  snapshot arrives compares the accumulated book.  ws_dump.py proved
  this gives 0.00% error — no timing skew because both sides come from
  the same WS stream at the same sequence number.

Ethereal: subscribe_orderbook + REST snapshot every 10s.
  Works fine at ~2 msg/s — timing skew is negligible.

Usage (inside mm-bot or backend container):
  python -m tests.test_ws_live                          # both connectors, ETH-USD
  python -m tests.test_ws_live --market BTC-USD
  python -m tests.test_ws_live --extended-only
  python -m tests.test_ws_live --ethereal-only
  python -m tests.test_ws_live --seconds 120
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from decimal import Decimal

from sqlmodel import Session, select

from app.core.db import engine
from app.exchanges.service import ExchangeService
from app.exchanges.types import OrderBook, OrderBookLevel
from app.models import Exchange, ExchangeCredential
from app.streaming.market_data import MarketDataBroker

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-7s  %(message)s",
    datefmt="%H:%M:%S",
)
for quiet in ("websockets", "urllib3", "httpcore", "httpx", "engineio",
              "socketio", "x10", "x10.utils", "x10.perpetual"):
    logging.getLogger(quiet).setLevel(logging.WARNING)
logger = logging.getLogger("delta_test")

EXTENDED_WS_BASE = "wss://api.starknet.extended.exchange"
COMPARE_LEVELS = 10
# Extended snapshot-to-snapshot: essentially exact (same WS stream, same seq)
EXTENDED_QTY_TOLERANCE_PCT = 0.01
# Ethereal WS vs REST: timing skew exists
ETHEREAL_TOLERANCE_BPS = 1.0     # price tolerance per level
ETHEREAL_QTY_TOLERANCE_PCT = 20  # qty tolerance (%)
CHECK_INTERVAL_S = 10.0          # Ethereal REST poll interval


# ── helpers ──────────────────────────────────────────────────────────────

def _bps(a: Decimal, b: Decimal) -> float:
    if b == 0:
        return 0.0
    return abs(float((a - b) / b)) * 10_000


def _fmt_level(lvl: OrderBookLevel) -> str:
    return f"{lvl.price}x{lvl.size}"


# ── Extended: snapshot-to-snapshot test ──────────────────────────────────

_apply = MarketDataBroker._apply_extended_orderbook_levels


def _build_fresh_book(
    b_levels: list[dict], a_levels: list[dict],
) -> tuple[dict[float, float], dict[float, float]]:
    """Build fresh bid/ask dicts from a full snapshot's raw levels."""
    bids: dict[float, float] = {}
    asks: dict[float, float] = {}
    _apply(levels=b_levels, side_levels=bids, is_delta=False)
    _apply(levels=a_levels, side_levels=asks, is_delta=False)
    return bids, asks


def _compare_sides_extended(
    accumulated: dict[float, float],
    fresh: dict[float, float],
    side: str,
    reverse: bool,
    n: int,
) -> tuple[list[str], float, int]:
    """Compare top-n levels of accumulated book vs fresh snapshot.
    Returns (error_strings, total_qty_error_sum, n_compared)."""
    acc_sorted = sorted(accumulated.items(), key=lambda x: x[0], reverse=reverse)[:n]
    fresh_sorted = sorted(fresh.items(), key=lambda x: x[0], reverse=reverse)[:n]

    errors = []
    total_err = 0.0
    n_compared = 0
    for i in range(min(n, max(len(acc_sorted), len(fresh_sorted)))):
        acc_px, acc_qty = acc_sorted[i] if i < len(acc_sorted) else (None, None)
        fr_px, fr_qty = fresh_sorted[i] if i < len(fresh_sorted) else (None, None)

        if acc_px is None or fr_px is None:
            errors.append(
                f"  {side}[{i}] ACC={'MISS' if acc_px is None else f'{acc_px}x{acc_qty:.4f}'}"
                f" SNAP={'MISS' if fr_px is None else f'{fr_px}x{fr_qty:.4f}'}"
            )
            total_err += 100.0
            n_compared += 1
            continue

        if acc_px != fr_px:
            errors.append(f"  {side}[{i}] PRICE: acc={acc_px} snap={fr_px}")

        if fr_qty and fr_qty > 0:
            qty_pct = abs(acc_qty - fr_qty) / fr_qty * 100
            total_err += qty_pct
            n_compared += 1
            if qty_pct > EXTENDED_QTY_TOLERANCE_PCT:
                errors.append(
                    f"  {side}[{i}] QTY: acc={acc_qty:.6f} snap={fr_qty:.6f} ({qty_pct:.2f}%)"
                )

    return errors, total_err, n_compared


async def run_test_extended(
    cred: ExchangeCredential, market: str, seconds: float,
) -> bool:
    """Snapshot-to-snapshot test for Extended. Returns True if all checks pass."""
    import websockets

    ws_url = f"{EXTENDED_WS_BASE}/stream.extended.exchange/v1/orderbooks/{market}"
    logger.info("[extended] Connecting to %s  (%.0fs)", ws_url, seconds)

    bids: dict[float, float] = {}
    asks: dict[float, float] = {}
    last_seq: int | None = None
    deltas_since_snap = 0
    snap_count = 0
    check_count = 0
    pass_count = 0
    msg_count = 0
    start = time.time()

    async with websockets.connect(ws_url, max_size=2**22, ping_interval=20, ping_timeout=20) as ws:
        logger.info("[extended] Connected")

        while time.time() - start < seconds:
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=5.0)
            except asyncio.TimeoutError:
                continue

            if raw == "ping":
                await ws.send("pong")
                continue

            event = json.loads(raw)
            etype = str(event.get("type") or "").upper()
            seq_raw = event.get("seq")
            seq = int(seq_raw) if isinstance(seq_raw, (int, float, str)) else None
            data = event.get("data", {})
            if not isinstance(data, dict):
                continue
            b_levels = data.get("b") or []
            a_levels = data.get("a") or []
            msg_count += 1

            if etype == "SNAPSHOT":
                is_full = len(b_levels) > 2 or len(a_levels) > 2
                if not is_full:
                    # BBA snapshot — apply normally, don't reset
                    _apply(levels=b_levels, side_levels=bids, is_delta=False)
                    _apply(levels=a_levels, side_levels=asks, is_delta=False)
                    if seq is not None:
                        last_seq = int(seq) if isinstance(seq, (int, float)) else last_seq
                    continue

                # Full snapshot — compare accumulated book, then reset
                snap_count += 1

                if deltas_since_snap > 0:
                    fresh_bids, fresh_asks = _build_fresh_book(b_levels, a_levels)
                    check_count += 1

                    bid_err, bid_sum, bid_n = _compare_sides_extended(
                        bids, fresh_bids, "bid", reverse=True, n=COMPARE_LEVELS,
                    )
                    ask_err, ask_sum, ask_n = _compare_sides_extended(
                        asks, fresh_asks, "ask", reverse=False, n=COMPARE_LEVELS,
                    )
                    all_errors = bid_err + ask_err
                    total_n = bid_n + ask_n
                    avg_err = (bid_sum + ask_sum) / total_n if total_n > 0 else 0

                    result = "PERFECT" if not all_errors else "FAIL"
                    if not all_errors:
                        pass_count += 1

                    logger.info(
                        "[extended] CHECK #%d (snap #%d→#%d)  %d deltas  avg_err=%.2f%%  %s",
                        check_count, snap_count - 1, snap_count, deltas_since_snap, avg_err, result,
                    )
                    for e in all_errors[:10]:
                        logger.info("[extended]   %s", e)

                # Reset book with the new snapshot
                bids.clear()
                asks.clear()
                _apply(levels=b_levels, side_levels=bids, is_delta=False)
                _apply(levels=a_levels, side_levels=asks, is_delta=False)
                deltas_since_snap = 0
                logger.info(
                    "[extended] SNAPSHOT #%d seq=%s  bids=%d asks=%d",
                    snap_count, seq, len(b_levels), len(a_levels),
                )

            elif etype == "DELTA":
                deltas_since_snap += 1
                if last_seq is not None and seq is not None and isinstance(seq, int) and seq != last_seq + 1:
                    logger.warning("[extended] SEQ GAP: %d -> %d", last_seq, seq)
                _apply(levels=b_levels, side_levels=bids, is_delta=True)
                _apply(levels=a_levels, side_levels=asks, is_delta=True)

            if seq is not None:
                last_seq = int(seq) if isinstance(seq, (int, float)) else last_seq

    elapsed = time.time() - start
    rate = msg_count / elapsed if elapsed > 0 else 0
    logger.info(
        "[extended] FINAL: %d/%d PERFECT  snaps=%d  msgs=%d  %.1f msg/s  %.0fs",
        pass_count, check_count, snap_count, msg_count, rate, elapsed,
    )
    if check_count == 0:
        logger.warning("[extended] No snapshot cycles completed — increase --seconds")
        return False
    return pass_count == check_count


# ── Ethereal: subscribe_orderbook + REST ─────────────────────────────────

def _compare_sides_ethereal(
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
        if px_diff > ETHEREAL_TOLERANCE_BPS:
            errors.append(
                f"{side}[{i}] price: WS={ws_l.price} REST={rest_l.price} ({px_diff:.1f}bps)"
            )
        if rest_l.size > 0:
            qty_pct = abs(float((ws_l.size - rest_l.size) / rest_l.size)) * 100
            if qty_pct > ETHEREAL_QTY_TOLERANCE_PCT:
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


async def run_test_ethereal(
    slug: str, cred: ExchangeCredential, market: str,
) -> bool:
    """WS + REST test for Ethereal. Returns True if all checks pass."""
    stats = Stats()
    svc = ExchangeService()
    last_ws_book: OrderBook | None = None
    compare_levels = 5

    async with svc.connector_for_credential(slug, cred) as conn:
        logger.info("[%s] connected", slug)

        async def ws_loop():
            nonlocal last_ws_book
            async for book in conn.subscribe_orderbook(market):
                last_ws_book = book
                stats.ws_count += 1

        async def rest_checker():
            await asyncio.sleep(5)  # let WS accumulate
            while True:
                await asyncio.sleep(CHECK_INTERVAL_S)
                if last_ws_book is None:
                    logger.warning("[%s] no WS data yet", slug)
                    continue

                try:
                    rest_book = await conn.get_orderbook(market, depth=compare_levels)
                except Exception as e:
                    logger.error("[%s] REST error: %s", slug, e)
                    continue

                stats.checks += 1
                ws_book = last_ws_book

                bid_errors = _compare_sides_ethereal(ws_book.bids, rest_book.bids, "bid", compare_levels)
                ask_errors = _compare_sides_ethereal(ws_book.asks, rest_book.asks, "ask", compare_levels)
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
    return stats.checks > 0 and stats.fails == 0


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

async def run_all(
    creds: list[tuple[str, ExchangeCredential]], market: str, seconds: float,
):
    tasks = []
    for slug, cred in creds:
        if slug == "extended":
            tasks.append(asyncio.create_task(
                run_test_extended(cred, market, seconds),
                name="test-extended",
            ))
        else:
            tasks.append(asyncio.create_task(
                run_test_ethereal(slug, cred, market),
                name=f"test-{slug}",
            ))
    await asyncio.gather(*tasks)


def main():
    parser = argparse.ArgumentParser(description="WS delta consistency test")
    parser.add_argument("--market", default="ETH-USD")
    parser.add_argument("--extended-only", action="store_true")
    parser.add_argument("--ethereal-only", action="store_true")
    parser.add_argument("--seconds", type=float, default=120,
                        help="Duration for Extended snapshot-to-snapshot test (default 120)")
    args = parser.parse_args()

    slugs = (
        ["extended"] if args.extended_only else
        ["ethereal"] if args.ethereal_only else
        ["extended", "ethereal"]
    )
    logger.info("Connectors: %s  Market: %s  Seconds: %.0f", slugs, args.market, args.seconds)

    with Session(engine) as session:
        creds = get_credentials(session, slugs)
    if not creds:
        raise SystemExit("No credentials found")

    try:
        asyncio.run(run_all(creds, args.market, args.seconds))
    except KeyboardInterrupt:
        logger.info("Stopped.")


if __name__ == "__main__":
    main()
