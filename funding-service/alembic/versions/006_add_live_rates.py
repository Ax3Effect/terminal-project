"""add live_rates table

Revision ID: 006
Revises: 005
Create Date: 2026-02-04
"""

import sqlalchemy as sa
from alembic import op

revision = "006"
down_revision = "005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "live_rates",
        sa.Column("exchange_id", sa.Integer, sa.ForeignKey("exchanges.id"), primary_key=True),
        sa.Column("symbol_id", sa.Integer, sa.ForeignKey("symbols.id"), primary_key=True),
        sa.Column("rate", sa.Float, nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("live_rates")
