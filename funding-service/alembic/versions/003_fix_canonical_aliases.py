"""fix canonical values using asset_map aliases

Revision ID: 003
Revises: 002
Create Date: 2026-02-04
"""

from alembic import op

revision = "003"
down_revision = "002"
branch_labels = None
depends_on = None

# Same aliases as app/asset_map.py
ALIASES = {
    "1000000MOG": ("MOG", 1_000_000),
    "1000BONK":   ("BONK", 1000),
    "1000PEPE":   ("PEPE", 1000),
    "1000SHIB":   ("SHIB", 1000),
    "kPEPE":      ("PEPE", 1000),
    "LIGHT":      ("LIT", 1),
    "FOUR":       ("4", 1),
}


def upgrade() -> None:
    for base_asset, (canonical, multiplier) in ALIASES.items():
        op.execute(
            f"UPDATE symbols SET canonical = '{canonical}', multiplier = {multiplier} "
            f"WHERE base_asset = '{base_asset}';"
        )


def downgrade() -> None:
    # Revert to canonical = base_asset, multiplier = 1
    for base_asset in ALIASES:
        op.execute(
            f"UPDATE symbols SET canonical = '{base_asset}', multiplier = 1.0 "
            f"WHERE base_asset = '{base_asset}';"
        )
