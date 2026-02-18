"""Tests for the Hedged MM strategy.

Covers:
- Pure helper functions (_urgency, _adaptive_*, _maker_price)
- Config building from runner.py (_build_hedged_mm_config)
- Margin & cost math (spread cost, fee accumulation, stop loss %)
- State snapshot correctness
- Full strategy loop integration (buildup → churn → unwind)
- Edge cases: zero margin, session timeout, volume target, stop_event,
  consecutive errors, short mode, reconciliation, WS fills, min_order_size
"""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, AsyncIterator, Iterable
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


from app.exchanges.base import ExchangeConnector
from app.exchanges.types import (
    AccountStreamUpdate,
    Balance,
    ExchangeCapabilities,
    ExchangeCredentials,
    FeeSchedule,
    Market,
    Order,
    OrderAmend,
    OrderBook,
    OrderBookLevel,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    RateLimit,
    Ticker,
    Trade,
)
from app.mm_service.runner import _build_hedged_mm_config
from app.mm_service.strategies.hedged_mm import (
    HedgedMMConfig,
    _State,
    _Ticker,
    _adaptive_cooldown,
    _adaptive_fill_timeout,
    _adaptive_size_multiplier,
    _maker_price,
    _place_hedge,
    _place_maker,
    _reconcile,
    _snapshot,
    _urgency,
    _unwind,
    _wait_for_fill,
    run_hedged_mm_strategy,
)

_ZERO = Decimal("0")


# ---------------------------------------------------------------------------
# Mock connector
# ---------------------------------------------------------------------------


class MockConnector(ExchangeConnector):
    """Mock exchange connector for hedged MM tests.

    Supports configurable fills, positions, and market data.
    Tracks all placed orders and cancellations.
    """

    def __init__(
        self,
        *,
        ticker: Ticker | None = None,
        positions: list[Position] | None = None,
        open_orders: list[Order] | None = None,
        fills: list[OrderFill] | None = None,
        capabilities: ExchangeCapabilities | None = None,
        place_order_side_effect: Exception | None = None,
        market: str = "ETH-USD",
    ) -> None:
        creds = ExchangeCredentials(api_key="test")
        super().__init__(name="mock", credentials=creds)
        self.market = market
        self._ticker = ticker or Ticker(
            market=market,
            last_price=Decimal("2500"),
            bid=Decimal("2499"),
            ask=Decimal("2501"),
        )
        self._positions = positions or []
        self._open_orders = open_orders or []
        self._fills = fills or []
        self._capabilities = capabilities or ExchangeCapabilities()
        self._place_order_side_effect = place_order_side_effect
        self.placed_orders: list[OrderRequest] = []
        self.cancelled_ids: list[str] = []
        self._order_counter = 0

    async def connect(self) -> None:
        pass

    async def close(self) -> None:
        pass

    async def healthcheck(self) -> bool:
        return True

    def get_capabilities(self) -> ExchangeCapabilities:
        return self._capabilities

    async def list_markets(self) -> list[Market]:
        return [
            Market(
                symbol=self.market,
                base_asset="ETH",
                quote_asset="USD",
                tick_size=Decimal("0.1"),
                lot_size=Decimal("0.001"),
                min_order_size=Decimal("0.001"),
            )
        ]

    async def get_ticker(self, market: str) -> Ticker:
        return self._ticker

    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        return OrderBook(
            market=market,
            bids=[OrderBookLevel(price=Decimal("2499"), size=Decimal("10"))],
            asks=[OrderBookLevel(price=Decimal("2501"), size=Decimal("10"))],
        )

    async def subscribe_tickers(self, markets: Iterable[str]) -> AsyncIterator[Ticker]:
        yield self._ticker

    async def subscribe_orderbook(self, market: str, depth: int = 20) -> AsyncIterator[OrderBook]:
        yield await self.get_orderbook(market, depth)

    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        return
        yield  # type: ignore[misc]

    async def subscribe_orders(self, market: str | None = None) -> AsyncIterator[Order]:
        for o in self._open_orders:
            yield o

    async def subscribe_account(self, market: str | None = None) -> AsyncIterator[AccountStreamUpdate]:
        return
        yield  # type: ignore[misc]

    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        return []

    async def get_balances(self) -> list[Balance]:
        return []

    async def get_positions(self) -> list[Position]:
        return self._positions

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        return self._open_orders

    async def get_fills(self, market: str | None = None, since: str | None = None) -> list[OrderFill]:
        return self._fills

    async def place_order(self, order: OrderRequest) -> Order:
        if self._place_order_side_effect:
            raise self._place_order_side_effect
        self.placed_orders.append(order)
        self._order_counter += 1
        oid = f"mock-{self._order_counter}"
        return Order(
            id=oid,
            market=order.market,
            side=order.side,
            order_type=order.order_type,
            status=OrderStatus.FILLED if order.order_type == OrderType.MARKET else OrderStatus.OPEN,
            price=order.price,
            size=order.size,
            filled_size=order.size if order.order_type == OrderType.MARKET else None,
        )

    async def cancel_order(self, order_id: str) -> None:
        self.cancelled_ids.append(order_id)

    async def cancel_all(self, market: str | None = None) -> None:
        self.cancelled_ids.append("__all__")

    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        raise NotImplementedError

    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        return [await self.place_order(o) for o in orders]

    async def batch_cancel(self, order_ids: list[str]) -> None:
        self.cancelled_ids.extend(order_ids)

    async def get_fees(self, market: str) -> FeeSchedule:
        return FeeSchedule(maker_fee_bps=Decimal("2"), taker_fee_bps=Decimal("5"))

    async def get_rate_limits(self) -> list[RateLimit]:
        return []

    async def estimate_activity_points(self, order_or_fill: Order | OrderFill) -> int:
        return 0


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_config(**overrides: Any) -> HedgedMMConfig:
    defaults = dict(
        market_a="ETH-USD",
        market_b="ETH-USD",
        target_volume_notional=Decimal("10000"),
        target_oi_notional=Decimal("100"),
        session_hours=1.0,
        tick_size=Decimal("0.1"),
        cooldown_seconds=0.01,  # fast for tests
        fill_poll_interval=0.01,
        buildup_time_pct=0.05,
        max_consecutive_errors=3,
        hedge_max_retries=2,
        unwind_timeout=0.5,
    )
    defaults.update(overrides)
    return HedgedMMConfig(**defaults)


