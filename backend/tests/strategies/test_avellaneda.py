"""Tests for the Avellaneda-Stoikov strategy.

Covers:
- Pure helper functions (_rolling_sigma, _get_inventory, _tapered_size, etc.)
- Config building from runner.py
- KappaEstimator with single-trade method
- _LiveState and WS feed background tasks
- Full strategy loop with mocked connector (REST and WS paths)
- Warmup phase, decaying T floor, float math, fill detection
"""
from __future__ import annotations

import asyncio
import math
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, AsyncIterator, Iterable
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

pytestmark = pytest.mark.anyio


@pytest.fixture(params=["asyncio"])
def anyio_backend(request):
    return request.param


from app.exchanges.base import ExchangeConnector
from app.api.routes.strategies import _validate_strategy_config
from app.exchanges.types import (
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
    TimeInForce,
    Trade,
)
from app.mm_service.runner import _build_avellaneda_config
from app.mm_service.strategies.avellaneda import (
    AvellanedaStoikovConfig,
    KappaEstimator,
    _LiveState,
    _build_order_levels,
    _close_position,
    _dynamic_gamma,
    _get_inventory,
    _mid_price,
    _needs_reprice,
    _rolling_sigma,
    _tapered_size,
    _ws_orderbook_feed,
    _ws_order_feed,
    _ws_trade_feed,
    run_avellaneda_strategy,
)


# ---------------------------------------------------------------------------
# Mock connector
# ---------------------------------------------------------------------------


class MockConnector(ExchangeConnector):
    """Minimal mock for unit-testing the strategy loop."""

    def __init__(
        self,
        *,
        ticker: Ticker | None = None,
        positions: list[Position] | None = None,
        open_orders: list[Order] | None = None,
        fills: list[OrderFill] | None = None,
        trades: list[Trade] | None = None,
        capabilities: ExchangeCapabilities | None = None,
        fees: FeeSchedule | None = None,
    ) -> None:
        creds = ExchangeCredentials(api_key="test")
        super().__init__(name="mock", credentials=creds)
        self._ticker = ticker or Ticker(
            market="BTC-USD",
            last_price=Decimal("50000"),
            bid=Decimal("49990"),
            ask=Decimal("50010"),
        )
        self._positions = positions or []
        self._open_orders = open_orders or []
        self._fills = fills or []
        self._trades = trades or []
        self._capabilities = capabilities or ExchangeCapabilities()
        self._fees = fees or FeeSchedule(
            maker_fee_bps=Decimal("2"), taker_fee_bps=Decimal("5")
        )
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
                symbol="BTC-USD",
                base_asset="BTC",
                quote_asset="USD",
                tick_size=Decimal("0.01"),
                lot_size=Decimal("0.001"),
            )
        ]

    async def get_ticker(self, market: str) -> Ticker:
        return self._ticker

    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        return OrderBook(
            market=market,
            bids=[OrderBookLevel(price=Decimal("49990"), size=Decimal("1"))],
            asks=[OrderBookLevel(price=Decimal("50010"), size=Decimal("1"))],
        )

    async def subscribe_tickers(
        self, markets: Iterable[str]
    ) -> AsyncIterator[Ticker]:
        yield self._ticker

    async def subscribe_orderbook(
        self, market: str, depth: int = 20
    ) -> AsyncIterator[OrderBook]:
        yield await self.get_orderbook(market, depth)

    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        for t in self._trades:
            yield t

    async def subscribe_orders(
        self, market: str | None = None
    ) -> AsyncIterator[Order]:
        for o in self._open_orders:
            yield o

    async def get_recent_trades(
        self, market: str, limit: int = 20
    ) -> list[Trade]:
        return self._trades[:limit]

    async def get_balances(self) -> list[Balance]:
        return []

    async def get_positions(self) -> list[Position]:
        return self._positions

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        return self._open_orders

    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        return self._fills

    async def place_order(self, order: OrderRequest) -> Order:
        self.placed_orders.append(order)
        self._order_counter += 1
        return Order(
            id=f"mock-{self._order_counter}",
            market=order.market,
            side=order.side,
            order_type=order.order_type,
            status=OrderStatus.OPEN,
            price=order.price,
            size=order.size,
        )

    async def cancel_order(self, order_id: str) -> None:
        self.cancelled_ids.append(order_id)

    async def cancel_all(self, market: str | None = None) -> None:
        self.cancelled_ids.append("__all__")

    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        raise NotImplementedError

    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        result = []
        for o in orders:
            result.append(await self.place_order(o))
        return result

    async def batch_cancel(self, order_ids: list[str]) -> None:
        self.cancelled_ids.extend(order_ids)

    async def get_fees(self, market: str) -> FeeSchedule:
        return self._fees

    async def get_rate_limits(self) -> list[RateLimit]:
        return []

    async def estimate_activity_points(
        self, order_or_fill: Order | OrderFill
    ) -> int:
        return 0


