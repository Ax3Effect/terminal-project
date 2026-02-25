import re

REFERRAL_CODE_RE = re.compile(r"^[A-Z0-9_-]{4,24}$")


def normalize_referral_code(value: str | None) -> str | None:
    if not value:
        return None
    normalized = value.strip().upper()
    if not REFERRAL_CODE_RE.fullmatch(normalized):
        return None
    return normalized
