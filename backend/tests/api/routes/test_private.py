import uuid

from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.core.config import settings
from app.models import User


def test_create_user(client: TestClient, db: Session) -> None:
    email = f"pollo-{uuid.uuid4().hex[:8]}@listo.com"
    r = client.post(
        f"{settings.API_V1_STR}/private/users/",
        json={
            "email": email,
            "password": "password123",
            "full_name": "Pollo Listo",
        },
    )

    assert r.status_code == 200

    data = r.json()

    user = db.exec(select(User).where(User.id == data["id"])).first()

    assert user
    assert user.email == email
    assert user.full_name == "Pollo Listo"


def test_create_user_duplicate_email_returns_400(client: TestClient) -> None:
    email = f"duplicate-{uuid.uuid4().hex[:8]}@listo.com"
    payload = {
        "email": email,
        "password": "password123",
        "full_name": "Dup User",
    }

    first = client.post(f"{settings.API_V1_STR}/private/users/", json=payload)
    assert first.status_code == 200

    second = client.post(f"{settings.API_V1_STR}/private/users/", json=payload)
    assert second.status_code == 400
    assert second.json()["detail"] == "The user with this email already exists in the system."