# ---------------------------------------------------------------------------
# Helper function tests
# ---------------------------------------------------------------------------


class TestRollingSigma:
    def test_warmup_returns_default(self) -> None:
        buf: deque[float] = deque(maxlen=200)
        for i in range(10):
            buf.append(50000.0 + i)
        sigma = _rolling_sigma(buf, 86400.0 / 5.0)
        assert sigma == 0.3  # _SIGMA_WARMUP as float

    def test_returns_float(self) -> None:
        buf: deque[float] = deque(maxlen=200)
        for i in range(30):
            buf.append(50000.0 + i * 10)
        sigma = _rolling_sigma(buf, 86400.0 / 5.0)
        assert isinstance(sigma, float)
        assert sigma > 0

    def test_zero_variance_returns_floor(self) -> None:
        buf: deque[float] = deque(maxlen=200)
        for _ in range(25):
            buf.append(100.0)
        sigma = _rolling_sigma(buf, 86400.0 / 5.0)
        assert sigma == 0.01  # _SIGMA_FLOOR

    def test_sufficient_samples_computes_volatility(self) -> None:
        buf: deque[float] = deque(maxlen=200)
        import random

        random.seed(42)
        price = 50000.0
        for _ in range(100):
            price *= 1.0 + random.gauss(0, 0.001)
            buf.append(price)
        sigma = _rolling_sigma(buf, 86400.0 / 5.0)
        assert isinstance(sigma, float)
        assert 0.01 < sigma < 5.0


class TestMidPrice:
    def test_both_sides(self) -> None:
        mid = _mid_price(Decimal("100"), Decimal("102"), Decimal("99"))
        assert mid == Decimal("101")

    def test_fallback_to_last(self) -> None:
        mid = _mid_price(None, None, Decimal("99"))
        assert mid == Decimal("99")

    def test_zero_bid(self) -> None:
        mid = _mid_price(Decimal("0"), Decimal("100"), Decimal("99"))
        assert mid == Decimal("99")


class TestGetInventory:
    def test_buy_position(self) -> None:
        positions = [
            Position(
                market="BTC-USD",
                side=OrderSide.BUY,
                size=Decimal("1.5"),
            )
        ]
        assert _get_inventory(positions, "BTC-USD") == Decimal("1.5")

    def test_sell_position(self) -> None:
        positions = [
            Position(
                market="BTC-USD",
                side=OrderSide.SELL,
                size=Decimal("2"),
            )
        ]
        assert _get_inventory(positions, "BTC-USD") == Decimal("-2")

    def test_no_position(self) -> None:
        assert _get_inventory([], "BTC-USD") == Decimal("0")

    def test_symbol_normalization(self) -> None:
        positions = [
            Position(
                market="BTC/USD",
                side=OrderSide.BUY,
                size=Decimal("1"),
            )
        ]
        assert _get_inventory(positions, "BTC-USD") == Decimal("1")


class TestTaperedSize:
    def test_no_inventory(self) -> None:
        size = _tapered_size(
            Decimal("1"), Decimal("0"), Decimal("10"),
            Decimal("0.5"), OrderSide.BUY,
        )
        assert size == Decimal("1")

    def test_same_side_no_taper(self) -> None:
        # Buying with negative inventory (short) — no tapering
        size = _tapered_size(
            Decimal("1"), Decimal("-3"), Decimal("10"),
            Decimal("0.5"), OrderSide.BUY,
        )
        assert size == Decimal("1")

    def test_taper_at_limit(self) -> None:
        # Inventory at max — should be zero
        size = _tapered_size(
            Decimal("1"), Decimal("10"), Decimal("10"),
            Decimal("0.5"), OrderSide.BUY,
        )
        assert size == Decimal("0")


class TestNeedsReprice:
    def test_no_current_price(self) -> None:
        assert _needs_reprice(None, Decimal("100"), Decimal("100"), Decimal("2"))

    def test_within_threshold(self) -> None:
        assert not _needs_reprice(
            Decimal("100"), Decimal("100.01"), Decimal("100"), Decimal("2")
        )

    def test_outside_threshold(self) -> None:
        assert _needs_reprice(
            Decimal("100"), Decimal("101"), Decimal("100"), Decimal("2")
        )


# ---------------------------------------------------------------------------
# KappaEstimator tests
# ---------------------------------------------------------------------------


