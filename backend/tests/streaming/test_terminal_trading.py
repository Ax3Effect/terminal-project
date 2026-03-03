from __future__ import annotations

import asyncio
from decimal import Decimal
from types import SimpleNamespace

from sqlmodel import Session, select

from app.exchanges.types import AccountStreamUpdate, OrderFill, OrderSide, Position
from app.models import BotRun, BotStatus, Exchange, ExchangeCredential, Strategy
from app.streaming import terminal_trading as terminal_trading_module
from app.streaming.terminal_trading import TerminalTradingStreamManager
from app.streaming.trading import trading_stream
from tests.utils.user import create_random_user


def test_live_mm_bot_management_matches_single_resolved_fallback_credential(
    db: Session,
) -> None:
    user = create_random_user(db)
    exchange = db.exec(select(Exchange).where(Exchange.slug == "extended")).first()
    assert exchange is not None

    first_credential = ExchangeCredential(
        exchange_id=exchange.id,
        user_id=user.id,
        label="Extended A",
        api_key_encrypted="a",
    )
    second_credential = ExchangeCredential(
        exchange_id=exchange.id,
        user_id=user.id,
        label="Extended B",
        api_key_encrypted="b",
    )
    db.add(first_credential)
    db.add(second_credential)
    db.commit()
    db.refresh(first_credential)
    db.refresh(second_credential)

    strategy = Strategy(
        user_id=user.id,
        exchange_id=exchange.id,
        credential_id=None,
        name="Fallback stream strategy",
    )
    db.add(strategy)
    db.commit()
    db.refresh(strategy)

    db.add(BotRun(strategy_id=strategy.id, status=BotStatus.RUNNING))
    db.commit()

    manager = TerminalTradingStreamManager()
    first_managed = manager._is_live_mm_bot_managed(first_credential, exchange)
    second_managed = manager._is_live_mm_bot_managed(second_credential, exchange)

    assert [first_managed, second_managed].count(True) == 1


def test_acquire_reseeds_even_when_snapshot_is_already_cached(
    monkeypatch,
) -> None:
    credential_id = "cred-stale"
    manager = TerminalTradingStreamManager()
    seed_calls: list[str] = []

    record = SimpleNamespace(
        credential=SimpleNamespace(id=credential_id),
        exchange=SimpleNamespace(slug="extended"),
    )

    async def _fake_seed(_record: object) -> None:
        seed_calls.append("seeded")

    monkeypatch.setattr(manager, "_load_credential_record", lambda _credential_id: record)
    monkeypatch.setattr(manager, "_seed_snapshot", _fake_seed)
    monkeypatch.setattr(
        terminal_trading_module,
        "_supports_terminal_account_stream",
        lambda _exchange_slug: False,
    )

    async def _exercise() -> None:
        await trading_stream.publish(
            credential_id,
            {"type": "snapshot", "orders": [{"id": "stale"}], "positions": []},
        )
        try:
            await manager.acquire(credential_id)
        finally:
            await manager.release(credential_id)

    asyncio.run(_exercise())
    assert seed_calls == ["seeded"]


def test_fill_update_without_positions_reseeds_snapshot_from_connector() -> None:
    credential_id = "cred-ethereal"
    manager = TerminalTradingStreamManager()

    class _FakeConnector:
        async def get_open_orders(self) -> list[object]:
            return []

        async def get_positions(self) -> list[Position]:
            return [
                Position(
                    market="ETH-USD",
                    side=OrderSide.BUY,
                    size=Decimal("0.0477"),
                    entry_price=Decimal("2000"),
                    mark_price=Decimal("2001"),
                )
            ]

    async def _exercise() -> None:
        await trading_stream.publish(
            credential_id,
            {
                "type": "snapshot",
                "orders": [],
                "positions": [
                    {
                        "id": "ETH-USD",
                        "market": "ETH-USD",
                        "side": "buy",
                        "size": "0.0614",
                    }
                ],
            },
        )
        try:
            await manager._publish_update(
                credential_id,
                _FakeConnector(),
                AccountStreamUpdate(
                    fills=[
                        OrderFill(
                            id="fill-1",
                            order_id="order-1",
                            market="ETH-USD",
                            side=OrderSide.BUY,
                            price=Decimal("2001"),
                            size=Decimal("0.01"),
                        )
                    ]
                ),
            )
            snapshot = trading_stream.snapshot_payload(credential_id)
            assert snapshot is not None
            assert snapshot["positions"] == [
                {
                    "id": "ETH-USD",
                    "market": "ETH-USD",
                    "side": "buy",
                    "size": "0.0477",
                    "entry_price": "2000",
                    "mark_price": "2001",
                    "liquidation_price": None,
                    "funding_usd": None,
                    "unrealized_pnl": None,
                    "raw": None,
                }
            ]
        finally:
            await trading_stream.clear_snapshot(credential_id)

    asyncio.run(_exercise())
