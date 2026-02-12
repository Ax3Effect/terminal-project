import uuid
from datetime import datetime, timezone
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
    ExchangeCredentialUpdate,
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
async def list_credentials(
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
        # Backfill stale/null validation state so /keys does not stay "Pending"
        # when credentials are already working in active trading flows.
        raw_status = (credential.validation_status or "").strip().lower()
        if not raw_status or raw_status == "pending":
            try:
                await validate_with_mm(str(credential.id))
                session.refresh(credential)
            except MmBotError:
                # Keep existing pending state when validator service is temporarily unavailable.
                pass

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
    if exchange.slug == "ethereal":
        # Ethereal integration is mainnet-only.
        extra = {**extra, "network": "mainnet"}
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
    if exchange.slug == "ethereal":
        if not decrypt_secret(credential.public_key_encrypted):
            missing.append("address")
        if not decrypt_secret(credential.private_key_encrypted):
            missing.append("private_key")
    if missing:
        credential.last_validated_at = datetime.now(timezone.utc)
        credential.validation_status = "invalid"
        credential.validation_error = f"Missing: {', '.join(missing)}"
        session.add(credential)
        session.commit()
        session.refresh(credential)
        return {
            "ok": False,
            "missing": missing,
            "credential": ExchangeCredentialPublic(
                id=credential.id,
                exchange_id=credential.exchange_id,
                exchange_slug=exchange.slug,
                label=credential.label,
                api_key_hint=_mask_secret(decrypt_secret(credential.api_key_encrypted)),
                last_validated_at=credential.last_validated_at,
                validation_status=credential.validation_status,
                validation_error=credential.validation_error,
                created_at=credential.created_at,
            ),
        }
    try:
        validation = await validate_with_mm(str(credential.id))
    except MmBotError:
        validation = {"ok": False, "reason": "mm_bot_unavailable", "is_temporary": True}
    ok = bool(validation.get("ok"))
    credential.last_validated_at = datetime.now(timezone.utc)
    credential.validation_status = "valid" if ok else "invalid"
    error_message = None
    if not ok:
        error_message = validation.get("reason") or validation.get("error") or "Validation failed"
        if error_message == "mm_bot_unavailable":
            error_message = "MM bot unavailable"
        elif error_message == "subaccount_missing":
            error_message = (
                "No Ethereal subaccount found for this sender address. "
                "Run \"Link This Wallet\" on Ethereal and use the owner wallet address as sender."
            )
    credential.validation_error = error_message
    session.add(credential)
    session.commit()
    session.refresh(credential)
    return {
        "ok": ok,
        "missing": [],
        "validation": validation,
        "credential": ExchangeCredentialPublic(
            id=credential.id,
            exchange_id=credential.exchange_id,
            exchange_slug=exchange.slug,
            label=credential.label,
            api_key_hint=_mask_secret(decrypt_secret(credential.api_key_encrypted)),
            last_validated_at=credential.last_validated_at,
            validation_status=credential.validation_status,
            validation_error=credential.validation_error,
            created_at=credential.created_at,
        ),
    }


@router.patch("/{credential_id}", response_model=ExchangeCredentialPublic)
def update_credential(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    credential_id: uuid.UUID,
    credential_in: ExchangeCredentialUpdate,
) -> ExchangeCredentialPublic:
    credential = session.get(ExchangeCredential, credential_id)
    if not credential or credential.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Credential not found")
    exchange = session.get(Exchange, credential.exchange_id)
    if exchange is None:
        raise HTTPException(status_code=404, detail="Exchange not found")
    update_data = credential_in.model_dump(exclude_unset=True)
    credential.sqlmodel_update(update_data)
    credential.updated_at = datetime.now(timezone.utc)
    session.add(credential)
    session.commit()
    session.refresh(credential)
    return ExchangeCredentialPublic(
        id=credential.id,
        exchange_id=credential.exchange_id,
        exchange_slug=exchange.slug,
        label=credential.label,
        api_key_hint=_mask_secret(decrypt_secret(credential.api_key_encrypted)),
        last_validated_at=credential.last_validated_at,
        validation_status=credential.validation_status,
        validation_error=credential.validation_error,
        created_at=credential.created_at,
    )
