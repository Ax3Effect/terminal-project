from __future__ import annotations

import asyncio
from decimal import Decimal

import pytest

from app.exchanges import hyperliquid as hyperliquid_module
from app.exchanges.hyperliquid import HyperliquidExchangeConnector
from app.exchanges.exceptions import OrderRejected
from app.exchanges.types import HyperliquidExchangeCredentials, OrderRequest, OrderSide, OrderType


@pytest.fixture(autouse=True)
def _reset_hyperliquid_shared_state() -> None:
    hyperliquid_module._SHARED_INFO_SEMAPHORES.clear()
    hyperliquid_module._SHARED_BALANCE_CACHE.clear()
    hyperliquid_module._SHARED_BALANCE_LOCKS.clear()


def _connector() -> HyperliquidExchangeConnector:
    return HyperliquidExchangeConnector(
        credentials=HyperliquidExchangeCredentials(
            api_key="k",
            api_secret=None,
            wallet_address="0x1111111111111111111111111111111111111111",
            private_key="0xabc",
            use_vault=False,
            network="mainnet",
        )
    )


def test_tick_size_from_sz_decimals_matches_hyperliquid_rules() -> None:
    assert HyperliquidExchangeConnector._tick_size_from_sz_decimals(5) == Decimal("0.1")
    assert HyperliquidExchangeConnector._tick_size_from_sz_decimals(4) == Decimal("0.01")
    assert (
        HyperliquidExchangeConnector._tick_size_from_sz_decimals(0)
        == Decimal("0.000001")
    )
    assert HyperliquidExchangeConnector._tick_size_from_sz_decimals(7) == Decimal("10")


def test_parse_open_orders_uses_subscription_scope_for_unprefixed_coin() -> None:
    connector = _connector()
    connector._coin_to_collateral["cash:USA500"] = "USDT"

    update = connector._parse_account_ws_msg(
        "openOrders",
        {
            "orders": [
                {"oid": 1, "coin": "USA500", "side": "B", "limitPx": "5500", "sz": "1"}
            ]
        },
        None,
        subscription={"type": "openOrders", "dex": "cash"},
    )

    assert update is not None
    assert update.snapshot_kind == "orders"
    assert update.snapshot_scope == "cash"
    assert len(update.orders) == 1
    assert update.orders[0].market == "cash:USA500-USDT"


def test_parse_clearinghouse_uses_subscription_scope_for_unprefixed_coin() -> None:
    connector = _connector()
    connector._coin_to_collateral["cash:USA500"] = "USDT"

    update = connector._parse_account_ws_msg(
        "clearinghouseState",
        {
            "assetPositions": [
                {"position": {"coin": "USA500", "szi": "2", "entryPx": "5500"}}
            ]
        },
        None,
        subscription={"type": "clearinghouseState", "dex": "cash"},
    )

    assert update is not None
    assert update.snapshot_kind == "positions"
    assert update.snapshot_scope == "cash"
    assert len(update.positions) == 1
    assert update.positions[0].market == "cash:USA500-USDT"


def test_get_open_orders_prefixes_coin_by_dex_scope() -> None:
    connector = _connector()
    connector._dex_names = ["cash"]
    connector._coin_to_collateral["cash:USA500"] = "USDT"

    async def _fake_post_info(payload: dict, **_kwargs: object) -> list[dict]:
        if payload.get("dex") == "cash":
            return [
                {"oid": 1, "coin": "USA500", "side": "B", "limitPx": "5500", "sz": "1"}
            ]
        return []

    connector._post_info = _fake_post_info  # type: ignore[method-assign]

    orders = asyncio.run(connector.get_open_orders())

    assert len(orders) == 1
    assert orders[0].market == "cash:USA500-USDT"


def test_get_open_orders_market_filter_uses_dex_scope() -> None:
    connector = _connector()
    connector._coin_to_dex["cash:USA500"] = "cash"
    connector._coin_to_collateral["cash:USA500"] = "USDT"

    async def _fake_post_info(payload: dict, **_kwargs: object) -> list[dict]:
        assert payload.get("dex") == "cash"
        return [{"oid": 1, "coin": "USA500", "side": "B", "limitPx": "5500", "sz": "1"}]

    connector._post_info = _fake_post_info  # type: ignore[method-assign]

    orders = asyncio.run(connector.get_open_orders(market="cash:USA500-USDT"))

    assert len(orders) == 1
    assert orders[0].market == "cash:USA500-USDT"


def test_batch_place_limit_requires_price() -> None:
    connector = _connector()
    connector._coin_to_asset["BTC"] = 0

    with pytest.raises(OrderRejected, match="Price is required for limit orders"):
        asyncio.run(
            connector.batch_place(
                [
                    OrderRequest(
                        market="BTC-USD",
                        side=OrderSide.BUY,
                        order_type=OrderType.LIMIT,
                        size=Decimal("0.01"),
                    )
                ]
            )
        )


