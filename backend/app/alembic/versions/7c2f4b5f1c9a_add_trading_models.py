"""Add trading models

Revision ID: 7c2f4b5f1c9a
Revises: 1a31ce608336
Create Date: 2026-01-07 00:00:00.000000

"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


# revision identifiers, used by Alembic.
revision = "7c2f4b5f1c9a"
down_revision = "1a31ce608336"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "user",
        sa.Column("auth_provider", sa.String(length=32), server_default="local", nullable=False),
    )
    op.add_column(
        "user",
        sa.Column("external_id", sa.String(length=255), nullable=True),
    )
    op.create_index(op.f("ix_user_external_id"), "user", ["external_id"], unique=True)

    exchange_status = postgresql.ENUM(
        "active",
        "disabled",
        "maintenance",
        name="exchange_status",
        create_type=False,
    )
    strategy_status = postgresql.ENUM(
        "draft",
        "active",
        "paused",
        "archived",
        name="strategy_status",
        create_type=False,
    )
    bot_status = postgresql.ENUM(
        "running",
        "stopped",
        "error",
        name="bot_status",
        create_type=False,
    )
    order_side = postgresql.ENUM("buy", "sell", name="order_side", create_type=False)
    order_status = postgresql.ENUM(
        "queued",
        "submitted",
        "filled",
        "canceled",
        "rejected",
        name="order_status",
        create_type=False,
    )

    exchange_status.create(op.get_bind(), checkfirst=True)
    strategy_status.create(op.get_bind(), checkfirst=True)
    bot_status.create(op.get_bind(), checkfirst=True)
    order_side.create(op.get_bind(), checkfirst=True)
    order_status.create(op.get_bind(), checkfirst=True)

    op.create_table(
        "exchange",
        sa.Column("slug", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("status", exchange_status, nullable=False),
        sa.Column("base_url", sa.String(length=255), nullable=True),
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_exchange_slug"), "exchange", ["slug"], unique=True)

    op.create_table(
        "exchangecredential",
        sa.Column("label", sa.String(length=255), nullable=True),
        sa.Column("extra", sa.JSON(), nullable=False),
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("user_id", sa.UUID(), nullable=False),
        sa.Column("api_key_encrypted", sa.String(length=2048), nullable=False),
        sa.Column("api_secret_encrypted", sa.String(length=2048), nullable=True),
        sa.Column("passphrase_encrypted", sa.String(length=2048), nullable=True),
        sa.Column("public_key_encrypted", sa.String(length=4096), nullable=True),
        sa.Column("private_key_encrypted", sa.String(length=4096), nullable=True),
        sa.Column("vault", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("last_validated_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["user_id"], ["user.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "strategy",
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("status", strategy_status, nullable=False),
        sa.Column("template_key", sa.String(length=128), nullable=True),
        sa.Column("config", sa.JSON(), nullable=False),
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("user_id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["user_id"], ["user.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "botrun",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("strategy_id", sa.UUID(), nullable=False),
        sa.Column("status", bot_status, nullable=False),
        sa.Column("last_heartbeat_at", sa.DateTime(), nullable=True),
        sa.Column("started_at", sa.DateTime(), nullable=True),
        sa.Column("stopped_at", sa.DateTime(), nullable=True),
        sa.Column("error_message", sa.String(length=1024), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["strategy_id"], ["strategy.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "orderintent",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("strategy_id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("market", sa.String(length=64), nullable=False),
        sa.Column("side", order_side, nullable=False),
        sa.Column("price", sa.Numeric(36, 18), nullable=True),
        sa.Column("size", sa.Numeric(36, 18), nullable=True),
        sa.Column("status", order_status, nullable=False),
        sa.Column("external_order_id", sa.String(length=128), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["strategy_id"], ["strategy.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "orderfill",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("order_intent_id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("price", sa.Numeric(36, 18), nullable=True),
        sa.Column("size", sa.Numeric(36, 18), nullable=True),
        sa.Column("fee_paid", sa.Numeric(36, 18), nullable=True),
        sa.Column("fee_asset", sa.String(length=32), nullable=True),
        sa.Column("timestamp", sa.DateTime(), nullable=False),
        sa.Column("raw", sa.JSON(), nullable=False),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["order_intent_id"], ["orderintent.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "positionsnapshot",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("strategy_id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("market", sa.String(length=64), nullable=False),
        sa.Column("side", order_side, nullable=False),
        sa.Column("size", sa.Numeric(36, 18), nullable=True),
        sa.Column("entry_price", sa.Numeric(36, 18), nullable=True),
        sa.Column("mark_price", sa.Numeric(36, 18), nullable=True),
        sa.Column("timestamp", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["strategy_id"], ["strategy.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "pnlsnapshot",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("strategy_id", sa.UUID(), nullable=False),
        sa.Column("exchange_id", sa.UUID(), nullable=False),
        sa.Column("realized_pnl", sa.Numeric(36, 18), nullable=True),
        sa.Column("unrealized_pnl", sa.Numeric(36, 18), nullable=True),
        sa.Column("equity", sa.Numeric(36, 18), nullable=True),
        sa.Column("timestamp", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["exchange_id"], ["exchange.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["strategy_id"], ["strategy.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "botruntimestate",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("bot_run_id", sa.UUID(), nullable=False),
        sa.Column("payload", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["bot_run_id"], ["botrun.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )


def downgrade():
    op.drop_table("botruntimestate")
    op.drop_table("pnlsnapshot")
    op.drop_table("positionsnapshot")
    op.drop_table("orderfill")
    op.drop_table("orderintent")
    op.drop_table("botrun")
    op.drop_table("strategy")
    op.drop_table("exchangecredential")
    op.drop_index(op.f("ix_exchange_slug"), table_name="exchange")
    op.drop_table("exchange")
    op.drop_index(op.f("ix_user_external_id"), table_name="user")
    op.drop_column("user", "external_id")
    op.drop_column("user", "auth_provider")

    op.execute("DROP TYPE IF EXISTS order_status")
    op.execute("DROP TYPE IF EXISTS order_side")
    op.execute("DROP TYPE IF EXISTS bot_status")
    op.execute("DROP TYPE IF EXISTS strategy_status")
    op.execute("DROP TYPE IF EXISTS exchange_status")
    op.execute("DROP TYPE IF EXISTS strategy_status")
    op.execute("DROP TYPE IF EXISTS exchange_status")
