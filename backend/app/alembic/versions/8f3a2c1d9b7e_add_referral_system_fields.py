"""Add referral system fields to user

Revision ID: 8f3a2c1d9b7e
Revises: 6d7b1c2e4f9a
Create Date: 2026-02-25 00:00:00.000000

"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = "8f3a2c1d9b7e"
down_revision = "6d7b1c2e4f9a"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "user",
        sa.Column("referral_code", sa.String(length=24), nullable=True),
    )
    op.add_column(
        "user",
        sa.Column("referred_by_user_id", sa.UUID(), nullable=True),
    )
    op.add_column(
        "user",
        sa.Column("referred_at", sa.DateTime(), nullable=True),
    )
    op.create_index(
        op.f("ix_user_referral_code"),
        "user",
        ["referral_code"],
        unique=True,
    )
    op.create_index(
        op.f("ix_user_referred_by_user_id"),
        "user",
        ["referred_by_user_id"],
        unique=False,
    )
    op.create_foreign_key(
        "fk_user_referred_by_user_id_user",
        "user",
        "user",
        ["referred_by_user_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade():
    op.drop_constraint(
        "fk_user_referred_by_user_id_user",
        "user",
        type_="foreignkey",
    )
    op.drop_index(op.f("ix_user_referred_by_user_id"), table_name="user")
    op.drop_index(op.f("ix_user_referral_code"), table_name="user")
    op.drop_column("user", "referred_at")
    op.drop_column("user", "referred_by_user_id")
    op.drop_column("user", "referral_code")
