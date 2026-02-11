from collections.abc import Generator
import os

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, delete

from app.core.config import settings
from app.core.db import engine, init_db
from app.main import app
from app.models import Item, User
from app.api import deps
from tests.utils.user import authentication_token_from_email
from tests.utils.utils import get_superuser_token_headers


def _allow_destructive_test_cleanup() -> bool:
    # Protect local/dev data when tests are accidentally run against the shared app DB.
    if os.getenv("PYTEST_DESTRUCTIVE_CLEANUP") == "1":
        return True
    db_name = (settings.POSTGRES_DB or "").strip().lower()
    return db_name in {"test", "app_test", "postgres_test"}


@pytest.fixture(scope="session", autouse=True)
def _disable_privy_auth() -> Generator[None, None, None]:
    # Tests use local JWTs; disable Privy auth to avoid JWKS lookups.
    settings.PRIVY_AUDIENCE = ""
    settings.PRIVY_JWKS_URL = None
    settings.PRIVY_VERIFICATION_KEY = None
    yield


@pytest.fixture(scope="session", autouse=True)
def db() -> Generator[Session, None, None]:
    with Session(engine) as session:
        init_db(session)
        yield session
        if _allow_destructive_test_cleanup():
            statement = delete(Item)
            session.execute(statement)
            statement = delete(User)
            session.execute(statement)
            session.commit()


@pytest.fixture(scope="module")
def client() -> Generator[TestClient, None, None]:
    app.dependency_overrides[deps.get_current_privy_user] = deps.get_current_user
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture(scope="module")
def superuser_token_headers(client: TestClient) -> dict[str, str]:
    return get_superuser_token_headers(client)


@pytest.fixture(scope="module")
def normal_user_token_headers(client: TestClient, db: Session) -> dict[str, str]:
    return authentication_token_from_email(
        client=client, email=settings.EMAIL_TEST_USER, db=db
    )
