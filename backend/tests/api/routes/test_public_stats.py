from __future__ import annotations

from decimal import Decimal

import sqlalchemy as sa
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app import crud
from app.core.config import settings
from app.models import (
    Exchange,
    ExchangeStatus,
    OrderFill,
    OrderIntent,
    OrderSide,
    OrderStatus,
    Strategy,
    StrategyStatus,
    User,
    UserCreate,
)
from tests.utils.utils import random_email, random_lower_string


def _seed_strategy_and_fills(db: Session) -> None:
    user = crud.create_user(
        session=db,
        user_create=UserCreate(
            email=random_email(),
            password=random_lower_string(),
        ),
    )
    exchange = Exchange(
        slug=f"public-stats-{random_lower_string()[:8]}",
        name="Public Stats Exchange",
        status=ExchangeStatus.ACTIVE,
        base_url=None,
    )
    db.add(exchange)
    db.commit()
    db.refresh(exchange)

    strategy = Strategy(
        user_id=user.id,
        exchange_id=exchange.id,
        name="Public Stats Strategy",
        status=StrategyStatus.ACTIVE,
        config={},
    )
    draft_strategy = Strategy(
        user_id=user.id,
        exchange_id=exchange.id,
        name="Draft Strategy",
        status=StrategyStatus.DRAFT,
        config={},
    )
    db.add(strategy)
    db.add(draft_strategy)
    db.commit()
    db.refresh(strategy)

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
            price=Decimal("100"),
            size=Decimal("2"),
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
        )
    )
    db.commit()


def test_public_stats_no_auth_uses_db_aggregates(
    client: TestClient,
    db: Session,
    monkeypatch,
) -> None:
    monkeypatch.setattr("app.api.routes.public_stats._PUBLIC_STATS_CACHE", None)
    _seed_strategy_and_fills(db)

    expected_users = int(db.exec(select(sa.func.count()).select_from(User)).one())
    expected_deployed = int(
        db.exec(
            select(sa.func.count())
            .select_from(Strategy)
            .where(Strategy.status != StrategyStatus.DRAFT)
        ).one()
    )
    expected_volume = float(
        db.exec(
            select(
                sa.func.coalesce(
                    sa.func.sum(sa.func.abs(OrderFill.price * OrderFill.size)),
                    0,
                )
            )
        ).one()
    )

    response = client.get(f"{settings.API_V1_STR}/public/stats")
    assert response.status_code == 200
    payload = response.json()

    assert payload["registered_users"] == expected_users
    assert payload["total_deployed_strategies"] == expected_deployed
    assert payload["total_volume"] == expected_volume


def test_public_stats_is_cached(
    client: TestClient,
    db: Session,
    monkeypatch,
) -> None:
    monkeypatch.setattr("app.api.routes.public_stats._PUBLIC_STATS_CACHE", None)

    first = client.get(f"{settings.API_V1_STR}/public/stats")
    assert first.status_code == 200
    first_payload = first.json()

    crud.create_user(
        session=db,
        user_create=UserCreate(
            email=random_email(),
            password=random_lower_string(),
        ),
    )

    second = client.get(f"{settings.API_V1_STR}/public/stats")
    assert second.status_code == 200
    assert second.json() == first_payload
