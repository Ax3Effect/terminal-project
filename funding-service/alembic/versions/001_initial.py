"""initial schema with hypertable

Revision ID: 001
Revises:
Create Date: 2026-02-04
"""

from alembic import op
import sqlalchemy as sa

revision = "001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE;")

    op.create_table(
        "exchanges",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("slug", sa.String(50), unique=True, nullable=False),
        sa.Column("display_name", sa.String(100), nullable=False),
        sa.Column("funding_interval_h", sa.Integer, server_default="8"),
        sa.Column("active", sa.Boolean, server_default="true"),
    )

    op.create_table(
        "symbols",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(30), unique=True, nullable=False),
        sa.Column("base_asset", sa.String(10), nullable=False),
    )

    op.create_table(
        "funding_rates",
        sa.Column("timestamp", sa.DateTime(timezone=True), nullable=False),
        sa.Column("exchange_id", sa.Integer, sa.ForeignKey("exchanges.id"), nullable=False),
        sa.Column("symbol_id", sa.Integer, sa.ForeignKey("symbols.id"), nullable=False),
        sa.Column("rate", sa.Float, nullable=False),
        sa.PrimaryKeyConstraint("timestamp", "exchange_id", "symbol_id"),
    )

    op.execute("SELECT create_hypertable('funding_rates', 'timestamp');")

    op.create_index(
        "idx_fr_exchange_symbol",
        "funding_rates",
        ["exchange_id", "symbol_id", sa.text("timestamp DESC")],
    )

    op.execute("""
        ALTER TABLE funding_rates SET (
            timescaledb.compress,
            timescaledb.compress_segmentby = 'exchange_id, symbol_id'
        );
    """)
    op.execute("SELECT add_compression_policy('funding_rates', INTERVAL '30 days');")

    # Seed exchanges
    op.execute("""
        INSERT INTO exchanges (slug, display_name, funding_interval_h)
        VALUES
            ('extended', 'Extended', 1),
            ('ethereal', 'Ethereal', 1);
    """)


def downgrade() -> None:
    op.drop_table("funding_rates")
    op.drop_table("symbols")
    op.drop_table("exchanges")
