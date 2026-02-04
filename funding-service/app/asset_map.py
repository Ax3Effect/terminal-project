# base_asset (as received from exchange) -> (canonical, multiplier)
# If base_asset is not in the dict — canonical = base_asset, multiplier = 1.0
ALIASES: dict[str, tuple[str, float]] = {
    "1000000MOG": ("MOG", 1_000_000),
    "1000BONK":   ("BONK", 1000),
    "1000PEPE":   ("PEPE", 1000),
    "1000SHIB":   ("SHIB", 1000),
    "kPEPE":      ("PEPE", 1000),
    "LIGHT":      ("LIT", 1),
    "FOUR":       ("4", 1),
}


def resolve(base_asset: str) -> tuple[str, float]:
    """Return (canonical_name, multiplier) for a given base_asset."""
    return ALIASES.get(base_asset, (base_asset, 1.0))