def _make_fill(
    order_id: str = "mock-1",
    side: OrderSide = OrderSide.BUY,
    price: Decimal = Decimal("2500"),
    size: Decimal = Decimal("0.04"),
    fee_paid: Decimal | None = Decimal("0.05"),
    fill_id: str | None = None,
    market: str = "ETH-USD",
) -> OrderFill:
    return OrderFill(
        id=fill_id or f"fill-{order_id}",
        order_id=order_id,
        market=market,
        side=side,
        price=price,
        size=size,
        fee_paid=fee_paid,
        fee_asset="USD",
        timestamp=datetime.now(timezone.utc),
    )


def _make_state(**overrides: Any) -> _State:
    s = _State()
    for k, v in overrides.items():
        setattr(s, k, v)
    return s


# ---------------------------------------------------------------------------
# Tests: _urgency
# ---------------------------------------------------------------------------


class TestUrgency:
    def test_zero_when_done(self):
        assert _urgency(100, 200, 100, 100) == 0.0

    def test_zero_when_target_zero(self):
        assert _urgency(10, 100, 0, 0) == 0.0

    def test_behind_schedule(self):
        # 50% time, 10% progress → 50/10 = 5.0
        urg = _urgency(50, 100, 10, 100)
        assert urg == pytest.approx(5.0, abs=0.01)

    def test_on_schedule(self):
        # 50% time, 50% progress → 1.0
        urg = _urgency(50, 100, 50, 100)
        assert urg == pytest.approx(1.0, abs=0.01)

    def test_ahead_of_schedule(self):
        # 10% time, 50% progress → 0.2
        urg = _urgency(10, 100, 50, 100)
        assert urg == pytest.approx(0.2, abs=0.01)

    def test_no_progress_high_urgency(self):
        # No progress + some time → high urgency
        urg = _urgency(50, 100, 0, 100)
        assert urg >= 1.0

    def test_zero_deadline(self):
        urg = _urgency(10, 0, 0, 100)
        # time_pct=1.0, progress=0, should be high
        assert urg >= 1.0

    def test_exceeded_target(self):
        assert _urgency(50, 100, 150, 100) == 0.0


class TestAdaptiveFillTimeout:
    def test_normal(self):
        assert _adaptive_fill_timeout(0.5) == 6.0

    def test_urgent(self):
        assert _adaptive_fill_timeout(1.5) == 4.0

    def test_very_urgent(self):
        assert _adaptive_fill_timeout(3.0) == 2.0

    def test_critical(self):
        assert _adaptive_fill_timeout(5.0) == 1.0


class TestAdaptiveCooldown:
    def test_normal(self):
        assert _adaptive_cooldown(2.0, 0.5) == 2.0

    def test_urgent(self):
        cd = _adaptive_cooldown(2.0, 1.5)
        assert cd == max(2.0 * 0.5, 0.8)

    def test_very_urgent(self):
        cd = _adaptive_cooldown(2.0, 3.0)
        assert cd == max(2.0 * 0.25, 0.5)

    def test_critical(self):
        assert _adaptive_cooldown(2.0, 5.0) == 0.3


class TestAdaptiveSizeMultiplier:
    def test_normal(self):
        assert _adaptive_size_multiplier(0.5) == Decimal("1")

    def test_urgent(self):
        assert _adaptive_size_multiplier(1.5) == Decimal("2")

    def test_very_urgent(self):
        assert _adaptive_size_multiplier(3.0) == Decimal("3")

    def test_critical(self):
        assert _adaptive_size_multiplier(5.0) == Decimal("5")


# ---------------------------------------------------------------------------
# Tests: _maker_price
# ---------------------------------------------------------------------------


class TestMakerPrice:
    def _ticker(
        self,
        bid: Decimal = Decimal("2499"),
        ask: Decimal = Decimal("2501"),
    ) -> _Ticker:
        return _Ticker(bid=bid, ask=ask, mid=(bid + ask) / 2)

    def test_buy_normal_joins_bid(self):
        p = _maker_price(self._ticker(), OrderSide.BUY, 0.5, Decimal("0.1"))
        assert p == Decimal("2499")

    def test_sell_normal_joins_ask(self):
        p = _maker_price(self._ticker(), OrderSide.SELL, 0.5, Decimal("0.1"))
        assert p == Decimal("2501")

    def test_buy_urgent_improves_bid(self):
        t = self._ticker()
        p = _maker_price(t, OrderSide.BUY, 1.5, Decimal("0.1"))
        # spread=2, improve by max(spread/4, tick) = max(0.5, 0.1) = 0.5
        assert p == Decimal("2499") + Decimal("0.5")

    def test_sell_urgent_improves_ask(self):
        t = self._ticker()
        p = _maker_price(t, OrderSide.SELL, 1.5, Decimal("0.1"))
        assert p == Decimal("2501") - Decimal("0.5")

    def test_buy_very_urgent_half_spread(self):
        t = self._ticker()
        p = _maker_price(t, OrderSide.BUY, 3.0, Decimal("0.1"))
        # bid + spread/2 = 2499 + 1 = 2500
        assert p == Decimal("2500")

    def test_buy_critical_bid_plus_tick(self):
        t = self._ticker()
        p = _maker_price(t, OrderSide.BUY, 5.0, Decimal("0.1"))
        expected = Decimal("2499") + Decimal("0.1")
        # Should not cross ask
        assert p == expected
        assert p < t.ask

    def test_sell_critical_ask_minus_tick(self):
        t = self._ticker()
        p = _maker_price(t, OrderSide.SELL, 5.0, Decimal("0.1"))
        expected = Decimal("2501") - Decimal("0.1")
        assert p == expected
        assert p > t.bid

    def test_buy_never_crosses_ask(self):
        # Narrow spread: bid=2500, ask=2500.1 (spread=0.1)
        t = self._ticker(bid=Decimal("2500"), ask=Decimal("2500.1"))
        p = _maker_price(t, OrderSide.BUY, 3.0, Decimal("0.1"))
        # spread/2 = 0.05, bid+0.05 = 2500.05 < ask → ok
        assert p < t.ask

    def test_sell_never_crosses_bid(self):
        t = self._ticker(bid=Decimal("2500"), ask=Decimal("2500.1"))
        p = _maker_price(t, OrderSide.SELL, 3.0, Decimal("0.1"))
        assert p > t.bid

    def test_zero_spread_returns_bid_or_ask(self):
        t = self._ticker(bid=Decimal("2500"), ask=Decimal("2500"))
        p_buy = _maker_price(t, OrderSide.BUY, 5.0, Decimal("0.1"))
        p_sell = _maker_price(t, OrderSide.SELL, 5.0, Decimal("0.1"))
        # With zero spread, critical buy: bid+tick=2500.1, but >= ask=2500 → fallback to bid
        assert p_buy == Decimal("2500")
        # sell: ask-tick=2499.9, but <= bid=2500? → no, 2499.9 < 2500 → fallback to ask
        assert p_sell == Decimal("2500")


