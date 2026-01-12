import base64
import hashlib
import os
from typing import Final

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.core.config import settings

_NONCE_BYTES: Final[int] = 12
_KEY_BYTES: Final[int] = 32


def _derive_fallback_key() -> bytes:
    return hashlib.sha256(settings.SECRET_KEY.encode("utf-8")).digest()


def _load_key() -> bytes:
    key_b64 = settings.CREDENTIAL_ENCRYPTION_KEY
    if not key_b64:
        return _derive_fallback_key()
    try:
        key = base64.urlsafe_b64decode(key_b64.encode("utf-8"))
    except ValueError as exc:
        raise ValueError("CREDENTIAL_ENCRYPTION_KEY must be base64url-encoded") from exc
    if len(key) != _KEY_BYTES:
        raise ValueError("CREDENTIAL_ENCRYPTION_KEY must decode to 32 bytes")
    return key


def encrypt_secret(plaintext: str | None) -> str | None:
    if plaintext is None:
        return None
    key = _load_key()
    aesgcm = AESGCM(key)
    nonce = os.urandom(_NONCE_BYTES)
    ciphertext = aesgcm.encrypt(nonce, plaintext.encode("utf-8"), None)
    payload = nonce + ciphertext
    return base64.urlsafe_b64encode(payload).decode("utf-8")


def decrypt_secret(token: str | None) -> str | None:
    if token is None:
        return None
    key = _load_key()
    aesgcm = AESGCM(key)
    payload = base64.urlsafe_b64decode(token.encode("utf-8"))
    nonce = payload[:_NONCE_BYTES]
    ciphertext = payload[_NONCE_BYTES:]
    plaintext = aesgcm.decrypt(nonce, ciphertext, None)
    return plaintext.decode("utf-8")
