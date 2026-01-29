"""Add equity snapshots

Revision ID: 6d7b1c2e4f9a
Revises: 4f2c7d9b3a1e
Create Date: 2026-01-29 00:00:00.000000

"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = "6d7b1c2e4f9a"
down_revision = "4f2c7d9b3a1e"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "equitysnapshot",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("strategy_id", sa.UUID(), nullable=False),
        sa.Column("credential_id", sa.UUID(), nullable=False),
        sa.Column("realized_pnl", sa.Numeric(36, 18), nullable=True),
        sa.Column("unrealized_pnl", sa.Numeric(36, 18), nullable=True),
        sa.Column("equity", sa.Numeric(36, 18), nullable=True),
        sa.Column("timestamp", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["credential_id"], ["exchangecredential.id"], ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["strategy_id"], ["strategy.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_equitysnapshot_strategy_timestamp",
        "equitysnapshot",
        ["strategy_id", "timestamp"],
        unique=False,
    )


def downgrade():
    op.drop_index("ix_equitysnapshot_strategy_timestamp", table_name="equitysnapshot")
    op.drop_table("equitysnapshot")
