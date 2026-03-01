from collections.abc import Generator
from datetime import datetime, timezone
import logging
import re
import secrets
from typing import Annotated, Any

import jwt
from email_validator import EmailNotValidError, validate_email
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from jwt.exceptions import InvalidTokenError
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app.core import security
from app.core.config import settings
from app.core.db import engine
from app.core.privy import PrivyTokenError, decode_privy_jwt
from app.models import TokenPayload, User
from app.referrals import normalize_referral_code

logger = logging.getLogger(__name__)

reusable_oauth2 = OAuth2PasswordBearer(
    tokenUrl=f"{settings.API_V1_STR}/login/access-token"
)


def get_db() -> Generator[Session, None, None]:
    with Session(engine) as session:
        yield session


SessionDep = Annotated[Session, Depends(get_db)]
TokenDep = Annotated[str, Depends(reusable_oauth2)]


def resolve_user_from_token(
    session: Session, token: str, *, referral_code: str | None = None
) -> User:
    privy_user = _try_get_privy_user(session, token, referral_code)
    if privy_user:
        if not privy_user.is_active:
            raise HTTPException(status_code=400, detail="Inactive user")
        return privy_user
    try:
        payload = jwt.decode(
            token, settings.SECRET_KEY, algorithms=[security.ALGORITHM]
        )
        token_data = TokenPayload(**payload)
    except (InvalidTokenError, ValidationError):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Could not validate credentials",
        )
    user = session.get(User, token_data.sub)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if not user.is_active:
        raise HTTPException(status_code=400, detail="Inactive user")
    return user


def get_current_user(session: SessionDep, token: TokenDep, request: Request) -> User:
    referral_code = _extract_referral_code_from_request(request)
    return resolve_user_from_token(session, token, referral_code=referral_code)


CurrentUser = Annotated[User, Depends(get_current_user)]


def get_current_active_superuser(current_user: CurrentUser) -> User:
    if not current_user.is_superuser:
        raise HTTPException(
            status_code=403, detail="The user doesn't have enough privileges"
        )
    return current_user


def _privy_enabled() -> bool:
    if not settings.PRIVY_AUDIENCE:
        return False
    if not (settings.PRIVY_VERIFICATION_KEY or settings.PRIVY_JWKS_URL):
        return False
    return True


def _try_get_privy_user(
    session: SessionDep,
    token: str,
    referral_code: str | None = None,
) -> User | None:
    if not _privy_enabled():
        return None
    try:
        payload = decode_privy_jwt(token)
    except PrivyTokenError:
        return None
    return _get_or_create_privy_user(
        session,
        payload,
        referral_code=referral_code,
    )


def _normalize_privy_email(payload: dict[str, Any]) -> str | None:
    email = payload.get("email")
    if isinstance(email, dict):
        email = email.get("address")
    if isinstance(email, str) and email:
        return email
    user = payload.get("user")
    if isinstance(user, dict):
        user_email = user.get("email")
        if isinstance(user_email, dict):
            return user_email.get("address")
        if isinstance(user_email, str):
            return user_email
    return None


def _normalize_privy_name(payload: dict[str, Any]) -> str | None:
    name = payload.get("name")
    if isinstance(name, str) and name:
        return name
    user = payload.get("user")
    if isinstance(user, dict):
        profile = user.get("profile")
        if isinstance(profile, dict):
            display_name = profile.get("name")
            if isinstance(display_name, str):
                return display_name
    return None


def _derive_privy_email(external_id: str) -> str:
    safe_local = re.sub(r"[^a-zA-Z0-9._+-]", "-", external_id).strip("-._+")
    if not safe_local:
        safe_local = secrets.token_hex(8)
    return f"{safe_local}@privy.terminal.xyz"


def _email_is_valid(email: str) -> bool:
    try:
        validate_email(email, check_deliverability=False)
    except EmailNotValidError:
        return False
    return True


def _extract_referral_code_from_request(request: Request) -> str | None:
    raw = request.headers.get("x-referral-code")
    if not raw:
        return None
    normalized = normalize_referral_code(raw)
    if normalized is None:
        return None
    return normalized