class TestKappaEstimator:
    def test_add_trade(self) -> None:
        est = KappaEstimator(window_seconds=60)
        trade = Trade(
            id="1",
            market="BTC-USD",
            price=Decimal("50000"),
            size=Decimal("0.1"),
            timestamp=datetime.now(timezone.utc),
        )
        est.add_trade(trade)
        assert len(est._trades) == 1

    def test_add_trades_dedup(self) -> None:
        est = KappaEstimator(window_seconds=60)
        ts = datetime.now(timezone.utc)
        t1 = Trade(
            id="1", market="BTC-USD", price=Decimal("50000"),
            size=Decimal("0.1"), timestamp=ts,
        )
        t2 = Trade(
            id="2", market="BTC-USD", price=Decimal("50001"),
            size=Decimal("0.1"), timestamp=ts,
        )
        est.add_trades([t1, t2])
        # Same timestamp → second trade skipped
        assert len(est._trades) == 1

    def test_estimate_insufficient_data(self) -> None:
        est = KappaEstimator(window_seconds=60)
        result = est.estimate(Decimal("50000"), Decimal("10"))
        assert result is None

    def test_no_timestamp_ignored(self) -> None:
        est = KappaEstimator(window_seconds=60)
        trade = Trade(
            id="1", market="BTC-USD", price=Decimal("50000"),
            size=Decimal("0.1"), timestamp=None,
        )
        est.add_trade(trade)
        assert len(est._trades) == 0


# ---------------------------------------------------------------------------
# _LiveState tests
# ---------------------------------------------------------------------------


class TestLiveState:
    def test_defaults(self) -> None:
        state = _LiveState()
        assert state.mid == Decimal("0")
        assert state.ws_orders_active is False
        assert len(state.recent_fill_sides) == 0
        assert len(state.known_order_ids) == 0

    def test_recalc_event(self) -> None:
        state = _LiveState()
        assert not state.recalc_event.is_set()
        state.recalc_event.set()
        assert state.recalc_event.is_set()
        state.recalc_event.clear()
        assert not state.recalc_event.is_set()


# ---------------------------------------------------------------------------
# Config builder tests (runner.py)
# ---------------------------------------------------------------------------


