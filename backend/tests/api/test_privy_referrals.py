import uuid

from sqlmodel import Session

from app.api import deps
from app.core.security import get_password_hash
from app.models import User, UserCreate
from app import crud
from tests.utils.utils import random_email


def test_new_privy_user_attaches_referrer(db: Session) -> None:
    referrer = crud.create_user(
        session=db,
        user_create=UserCreate(email=random_email(), password="password123"),
    )
    referral_code = f"REF_{uuid.uuid4().hex[:10].upper()}"
    referrer.referral_code = referral_code
    db.add(referrer)
    db.commit()
    db.refresh(referrer)

    payload = {
        "sub": f"did:privy:{uuid.uuid4()}",
        "email": random_email(),
        "name": "Referred User",
    }
    created = deps._get_or_create_privy_user(
        db,
        payload,
        referral_code=referral_code.lower(),
    )

    assert created.referred_by_user_id == referrer.id
    assert created.referred_at is not None


def test_existing_privy_user_without_referrer_gets_attached(db: Session) -> None:
    referrer = crud.create_user(
        session=db,
        user_create=UserCreate(email=random_email(), password="password123"),
    )
    referral_code = f"REF_{uuid.uuid4().hex[:10].upper()}"
    referrer.referral_code = referral_code
    db.add(referrer)
    db.commit()
    db.refresh(referrer)

    external_id = f"did:privy:{uuid.uuid4()}"
    existing = User(
        email=random_email(),
        hashed_password=get_password_hash("password123"),
        auth_provider="privy",
        external_id=external_id,
        is_active=True,
    )
    db.add(existing)
    db.commit()
    db.refresh(existing)
    assert existing.referred_by_user_id is None

    payload = {
        "sub": external_id,
        "email": existing.email,
        "name": "Existing User",
    }
    attached = deps._get_or_create_privy_user(
        db,
        payload,
        referral_code=referral_code.lower(),
    )

    assert attached.id == existing.id
    assert attached.referred_by_user_id == referrer.id
    assert attached.referred_at is not None
