"""add canonical and multiplier to symbols

Revision ID: 002
Revises: 001
Create Date: 2026-02-04
"""

from alembic import op
import sqlalchemy as sa

revision = "002"
down_revision = "001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("symbols", sa.Column("canonical", sa.String(30), nullable=True))
    op.add_column(
        "symbols",
        sa.Column("multiplier", sa.Float, server_default="1.0", nullable=False),
    )
    # Backfill: canonical = base_asset for all existing rows
    op.execute("UPDATE symbols SET canonical = base_asset WHERE canonical IS NULL;")
    op.alter_column("symbols", "canonical", nullable=False)


def downgrade() -> None:
    op.drop_column("symbols", "multiplier")
    op.drop_column("symbols", "canonical")
