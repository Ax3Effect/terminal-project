import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient
from jwt import PyJWKClientError
from sqlmodel import Session, select

from app.core.config import settings
from app.models import Exchange, ExchangeCredential
from tests.utils.user import create_random_user


def _token_from_headers(headers: dict[str, str]) -> str:
    return headers["Authorization"].split(" ", 1)[1]


def test_market_data_websocket_accepts_valid_token(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    token = _token_from_headers(normal_user_token_headers)

    with client.websocket_connect(
        f"{settings.API_V1_STR}/ws/market-data?token={token}"
    ) as websocket:
        websocket.send_json({"type": "ping"})
        assert websocket.receive_json() == {"type": "pong"}


def test_trading_websocket_accepts_valid_token(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    token = _token_from_headers(normal_user_token_headers)

    with client.websocket_connect(
        f"{settings.API_V1_STR}/ws/trading?token={token}"
    ) as websocket:
        websocket.send_json({"type": "ping"})
        assert websocket.receive_json() == {"type": "pong"}


def test_trading_websocket_falls_back_to_local_jwt_when_privy_lookup_fails(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    token = _token_from_headers(normal_user_token_headers)

    with (
        patch.object(settings, "PRIVY_AUDIENCE", "test-audience"),
        patch.object(settings, "PRIVY_JWKS_URL", "https://example.invalid/jwks.json"),
        patch(
            "app.core.privy._get_signing_key",
            side_effect=PyJWKClientError("missing signing key"),
        ),
    ):
        with client.websocket_connect(
            f"{settings.API_V1_STR}/ws/trading?token={token}"
        ) as websocket:
            websocket.send_json({"type": "ping"})
            assert websocket.receive_json() == {"type": "pong"}


def test_trading_websocket_rejects_unknown_credential_subscription(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    token = _token_from_headers(normal_user_token_headers)

    with client.websocket_connect(
        f"{settings.API_V1_STR}/ws/trading?token={token}"
    ) as websocket:
        websocket.send_json(
            {"type": "subscribe", "credential_id": str(uuid.uuid4())}
        )
        assert websocket.receive_json() == {
            "type": "error",
            "message": "Credential not found",
        }


def test_trading_websocket_rejects_other_users_credential_subscription(
    client: TestClient,
    db: Session,
    normal_user_token_headers: dict[str, str],
) -> None:
    other_user = create_random_user(db)
    exchange = db.exec(select(Exchange).where(Exchange.slug == "extended")).first()
    assert exchange is not None
    credential = ExchangeCredential(
        exchange_id=exchange.id,
        user_id=other_user.id,
        label="Other User Extended",
        api_key_encrypted="x",
    )
    db.add(credential)
    db.commit()
    db.refresh(credential)

    token = _token_from_headers(normal_user_token_headers)
    with client.websocket_connect(
        f"{settings.API_V1_STR}/ws/trading?token={token}"
    ) as websocket:
        websocket.send_json(
            {"type": "subscribe", "credential_id": str(credential.id)}
        )
        assert websocket.receive_json() == {
            "type": "error",
            "message": "Not enough permissions",
        }