def test_get_balances_prefers_spot_over_overlapping_perp_usd() -> None:
    connector = _connector()

    async def _fake_post_info(payload: dict, **_kwargs: object) -> dict:
        msg_type = payload.get("type")
        if msg_type == "clearinghouseState":
            return {
                "marginSummary": {"accountValue": "10.5"},
                "withdrawable": "0.2",
            }
        if msg_type == "spotClearinghouseState":
            return {
                "balances": [
                    {"coin": "USDC", "total": "40", "hold": "10"},
                    {"coin": "USDT", "total": "70", "hold": "0"},
                ]
            }
        return {}

    connector._post_info = _fake_post_info  # type: ignore[method-assign]
    balances = asyncio.run(connector.get_balances())

    assert [balance.asset for balance in balances] == ["USDC", "USDT"]
    assert balances[0].total == Decimal("40")
    assert balances[0].available == Decimal("30")
    assert balances[1].total == Decimal("70")
    assert balances[1].available == Decimal("70")


def test_get_balances_falls_back_to_perp_when_spot_is_empty() -> None:
    connector = _connector()

    async def _fake_post_info(payload: dict, **_kwargs: object) -> dict:
        msg_type = payload.get("type")
        if msg_type == "clearinghouseState":
            return {
                "marginSummary": {"accountValue": "10.5"},
                "withdrawable": "0.2",
            }
        if msg_type == "spotClearinghouseState":
            return {"balances": []}
        return {}

    connector._post_info = _fake_post_info  # type: ignore[method-assign]
    balances = asyncio.run(connector.get_balances())

    assert len(balances) == 1
    assert balances[0].asset == "USD"
    assert balances[0].total == Decimal("10.5")
    assert balances[0].available == Decimal("0.2")


def test_get_balances_uses_short_shared_cache() -> None:
    connector = _connector()
    calls = {"count": 0}

    async def _fake_post_info(payload: dict, **_kwargs: object) -> dict:
        calls["count"] += 1
        msg_type = payload.get("type")
        if msg_type == "clearinghouseState":
            return {
                "marginSummary": {"accountValue": "12"},
                "withdrawable": "3",
            }
        if msg_type == "spotClearinghouseState":
            return {
                "balances": [{"coin": "USDC", "total": "42", "hold": "2"}],
            }
        return {}

    connector._post_info = _fake_post_info  # type: ignore[method-assign]

    async def _run() -> tuple[list, list, list]:
        first = await connector.get_balances()
        first[0].asset = "MUTATED"
        second = await connector.get_balances()
        third = await connector.get_balances()
        return first, second, third

    first, second, third = asyncio.run(_run())

    assert calls["count"] == 2
    assert first[0].asset == "MUTATED"
    assert second[0].asset == "USDC"
    assert third[0].asset == "USDC"


def test_post_info_throttles_concurrent_requests() -> None:
    connector = _connector()

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, str]:
            return {"ok": "true"}

    class _FakeHttp:
        def __init__(self) -> None:
            self.current = 0
            self.max_seen = 0

        async def post(self, _path: str, *, json: dict) -> _FakeResponse:
            _ = json
            self.current += 1
            self.max_seen = max(self.max_seen, self.current)
            await asyncio.sleep(0.01)
            self.current -= 1
            return _FakeResponse()

    fake_http = _FakeHttp()
    connector._http = fake_http  # type: ignore[assignment]

    async def _run() -> int:
        await asyncio.gather(
            *(connector._post_info({"type": "meta"}) for _ in range(10))
        )
        return fake_http.max_seen

    max_seen = asyncio.run(_run())
    assert max_seen <= hyperliquid_module._INFO_CONCURRENCY_LIMIT


def test_list_markets_converts_open_interest_to_notional_for_base_and_dex() -> None:
    connector = _connector()
    connector._http = object()  # type: ignore[assignment]

    async def _fake_post_info(payload: dict, **_kwargs: object) -> object:
        msg_type = payload.get("type")
        dex = payload.get("dex")

        if msg_type == "spotMeta":
            return {"tokens": [{"index": 7, "name": "USDC"}]}

        if msg_type == "metaAndAssetCtxs" and not dex:
            return [
                {"universe": [{"name": "PUMP", "szDecimals": 0, "maxLeverage": 10}]},
                [
                    {
                        "midPx": "0.5",
                        "openInterest": "1000",
                        "dayNtlVlm": "200",
                        "funding": "0.0001",
                        "prevDayPx": "0.49",
                    }
                ],
            ]

        if msg_type == "perpDexs":
            return [{"name": "root"}, {"name": "cash"}]

        if msg_type == "metaAndAssetCtxs" and dex == "cash":
            return [
                {
                    "universe": [{"name": "cash:ABC", "szDecimals": 0, "maxLeverage": 5}],
                    "collateralToken": 7,
                },
                [
                    {
                        "midPx": "2",
                        "openInterest": "300",
                        "dayNtlVlm": "10",
                        "funding": "0",
                        "prevDayPx": "1.9",
                    }
                ],
            ]

        raise AssertionError(f"unexpected payload: {payload}")

    connector._post_info = _fake_post_info  # type: ignore[method-assign]

    markets = asyncio.run(connector.list_markets())
    by_symbol = {market.symbol: market for market in markets}

    assert by_symbol["PUMP-USD"].open_interest == Decimal("500")
    assert by_symbol["cash:ABC-USDC"].open_interest == Decimal("600")
