"""Test delta accumulation by comparing against NEXT WS snapshot.

No REST calls — purely WS-based correctness test.
Receives snapshot A, accumulates deltas, then when snapshot B arrives,
compares the accumulated book against snapshot B.
If they match, the delta logic is correct.

Usage:  python -m tests.ws_dump
        python -m tests.ws_dump --market BTC-USD --seconds 180
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import time

logging.basicConfig(level=logging.INFO, format="%(asctime)s  %(message)s", datefmt="%H:%M:%S")
for quiet in ("websockets", "urllib3", "httpcore", "httpx", "engineio",
              "socketio", "x10", "x10.utils", "x10.perpetual"):
    logging.getLogger(quiet).setLevel(logging.WARNING)
logger = logging.getLogger("ws_replay")

EXTENDED_WS_BASE = "wss://api.starknet.extended.exchange"
COMPARE_LEVELS = 10
QTY_TOLERANCE_PCT = 0.01  # essentially exact match (0.01%)


def apply_additive(levels: list[dict], book: dict[float, float], is_delta: bool) -> None:
    """Production logic: q in deltas is additive (signed change)."""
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


def build_fresh_book(b_levels: list[dict], a_levels: list[dict]) -> tuple[dict[float, float], dict[float, float]]:
    """Build a fresh book from a snapshot (for comparison target)."""
    bids: dict[float, float] = {}
    asks: dict[float, float] = {}
    apply_additive(b_levels, bids, is_delta=False)
    apply_additive(a_levels, asks, is_delta=False)
    return bids, asks


def compare_books(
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
            if qty_pct > QTY_TOLERANCE_PCT:
                errors.append(
                    f"  {side}[{i}] QTY: acc={acc_qty:.6f} snap={fr_qty:.6f} ({qty_pct:.2f}%)"
                )

    return errors, total_err, n_compared


async def run(market: str, seconds: float):
    import websockets

    ws_url = f"{EXTENDED_WS_BASE}/stream.extended.exchange/v1/orderbooks/{market}"
    logger.info("Connecting to %s  (running for %.0fs)", ws_url, seconds)

    bids: dict[float, float] = {}
    asks: dict[float, float] = {}

    msg_count = 0
    delta_count = 0
    snap_count = 0
    check_count = 0
    pass_count = 0
    last_seq: int | None = None
    deltas_since_snap = 0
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
                if not is_full:
                    # BBA snapshot — apply normally, don't reset
                    apply_additive(b_levels, bids, is_delta=False)
                    apply_additive(a_levels, asks, is_delta=False)
                    if seq is not None:
                        last_seq = int(seq) if isinstance(seq, (int, float)) else last_seq
                    continue

                # Full snapshot — COMPARE first, then reset
                snap_count += 1

                if deltas_since_snap > 0:
                    fresh_bids, fresh_asks = build_fresh_book(b_levels, a_levels)
                    check_count += 1

                    bid_err, bid_sum, bid_n = compare_books(
                        bids, fresh_bids, "bid", reverse=True, n=COMPARE_LEVELS
                    )
                    ask_err, ask_sum, ask_n = compare_books(
                        asks, fresh_asks, "ask", reverse=False, n=COMPARE_LEVELS
                    )
                    all_errors = bid_err + ask_err
                    total_n = bid_n + ask_n
                    avg_err = (bid_sum + ask_sum) / total_n if total_n > 0 else 0

                    result = "PERFECT" if not all_errors else "FAIL"
                    if not all_errors:
                        pass_count += 1

                    logger.info(
                        "=== CHECK #%d (snap #%d→#%d)  %d deltas  avg_err=%.2f%%  %s ===",
                        check_count, snap_count - 1, snap_count, deltas_since_snap, avg_err, result,
                    )
                    for e in all_errors[:10]:
                        logger.info("  %s", e)

                # Reset book with the new snapshot
                bids.clear()
                asks.clear()
                apply_additive(b_levels, bids, is_delta=False)
                apply_additive(a_levels, asks, is_delta=False)
                deltas_since_snap = 0
                logger.info(
                    "SNAPSHOT #%d seq=%s  bids=%d asks=%d",
                    snap_count, seq, len(b_levels), len(a_levels),
                )

            elif etype == "DELTA":
                delta_count += 1
                deltas_since_snap += 1
                if last_seq is not None and seq is not None and isinstance(seq, int) and seq != last_seq + 1:
                    logger.warning("SEQ GAP: %d -> %d", last_seq, seq)
                apply_additive(b_levels, bids, is_delta=True)
                apply_additive(a_levels, asks, is_delta=True)

            if seq is not None:
                last_seq = int(seq) if isinstance(seq, (int, float)) else last_seq

    logger.info(
        "=== DONE: %d/%d PERFECT  snaps=%d  deltas=%d  msgs=%d  %.0fs ===",
        pass_count, check_count, snap_count, delta_count, msg_count,
        time.time() - start,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--market", default="ETH-USD")
    parser.add_argument("--seconds", type=float, default=180)
    args = parser.parse_args()
    asyncio.run(run(args.market, args.seconds))


if __name__ == "__main__":
    main()
