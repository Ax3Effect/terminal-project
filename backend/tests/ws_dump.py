"""Replay WS messages in isolation — test BOTH delta interpretations.

Maintains two orderbooks in parallel:
  1. ADDITIVE: new_qty = old_qty + q   (current production logic)
  2. ABSOLUTE: new_qty = q             (alternative: q is the new absolute qty)

Compares both against REST every 10s to see which interpretation matches.

Usage:  python -m tests.ws_dump
        python -m tests.ws_dump --market BTC-USD --seconds 120
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import time
from decimal import Decimal

from sqlmodel import Session, select

from app.core.db import engine
from app.exchanges.service import ExchangeService
from app.models import Exchange, ExchangeCredential

logging.basicConfig(level=logging.INFO, format="%(asctime)s  %(message)s", datefmt="%H:%M:%S")
for quiet in ("websockets", "urllib3", "httpcore", "httpx", "engineio",
              "socketio", "x10", "x10.utils", "x10.perpetual"):
    logging.getLogger(quiet).setLevel(logging.WARNING)
logger = logging.getLogger("ws_replay")

EXTENDED_WS_BASE = "wss://api.starknet.extended.exchange"
COMPARE_LEVELS = 5
TOLERANCE_BPS = 1.0
QTY_TOLERANCE_PCT = 20


def _get_credential(session: Session) -> ExchangeCredential:
    exchange = session.exec(select(Exchange).where(Exchange.slug == "extended")).first()
    if not exchange:
        raise SystemExit("Exchange 'extended' not found")
    cred = session.exec(
        select(ExchangeCredential)
        .where(ExchangeCredential.exchange_id == exchange.id)
        .order_by(ExchangeCredential.created_at.desc())  # type: ignore[union-attr]
    ).first()
    if not cred:
        raise SystemExit("No credentials for 'extended'")
    return cred


def apply_additive(levels: list[dict], book: dict[float, float], is_delta: bool) -> None:
    """Current production logic: q in deltas is additive change."""
    for entry in levels:
        if not isinstance(entry, dict):
            continue
        try:
            price = float(entry.get("p", 0))
            qty = float(entry.get("q", 0))
            if is_delta:
                qty = book.get(price, 0.0) + qty
        except (TypeError, ValueError):
            continue
        if qty <= 1e-8:
            book.pop(price, None)
        else:
            book[price] = qty


def apply_absolute(levels: list[dict], book: dict[float, float], is_delta: bool) -> None:
    """Alternative: q in deltas is the new absolute quantity (0 or negative = remove)."""
    for entry in levels:
        if not isinstance(entry, dict):
            continue
        try:
            price = float(entry.get("p", 0))
            qty = float(entry.get("q", 0))
        except (TypeError, ValueError):
            continue
        if qty <= 1e-8:
            book.pop(price, None)
        else:
            book[price] = qty


def score_top(
    ws_book: dict[float, float],
    rest_levels: list[tuple[Decimal, Decimal]],
    side: str,
    reverse: bool,
) -> tuple[list[str], float]:
    """Compare top levels. Returns (error_strings, total_qty_error_pct)."""
    ws_sorted = sorted(ws_book.items(), key=lambda x: x[0], reverse=reverse)[:COMPARE_LEVELS]
    errors = []
    total_qty_err = 0.0
    n_compared = 0
    for i in range(min(COMPARE_LEVELS, max(len(ws_sorted), len(rest_levels)))):
        ws_px, ws_qty = ws_sorted[i] if i < len(ws_sorted) else (None, None)
        rest_px, rest_qty = rest_levels[i] if i < len(rest_levels) else (None, None)

        if ws_px is None or rest_px is None:
            errors.append(f"  {side}[{i}] WS={'MISSING' if ws_px is None else f'{ws_px}x{ws_qty:.4f}'}"
                         f" REST={'MISSING' if rest_px is None else f'{rest_px}x{rest_qty}'}")
            total_qty_err += 100.0
            n_compared += 1
            continue

        px_diff = abs(ws_px - float(rest_px)) / float(rest_px) * 10000 if rest_px else 0
        if px_diff > TOLERANCE_BPS:
            errors.append(f"  {side}[{i}] PRICE: ws={ws_px} rest={rest_px} ({px_diff:.1f}bps)")

        if rest_qty and rest_qty > 0:
            qty_pct = abs(ws_qty - float(rest_qty)) / float(rest_qty) * 100
            total_qty_err += qty_pct
            n_compared += 1
            if qty_pct > QTY_TOLERANCE_PCT:
                errors.append(f"  {side}[{i}] QTY: ws={ws_qty:.4f} rest={float(rest_qty):.4f} ({qty_pct:.0f}%)")

    avg_err = total_qty_err / n_compared if n_compared > 0 else 0.0
    return errors, avg_err


async def run(market: str, seconds: float):
    import websockets

    with Session(engine) as session:
        cred = _get_credential(session)
    svc = ExchangeService()

    ws_url = f"{EXTENDED_WS_BASE}/stream.extended.exchange/v1/orderbooks/{market}"
    logger.info("Connecting to %s  (running for %.0fs)", ws_url, seconds)

    # Book A: additive deltas (current production logic)
    a_bids: dict[float, float] = {}
    a_asks: dict[float, float] = {}
    # Book B: absolute deltas (alternative interpretation)
    b_bids: dict[float, float] = {}
    b_asks: dict[float, float] = {}

    msg_count = 0
    delta_count = 0
    snap_count = 0
    check_count = 0
    a_pass = 0
    b_pass = 0
    last_check = 0.0
    last_seq: int | None = None
    last_snap_at = 0.0
    start = time.time()

    async with websockets.connect(ws_url, max_size=2**22, ping_interval=20, ping_timeout=20) as ws:
        logger.info("Connected")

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
            seq = event.get("seq")
            data = event.get("data", {})
            if not isinstance(data, dict):
                continue
            b_levels = data.get("b") or []
            a_levels = data.get("a") or []
            msg_count += 1

            if etype == "SNAPSHOT":
                is_full = len(b_levels) > 2 or len(a_levels) > 2
                if is_full:
                    a_bids.clear(); a_asks.clear()
                    b_bids.clear(); b_asks.clear()
                    snap_count += 1
                    last_snap_at = time.time()
                    logger.info("SNAPSHOT #%d seq=%s  bids=%d asks=%d", snap_count, seq, len(b_levels), len(a_levels))
                # Snapshots are always absolute for both interpretations
                apply_additive(b_levels, a_bids, is_delta=False)
                apply_additive(a_levels, a_asks, is_delta=False)
                apply_absolute(b_levels, b_bids, is_delta=False)
                apply_absolute(a_levels, b_asks, is_delta=False)
            elif etype == "DELTA":
                delta_count += 1
                if last_seq is not None and seq is not None and isinstance(seq, int) and seq != last_seq + 1:
                    logger.warning("SEQ GAP: %d -> %d", last_seq, seq)
                # Apply with both interpretations
                apply_additive(b_levels, a_bids, is_delta=True)
                apply_additive(a_levels, a_asks, is_delta=True)
                apply_absolute(b_levels, b_bids, is_delta=True)
                apply_absolute(a_levels, b_asks, is_delta=True)

            if seq is not None:
                last_seq = int(seq) if isinstance(seq, (int, float)) else last_seq

            # Compare with REST every 10s (WS paused during REST call)
            now = time.time()
            if now - last_check >= 10.0 and msg_count > 1:
                last_check = now
                check_count += 1
                since_snap = now - last_snap_at if last_snap_at > 0 else 0

                try:
                    async with svc.connector_for_credential("extended", cred) as conn:
                        rest_book = await conn.get_orderbook(market, depth=COMPARE_LEVELS)
                except Exception as e:
                    logger.error("REST error: %s", e)
                    continue

                rest_bids = [(lvl.price, lvl.size) for lvl in rest_book.bids[:COMPARE_LEVELS]]
                rest_asks = [(lvl.price, lvl.size) for lvl in rest_book.asks[:COMPARE_LEVELS]]

                # Score book A (additive)
                a_bid_err, a_bid_avg = score_top(a_bids, rest_bids, "bid", reverse=True)
                a_ask_err, a_ask_avg = score_top(a_asks, rest_asks, "ask", reverse=False)
                a_errors = a_bid_err + a_ask_err
                a_avg = (a_bid_avg + a_ask_avg) / 2

                # Score book B (absolute)
                b_bid_err, b_bid_avg = score_top(b_bids, rest_bids, "bid", reverse=True)
                b_ask_err, b_ask_avg = score_top(b_asks, rest_asks, "ask", reverse=False)
                b_errors = b_bid_err + b_ask_err
                b_avg = (b_bid_avg + b_ask_avg) / 2

                if not a_errors:
                    a_pass += 1
                if not b_errors:
                    b_pass += 1

                winner = "ADDITIVE" if a_avg <= b_avg else "ABSOLUTE"
                logger.info(
                    "CHECK #%d  %.0fs since snap  deltas=%d  msgs=%d",
                    check_count, since_snap, delta_count, msg_count,
                )
                logger.info(
                    "  ADDITIVE: avg_err=%.1f%%  errors=%d  book=%d/%d  %s",
                    a_avg, len(a_errors), len(a_bids), len(a_asks),
                    "OK" if not a_errors else "FAIL",
                )
                if a_errors:
                    for e in a_errors:
                        logger.info("    %s", e)
                logger.info(
                    "  ABSOLUTE: avg_err=%.1f%%  errors=%d  book=%d/%d  %s",
                    b_avg, len(b_errors), len(b_bids), len(b_asks),
                    "OK" if not b_errors else "FAIL",
                )
                if b_errors:
                    for e in b_errors:
                        logger.info("    %s", e)
                logger.info("  WINNER: %s", winner)

    logger.info("=== DONE: additive=%d/%d  absolute=%d/%d  snaps=%d  deltas=%d  msgs=%d  %.0fs ===",
                a_pass, check_count, b_pass, check_count, snap_count, delta_count, msg_count, time.time() - start)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--market", default="ETH-USD")
    parser.add_argument("--seconds", type=float, default=120)
    args = parser.parse_args()
    asyncio.run(run(args.market, args.seconds))


if __name__ == "__main__":
    main()