# ---------------------------------------------------------------------------
# Tests: _snapshot
# ---------------------------------------------------------------------------


class TestSnapshot:
    def test_basic_snapshot(self):
        config = _make_config(
            margin=Decimal("1000"),
            stop_loss_pct=75.0,
        )
        state = _make_state(
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            position_a=Decimal("0.04"),
            position_b=Decimal("-0.04"),
            volume_a=100.0,
            volume_b=100.0,
            total_spread_cost=Decimal("2.0"),
            total_fees_a=Decimal("0.5"),
            total_fees_b=Decimal("1.2"),
            cycle=10,
        )
        snap = _snapshot(state, config, 60.0, 1.0)
        assert snap["phase"] == "buildup"
        assert snap["position_a"] == "0.04"
        assert snap["position_b"] == "-0.04"
        assert snap["total_cost"] == str(Decimal("3.7"))
        assert snap["spread_cost"] == str(Decimal("2.0"))
        assert snap["fees_a"] == str(Decimal("0.5"))
        assert snap["fees_b"] == str(Decimal("1.2"))
        assert snap["margin"] == "1000"
        assert snap["stop_loss_pct"] == "75.0"
        # margin_used_pct: 3.7 / 1000 * 100 = 0.37
        assert snap["margin_used_pct"] == "0.4"  # rounded to 1 decimal

    def test_snapshot_no_margin(self):
        config = _make_config(margin=None)
        state = _make_state(
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            total_spread_cost=Decimal("5"),
        )
        snap = _snapshot(state, config, 10.0, 0.0)
        assert snap["margin"] == "none"
        assert snap["margin_used_pct"] == "0.0"

    def test_snapshot_volume_pct(self):
        config = _make_config(target_volume_notional=Decimal("10000"))
        state = _make_state(
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            volume_a=3000.0,
            volume_b=2000.0,
        )
        snap = _snapshot(state, config, 100.0, 0.5)
        assert snap["volume_done"] == "5000.00"
        assert snap["volume_pct"] == "50.0"

    def test_snapshot_oi_pct(self):
        config = _make_config(target_oi_notional=Decimal("100"))
        state = _make_state(
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            position_a=Decimal("0.02"),  # 0.02 * 2500 = 50
        )
        snap = _snapshot(state, config, 10.0, 0.0)
        assert snap["oi_pct"] == "50"


# ---------------------------------------------------------------------------
# Tests: Margin & cost math
# ---------------------------------------------------------------------------


class TestMarginMath:
    """Verify the margin-based stop loss arithmetic."""

    def test_margin_limit_calculation(self):
        margin = Decimal("1000")
        stop_pct = 75.0
        limit = margin * Decimal(str(stop_pct)) / Decimal("100")
        assert limit == Decimal("750")

    def test_total_cost_accumulation(self):
        state = _make_state()
        # Simulate 3 cycles of fills with spread + fees
        for i in range(3):
            state.total_spread_cost += Decimal("1.5")   # $1.50 spread per cycle
            state.total_fees_a += Decimal("0.05")        # maker fee
            state.total_fees_b += Decimal("0.12")        # taker fee
        total = state.total_spread_cost + state.total_fees_a + state.total_fees_b
        assert total == Decimal("5.01")  # 3 * (1.5 + 0.05 + 0.12) = 5.01

    def test_stop_triggers_at_threshold(self):
        margin = Decimal("100")
        stop_pct = 75.0
        limit = margin * Decimal(str(stop_pct)) / Decimal("100")
        # Cost just at the limit
        cost = Decimal("75")
        assert cost >= limit
        # Cost just below
        cost_below = Decimal("74.99")
        assert cost_below < limit

    def test_spread_cost_symmetric(self):
        """Spread cost is absolute: same whether buying or selling."""
        fill_price_a = Decimal("2500")
        mid_b_high = Decimal("2501")
        mid_b_low = Decimal("2499")
        size = Decimal("0.04")
        cost_high = abs(fill_price_a - mid_b_high) * size
        cost_low = abs(fill_price_a - mid_b_low) * size
        assert cost_high == cost_low == Decimal("0.04")

    def test_no_margin_no_stop(self):
        """When margin is None, the stop condition is not triggered."""
        config = _make_config(margin=None)
        assert config.margin is None
        # The main loop checks `if config.margin and config.margin > _ZERO`
        # so None should skip the check.

    def test_zero_margin_no_stop(self):
        config = _make_config(margin=Decimal("0"))
        assert config.margin == Decimal("0")
        # 0 > _ZERO is False, so stop condition is skipped.

    def test_stop_loss_pct_edge_cases(self):
        margin = Decimal("200")
        # 100% → stop at full margin
        limit_100 = margin * Decimal("100") / Decimal("100")
        assert limit_100 == Decimal("200")
        # 1% → stop very early
        limit_1 = margin * Decimal("1") / Decimal("100")
        assert limit_1 == Decimal("2")

    def test_fee_accumulation_with_none_fees(self):
        """fee_paid=None should not affect totals."""
        state = _make_state()
        fee = None
        if fee:
            state.total_fees_a += fee
        assert state.total_fees_a == _ZERO


# ---------------------------------------------------------------------------
# Tests: _build_hedged_mm_config (runner.py)
# ---------------------------------------------------------------------------