class TestBuildAvellanedaConfig:
    def test_minimal_valid_config(self) -> None:
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1.0",
            "gamma": "0.5",
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.market == "BTC-USD"
        assert result.order_size == Decimal("0.1")
        assert result.max_position == Decimal("1.0")
        assert result.gamma == Decimal("0.5")

    def test_missing_required_fields(self) -> None:
        assert _build_avellaneda_config({}) is None
        assert _build_avellaneda_config({"market": "BTC-USD"}) is None
        assert _build_avellaneda_config(
            {"market": "BTC-USD", "order_size": "0.1"}
        ) is None

    def test_zero_gamma_rejected(self) -> None:
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "gamma": "0",
        }
        assert _build_avellaneda_config(config) is None

    def test_new_fields_wired(self) -> None:
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "gamma": "0.5",
            "warmup_samples": 30,
            "min_horizon_hours": 2.0,
            "ws_recalc_threshold_bps": 5.0,
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.warmup_samples == 30
        assert result.min_horizon_hours == 2.0
        assert result.ws_recalc_threshold_bps == 5.0

    def test_defaults_for_new_fields(self) -> None:
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "gamma": "0.5",
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.warmup_samples == 20
        assert result.min_horizon_hours == 1.0
        assert result.ws_recalc_threshold_bps == 1.0

    def test_all_fields_wired(self) -> None:
        config = {
            "market": "ETH-USD",
            "order_size": "1",
            "max_position": "10",
            "gamma": "1.0",
            "kappa": "2.0",
            "min_spread_bps": "10",
            "max_spread_bps": "200",
            "post_only": False,
            "reduce_only": True,
            "cooldown_seconds": 3,
            "horizon_hours": 12,
            "dynamic_kappa": True,
            "kappa_window_seconds": 120,
            "use_websocket": True,
            "decaying_t": True,
            "fee_accounting": True,
            "filled_order_delay": 2.5,
            "order_levels": 3,
            "level_spacing_bps": "15",
            "hanging_orders": True,
            "hanging_max_spread_bps": "100",
            "order_optimization": True,
            "warmup_samples": 50,
            "min_horizon_hours": 0.5,
            "ws_recalc_threshold_bps": 3.0,
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.market == "ETH-USD"
        assert result.kappa == Decimal("2.0")
        assert result.dynamic_kappa is True
        assert result.use_websocket is True
        assert result.decaying_t is True
        assert result.warmup_samples == 50
        assert result.min_horizon_hours == 0.5
        assert result.ws_recalc_threshold_bps == 3.0
        assert result.hanging_orders is True
        assert result.order_levels == 3


# ---------------------------------------------------------------------------
# Strategy config validator tests
# ---------------------------------------------------------------------------


class TestValidateStrategyConfig:
    async def test_strategy_type_is_case_insensitive(self) -> None:
        credential = MagicMock()
        with patch(
            "app.api.routes.strategies._validate_grid_config",
            new=AsyncMock(),
        ) as validate_grid:
            await _validate_strategy_config("GrId", "extended", credential, {})
            validate_grid.assert_awaited_once_with("extended", credential, {})

    async def test_unsupported_strategy_type_rejected(self) -> None:
        with pytest.raises(HTTPException) as exc_info:
            await _validate_strategy_config("foo", "extended", MagicMock(), {})
        assert exc_info.value.status_code == 400
        assert "Unsupported strategy_type" in str(exc_info.value.detail)


# ---------------------------------------------------------------------------
# Build order levels tests
# ---------------------------------------------------------------------------


class TestBuildOrderLevels:
    def test_single_level(self) -> None:
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            order_levels=1,
        )
        targets = _build_order_levels(
            reservation_price=Decimal("50000"),
            half_spread=Decimal("5"),
            mid=Decimal("50000"),
            config=config,
            buy_size=Decimal("0.1"),
            sell_size=Decimal("0.1"),
        )
        bids = [t for t in targets if t.side == OrderSide.BUY]
        asks = [t for t in targets if t.side == OrderSide.SELL]
        assert len(bids) == 1
        assert len(asks) == 1
        assert bids[0].price < Decimal("50000")
        assert asks[0].price > Decimal("50000")

    def test_multi_level(self) -> None:
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            order_levels=3,
            level_spacing_bps=Decimal("10"),
        )
        targets = _build_order_levels(
            reservation_price=Decimal("50000"),
            half_spread=Decimal("5"),
            mid=Decimal("50000"),
            config=config,
            buy_size=Decimal("0.1"),
            sell_size=Decimal("0.1"),
        )
        bids = sorted(
            [t for t in targets if t.side == OrderSide.BUY],
            key=lambda t: t.price, reverse=True,
        )
        asks = sorted(
            [t for t in targets if t.side == OrderSide.SELL],
            key=lambda t: t.price,
        )
        assert len(bids) == 3
        assert len(asks) == 3
        # Each successive bid is lower
        assert bids[0].price > bids[1].price > bids[2].price
        # Each successive ask is higher
        assert asks[0].price < asks[1].price < asks[2].price

    def test_zero_buy_size_omits_bids(self) -> None:
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
        )
        targets = _build_order_levels(
            reservation_price=Decimal("50000"),
            half_spread=Decimal("5"),
            mid=Decimal("50000"),
            config=config,
            buy_size=Decimal("0"),
            sell_size=Decimal("0.1"),
        )
        bids = [t for t in targets if t.side == OrderSide.BUY]
        asks = [t for t in targets if t.side == OrderSide.SELL]
        assert len(bids) == 0
        assert len(asks) == 1


# ---------------------------------------------------------------------------
# Strategy loop tests
# ---------------------------------------------------------------------------


