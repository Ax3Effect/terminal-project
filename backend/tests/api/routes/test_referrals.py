import uuid

from fastapi.testclient import TestClient
from sqlmodel import Session

from app.core.config import settings
from tests.utils.user import authentication_token_from_email
from tests.utils.utils import random_email


def test_get_referral_me_returns_default(
    client: TestClient,
    normal_user_token_headers: dict[str, str],
) -> None:
    response = client.get(
        f"{settings.API_V1_STR}/referrals/me",
        headers=normal_user_token_headers,
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["referral_code"] is None
    assert payload["can_set_referral_code"] is True
    assert payload["referred_users"] == []


def test_set_referral_code_only_once(
    client: TestClient,
    db: Session,
) -> None:
    headers = authentication_token_from_email(
        client=client,
        email=random_email(),
        db=db,
    )
    code = f"cent-{uuid.uuid4().hex[:8]}"

    first = client.post(
        f"{settings.API_V1_STR}/referrals/code",
        json={"code": code},
        headers=headers,
    )
    assert first.status_code == 201
    first_payload = first.json()
    assert first_payload["referral_code"] == code.upper()
    assert first_payload["can_set_referral_code"] is False

    second = client.post(
        f"{settings.API_V1_STR}/referrals/code",
        json={"code": "DIFFERENT_CODE"},
        headers=headers,
    )
    assert second.status_code == 409
    assert second.json()["detail"] == "Referral code can only be set once"


def test_referral_code_is_unique_case_insensitive(
    client: TestClient,
    db: Session,
) -> None:
    headers_a = authentication_token_from_email(
        client=client,
        email=random_email(),
        db=db,
    )
    headers_b = authentication_token_from_email(
        client=client,
        email=random_email(),
        db=db,
    )
    code = f"ref_{uuid.uuid4().hex[:6]}"

    first = client.post(
        f"{settings.API_V1_STR}/referrals/code",
        json={"code": code},
        headers=headers_a,
    )
    assert first.status_code == 201

    second = client.post(
        f"{settings.API_V1_STR}/referrals/code",
        json={"code": code.lower()},
        headers=headers_b,
    )
    assert second.status_code == 409
    assert second.json()["detail"] == "Referral code already taken"
