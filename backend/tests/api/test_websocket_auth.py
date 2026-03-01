from fastapi.testclient import TestClient

from app.core.config import settings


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