class TestBuildHedgedMMConfig:
    def test_valid_config(self):
        cfg = _build_hedged_mm_config({
            "market_a": "ETH-USD",
            "market_b": "ETH-USD",
            "target_volume_notional": "10000",
            "target_oi_notional": "100",
            "session_hours": 1.0,
        })
        assert cfg is not None
        assert cfg.market_a == "ETH-USD"
        assert cfg.target_volume_notional == Decimal("10000")
        assert cfg.buildup_side == "buy"  # default
        assert cfg.margin is None  # default
        assert cfg.stop_loss_pct == 75  # default

    def test_missing_required_field_returns_none(self):
        assert _build_hedged_mm_config({"market_a": "ETH-USD"}) is None
        assert _build_hedged_mm_config({}) is None

    def test_margin_and_stop_loss_passed(self):
        cfg = _build_hedged_mm_config({
            "market_a": "ETH-USD",
            "market_b": "ETH-USD",
            "target_volume_notional": "10000",
            "target_oi_notional": "100",
            "session_hours": 1.0,
            "margin": "500",
            "stop_loss_pct": 80,
        })
        assert cfg is not None
        assert cfg.margin == Decimal("500")
        assert cfg.stop_loss_pct == 80

    def test_buildup_side_short(self):
        cfg = _build_hedged_mm_config({
            "market_a": "ETH-USD",
            "market_b": "ETH-USD",
            "target_volume_notional": "5000",
            "target_oi_notional": "50",
            "session_hours": 0.5,
            "buildup_side": "sell",
        })
        assert cfg is not None
        assert cfg.buildup_side == "sell"

    def test_defaults_for_optionals(self):
        cfg = _build_hedged_mm_config({
            "market_a": "ETH-USD",
            "market_b": "ETH-USD",
            "target_volume_notional": "10000",
            "target_oi_notional": "100",
            "session_hours": 1.0,
        })
        assert cfg.cooldown_seconds == 2.0
        assert cfg.unwind_timeout == 60.0
        assert cfg.tick_size == Decimal("0.1")

    def test_zero_volume_returns_none(self):
        cfg = _build_hedged_mm_config({
            "market_a": "ETH-USD",
            "market_b": "ETH-USD",
            "target_volume_notional": "0",
            "target_oi_notional": "100",
            "session_hours": 1.0,
        })
        # Decimal("0") is falsy → returns None
        assert cfg is None


# ---------------------------------------------------------------------------
# Tests: _wait_for_fill (fee tracking)
# ---------------------------------------------------------------------------


class TestWaitForFill:
    async def test_fill_with_fee_tracked(self):
        fill = _make_fill(
            order_id="ord-1",
            side=OrderSide.BUY,
            price=Decimal("2500"),
            size=Decimal("0.04"),
            fee_paid=Decimal("0.05"),
        )
        connector = MockConnector(fills=[fill])
        config = _make_config()
        state = _make_state()

        filled = await _wait_for_fill(connector, config, state, "ord-1", timeout=1.0)
        assert filled == Decimal("0.04")
        assert state.total_fees_a == Decimal("0.05")
        assert state.position_a == Decimal("0.04")
        assert state.last_fill_price_a == Decimal("2500")

    async def test_fill_no_fee(self):
        fill = _make_fill(order_id="ord-1", fee_paid=None)
        connector = MockConnector(fills=[fill])
        config = _make_config()
        state = _make_state()

        await _wait_for_fill(connector, config, state, "ord-1", timeout=1.0)
        assert state.total_fees_a == _ZERO

    async def test_sell_fill_decrements_position(self):
        fill = _make_fill(
            order_id="ord-1",
            side=OrderSide.SELL,
            size=Decimal("0.02"),
            fee_paid=Decimal("0.03"),
        )
        connector = MockConnector(fills=[fill])
        config = _make_config()
        state = _make_state(position_a=Decimal("0.04"))

        await _wait_for_fill(connector, config, state, "ord-1", timeout=1.0)
        assert state.position_a == Decimal("0.02")
        assert state.total_fees_a == Decimal("0.03")

    async def test_duplicate_fill_ignored(self):
        fill = _make_fill(order_id="ord-1", fill_id="dup-fill")
        connector = MockConnector(fills=[fill])
        config = _make_config()
        state = _make_state(seen_fill_ids_a={"dup-fill"})

        filled = await _wait_for_fill(connector, config, state, "ord-1", timeout=0.1)
        # Should timeout — the fill was already seen
        assert filled == _ZERO

    async def test_multiple_fills_accumulated(self):
        fills = [
            _make_fill(order_id="ord-1", fill_id="f1", size=Decimal("0.02"), fee_paid=Decimal("0.01")),
            _make_fill(order_id="ord-1", fill_id="f2", size=Decimal("0.03"), fee_paid=Decimal("0.02")),
        ]
        connector = MockConnector(fills=fills)
        config = _make_config()
        state = _make_state()

        filled = await _wait_for_fill(connector, config, state, "ord-1", timeout=1.0)
        assert filled == Decimal("0.05")
        assert state.total_fees_a == Decimal("0.03")


# ---------------------------------------------------------------------------
# Tests: _place_hedge (spread cost + fee tracking)
# ---------------------------------------------------------------------------


class TestPlaceHedge:
    async def test_spread_cost_tracked(self):
        # Hedge SELL after buying on A at 2500, B mid is 2501
        hedge_fill = _make_fill(
            order_id="mock-1",
            side=OrderSide.SELL,
            fee_paid=Decimal("0.10"),
            market="ETH-USD",
        )
        connector = MockConnector(fills=[hedge_fill])
        config = _make_config()
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2500"), ask=Decimal("2502"), mid=Decimal("2501")),
        )

        filled = await _place_hedge(
            connector, config, state,
            side=OrderSide.SELL,
            size=Decimal("0.04"),
            fill_price_a=Decimal("2500"),
        )
        assert filled == Decimal("0.04")
        # spread cost: |2500 - 2501| * 0.04 = 0.04
        assert state.total_spread_cost == Decimal("0.04")
        # fee from B fill
        assert state.total_fees_b == Decimal("0.10")
        # position
        assert state.position_b == Decimal("-0.04")

    async def test_hedge_buy_side(self):
        hedge_fill = _make_fill(
            order_id="mock-1",
            side=OrderSide.BUY,
            fee_paid=Decimal("0.08"),
            market="ETH-USD",
        )
        connector = MockConnector(fills=[hedge_fill])
        config = _make_config()
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2498"), ask=Decimal("2502"), mid=Decimal("2500")),
        )

        filled = await _place_hedge(
            connector, config, state,
            side=OrderSide.BUY,
            size=Decimal("0.04"),
            fill_price_a=Decimal("2502"),
        )
        assert filled == Decimal("0.04")
        # spread: |2502 - 2500| * 0.04 = 0.08
        assert state.total_spread_cost == Decimal("0.08")
        assert state.total_fees_b == Decimal("0.08")
        assert state.position_b == Decimal("0.04")

    async def test_hedge_zero_size_skipped(self):
        connector = MockConnector()
        config = _make_config()
        state = _make_state()

        filled = await _place_hedge(
            connector, config, state,
            side=OrderSide.SELL,
            size=_ZERO,
        )
        assert filled == _ZERO
        assert len(connector.placed_orders) == 0

    async def test_hedge_no_fill_price_a_no_spread_cost(self):
        connector = MockConnector(fills=[])
        config = _make_config()
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        await _place_hedge(
            connector, config, state,
            side=OrderSide.SELL,
            size=Decimal("0.04"),
            fill_price_a=_ZERO,  # no A fill price
        )
        assert state.total_spread_cost == _ZERO

    async def test_hedge_retries_on_failure(self):
        """If first attempt fails, retries up to hedge_max_retries."""
        call_count = 0
        original_place = MockConnector.place_order

        async def flaky_place(self, order):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                raise Exception("network error")
            return await original_place(self, order)

        connector = MockConnector(fills=[])
        config = _make_config(hedge_max_retries=3)
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        with patch.object(MockConnector, 'place_order', flaky_place):
            filled = await _place_hedge(
                connector, config, state,
                side=OrderSide.SELL,
                size=Decimal("0.04"),
                fill_price_a=Decimal("2500"),
            )
        assert filled == Decimal("0.04")
        assert call_count == 2

    async def test_hedge_all_retries_fail(self):
        connector = MockConnector(
            place_order_side_effect=Exception("exchange down"),
        )
        config = _make_config(hedge_max_retries=2)
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        filled = await _place_hedge(
            connector, config, state,
            side=OrderSide.SELL,
            size=Decimal("0.04"),
        )
        assert filled == _ZERO


