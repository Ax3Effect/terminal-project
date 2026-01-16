import uuid
from typing import Any

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import MmBotError, validate_credential as validate_with_mm
from app.core.encryption import decrypt_secret, encrypt_secret
from app.exchanges.catalog import get_exchange_seed
from app.models import (
    Exchange,
    ExchangeCredential,
    ExchangeCredentialCreate,
    ExchangeCredentialPublic,
    Message,
)

router = APIRouter(prefix="/keys", tags=["keys"])


def _mask_secret(value: str | None) -> str | None:
    if not value:
        return None
    if len(value) <= 8:
        return "*" * len(value)
    return f"{value[:4]}...{value[-4:]}"


def _get_or_create_exchange(session: SessionDep, slug: str) -> Exchange:
    exchange = session.exec(select(Exchange).where(Exchange.slug == slug)).first()
    if exchange:
        return exchange
    seed = get_exchange_seed(slug)
    if seed is None:
        raise HTTPException(status_code=404, detail="Unknown exchange")
    exchange = Exchange(
        slug=seed["slug"],
        name=seed["name"],
        status=seed["status"],
        base_url=seed["base_url"],
    )
    session.add(exchange)
    session.commit()
    session.refresh(exchange)
    return exchange


@router.get("", response_model=list[ExchangeCredentialPublic])
def list_credentials(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[ExchangeCredentialPublic]:
    statement = (
        select(ExchangeCredential, Exchange)
        .join(Exchange, Exchange.id == ExchangeCredential.exchange_id)
        .where(ExchangeCredential.user_id == current_user.id)
    )
    results = session.exec(statement).all()
    response: list[ExchangeCredentialPublic] = []
    for credential, exchange in results:
        decrypted_key = decrypt_secret(credential.api_key_encrypted)
        response.append(
            ExchangeCredentialPublic(
                id=credential.id,
                exchange_id=credential.exchange_id,
                exchange_slug=exchange.slug,
                label=credential.label,
                api_key_hint=_mask_secret(decrypted_key),
                last_validated_at=credential.last_validated_at,
                validation_status=credential.validation_status,
                validation_error=credential.validation_error,
                created_at=credential.created_at,
            )
        )
    return response


@router.post("", response_model=ExchangeCredentialPublic)
def create_credential(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    credential_in: ExchangeCredentialCreate,
) -> ExchangeCredentialPublic:
    exchange = _get_or_create_exchange(session, credential_in.exchange_slug)
    encrypted_api_key = encrypt_secret(credential_in.api_key)
    encrypted_api_secret = encrypt_secret(credential_in.api_secret)
    encrypted_passphrase = encrypt_secret(credential_in.passphrase)
    encrypted_public_key = encrypt_secret(credential_in.public_key)
    encrypted_private_key = encrypt_secret(credential_in.private_key)
    extra = credential_in.extra or {}
    credential = ExchangeCredential(
        exchange_id=exchange.id,
        user_id=current_user.id,
        label=credential_in.label,
        api_key_encrypted=encrypted_api_key or "",
        api_secret_encrypted=encrypted_api_secret,
        passphrase_encrypted=encrypted_passphrase,
        public_key_encrypted=encrypted_public_key,
        private_key_encrypted=encrypted_private_key,
        vault=credential_in.vault,
        extra=extra,
    )
    session.add(credential)
    session.commit()
    session.refresh(credential)
    return ExchangeCredentialPublic(
        id=credential.id,
        exchange_id=exchange.id,
        exchange_slug=exchange.slug,
        label=credential.label,
        api_key_hint=_mask_secret(credential_in.api_key),
        last_validated_at=credential.last_validated_at,
        validation_status=credential.validation_status,
        validation_error=credential.validation_error,
        created_at=credential.created_at,
    )


@router.delete("/{credential_id}", response_model=Message)
def delete_credential(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    credential_id: uuid.UUID,
) -> Message:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    session.delete(credential)
    session.commit()
    return Message(message="Credential deleted")


@router.post("/{credential_id}/validate")
async def validate_credential(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    credential_id: uuid.UUID,
) -> dict[str, Any]:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential:
        raise HTTPException(status_code=404, detail="Credential not found")
    if credential.user_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not enough permissions")
    exchange = session.get(Exchange, credential.exchange_id)
    if exchange is None:
        raise HTTPException(status_code=404, detail="Exchange not found")
    missing: list[str] = []
    if exchange.slug == "extended":
        if not decrypt_secret(credential.api_key_encrypted):
            missing.append("api_key")
        if not decrypt_secret(credential.public_key_encrypted):
            missing.append("public_key")
        if not decrypt_secret(credential.private_key_encrypted):
            missing.append("private_key")
        if credential.vault is None:
            missing.append("vault")
    if missing:
        return {"ok": False, "missing": missing}
    try:
        validation = await validate_with_mm(str(credential.id))
    except MmBotError:
        validation = {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}
    return {"ok": bool(validation.get("ok")), "missing": [], "validation": validation}
