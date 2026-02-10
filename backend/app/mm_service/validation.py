from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.exchanges.exceptions import AuthenticationError, ExchangeError, RateLimitError
from app.exchanges.ethereal import EtherealExchangeConnector
from app.exchanges.service import ExchangeService
from app.models import Exchange, ExchangeCredential


async def validate_credential(credential_id: uuid.UUID) -> dict[str, Any]:
    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if not credential:
            return {"ok": False, "reason": "credential_not_found", "is_temporary": False}
        exchange = session.get(Exchange, credential.exchange_id)
        if not exchange:
            return {"ok": False, "reason": "exchange_not_found", "is_temporary": False}

    service = ExchangeService()
    status = "error"
    reason: str | None = None
    detail: str | None = None
    is_temporary = False

    try:
        async with service.connector_for_credential(exchange.slug, credential) as connector:
            await connector.get_balances()
            if isinstance(connector, EtherealExchangeConnector):
                connector.assert_signing_ready()
        status = "valid"
    except AuthenticationError as exc:
        status = "invalid"
        reason = "invalid_credentials"
        if settings.ENVIRONMENT == "local" or settings.MM_BOT_DEBUG:
            detail = str(exc)
        if exchange.slug == "ethereal" and "subaccount" in str(exc).lower():
            reason = "subaccount_missing"
    except RateLimitError:
        status = "rate_limited"
        reason = "rate_limited"
        is_temporary = True
    except ExchangeError as exc:
        reason = str(exc) or "exchange_error"
    except Exception as exc:  # pragma: no cover - runtime guard
        reason = str(exc) or "unknown_error"

    with Session(engine) as session:
        credential = session.get(ExchangeCredential, credential_id)
        if credential:
            credential.validation_status = status
            credential.validation_error = reason
            credential.updated_at = datetime.now(timezone.utc)
            if status == "valid":
                credential.last_validated_at = datetime.now(timezone.utc)
            session.add(credential)
            session.commit()

    ok = status == "valid"
    payload: dict[str, Any] = {
        "ok": ok,
        "reason": reason,
        "detail": detail,
        "exchange_code": None,
        "is_temporary": is_temporary,
    }
    if is_temporary:
        payload["retry_after_seconds"] = 30
    return payload