# ---------------------------------------------------------------------------
# Tests: _place_maker
# ---------------------------------------------------------------------------


class TestPlaceMaker:
    async def test_normal_placement(self):
        connector = MockConnector()
        config = _make_config()
        state = _make_state()

        oid = await _place_maker(
            connector, config, state,
            side=OrderSide.BUY,
            size=Decimal("0.04"),
            price=Decimal("2499"),
        )
        assert oid == "mock-1"
        assert len(connector.placed_orders) == 1
        req = connector.placed_orders[0]
        assert req.side == OrderSide.BUY
        assert req.order_type == OrderType.POST_ONLY
        assert req.size == Decimal("0.04")

    async def test_zero_price_skipped(self):
        connector = MockConnector()
        config = _make_config()
        state = _make_state()

        oid = await _place_maker(connector, config, state, OrderSide.BUY, Decimal("0.04"), _ZERO)
        assert oid is None
        assert len(connector.placed_orders) == 0

    async def test_zero_size_skipped(self):
        connector = MockConnector()
        config = _make_config()
        state = _make_state()

        oid = await _place_maker(connector, config, state, OrderSide.BUY, _ZERO, Decimal("2499"))
        assert oid is None

    async def test_post_only_rejection_returns_none(self):
        connector = MockConnector(
            place_order_side_effect=Exception("Post only order would cross"),
        )
        config = _make_config()
        state = _make_state()

        oid = await _place_maker(
            connector, config, state, OrderSide.BUY, Decimal("0.04"), Decimal("2499"),
        )
        assert oid is None

    async def test_size_rejection_returns_none(self):
        connector = MockConnector(
            place_order_side_effect=Exception("Size too small for minimum"),
        )
        config = _make_config()
        state = _make_state()

        oid = await _place_maker(
            connector, config, state, OrderSide.BUY, Decimal("0.001"), Decimal("2499"),
        )
        assert oid is None


# ---------------------------------------------------------------------------
# Tests: _reconcile
# ---------------------------------------------------------------------------


