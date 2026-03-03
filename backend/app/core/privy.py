from __future__ import annotations

from typing import Any

import jwt
from jwt import PyJWKClient, PyJWKClientError

from app.core.config import settings


class PrivyTokenError(ValueError):
    pass


def _get_jwks_client() -> PyJWKClient:
    if not settings.PRIVY_JWKS_URL:
        raise PrivyTokenError("PRIVY_JWKS_URL is not configured")
    return PyJWKClient(str(settings.PRIVY_JWKS_URL))


def _get_signing_key(token: str) -> Any:
    if settings.PRIVY_VERIFICATION_KEY:
        return settings.PRIVY_VERIFICATION_KEY.replace("\\n", "\n")
    jwks_client = _get_jwks_client()
    return jwks_client.get_signing_key_from_jwt(token).key


def decode_privy_jwt(token: str) -> dict[str, Any]:
    issuer = settings.PRIVY_ISSUER or "privy.io"
    if not settings.PRIVY_AUDIENCE:
        raise PrivyTokenError("PRIVY_AUDIENCE is not configured")
    try:
        signing_key = _get_signing_key(token)
        return jwt.decode(
            token,
            signing_key,
            algorithms=["ES256"],
            issuer=issuer,
            audience=settings.PRIVY_AUDIENCE,
        )
    except (jwt.PyJWTError, PyJWKClientError) as exc:
        raise PrivyTokenError("Invalid Privy token") from exc
