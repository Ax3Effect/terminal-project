"""add exchange_symbols table for max_leverage

Revision ID: 004
Revises: 003
Create Date: 2026-02-04
"""

import sqlalchemy as sa
from alembic import op

revision = "004"
down_revision = "003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "exchange_symbols",
        sa.Column("exchange_id", sa.Integer, sa.ForeignKey("exchanges.id"), primary_key=True),
        sa.Column("symbol_id", sa.Integer, sa.ForeignKey("symbols.id"), primary_key=True),
        sa.Column("max_leverage", sa.Float),
    )


def downgrade() -> None:
    op.drop_table("exchange_symbols")