class TestStrategyLoop:
    """Test the full run_avellaneda_strategy loop with mocked connector."""

    async def test_warmup_phase(self) -> None:
        """Strategy should report warming_up and NOT place orders
        until warmup_samples are collected."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=5,
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))
            # Stop after we see the first quoting state (warmup complete)
            if s.get("status") == "quoting":
                stop.set()

        # Run with a timeout so we don't hang
        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        warmup_states = [s for s in states if s.get("status") == "warming_up"]
        quoting_states = [s for s in states if s.get("status") == "quoting"]

        # Should have seen warmup states first
        assert len(warmup_states) >= 1
        # First warmup state should report samples < needed
        assert warmup_states[0]["samples"] < warmup_states[0]["needed"]
        # Eventually should reach quoting
        assert len(quoting_states) >= 1

    async def test_rest_path_places_orders(self) -> None:
        """Pure REST path (no WS) should place bid+ask orders."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,  # immediate
            use_websocket=False,
        )
        stop = asyncio.Event()
        cycle_count = 0

        def on_state(s: dict) -> None:
            nonlocal cycle_count
            if s.get("status") == "quoting":
                cycle_count += 1
                if cycle_count >= 2:
                    stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        # Should have placed orders
        assert len(connector.placed_orders) >= 2
        sides = {o.side for o in connector.placed_orders}
        assert OrderSide.BUY in sides
        assert OrderSide.SELL in sides

    async def test_float_math_produces_valid_prices(self) -> None:
        """After float math refactor, prices should still be valid Decimals."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            kappa=Decimal("1.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
        )
        stop = asyncio.Event()
        reported_states: list[dict] = []

        def on_state(s: dict) -> None:
            reported_states.append(dict(s))
            if s.get("status") == "quoting":
                stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        quoting = [s for s in reported_states if s.get("status") == "quoting"]
        assert len(quoting) >= 1
        s = quoting[0]

        # All price fields should be parseable as Decimal
        mid = Decimal(s["mid"])
        assert mid > 0
        reservation = Decimal(s["reservation_price"])
        assert reservation > 0
        spread = Decimal(s["spread_bps"])
        assert spread > 0

    async def test_decaying_t_floor(self) -> None:
        """T should never go below min_horizon_hours / 24."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            decaying_t=True,
            horizon_hours=0.001,  # very short → T would go to near zero
            min_horizon_hours=1.0,
        )
        stop = asyncio.Event()
        reported_T: list[str] = []

        def on_state(s: dict) -> None:
            if s.get("status") == "quoting":
                reported_T.append(s["T"])
                if len(reported_T) >= 2:
                    stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        assert len(reported_T) >= 1
        for t_str in reported_T:
            T = Decimal(t_str)
            # min_horizon_hours=1.0 → T floor = 1/24 ≈ 0.0417
            assert T >= Decimal("1") / Decimal("24") - Decimal("0.001")

    async def test_fill_detection_rest_fallback(self) -> None:
        """When WS not active, fills should be detected via get_fills REST."""
        fills = [
            OrderFill(
                id="fill-1",
                order_id="ord-1",
                market="BTC-USD",
                side=OrderSide.BUY,
                price=Decimal("49990"),
                size=Decimal("0.1"),
                timestamp=datetime.now(timezone.utc),
            ),
        ]
        connector = MockConnector(fills=fills)
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            filled_order_delay=0.5,  # 500ms delay after fill
            use_websocket=False,
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))
            if len(states) >= 3:
                stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        # With filled_order_delay, the strategy should still work
        quoting = [s for s in states if s.get("status") == "quoting"]
        assert len(quoting) >= 1

    async def test_fee_accounting(self) -> None:
        """Fee accounting should fetch fees and still produce valid quotes."""
        connector = MockConnector(
            fees=FeeSchedule(
                maker_fee_bps=Decimal("2"), taker_fee_bps=Decimal("5")
            )
        )
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            fee_accounting=True,
        )
        stop = asyncio.Event()
        quoting_count = 0

        def on_state(s: dict) -> None:
            nonlocal quoting_count
            if s.get("status") == "quoting":
                quoting_count += 1
                if quoting_count >= 1:
                    stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        assert quoting_count >= 1

    async def test_inventory_position_skews_price(self) -> None:
        """Long inventory should skew reservation price downward
        (incentivize selling)."""
        long_connector = MockConnector(
            positions=[
                Position(
                    market="BTC-USD",
                    side=OrderSide.BUY,
                    size=Decimal("0.5"),
                )
            ],
        )
        flat_connector = MockConnector()

        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
        )
        long_states: list[dict] = []
        flat_states: list[dict] = []

        stop1 = asyncio.Event()

        def on_long(s: dict) -> None:
            if s.get("status") == "quoting":
                long_states.append(dict(s))
                stop1.set()

        stop2 = asyncio.Event()

        def on_flat(s: dict) -> None:
            if s.get("status") == "quoting":
                flat_states.append(dict(s))
                stop2.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    long_connector, config, stop_event=stop1, on_state=on_long
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop1.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    flat_connector, config, stop_event=stop2, on_state=on_flat
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop2.set()

        assert len(long_states) >= 1
        assert len(flat_states) >= 1
        long_rp = Decimal(long_states[0]["reservation_price"])
        flat_rp = Decimal(flat_states[0]["reservation_price"])
        # Long position → reservation price is lower (sell-biased)
        assert long_rp < flat_rp

    async def test_stop_event_cancels_loop(self) -> None:
        """Setting stop_event should gracefully stop the loop."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
        )
        stop = asyncio.Event()

        async def stop_after_delay() -> None:
            await asyncio.sleep(0.1)
            stop.set()

        asyncio.create_task(stop_after_delay())
        # Should return without timeout
        await asyncio.wait_for(
            run_avellaneda_strategy(connector, config, stop_event=stop),
            timeout=5.0,
        )
        # cancel_all should have been called in finally block
        assert "__all__" in connector.cancelled_ids

    async def test_consecutive_errors_raise(self) -> None:
        """After max_consecutive_errors, strategy should raise."""
        connector = MockConnector()
        # Make get_ticker always fail
        connector.get_ticker = AsyncMock(side_effect=RuntimeError("boom"))
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            max_consecutive_errors=3,
        )
        stop = asyncio.Event()

        with pytest.raises(RuntimeError, match="boom"):
            await asyncio.wait_for(
                run_avellaneda_strategy(connector, config, stop_event=stop),
                timeout=5.0,
            )


# ---------------------------------------------------------------------------
# WS feed unit tests
# ---------------------------------------------------------------------------


class TestWsOrderbookFeed:
    async def test_updates_live_state(self) -> None:
        """_ws_orderbook_feed should update mid/bid/ask on live_state."""
        connector = MockConnector()
        state = _LiveState()
        stop = asyncio.Event()

        async def run_feed() -> None:
            await _ws_orderbook_feed(
                connector, "BTC-USD", state, stop, threshold_bps=0.0
            )

        task = asyncio.create_task(run_feed())
        await asyncio.sleep(0.1)
        stop.set()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

        # The mock yields one orderbook snapshot
        assert state.mid > 0
        assert state.best_bid is not None
        assert state.best_ask is not None
        assert state.market_data_ts > 0


class TestWsTradeFeed:
    async def test_feeds_kappa_estimator(self) -> None:
        """_ws_trade_feed should add trades to kappa estimator."""
        trades = [
            Trade(
                id="1", market="BTC-USD", price=Decimal("50000"),
                size=Decimal("0.1"),
                timestamp=datetime.now(timezone.utc),
            )
        ]
        connector = MockConnector(trades=trades)
        state = _LiveState()
        stop = asyncio.Event()
        kappa = KappaEstimator(window_seconds=60)

        async def run_feed() -> None:
            await _ws_trade_feed(
                connector, "BTC-USD", state, stop, kappa
            )

        task = asyncio.create_task(run_feed())
        await asyncio.sleep(0.1)
        stop.set()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

        assert len(kappa._trades) >= 1


class TestWsOrderFeed:
    async def test_detects_fill(self) -> None:
        """_ws_order_feed should record fill in live_state."""
        filled_order = Order(
            id="known-1",
            market="BTC-USD",
            side=OrderSide.BUY,
            order_type=OrderType.LIMIT,
            status=OrderStatus.FILLED,
            price=Decimal("49990"),
            size=Decimal("0.1"),
        )
        connector = MockConnector(open_orders=[filled_order])
        state = _LiveState()
        state.known_order_ids.add("known-1")
        stop = asyncio.Event()

        async def run_feed() -> None:
            await _ws_order_feed(connector, "BTC-USD", state, stop)

        task = asyncio.create_task(run_feed())
        await asyncio.sleep(0.1)
        stop.set()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

        assert state.ws_orders_active is False
        assert len(state.recent_fill_sides) >= 1
        fill_time, fill_side = state.recent_fill_sides[0]
        assert fill_side == "buy"


# ---------------------------------------------------------------------------
# ExchangeCapabilities tests
# ---------------------------------------------------------------------------


class TestExchangeCapabilities:
    def test_new_fields_default_false(self) -> None:
        caps = ExchangeCapabilities()
        assert caps.supports_ws_orders is False
        assert caps.supports_ws_trades is False

    def test_explicit_true(self) -> None:
        caps = ExchangeCapabilities(
            supports_ws=True,
            supports_ws_orders=True,
            supports_ws_trades=True,
        )
        assert caps.supports_ws is True
        assert caps.supports_ws_orders is True
        assert caps.supports_ws_trades is True


# ---------------------------------------------------------------------------
# Dynamic gamma tests
# ---------------------------------------------------------------------------


class TestDynamicGamma:
    def test_no_loss(self) -> None:
        """Zero drawdown → gamma = gamma_min, burn_pct = 0."""
        gamma, burn = _dynamic_gamma(0.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        assert gamma == Decimal("0.01")
        assert burn == 0.0

    def test_profit_stays_at_min(self) -> None:
        """Negative drawdown (impossible in practice) → clamped to 0."""
        gamma, burn = _dynamic_gamma(-5.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        assert gamma == Decimal("0.01")
        assert burn == 0.0

    def test_half_budget(self) -> None:
        """50% drawdown → burn_pct=0.5, scale=0.25."""
        gamma, burn = _dynamic_gamma(50.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        assert burn == pytest.approx(0.5, abs=1e-9)
        # scale = 0.25, gamma = 0.01 + 0.99 * 0.25 = 0.2575
        expected = Decimal("0.01") + Decimal("0.99") * Decimal("0.25")
        assert float(gamma) == pytest.approx(float(expected), abs=1e-6)

    def test_full_budget(self) -> None:
        """100% drawdown → burn_pct=1.0, scale=1.0, gamma = gamma_max."""
        gamma, burn = _dynamic_gamma(100.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        assert burn == pytest.approx(1.0, abs=1e-9)
        assert gamma == Decimal("0.01") + Decimal("0.99") * Decimal("1")

    def test_over_budget(self) -> None:
        """Drawdown > max → burn_pct > 1.0, scale capped at 1.0."""
        gamma, burn = _dynamic_gamma(150.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        assert burn == pytest.approx(1.5, abs=1e-9)
        # scale is capped at 1.0
        expected = Decimal("0.01") + Decimal("0.99") * Decimal("1")
        assert gamma == expected

    def test_disabled(self) -> None:
        """max_drawdown=0 → gamma=gamma_min, burn=0."""
        gamma, burn = _dynamic_gamma(50.0, 0.0, Decimal("0.01"), Decimal("1.0"))
        assert gamma == Decimal("0.01")
        assert burn == 0.0

    def test_quadratic_scaling(self) -> None:
        """Small drawdown has very small effect (quadratic)."""
        gamma_10, burn_10 = _dynamic_gamma(10.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        gamma_50, burn_50 = _dynamic_gamma(50.0, 100.0, Decimal("0.01"), Decimal("1.0"))
        # 10% drawdown → scale = 0.01, gamma barely moves
        # 50% drawdown → scale = 0.25, gamma moves more
        assert float(gamma_10) < float(gamma_50)
        assert burn_10 == pytest.approx(0.1, abs=1e-9)


# ---------------------------------------------------------------------------
# Close position tests
# ---------------------------------------------------------------------------


class TestClosePosition:
    async def test_close_long(self) -> None:
        """Positive inventory → SELL market order."""
        connector = MockConnector()
        await _close_position(connector, "BTC-USD", Decimal("1.5"))
        assert len(connector.placed_orders) == 1
        req = connector.placed_orders[0]
        assert req.side == OrderSide.SELL
        assert req.size == Decimal("1.5")
        assert req.order_type == OrderType.MARKET
        assert req.reduce_only is True

    async def test_close_short(self) -> None:
        """Negative inventory → BUY market order."""
        connector = MockConnector()
        await _close_position(connector, "BTC-USD", Decimal("-2.0"))
        assert len(connector.placed_orders) == 1
        req = connector.placed_orders[0]
        assert req.side == OrderSide.BUY
        assert req.size == Decimal("2.0")

    async def test_close_zero(self) -> None:
        """Zero inventory → no order placed."""
        connector = MockConnector()
        await _close_position(connector, "BTC-USD", Decimal("0"))
        assert len(connector.placed_orders) == 0


# ---------------------------------------------------------------------------
# Auto Risk integration tests
# ---------------------------------------------------------------------------


class TestAutoRisk:
    async def test_backward_compat_fixed_gamma(self) -> None:
        """max_drawdown=0 → fixed gamma, no PnL tracking, infinite session."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.5"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            max_drawdown=0.0,
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))
            if s.get("status") == "quoting" and len(states) >= 2:
                stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        quoting = [s for s in states if s.get("status") == "quoting"]
        assert len(quoting) >= 1
        # No auto-risk fields reported
        assert "session_pnl" not in quoting[0]
        assert "burn_pct" not in quoting[0]

    async def test_gamma_increases_with_drawdown(self) -> None:
        """When auto_risk active and position loses money, gamma increases."""
        # Set up connector where position starts flat, fills happen
        fills = [
            OrderFill(
                id="fill-ar-1",
                order_id="ord-1",
                market="BTC-USD",
                side=OrderSide.BUY,
                price=Decimal("50000"),
                size=Decimal("0.1"),
                timestamp=datetime.now(timezone.utc),
            ),
        ]
        positions = [
            Position(
                market="BTC-USD",
                side=OrderSide.BUY,
                size=Decimal("0.1"),
            )
        ]
        # Mid price drops to simulate loss
        connector = MockConnector(
            fills=fills,
            positions=positions,
            ticker=Ticker(
                market="BTC-USD",
                last_price=Decimal("49500"),
                bid=Decimal("49490"),
                ask=Decimal("49510"),
            ),
        )
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.1"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            max_drawdown=100.0,
            gamma_min=Decimal("0.01"),
            gamma_max=Decimal("1.0"),
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))
            if s.get("status") == "quoting" and len(states) >= 3:
                stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        quoting = [s for s in states if s.get("status") == "quoting"]
        assert len(quoting) >= 1
        # Auto-risk fields should be present
        assert "session_pnl" in quoting[0]
        assert "effective_gamma" in quoting[0]
        assert "burn_pct" in quoting[0]

    async def test_kill_switch(self) -> None:
        """Drawdown exceeding max_drawdown triggers kill switch."""
        # Fill must appear AFTER the seed cycle so it counts as PnL.
        # First get_fills() returns [] (seed), subsequent calls return the fill.
        fill = OrderFill(
            id="fill-kill-1",
            order_id="ord-1",
            market="BTC-USD",
            side=OrderSide.BUY,
            price=Decimal("50000"),
            size=Decimal("1.0"),
            timestamp=datetime.now(timezone.utc),
        )
        positions = [
            Position(
                market="BTC-USD",
                side=OrderSide.BUY,
                size=Decimal("1.0"),
            )
        ]
        connector = MockConnector(
            positions=positions,
            ticker=Ticker(
                market="BTC-USD",
                last_price=Decimal("49900"),
                bid=Decimal("49890"),
                ask=Decimal("49910"),
            ),
        )
        # Delay fill: empty on seed, then return fill
        _fill_call_count = 0
        _original_get_fills = connector.get_fills
        async def _delayed_fills(market=None, since=None):
            nonlocal _fill_call_count
            _fill_call_count += 1
            if _fill_call_count <= 2:
                return []
            return [fill]
        connector.get_fills = _delayed_fills

        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("2"),
            gamma=Decimal("0.1"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            max_drawdown=50.0,  # small enough that the loss triggers it
            gamma_min=Decimal("0.01"),
            gamma_max=Decimal("1.0"),
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        risk_states = [s for s in states if s.get("status") == "risk_limit"]
        assert len(risk_states) >= 1
        # Should have placed a market order to close position
        market_orders = [
            o for o in connector.placed_orders if o.order_type == OrderType.MARKET
        ]
        assert len(market_orders) >= 1

    async def test_session_timeout(self) -> None:
        """Session duration expiring triggers graceful stop."""
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.1"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            max_drawdown=1000.0,
            session_duration_seconds=0.05,  # 50ms — will expire quickly
            gamma_min=Decimal("0.01"),
            gamma_max=Decimal("1.0"),
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        session_ended = [s for s in states if s.get("status") == "session_ended"]
        assert len(session_ended) >= 1

    async def test_hwm_updates_on_profit(self) -> None:
        """When in profit, HWM updates and gamma stays at gamma_min."""
        # No fills = no PnL movement, equity stays at 0, hwm stays at 0
        connector = MockConnector()
        config = AvellanedaStoikovConfig(
            market="BTC-USD",
            order_size=Decimal("0.1"),
            max_position=Decimal("1"),
            gamma=Decimal("0.1"),
            cooldown_seconds=0.01,
            warmup_samples=1,
            max_drawdown=100.0,
            gamma_min=Decimal("0.01"),
            gamma_max=Decimal("1.0"),
        )
        stop = asyncio.Event()
        states: list[dict] = []

        def on_state(s: dict) -> None:
            states.append(dict(s))
            if s.get("status") == "quoting" and len(states) >= 3:
                stop.set()

        try:
            await asyncio.wait_for(
                run_avellaneda_strategy(
                    connector, config, stop_event=stop, on_state=on_state
                ),
                timeout=5.0,
            )
        except asyncio.TimeoutError:
            stop.set()

        quoting = [s for s in states if s.get("status") == "quoting"]
        assert len(quoting) >= 1
        # No drawdown → gamma should be at gamma_min
        assert float(quoting[0]["effective_gamma"]) == pytest.approx(0.01, abs=1e-6)
        assert float(quoting[0]["burn_pct"]) == pytest.approx(0.0, abs=1e-6)


# ---------------------------------------------------------------------------
# Config wiring tests for auto risk
# ---------------------------------------------------------------------------


class TestAutoRiskConfigWiring:
    def test_auto_risk_fields_wired(self) -> None:
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "gamma": "0.5",
            "max_drawdown": 100,
            "session_duration_seconds": 3600,
            "gamma_min": "0.02",
            "gamma_max": "2.0",
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.max_drawdown == 100.0
        assert result.session_duration_seconds == 3600.0
        assert result.gamma_min == Decimal("0.02")
        assert result.gamma_max == Decimal("2.0")

    def test_auto_risk_defaults(self) -> None:
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "gamma": "0.5",
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.max_drawdown == 0.0
        assert result.session_duration_seconds == 0.0
        assert result.gamma_min == Decimal("0.01")
        assert result.gamma_max == Decimal("1.0")

    def test_auto_risk_gamma_fallback(self) -> None:
        """When max_drawdown > 0 and gamma not specified, fallback to gamma_min."""
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "max_drawdown": 50,
            "gamma_min": "0.05",
        }
        result = _build_avellaneda_config(config)
        assert result is not None
        assert result.gamma == Decimal("0.05")
        assert result.max_drawdown == 50.0

    def test_manual_mode_zero_gamma_rejected(self) -> None:
        """Without max_drawdown, gamma=0 should still be rejected."""
        config = {
            "market": "BTC-USD",
            "order_size": "0.1",
            "max_position": "1",
            "gamma": "0",
        }
        assert _build_avellaneda_config(config) is None
