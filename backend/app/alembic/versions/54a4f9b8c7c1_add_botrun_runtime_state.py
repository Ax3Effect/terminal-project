"""Add botrun runtime state

Revision ID: 54a4f9b8c7c1
Revises: 3c4d5e6f7a8b
Create Date: 2026-01-19 00:00:00.000000
"""

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = "54a4f9b8c7c1"
down_revision = "3c4d5e6f7a8b"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("botrun", sa.Column("runtime_state", sa.JSON(), nullable=False, server_default=sa.text("'{}'")))
    op.alter_column("botrun", "runtime_state", server_default=None)


def downgrade():
    op.drop_column("botrun", "runtime_state")
