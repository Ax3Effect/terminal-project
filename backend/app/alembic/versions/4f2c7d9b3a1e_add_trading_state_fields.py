"""Add trading state fields

Revision ID: 4f2c7d9b3a1e
Revises: bc2f9b7c1f3a
Create Date: 2026-01-29 00:00:00.000000

"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


# revision identifiers, used by Alembic.
revision = "4f2c7d9b3a1e"
down_revision = "bc2f9b7c1f3a"
branch_labels = None
depends_on = None


def upgrade():
    order_side = postgresql.ENUM(
        "buy",
        "sell",
        name="order_side",
        create_type=False,
    )

    op.add_column(
        "orderintent",
        sa.Column("exchange_order_id", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "orderintent",
        sa.Column("timestamp", sa.DateTime(), nullable=True),
    )

    op.add_column(
        "orderfill",
        sa.Column("market", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "orderfill",
        sa.Column(
            "side",
            order_side,
            nullable=False,
            server_default="buy",
        ),
    )
    op.add_column(
        "orderfill",
        sa.Column("external_order_id", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "orderfill",
        sa.Column("exchange_order_id", sa.String(length=128), nullable=True),
    )

    op.add_column(
        "positionsnapshot",
        sa.Column("price", sa.Numeric(36, 18), nullable=True),
    )
    op.add_column(
        "positionsnapshot",
        sa.Column("external_order_id", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "positionsnapshot",
        sa.Column("exchange_order_id", sa.String(length=128), nullable=True),
    )

    op.create_index(
        "ix_orderfill_exchange_market_timestamp",
        "orderfill",
        ["exchange_id", "market", "timestamp"],
        unique=False,
    )
    op.create_index(
        "ix_positionsnapshot_strategy_exchange_timestamp",
        "positionsnapshot",
        ["strategy_id", "exchange_id", "timestamp"],
        unique=False,
    )

    op.alter_column("orderfill", "side", server_default=None)


def downgrade():
    op.drop_index("ix_positionsnapshot_strategy_exchange_timestamp", table_name="positionsnapshot")
    op.drop_index("ix_orderfill_exchange_market_timestamp", table_name="orderfill")

    op.drop_column("positionsnapshot", "exchange_order_id")
    op.drop_column("positionsnapshot", "external_order_id")
    op.drop_column("positionsnapshot", "price")

    op.drop_column("orderfill", "exchange_order_id")
    op.drop_column("orderfill", "external_order_id")
    op.drop_column("orderfill", "side")
    op.drop_column("orderfill", "market")

    op.drop_column("orderintent", "timestamp")
    op.drop_column("orderintent", "exchange_order_id")
