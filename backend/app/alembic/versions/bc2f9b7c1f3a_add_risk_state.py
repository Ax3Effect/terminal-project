"""Add risk state

Revision ID: bc2f9b7c1f3a
Revises: 54a4f9b8c7c1
Create Date: 2026-01-19 00:00:00.000000
"""

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = "bc2f9b7c1f3a"
down_revision = "54a4f9b8c7c1"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "riskstate",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("kill_switch", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("reason", sa.String(length=255), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.alter_column("riskstate", "kill_switch", server_default=None)


def downgrade():
    op.drop_table("riskstate")
