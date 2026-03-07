from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal

from fastapi.testclient import TestClient
from sqlmodel import Session

from app import crud
from app.core.config import settings
from app.models import (
    BotRun,
    BotStatus,
    EquitySnapshot,
    Exchange,
    ExchangeCredential,
    ExchangeStatus,
    OrderFill,
    OrderIntent,
    OrderSide,
    OrderStatus,
    Strategy,
    StrategyStatus,
    UserCreate,
)
from tests.utils.user import user_authentication_headers
from tests.utils.utils import random_email, random_lower_string


def _create_user_with_headers(client: TestClient, db: Session) -> tuple[object, dict[str, str]]:
    password = random_lower_string()
    user = crud.create_user(
        session=db,
        user_create=UserCreate(
            email=random_email(),
            password=password,
        ),
    )
    headers = user_authentication_headers(
        client=client,
        email=user.email,
        password=password,
    )
    return user, headers


def _seed_strategy_graph(
    db: Session,
    *,
    user_id,
    exchange_slug: str,
    strategy_name: str,
    running: bool,
) -> tuple[Exchange, ExchangeCredential, Strategy]:
    exchange = Exchange(
        slug=exchange_slug,
        name=f"{strategy_name} Exchange",
        status=ExchangeStatus.ACTIVE,
        base_url=None,
    )
    db.add(exchange)
    db.commit()
    db.refresh(exchange)

    credential = ExchangeCredential(
        exchange_id=exchange.id,
        user_id=user_id,
        api_key_encrypted="test-key",
        api_secret_encrypted="test-secret",
    )
    db.add(credential)
    db.commit()
    db.refresh(credential)

    strategy = Strategy(
        user_id=user_id,
        exchange_id=exchange.id,
        credential_id=credential.id,
        name=strategy_name,
        status=StrategyStatus.ACTIVE if running else StrategyStatus.PAUSED,
        strategy_type="grid",
        config={"market": "BTC-USD"},
    )
    db.add(strategy)
    db.commit()
    db.refresh(strategy)

    db.add(
        BotRun(
            strategy_id=strategy.id,
            status=BotStatus.RUNNING if running else BotStatus.STOPPED,
            started_at=datetime.now(timezone.utc) - timedelta(hours=2),
            last_heartbeat_at=datetime.now(timezone.utc) - timedelta(minutes=1),
        )
    )
    db.commit()

    return exchange, credential, strategy


def test_dashboard_summary_returns_user_scoped_volume_and_active_bots(
    client: TestClient,
    db: Session,
) -> None:
    user, headers = _create_user_with_headers(client, db)
    other_user, _ = _create_user_with_headers(client, db)

    exchange, credential, strategy = _seed_strategy_graph(
        db,
        user_id=user.id,
        exchange_slug=f"dash-{random_lower_string()[:8]}",
        strategy_name="Dashboard Strategy",
        running=True,
    )
    _, _, other_strategy = _seed_strategy_graph(
        db,
        user_id=other_user.id,
        exchange_slug=f"dash-{random_lower_string()[:8]}",
        strategy_name="Other Dashboard Strategy",
        running=True,
    )

    order_intent = OrderIntent(
        strategy_id=strategy.id,
        exchange_id=exchange.id,
        market="BTC-USD",
        side=OrderSide.BUY,
        status=OrderStatus.FILLED,
    )
    db.add(order_intent)
    db.commit()
    db.refresh(order_intent)

    now = datetime.now(timezone.utc)
    db.add(
        OrderFill(
            order_intent_id=order_intent.id,
            exchange_id=exchange.id,
            market="BTC-USD",
            side=OrderSide.BUY,
            price=Decimal("100"),
            size=Decimal("2"),
            timestamp=now - timedelta(hours=2),
        )
    )
    db.add(
        OrderFill(
            order_intent_id=order_intent.id,
            exchange_id=exchange.id,
            market="BTC-USD",
            side=OrderSide.SELL,
            price=Decimal("50"),
            size=Decimal("-1"),
            timestamp=now - timedelta(days=2),
        )
    )

    other_intent = OrderIntent(
        strategy_id=other_strategy.id,
        exchange_id=exchange.id,
        market="BTC-USD",
        side=OrderSide.BUY,
        status=OrderStatus.FILLED,
    )
    db.add(other_intent)
    db.commit()
    db.refresh(other_intent)
    db.add(
        OrderFill(
            order_intent_id=other_intent.id,
            exchange_id=exchange.id,
            market="BTC-USD",
            side=OrderSide.BUY,
            price=Decimal("999"),
            size=Decimal("1"),
            timestamp=now - timedelta(hours=1),
        )
    )

    db.add(
        EquitySnapshot(
            strategy_id=strategy.id,
            credential_id=credential.id,
            realized_pnl=Decimal("12"),
            unrealized_pnl=Decimal("8"),
            equity=Decimal("1200"),
            timestamp=now - timedelta(minutes=30),
        )
    )
    db.commit()

    response = client.get(f"{settings.API_V1_STR}/dashboard/summary", headers=headers)
    assert response.status_code == 200

    payload = response.json()
    assert payload.get("activeBots", payload.get("active_bots")) == 1
    assert payload.get("volume24h", payload.get("volume_24h")) == 200.0
    assert payload.get("totalEquity", payload.get("total_equity")) == 1200.0
    assert payload.get("totalUnrealized", payload.get("total_unrealized")) == 8.0
    assert payload.get("totalRealized", payload.get("total_realized")) == 12.0


