"""Add mm bot schema fields

Revision ID: 3c4d5e6f7a8b
Revises: 7c2f4b5f1c9a
Create Date: 2026-01-12 00:00:00.000000

"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = "3c4d5e6f7a8b"
down_revision = "7c2f4b5f1c9a"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "exchangecredential",
        sa.Column("validation_status", sa.String(length=32), nullable=True),
    )
    op.add_column(
        "exchangecredential",
        sa.Column("validation_error", sa.String(length=255), nullable=True),
    )

    op.add_column(
        "strategy",
        sa.Column("strategy_type", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "strategy",
        sa.Column("credential_id", sa.UUID(), nullable=True),
    )
    op.create_foreign_key(
        "fk_strategy_credential_id_exchangecredential",
        "strategy",
        "exchangecredential",
        ["credential_id"],
        ["id"],
        ondelete="SET NULL",
    )

    op.add_column(
        "botrun",
        sa.Column("worker_id", sa.String(length=64), nullable=True),
    )

    op.create_table(
        "strategyleg",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("strategy_id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("credential_id", sa.UUID(), nullable=True),
        sa.Column("market", sa.String(length=64), nullable=True),
        sa.Column("role", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["strategy_id"], ["strategy.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["credential_id"],
            ["exchangecredential.id"],
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id"),
    )


def downgrade():
    op.drop_table("strategyleg")
    op.drop_column("botrun", "worker_id")
    op.drop_constraint(
        "fk_strategy_credential_id_exchangecredential",
        "strategy",
        type_="foreignkey",
    )
    op.drop_column("strategy", "credential_id")
    op.drop_column("strategy", "strategy_type")
    op.drop_column("exchangecredential", "validation_error")
    op.drop_column("exchangecredential", "validation_status")
