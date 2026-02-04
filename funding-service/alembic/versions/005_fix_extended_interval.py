"""fix extended funding interval from 8h to 1h

Revision ID: 005
Revises: 004
Create Date: 2026-02-04
"""

from alembic import op

revision = "005"
down_revision = "004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        UPDATE exchanges
        SET funding_interval_h = 1
        WHERE slug = 'extended';
    """)


def downgrade() -> None:
    op.execute("""
        UPDATE exchanges
        SET funding_interval_h = 8
        WHERE slug = 'extended';
    """)