def test_dashboard_performance_returns_iso_buckets_with_user_volume(
    client: TestClient,
    db: Session,
) -> None:
    user, headers = _create_user_with_headers(client, db)
    other_user, _ = _create_user_with_headers(client, db)

    exchange, credential, strategy = _seed_strategy_graph(
        db,
        user_id=user.id,
        exchange_slug=f"perf-{random_lower_string()[:8]}",
        strategy_name="Performance Strategy",
        running=True,
    )
    _, _, other_strategy = _seed_strategy_graph(
        db,
        user_id=other_user.id,
        exchange_slug=f"perf-{random_lower_string()[:8]}",
        strategy_name="Other Performance Strategy",
        running=True,
    )

    now = datetime.now(timezone.utc).replace(minute=15, second=0, microsecond=0)

    db.add(
        EquitySnapshot(
            strategy_id=strategy.id,
            credential_id=credential.id,
            realized_pnl=Decimal("5"),
            unrealized_pnl=Decimal("3"),
            equity=Decimal("700"),
            timestamp=now - timedelta(hours=1),
        )
    )

    order_intent = OrderIntent(
        strategy_id=strategy.id,
        exchange_id=exchange.id,
        market="BTC-USD",
        side=OrderSide.BUY,
        status=OrderStatus.FILLED,
    )
    db.add(order_intent)
    db.commit()
    db.refresh(order_intent)
    db.add(
        OrderFill(
            order_intent_id=order_intent.id,
            exchange_id=exchange.id,
            market="BTC-USD",
            side=OrderSide.BUY,
            price=Decimal("120"),
            size=Decimal("2"),
            timestamp=now - timedelta(hours=1),
        )
    )

    other_intent = OrderIntent(
        strategy_id=other_strategy.id,
        exchange_id=exchange.id,
        market="BTC-USD",
        side=OrderSide.BUY,
        status=OrderStatus.FILLED,
    )
    db.add(other_intent)
    db.commit()
    db.refresh(other_intent)
    db.add(
        OrderFill(
            order_intent_id=other_intent.id,
            exchange_id=exchange.id,
            market="BTC-USD",
            side=OrderSide.BUY,
            price=Decimal("999"),
            size=Decimal("1"),
            timestamp=now - timedelta(hours=1),
        )
    )
    db.commit()

    response = client.get(
        f"{settings.API_V1_STR}/dashboard/performance?range_key=24h",
        headers=headers,
    )
    assert response.status_code == 200

    payload = response.json()
    assert payload

    matching_point = next(
        point for point in payload if point["time"].startswith((now - timedelta(hours=1)).strftime("%Y-%m-%dT%H:00:00"))
    )
    assert matching_point["volume"] == 240.0
    assert matching_point["pnl"] == 8.0
    assert matching_point["equity"] == 700.0
