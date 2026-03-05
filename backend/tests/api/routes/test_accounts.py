from __future__ import annotations

from typing import Any
from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app import crud
from app.core.config import settings
from app.models import Exchange, ExchangeCredential, ExchangeStatus


def _ensure_exchange(session: Session, slug: str) -> Exchange:
    exchange = session.exec(select(Exchange).where(Exchange.slug == slug)).first()
    if exchange:
        return exchange
    exchange = Exchange(
        slug=slug,
        name=slug.title(),
        status=ExchangeStatus.ACTIVE,
        base_url=None,
    )
    session.add(exchange)
    session.commit()
    session.refresh(exchange)
    return exchange


def _create_credential(session: Session, exchange_slug: str) -> ExchangeCredential:
    user = crud.get_user_by_email(session=session, email=settings.EMAIL_TEST_USER)
    if not user:
        raise RuntimeError("Test user missing")
    exchange = _ensure_exchange(session, exchange_slug)
    credential = ExchangeCredential(
        exchange_id=exchange.id,
        user_id=user.id,
        api_key_encrypted="dummy",
        api_secret_encrypted=None,
        passphrase_encrypted=None,
        public_key_encrypted="dummy",
        private_key_encrypted="dummy",
        vault=1,
    )
    session.add(credential)
    session.commit()
    session.refresh(credential)
    return credential


@pytest.mark.parametrize("market", [None, "BTC-USD"])
def test_list_open_orders(
    client: TestClient,
    db: Session,
    normal_user_token_headers: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
    market: str | None,
) -> None:
    credential = _create_credential(db, "extended")

    async def fake_get_open_orders(credential_id: str, market: str | None = None) -> dict[str, Any]:
        assert UUID(credential_id) == credential.id
        return {"ok": True, "items": [], "exchange_slug": "extended"}

    monkeypatch.setattr(
        "app.api.routes.accounts.get_open_orders", fake_get_open_orders
    )

    url = f"{settings.API_V1_STR}/accounts/{credential.id}/orders/open"
    if market:
        url = f"{url}?market={market}"
    response = client.get(url, headers=normal_user_token_headers)
    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True


def test_place_order(
    client: TestClient,
    db: Session,
    normal_user_token_headers: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    credential = _create_credential(db, "extended")

    async def fake_place_order(credential_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert UUID(credential_id) == credential.id
        assert payload["market"] == "BTC-USD"
        assert payload["side"] == "buy"
        return {"ok": True, "order": {"id": "order-1"}}

    monkeypatch.setattr("app.api.routes.accounts.place_order", fake_place_order)

    response = client.post(
        f"{settings.API_V1_STR}/accounts/{credential.id}/orders",
        headers=normal_user_token_headers,
        json={
            "market": "BTC-USD",
            "side": "buy",
            "order_type": "limit",
            "price": "50000",
            "size": "0.01",
            "time_in_force": "gtc",
        },
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["order"]["id"] == "order-1"


def test_close_position(
    client: TestClient,
    db: Session,
    normal_user_token_headers: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    credential = _create_credential(db, "ethereal")

    async def fake_close_position(
        credential_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        assert UUID(credential_id) == credential.id
        assert payload["market"] == "BTC-USD"
        return {"ok": True, "order": {"id": "close-1"}}

    monkeypatch.setattr("app.api.routes.accounts.close_position", fake_close_position)

    response = client.post(
        f"{settings.API_V1_STR}/accounts/{credential.id}/positions/close",
        headers=normal_user_token_headers,
        json={"market": "BTC-USD"},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["order"]["id"] == "close-1"
