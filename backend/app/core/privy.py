from __future__ import annotations

from typing import Any

import jwt
from jwt import PyJWKClient

from app.core.config import settings


class PrivyTokenError(ValueError):
    pass


def _get_jwks_client() -> PyJWKClient:
    if not settings.PRIVY_JWKS_URL:
        raise PrivyTokenError("PRIVY_JWKS_URL is not configured")
    return PyJWKClient(str(settings.PRIVY_JWKS_URL))


def decode_privy_jwt(token: str) -> dict[str, Any]:
    if not settings.PRIVY_ISSUER:
        raise PrivyTokenError("PRIVY_ISSUER is not configured")
    if not settings.PRIVY_AUDIENCE:
        raise PrivyTokenError("PRIVY_AUDIENCE is not configured")
    jwks_client = _get_jwks_client()
    signing_key = jwks_client.get_signing_key_from_jwt(token)
    try:
        return jwt.decode(
            token,
            signing_key.key,
            algorithms=["RS256"],
            issuer=settings.PRIVY_ISSUER,
            audience=settings.PRIVY_AUDIENCE,
        )
    except jwt.PyJWTError as exc:
        raise PrivyTokenError("Invalid Privy token") from exc