def _attach_referrer_if_eligible(
    session: Session,
    user: User,
    referral_code: str | None,
) -> User:
    normalized = normalize_referral_code(referral_code)
    if normalized is None:
        return user
    if user.referred_by_user_id:
        return user

    referrer = session.exec(
        select(User).where(User.referral_code == normalized)
    ).first()
    if not referrer:
        logger.info("Referral code not found during auth attach")
        return user
    if referrer.id == user.id:
        logger.info("Self-referral attach skipped")
        return user

    user.referred_by_user_id = referrer.id
    user.referred_at = datetime.now(timezone.utc)
    session.add(user)
    session.commit()
    session.refresh(user)
    return user


def _get_or_create_privy_user(
    session: Session,
    payload: dict[str, Any],
    referral_code: str | None = None,
) -> User:
    external_id = payload.get("sub")
    if not external_id or not isinstance(external_id, str):
        raise HTTPException(status_code=403, detail="Invalid Privy token subject")
    statement = select(User).where(User.external_id == external_id)
    user = session.exec(statement).first()
    email = _normalize_privy_email(payload)
    if email and not _email_is_valid(email):
        email = None
    full_name = _normalize_privy_name(payload)
    if user:
        update_fields: dict[str, Any] = {}
        if email and user.email != email:
            update_fields["email"] = email
        if full_name and user.full_name != full_name:
            update_fields["full_name"] = full_name
        if user.auth_provider == "privy" and user.email and not _email_is_valid(user.email):
            update_fields["email"] = _derive_privy_email(external_id)
        if update_fields:
            user.sqlmodel_update(update_fields)
            session.add(user)
            session.commit()
            session.refresh(user)
        return _attach_referrer_if_eligible(session, user, referral_code)

    if email:
        email_statement = select(User).where(User.email == email)
        email_user = session.exec(email_statement).first()
        if email_user:
            email_user.external_id = external_id
            email_user.auth_provider = "privy"
            if full_name and email_user.full_name != full_name:
                email_user.full_name = full_name
            session.add(email_user)
            session.commit()
            session.refresh(email_user)
            return _attach_referrer_if_eligible(session, email_user, referral_code)

    derived_email = email or _derive_privy_email(external_id)
    random_password = security.get_password_hash(secrets.token_urlsafe(32))
    user = User(
        email=derived_email,
        hashed_password=random_password,
        auth_provider="privy",
        external_id=external_id,
        full_name=full_name,
        is_active=True,
    )
    session.add(user)
    try:
        session.commit()
        session.refresh(user)
        return _attach_referrer_if_eligible(session, user, referral_code)
    except IntegrityError as exc:
        # This can happen if multiple requests race to create the same Privy user.
        # Treat it as "get existing" rather than failing the request.
        session.rollback()

        # Only auto-recover unique violations; for other integrity errors re-raise.
        pgcode = getattr(getattr(exc, "orig", None), "pgcode", None)
        if pgcode not in (None, "23505"):
            raise

        existing = session.exec(
            select(User).where(User.external_id == external_id)
        ).first()
        if not existing:
            existing = session.exec(
                select(User).where(User.email == derived_email)
            ).first()
        if not existing:
            raise

        update_fields: dict[str, Any] = {}
        if existing.auth_provider != "privy":
            update_fields["auth_provider"] = "privy"
        if existing.external_id != external_id:
            update_fields["external_id"] = external_id
        if full_name and existing.full_name != full_name:
            update_fields["full_name"] = full_name
        if update_fields:
            existing.sqlmodel_update(update_fields)
            session.add(existing)
            session.commit()
            session.refresh(existing)
        return _attach_referrer_if_eligible(session, existing, referral_code)


def get_current_privy_user(session: SessionDep, token: TokenDep, request: Request) -> User:
    if not _privy_enabled():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Privy authentication is not configured",
        )
    try:
        payload = decode_privy_jwt(token)
    except PrivyTokenError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc
    referral_code = _extract_referral_code_from_request(request)
    user = _get_or_create_privy_user(
        session,
        payload,
        referral_code=referral_code,
    )
    if not user.is_active:
        raise HTTPException(status_code=400, detail="Inactive user")
    return user


CurrentPrivyUser = Annotated[User, Depends(get_current_privy_user)]