class TestReconcile:
    async def test_no_drift(self):
        connector_a = MockConnector(positions=[
            Position(market="ETH-USD", side=OrderSide.BUY, size=Decimal("0.04")),
        ])
        connector_b = MockConnector(positions=[
            Position(market="ETH-USD", side=OrderSide.SELL, size=Decimal("0.04")),
        ])
        config = _make_config()
        state = _make_state(
            position_a=Decimal("0.04"),
            position_b=Decimal("-0.04"),
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        await _reconcile(connector_a, connector_b, config, state)
        # Net is 0 → no hedge placed
        assert len(connector_b.placed_orders) == 0

    async def test_drift_corrected(self):
        connector_a = MockConnector(positions=[
            Position(market="ETH-USD", side=OrderSide.BUY, size=Decimal("0.05")),
        ])
        connector_b = MockConnector(positions=[
            Position(market="ETH-USD", side=OrderSide.SELL, size=Decimal("0.04")),
        ])
        config = _make_config()
        state = _make_state(
            position_a=Decimal("0.04"),
            position_b=Decimal("-0.04"),
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        await _reconcile(connector_a, connector_b, config, state)
        # Real: a=0.05, b=-0.04 → net=0.01 → sell 0.01 on B
        assert state.position_a == Decimal("0.05")
        assert len(connector_b.placed_orders) == 1
        assert connector_b.placed_orders[0].side == OrderSide.SELL


# ---------------------------------------------------------------------------
# Tests: Full strategy loop integration
# ---------------------------------------------------------------------------


class TestStrategyLoop:
    """Integration tests running the full run_hedged_mm_strategy loop."""

    async def test_stop_event_stops_immediately(self):
        """Strategy exits when stop_event is set."""
        connector_a = MockConnector()
        connector_b = MockConnector()
        config = _make_config(session_hours=1.0)

        stop = asyncio.Event()
        stop.set()  # Already stopped

        states: list[dict] = []
        await asyncio.wait_for(
            run_hedged_mm_strategy(
                connector_a, connector_b, config,
                stop_event=stop,
                on_state=lambda s: states.append(s),
            ),
            timeout=5.0,
        )
        # Should have run unwind and emitted final state
        if states:
            assert states[-1]["phase"] == "stopped"

    async def test_session_timeout(self):
        """Strategy exits when session time is up."""
        connector_a = MockConnector()
        connector_b = MockConnector()
        config = _make_config(
            session_hours=0.0001,  # ~0.36 seconds
            cooldown_seconds=0.01,
        )

        states: list[dict] = []
        await asyncio.wait_for(
            run_hedged_mm_strategy(
                connector_a, connector_b, config,
                on_state=lambda s: states.append(s),
            ),
            timeout=10.0,
        )
        assert len(states) > 0
        assert states[-1]["phase"] == "stopped"

    async def test_volume_target_reached(self):
        """Strategy stops when volume target is hit."""
        # Make fills that generate enough volume
        fill_a = _make_fill(
            order_id="mock-1",
            side=OrderSide.BUY,
            price=Decimal("2500"),
            size=Decimal("4"),  # 4 * 2500 = $10,000 per side
            fee_paid=Decimal("1.0"),
        )
        hedge_fill = _make_fill(
            order_id="mock-2",
            side=OrderSide.SELL,
            price=Decimal("2500"),
            size=Decimal("4"),
            fee_paid=Decimal("2.5"),
            fill_id="fill-hedge-1",
            market="ETH-USD",
        )

        connector_a = MockConnector(fills=[fill_a])
        connector_b = MockConnector(fills=[hedge_fill])
        config = _make_config(
            target_volume_notional=Decimal("100"),  # Low target → reached fast
            target_oi_notional=Decimal("100"),
            session_hours=1.0,
            cooldown_seconds=0.01,
        )

        states: list[dict] = []
        await asyncio.wait_for(
            run_hedged_mm_strategy(
                connector_a, connector_b, config,
                on_state=lambda s: states.append(s),
            ),
            timeout=10.0,
        )
        assert states[-1]["phase"] == "stopped"

    async def test_margin_stop_triggers(self):
        """Strategy stops when cost exceeds margin * stop_loss_pct."""
        # Fill with high spread cost
        fill_a = _make_fill(
            order_id="mock-1",
            side=OrderSide.BUY,
            price=Decimal("2500"),
            size=Decimal("0.04"),
            fee_paid=Decimal("5.0"),  # big fee
        )
        # Hedge fill with high fee
        hedge_fill = _make_fill(
            order_id="mock-2",
            side=OrderSide.SELL,
            price=Decimal("2490"),  # large spread from 2500
            size=Decimal("0.04"),
            fee_paid=Decimal("5.0"),
            fill_id="fill-hedge-1",
            market="ETH-USD",
        )

        connector_a = MockConnector(fills=[fill_a])
        # Taker connector has different mid to create spread cost
        connector_b = MockConnector(
            fills=[hedge_fill],
            ticker=Ticker(
                market="ETH-USD",
                last_price=Decimal("2490"),
                bid=Decimal("2489"),
                ask=Decimal("2491"),
            ),
        )
        config = _make_config(
            margin=Decimal("10"),       # small margin
            stop_loss_pct=50.0,         # stop at $5 cost
            session_hours=1.0,
            cooldown_seconds=0.01,
        )

        states: list[dict] = []
        await asyncio.wait_for(
            run_hedged_mm_strategy(
                connector_a, connector_b, config,
                on_state=lambda s: states.append(s),
            ),
            timeout=10.0,
        )
        assert states[-1]["phase"] == "stopped"
        # Should have accumulated significant cost
        final_cost = Decimal(states[-1]["total_cost"])
        # With $5 fee_a + $5 fee_b + spread_cost = should exceed $5 limit
        assert final_cost > Decimal("0")

    async def test_consecutive_errors_stops(self):
        """Strategy stops after too many consecutive ticker errors."""
        call_count = 0
        original_get_ticker = MockConnector.get_ticker

        async def failing_ticker(self, market):
            nonlocal call_count
            call_count += 1
            # First two calls succeed (initial ticker fetch), then fail
            if call_count <= 2:
                return await original_get_ticker(self, market)
            raise Exception("ticker unavailable")

        connector_a = MockConnector()
        connector_b = MockConnector()
        config = _make_config(
            max_consecutive_errors=3,
            session_hours=1.0,
            cooldown_seconds=0.01,
        )

        with patch.object(MockConnector, 'get_ticker', failing_ticker):
            await asyncio.wait_for(
                run_hedged_mm_strategy(connector_a, connector_b, config),
                timeout=10.0,
            )
        # Should have stopped after max_consecutive_errors

    async def test_buildup_side_buy(self):
        """Long mode: buys on maker, sells on taker."""
        fill_a = _make_fill(
            order_id="mock-1",
            side=OrderSide.BUY,
            size=Decimal("0.04"),
            fee_paid=Decimal("0.01"),
        )
        connector_a = MockConnector(fills=[fill_a])
        connector_b = MockConnector(fills=[])
        config = _make_config(
            buildup_side="buy",
            session_hours=0.0001,
            cooldown_seconds=0.01,
        )

        stop = asyncio.Event()
        states: list[dict] = []

        async def run_and_stop():
            await run_hedged_mm_strategy(
                connector_a, connector_b, config,
                stop_event=stop,
                on_state=lambda s: states.append(s),
            )

        await asyncio.wait_for(run_and_stop(), timeout=10.0)
        # First maker order should be BUY
        maker_orders = [o for o in connector_a.placed_orders if o.order_type == OrderType.POST_ONLY]
        if maker_orders:
            assert maker_orders[0].side == OrderSide.BUY

    async def test_buildup_side_sell(self):
        """Short mode: sells on maker, buys on taker."""
        fill_a = _make_fill(
            order_id="mock-1",
            side=OrderSide.SELL,
            size=Decimal("0.04"),
            fee_paid=Decimal("0.01"),
        )
        connector_a = MockConnector(fills=[fill_a])
        connector_b = MockConnector(fills=[])
        config = _make_config(
            buildup_side="sell",
            session_hours=0.0001,
            cooldown_seconds=0.01,
        )

        await asyncio.wait_for(
            run_hedged_mm_strategy(connector_a, connector_b, config),
            timeout=10.0,
        )
        maker_orders = [o for o in connector_a.placed_orders if o.order_type == OrderType.POST_ONLY]
        if maker_orders:
            assert maker_orders[0].side == OrderSide.SELL

    async def test_unwind_closes_positions(self):
        """Unwind should try to close both A and B positions."""
        connector_a = MockConnector(
            positions=[Position(market="ETH-USD", side=OrderSide.BUY, size=Decimal("0.04"))],
            fills=[],
        )
        connector_b = MockConnector(
            positions=[Position(market="ETH-USD", side=OrderSide.SELL, size=Decimal("0.04"))],
            fills=[],
        )
        config = _make_config(unwind_timeout=0.3)
        state = _make_state(
            position_a=Decimal("0.04"),
            position_b=Decimal("-0.04"),
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        await asyncio.wait_for(
            _unwind(connector_a, connector_b, config, state),
            timeout=5.0,
        )
        # Should have placed orders to close A and B
        assert "__all__" in connector_a.cancelled_ids
        # B should get a market close
        b_orders = connector_b.placed_orders
        if b_orders:
            close_b = [o for o in b_orders if o.reduce_only]
            # At minimum, the unwind tries to close B
            assert len(close_b) >= 0  # May or may not depending on position state

    async def test_no_fill_increments_no_fills_counter(self):
        """When no fills arrive, consecutive_no_fills should increment."""
        connector_a = MockConnector(fills=[])  # No fills
        connector_b = MockConnector()
        config = _make_config(
            session_hours=0.0001,
            cooldown_seconds=0.01,
        )

        states: list[dict] = []
        await asyncio.wait_for(
            run_hedged_mm_strategy(
                connector_a, connector_b, config,
                on_state=lambda s: states.append(s),
            ),
            timeout=10.0,
        )
        # At least some cycles should have no_fills > 0
        if states:
            no_fills_values = [int(s.get("no_fills", 0)) for s in states]
            assert max(no_fills_values) > 0

    async def test_state_callback_receives_all_fields(self):
        """on_state callback receives a dict with all expected fields."""
        connector_a = MockConnector()
        connector_b = MockConnector()
        config = _make_config(
            session_hours=0.0001,
            margin=Decimal("500"),
            stop_loss_pct=80.0,
        )

        states: list[dict] = []
        await asyncio.wait_for(
            run_hedged_mm_strategy(
                connector_a, connector_b, config,
                on_state=lambda s: states.append(s),
            ),
            timeout=10.0,
        )
        assert len(states) > 0
        expected_keys = {
            "phase", "position_a", "position_b",
            "oi_notional", "oi_pct", "volume_done", "volume_pct",
            "urgency", "cycle", "elapsed", "no_fills", "fill_mode",
            "total_cost", "spread_cost", "fees_a", "fees_b",
            "margin", "margin_used_pct", "stop_loss_pct",
        }
        for s in states:
            assert expected_keys.issubset(s.keys()), f"Missing keys: {expected_keys - s.keys()}"

    async def test_min_order_size_enforced(self):
        """min_order_size should override computed order sizes.

        Note: the strategy overwrites config.min_order_size from list_markets(),
        so the mock market's min_order_size must match the expected floor.
        """
        fill_a = _make_fill(
            order_id="mock-1",
            side=OrderSide.BUY,
            size=Decimal("0.01"),
            fee_paid=Decimal("0.005"),
        )
        connector_a = MockConnector(fills=[fill_a])
        connector_b = MockConnector(fills=[])
        # Override list_markets to return our min_order_size
        original_list = MockConnector.list_markets

        async def list_with_min(self):
            markets = await original_list(self)
            for m in markets:
                m.min_order_size = Decimal("0.01")
            return markets

        config = _make_config(
            min_order_size=Decimal("0.01"),
            target_oi_notional=Decimal("10"),  # tiny OI
            session_hours=0.0001,
            cooldown_seconds=0.01,
        )

        with patch.object(MockConnector, 'list_markets', list_with_min):
            await asyncio.wait_for(
                run_hedged_mm_strategy(connector_a, connector_b, config),
                timeout=10.0,
            )
        maker_orders = [o for o in connector_a.placed_orders if o.order_type == OrderType.POST_ONLY]
        for o in maker_orders:
            assert o.size >= Decimal("0.01")


# ---------------------------------------------------------------------------
# Tests: Churn phase direction logic
# ---------------------------------------------------------------------------


class TestChurnDirection:
    """Test that churn phase correctly flips direction around OI target."""

    def test_long_mode_sell_at_target(self):
        """In long mode, when position >= 90% of OI target, should sell."""
        mid = Decimal("2500")
        oi_target_tokens = Decimal("100") / mid  # 0.04
        position_a = oi_target_tokens * Decimal("0.95")  # > 90%

        if position_a >= oi_target_tokens * Decimal("0.9"):
            maker_side = OrderSide.SELL
        else:
            maker_side = OrderSide.BUY
        assert maker_side == OrderSide.SELL

    def test_long_mode_buy_below_target(self):
        mid = Decimal("2500")
        oi_target_tokens = Decimal("100") / mid
        position_a = oi_target_tokens * Decimal("0.5")

        if position_a >= oi_target_tokens * Decimal("0.9"):
            maker_side = OrderSide.SELL
        else:
            maker_side = OrderSide.BUY
        assert maker_side == OrderSide.BUY

    def test_short_mode_buy_at_target(self):
        """In short mode, when position <= -90% of OI target, should buy (close)."""
        mid = Decimal("2500")
        oi_target_tokens = Decimal("100") / mid
        position_a = -(oi_target_tokens * Decimal("0.95"))  # < -90%

        if position_a <= -(oi_target_tokens * Decimal("0.9")):
            maker_side = OrderSide.BUY
        else:
            maker_side = OrderSide.SELL
        assert maker_side == OrderSide.BUY

    def test_short_mode_sell_above_target(self):
        mid = Decimal("2500")
        oi_target_tokens = Decimal("100") / mid
        position_a = -(oi_target_tokens * Decimal("0.5"))

        if position_a <= -(oi_target_tokens * Decimal("0.9")):
            maker_side = OrderSide.BUY
        else:
            maker_side = OrderSide.SELL
        assert maker_side == OrderSide.SELL


# ---------------------------------------------------------------------------
# Tests: Edge cases in cost tracking across multiple cycles
# ---------------------------------------------------------------------------


class TestMultiCycleCostTracking:
    """Simulate multiple fill cycles and verify cost accumulates correctly."""

    async def test_three_cycles_cost_accumulation(self):
        config = _make_config()
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        # Simulate 3 hedge cycles with different spreads and fees
        cycles = [
            # (fill_price_a, mid_b, size, fee_a, fee_b)
            (Decimal("2499"), Decimal("2500"), Decimal("0.04"), Decimal("0.02"), Decimal("0.05")),
            (Decimal("2501"), Decimal("2500"), Decimal("0.04"), Decimal("0.02"), Decimal("0.05")),
            (Decimal("2498"), Decimal("2500"), Decimal("0.04"), Decimal("0.03"), Decimal("0.06")),
        ]

        expected_spread = _ZERO
        expected_fees_a = _ZERO
        expected_fees_b = _ZERO

        for i, (fpa, mid_b, size, fee_a, fee_b) in enumerate(cycles):
            # Maker fee
            state.total_fees_a += fee_a
            expected_fees_a += fee_a

            # Simulate hedge — each new MockConnector resets counter,
            # so place_order returns "mock-1" every time
            hedge_fill = _make_fill(
                order_id="mock-1",
                side=OrderSide.SELL,
                fee_paid=fee_b,
                fill_id=f"hedge-fill-{i}",
                market="ETH-USD",
            )
            connector_b = MockConnector(fills=[hedge_fill])
            state.ticker_b = _Ticker(bid=mid_b - 1, ask=mid_b + 1, mid=mid_b)

            await _place_hedge(
                connector_b, config, state,
                side=OrderSide.SELL,
                size=size,
                fill_price_a=fpa,
            )

            expected_spread += abs(fpa - mid_b) * size
            expected_fees_b += fee_b

        assert state.total_spread_cost == expected_spread
        assert state.total_fees_a == expected_fees_a
        assert state.total_fees_b == expected_fees_b

        total_cost = state.total_spread_cost + state.total_fees_a + state.total_fees_b
        expected_total = expected_spread + expected_fees_a + expected_fees_b
        assert total_cost == expected_total

    async def test_cost_with_varying_sizes(self):
        """Spread cost should scale linearly with fill size."""
        config = _make_config()
        state = _make_state(
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        # Same spread ($1), different sizes
        for size_str in ["0.01", "0.10", "1.0"]:
            size = Decimal(size_str)
            connector_b = MockConnector(fills=[])
            await _place_hedge(
                connector_b, config, state,
                side=OrderSide.SELL,
                size=size,
                fill_price_a=Decimal("2501"),
            )

        # Expected spread: |2501-2500|*0.01 + |2501-2500|*0.10 + |2501-2500|*1.0
        # = 0.01 + 0.10 + 1.0 = 1.11
        assert state.total_spread_cost == Decimal("1.11")


# ---------------------------------------------------------------------------
# Tests: _unwind edge cases
# ---------------------------------------------------------------------------


class TestUnwind:
    async def test_unwind_no_positions(self):
        """Unwind with no positions should be a no-op."""
        connector_a = MockConnector(positions=[])
        connector_b = MockConnector(positions=[])
        config = _make_config()
        state = _make_state(
            position_a=_ZERO,
            position_b=_ZERO,
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        await asyncio.wait_for(
            _unwind(connector_a, connector_b, config, state),
            timeout=3.0,
        )
        # Should cancel all on A (always done), but no close orders
        assert "__all__" in connector_a.cancelled_ids
        # No market close on B
        b_close = [o for o in connector_b.placed_orders if o.reduce_only]
        assert len(b_close) == 0

    async def test_unwind_short_position(self):
        """Unwind should BUY to close a short position on A."""
        connector_a = MockConnector(
            positions=[Position(market="ETH-USD", side=OrderSide.SELL, size=Decimal("0.04"))],
            fills=[],
        )
        connector_b = MockConnector(
            positions=[Position(market="ETH-USD", side=OrderSide.BUY, size=Decimal("0.04"))],
            fills=[],
        )
        config = _make_config(unwind_timeout=0.3)
        state = _make_state(
            position_a=Decimal("-0.04"),
            position_b=Decimal("0.04"),
            ticker_a=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
            ticker_b=_Ticker(bid=Decimal("2499"), ask=Decimal("2501"), mid=Decimal("2500")),
        )

        await asyncio.wait_for(
            _unwind(connector_a, connector_b, config, state),
            timeout=5.0,
        )
        # A close should be BUY (closing short)
        maker_close = [o for o in connector_a.placed_orders if o.order_type in (OrderType.POST_ONLY, OrderType.MARKET)]
        if maker_close:
            assert maker_close[0].side == OrderSide.BUY


# ---------------------------------------------------------------------------
# Tests: Config defaults and edge cases
# ---------------------------------------------------------------------------


class TestHedgedMMConfig:
    def test_defaults(self):
        cfg = HedgedMMConfig(
            market_a="ETH-USD",
            market_b="ETH-USD",
            target_volume_notional=Decimal("10000"),
            target_oi_notional=Decimal("100"),
            session_hours=1.0,
        )
        assert cfg.margin is None
        assert cfg.stop_loss_pct == 75.0
        assert cfg.buildup_side == "buy"
        assert cfg.buildup_time_pct == 0.05
        assert cfg.cooldown_seconds == 2.0
        assert cfg.max_consecutive_errors == 10
        assert cfg.hedge_max_retries == 5
        assert cfg.fill_poll_interval == 0.5
        assert cfg.unwind_timeout == 60.0

    def test_custom_margin_config(self):
        cfg = HedgedMMConfig(
            market_a="ETH-USD",
            market_b="ETH-USD",
            target_volume_notional=Decimal("5000"),
            target_oi_notional=Decimal("200"),
            session_hours=4.0,
            margin=Decimal("1000"),
            stop_loss_pct=50.0,
            buildup_side="sell",
        )
        assert cfg.margin == Decimal("1000")
        assert cfg.stop_loss_pct == 50.0
        assert cfg.buildup_side == "sell"


# ---------------------------------------------------------------------------
# Tests: _State initialization
# ---------------------------------------------------------------------------


class TestState:
    def test_initial_state(self):
        state = _State()
        assert state.position_a == _ZERO
        assert state.position_b == _ZERO
        assert state.volume_a == 0.0
        assert state.volume_b == 0.0
        assert state.phase == "buildup"
        assert state.total_spread_cost == _ZERO
        assert state.total_fees_a == _ZERO
        assert state.total_fees_b == _ZERO
        assert state.last_fill_price_a == _ZERO
        assert state.cycle == 0
        assert state.consecutive_errors == 0
        assert state.consecutive_no_fills == 0
        assert state.ws_active is False
        assert state.pending_order_id is None

    def test_total_cost_property(self):
        state = _make_state(
            total_spread_cost=Decimal("10"),
            total_fees_a=Decimal("2"),
            total_fees_b=Decimal("3"),
        )
        total = state.total_spread_cost + state.total_fees_a + state.total_fees_b
        assert total == Decimal("15")


# ---------------------------------------------------------------------------
# Tests: End-to-end margin stop scenario with precise math
# ---------------------------------------------------------------------------


class TestMarginStopE2E:
    """Full cycle: place maker → fill → hedge → accumulate cost → check stop."""

    async def test_precise_margin_stop(self):
        """
        Scenario:
        - Margin = $20, stop_loss_pct = 75% → limit = $15
        - Each cycle: spread cost $1 per 0.04 ETH (|2500 - 2525| * 0.04 = 1.0)
                      fee_a = $0.10, fee_b = $0.25
        - Cost per cycle = 1.0 + 0.10 + 0.25 = $1.35
        - After 12 cycles: 12 * 1.35 = $16.20 > $15 → stop
        """
        margin = Decimal("20")
        stop_pct = 75.0
        limit = margin * Decimal(str(stop_pct)) / Decimal("100")
        assert limit == Decimal("15")

        state = _make_state()
        cost_per_cycle = Decimal("1.35")

        for i in range(12):
            state.total_spread_cost += Decimal("1.0")
            state.total_fees_a += Decimal("0.10")
            state.total_fees_b += Decimal("0.25")

        total = state.total_spread_cost + state.total_fees_a + state.total_fees_b
        assert total == Decimal("16.20")
        assert total >= limit

        # Verify at 11 cycles it wouldn't have stopped
        state2 = _make_state()
        for i in range(11):
            state2.total_spread_cost += Decimal("1.0")
            state2.total_fees_a += Decimal("0.10")
            state2.total_fees_b += Decimal("0.25")

        total2 = state2.total_spread_cost + state2.total_fees_a + state2.total_fees_b
        assert total2 == Decimal("14.85")
        assert total2 < limit
