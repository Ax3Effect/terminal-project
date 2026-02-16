"""RTT latency test — measures round-trip time for key exchange operations.

Run manually:
    python -m pytest tests/exchanges/test_extended_rtt.py -v -s

Requires live credentials in env (EXTENDED_EXCHANGE_*).
"""
from __future__ import annotations

import asyncio
import os
import time
from decimal import Decimal

import pytest

from app.exchanges.extended import ExtendedExchangeConnector
from app.exchanges.types import OrderRequest, OrderSide, OrderType


pytestmark = pytest.mark.skipif(
    not os.environ.get("EXTENDED_EXCHANGE_API_KEY"),
    reason="No live credentials — set EXTENDED_EXCHANGE_* env vars to run",
)

MARKET = os.environ.get("RTT_TEST_MARKET", "BTC-USD")


def _ms(start: float) -> float:
    return (time.perf_counter() - start) * 1000


async def _measure(label: str, coro):
    t0 = time.perf_counter()
    result = await coro
    elapsed = _ms(t0)
    print(f"  {label}: {elapsed:.1f} ms")
    return result, elapsed


async def _run_rtt():
    connector = ExtendedExchangeConnector.from_settings()
    await connector.connect()

    try:
        # --- get_ticker ---
        print(f"\n{'='*60}")
        print(f"RTT: get_ticker({MARKET})")
        print(f"{'='*60}")
        times = []
        for i in range(5):
            _, elapsed = await _measure(f"call {i+1}", connector.get_ticker(MARKET))
            times.append(elapsed)
        print(f"avg: {sum(times)/len(times):.1f} ms  min: {min(times):.1f} ms  max: {max(times):.1f} ms")

        # --- get_positions ---
        print(f"\n{'='*60}")
        print("RTT: get_positions")
        print(f"{'='*60}")
        times = []
        for i in range(5):
            _, elapsed = await _measure(f"call {i+1}", connector.get_positions())
            times.append(elapsed)
        print(f"avg: {sum(times)/len(times):.1f} ms  min: {min(times):.1f} ms  max: {max(times):.1f} ms")

        # --- get_open_orders ---
        print(f"\n{'='*60}")
        print(f"RTT: get_open_orders({MARKET})")
        print(f"{'='*60}")
        times = []
        for i in range(5):
            _, elapsed = await _measure(f"call {i+1}", connector.get_open_orders(MARKET))
            times.append(elapsed)
        print(f"avg: {sum(times)/len(times):.1f} ms  min: {min(times):.1f} ms  max: {max(times):.1f} ms")

        # --- get_fills ---
        print(f"\n{'='*60}")
        print(f"RTT: get_fills({MARKET})")
        print(f"{'='*60}")
        times = []
        for i in range(5):
            _, elapsed = await _measure(f"call {i+1}", connector.get_fills(MARKET))
            times.append(elapsed)
        print(f"avg: {sum(times)/len(times):.1f} ms  min: {min(times):.1f} ms  max: {max(times):.1f} ms")

        # --- place + cancel roundtrip ---
        print(f"\n{'='*60}")
        print(f"RTT: place + cancel roundtrip ({MARKET})")
        print(f"{'='*60}")
        ticker, _ = await _measure("get_ticker", connector.get_ticker(MARKET))
        mid = ticker.last_price or ticker.bid or ticker.ask
        assert mid is not None, "No price data"

        safe_price = (Decimal(str(mid)) * Decimal("0.95")).quantize(Decimal("1"))
        order_req = OrderRequest(
            market=MARKET,
            side=OrderSide.BUY,
            order_type=OrderType.LIMIT,
            price=safe_price,
            size=Decimal("0.001"),
        )

        times = []
        for i in range(3):
            placed, place_ms = await _measure(f"place {i+1}", connector.place_order(order_req))
            _, cancel_ms = await _measure(f"cancel {i+1}", connector.cancel_order(placed.id))
            total = place_ms + cancel_ms
            times.append(total)
            print(f"  roundtrip {i+1}: {total:.1f} ms (place={place_ms:.1f} cancel={cancel_ms:.1f})")
        print(f"avg roundtrip: {sum(times)/len(times):.1f} ms  min: {min(times):.1f} ms  max: {max(times):.1f} ms")

        # --- full strategy cycle ---
        print(f"\n{'='*60}")
        print(f"RTT: full strategy cycle ({MARKET})")
        print(f"{'='*60}")
        for i in range(3):
            t_cycle = time.perf_counter()
            ticker, t1 = await _measure(f"[{i+1}] ticker", connector.get_ticker(MARKET))
            _, t2 = await _measure(f"[{i+1}] positions", connector.get_positions())
            _, t3 = await _measure(f"[{i+1}] open_orders", connector.get_open_orders(MARKET))

            mid = ticker.last_price or ticker.bid or ticker.ask
            safe_price = (Decimal(str(mid)) * Decimal("0.95")).quantize(Decimal("1"))
            order_req = OrderRequest(
                market=MARKET,
                side=OrderSide.BUY,
                order_type=OrderType.LIMIT,
                price=safe_price,
                size=Decimal("0.001"),
            )
            placed, t4 = await _measure(f"[{i+1}] place", connector.place_order(order_req))
            _, t5 = await _measure(f"[{i+1}] cancel", connector.cancel_order(placed.id))
            total = _ms(t_cycle)
            print(
                f"  cycle {i+1} total: {total:.1f} ms "
                f"(ticker={t1:.0f} pos={t2:.0f} orders={t3:.0f} "
                f"place={t4:.0f} cancel={t5:.0f})"
            )

    finally:
        await connector.close()


def test_rtt_all():
    """Run all RTT measurements in a single test."""
    asyncio.run(_run_rtt())
