import uuid
from datetime import datetime, timezone
from decimal import Decimal
from enum import Enum
from typing import Any, Literal

import sqlalchemy as sa
from pydantic import ConfigDict, EmailStr
from sqlmodel import Field, Relationship, SQLModel


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


# Shared properties
class UserBase(SQLModel):
    email: EmailStr = Field(unique=True, index=True, max_length=255)
    is_active: bool = True
    is_superuser: bool = False
    full_name: str | None = Field(default=None, max_length=255)


# Properties to receive via API on creation
class UserCreate(UserBase):
    password: str = Field(min_length=8, max_length=128)


class UserRegister(SQLModel):
    email: EmailStr = Field(max_length=255)
    password: str = Field(min_length=8, max_length=128)
    full_name: str | None = Field(default=None, max_length=255)


# Properties to receive via API on update, all are optional
class UserUpdate(UserBase):
    email: EmailStr | None = Field(default=None, max_length=255)  # type: ignore
    password: str | None = Field(default=None, min_length=8, max_length=128)


class UserUpdateMe(SQLModel):
    full_name: str | None = Field(default=None, max_length=255)
    email: EmailStr | None = Field(default=None, max_length=255)


class UpdatePassword(SQLModel):
    current_password: str = Field(min_length=8, max_length=128)
    new_password: str = Field(min_length=8, max_length=128)


# Database model, database table inferred from class name
class User(UserBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    hashed_password: str
    items: list["Item"] = Relationship(back_populates="owner", cascade_delete=True)
    auth_provider: str = Field(default="local", max_length=32)
    external_id: str | None = Field(default=None, index=True, unique=True, max_length=255)
    referral_code: str | None = Field(default=None, index=True, unique=True, max_length=24)
    referred_by_user_id: uuid.UUID | None = Field(
        default=None,
        foreign_key="user.id",
        ondelete="SET NULL",
    )
    referred_at: datetime | None = Field(default=None)
    exchange_credentials: list["ExchangeCredential"] = Relationship(
        back_populates="user", cascade_delete=True
    )
    strategies: list["Strategy"] = Relationship(
        back_populates="user", cascade_delete=True
    )


# Properties to return via API, id is always required
class UserPublic(UserBase):
    id: uuid.UUID


class UsersPublic(SQLModel):
    data: list[UserPublic]
    count: int


# Shared properties
class ItemBase(SQLModel):
    title: str = Field(min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=255)


# Properties to receive on item creation
class ItemCreate(ItemBase):
    pass


# Properties to receive on item update
class ItemUpdate(ItemBase):
    title: str | None = Field(default=None, min_length=1, max_length=255)  # type: ignore


# Database model, database table inferred from class name
class Item(ItemBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    owner_id: uuid.UUID = Field(
        foreign_key="user.id", nullable=False, ondelete="CASCADE"
    )
    owner: User | None = Relationship(back_populates="items")


# Properties to return via API, id is always required
class ItemPublic(ItemBase):
    id: uuid.UUID
    owner_id: uuid.UUID


class ItemsPublic(SQLModel):
    data: list[ItemPublic]
    count: int


class ExchangeStatus(str, Enum):
    ACTIVE = "active"
    DISABLED = "disabled"
    MAINTENANCE = "maintenance"


class StrategyStatus(str, Enum):
    DRAFT = "draft"
    ACTIVE = "active"
    PAUSED = "paused"
    ARCHIVED = "archived"


class BotStatus(str, Enum):
    RUNNING = "running"
    STOPPED = "stopped"
    ERROR = "error"


class OrderSide(str, Enum):
    BUY = "buy"
    SELL = "sell"


class OrderStatus(str, Enum):
    QUEUED = "queued"
    SUBMITTED = "submitted"
    FILLED = "filled"
    CANCELED = "canceled"
    REJECTED = "rejected"

def _enum_values(enum_cls: type[Enum]) -> list[str]:
    return [member.value for member in enum_cls]


EXCHANGE_STATUS_ENUM = sa.Enum(
    ExchangeStatus,
    name="exchange_status",
    values_callable=_enum_values,
)
STRATEGY_STATUS_ENUM = sa.Enum(
    StrategyStatus,
    name="strategy_status",
    values_callable=_enum_values,
)
BOT_STATUS_ENUM = sa.Enum(
    BotStatus,
    name="bot_status",
    values_callable=_enum_values,
)
ORDER_SIDE_ENUM = sa.Enum(
    OrderSide,
    name="order_side",
    values_callable=_enum_values,
)
ORDER_STATUS_ENUM = sa.Enum(
    OrderStatus,
    name="order_status",
    values_callable=_enum_values,
)


class ExchangeBase(SQLModel):
    slug: str = Field(index=True, unique=True, max_length=64)
    name: str = Field(max_length=255)
    status: ExchangeStatus = Field(
        default=ExchangeStatus.ACTIVE,
        sa_column=sa.Column(EXCHANGE_STATUS_ENUM, nullable=False),
    )
    base_url: str | None = Field(default=None, max_length=255)


class Exchange(ExchangeBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)
    credentials: list["ExchangeCredential"] = Relationship(
        back_populates="exchange", cascade_delete=True
    )


class ExchangePublic(ExchangeBase):
    id: uuid.UUID


class ExchangeCredentialBase(SQLModel):
    label: str | None = Field(default=None, max_length=255)
    extra: dict[str, Any] = Field(
        default_factory=dict, alias="metadata", sa_column=sa.Column(sa.JSON)
    )


class ExchangeCredentialCreate(SQLModel):
    model_config = ConfigDict(populate_by_name=True)

    exchange_slug: str
    label: str | None = None
    api_key: str
    api_secret: str | None = None
    passphrase: str | None = None
    public_key: str | None = None
    private_key: str | None = None
    vault: int | None = None
    extra: dict[str, Any] | None = Field(default=None, alias="metadata")


class ExchangeCredentialUpdate(SQLModel):
    label: str | None = None


class ExchangeCredential(ExchangeCredentialBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    user_id: uuid.UUID = Field(
        foreign_key="user.id", nullable=False, ondelete="CASCADE"
    )
    api_key_encrypted: str = Field(max_length=2048)
    api_secret_encrypted: str | None = Field(default=None, max_length=2048)
    passphrase_encrypted: str | None = Field(default=None, max_length=2048)
    public_key_encrypted: str | None = Field(default=None, max_length=4096)
    private_key_encrypted: str | None = Field(default=None, max_length=4096)
    vault: int | None = None
    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)
    last_validated_at: datetime | None = None
    validation_status: str | None = Field(default=None, max_length=32)
    validation_error: str | None = Field(default=None, max_length=255)
    exchange: Exchange | None = Relationship(back_populates="credentials")
    user: User | None = Relationship(back_populates="exchange_credentials")


class ExchangeCredentialPublic(SQLModel):
    id: uuid.UUID
    exchange_id: uuid.UUID
    exchange_slug: str
    label: str | None
    api_key_hint: str | None
    wallet_address: str | None = None
    balance: float | None = None
    last_validated_at: datetime | None
    validation_status: str | None
    validation_error: str | None
    created_at: datetime


class StrategyBase(SQLModel):
    name: str = Field(max_length=255)
    status: StrategyStatus = Field(
        default=StrategyStatus.DRAFT,
        sa_column=sa.Column(STRATEGY_STATUS_ENUM, nullable=False),
    )
    template_key: str | None = Field(default=None, max_length=128)
    strategy_type: str | None = Field(default=None, max_length=64)
    config: dict[str, Any] = Field(default_factory=dict, sa_column=sa.Column(sa.JSON))


class StrategyCreate(SQLModel):
    exchange_slug: str
    name: str
    template_key: str | None = None
    strategy_type: (
        Literal[
            "grid", "range_grid", "avellaneda", "funding_arbitrage", "hedged_mm", "spread_grid",
            "twap", "vwap", "chase", "scale", "delta_neutral",
        ] | None
    ) = None
    credential_id: uuid.UUID | None = None
    config: dict[str, Any] = Field(default_factory=dict)


class StrategyUpdate(SQLModel):
    name: str | None = None
    status: StrategyStatus | None = None
    strategy_type: (
        Literal[
            "grid", "range_grid", "avellaneda", "funding_arbitrage", "hedged_mm", "spread_grid",
            "twap", "vwap", "chase", "scale", "delta_neutral",
        ] | None
    ) = None
    credential_id: uuid.UUID | None = None
    config: dict[str, Any] | None = None


class Strategy(StrategyBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    user_id: uuid.UUID = Field(
        foreign_key="user.id", nullable=False, ondelete="CASCADE"
    )
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    credential_id: uuid.UUID | None = Field(
        default=None, foreign_key="exchangecredential.id", ondelete="SET NULL"
    )
    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)
    user: User | None = Relationship(back_populates="strategies")
    exchange: Exchange | None = Relationship()
    bot_runs: list["BotRun"] = Relationship(
        back_populates="strategy", cascade_delete=True
    )
    legs: list["StrategyLeg"] = Relationship(
        back_populates="strategy", cascade_delete=True
    )


class StrategyPublic(StrategyBase):
    id: uuid.UUID
    exchange_id: uuid.UUID
    credential_id: uuid.UUID | None
    created_at: datetime
    updated_at: datetime


class StrategyLegCreate(SQLModel):
    exchange_slug: str
    credential_id: uuid.UUID | None = None
    market: str | None = Field(default=None, max_length=64)
    role: Literal["long", "short", "maker", "taker"] | None = Field(
        default=None, max_length=32
    )


class StrategyLegUpdate(SQLModel):
    exchange_slug: str | None = None
    credential_id: uuid.UUID | None = None
    market: str | None = Field(default=None, max_length=64)
    role: Literal["long", "short", "maker", "taker"] | None = Field(
        default=None, max_length=32
    )


class StrategyLegPublic(SQLModel):
    id: uuid.UUID
    strategy_id: uuid.UUID
    exchange_id: uuid.UUID
    credential_id: uuid.UUID | None
    market: str | None
    role: str | None
    created_at: datetime
    updated_at: datetime


class StrategyLeg(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    strategy_id: uuid.UUID = Field(
        foreign_key="strategy.id", nullable=False, ondelete="CASCADE"
    )
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    credential_id: uuid.UUID | None = Field(
        default=None, foreign_key="exchangecredential.id", ondelete="SET NULL"
    )
    market: str | None = Field(default=None, max_length=64)
    role: str | None = Field(default=None, max_length=32)
    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)
    strategy: Strategy | None = Relationship(back_populates="legs")


class BotRun(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    strategy_id: uuid.UUID = Field(
        foreign_key="strategy.id", nullable=False, ondelete="CASCADE"
    )
    status: BotStatus = Field(
        default=BotStatus.STOPPED,
        sa_column=sa.Column(BOT_STATUS_ENUM, nullable=False),
    )
    worker_id: str | None = Field(default=None, max_length=64)
    last_heartbeat_at: datetime | None = None
    started_at: datetime | None = None
    stopped_at: datetime | None = None
    error_message: str | None = Field(default=None, max_length=1024)
    runtime_state: dict[str, Any] = Field(
        default_factory=dict, sa_column=sa.Column(sa.JSON)
    )
    created_at: datetime = Field(default_factory=utcnow)
    strategy: Strategy | None = Relationship(back_populates="bot_runs")


class BotRunPublic(SQLModel):
    id: uuid.UUID
    strategy_id: uuid.UUID
    status: BotStatus
    last_heartbeat_at: datetime | None
    started_at: datetime | None
    stopped_at: datetime | None


class OrderIntent(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    strategy_id: uuid.UUID = Field(
        foreign_key="strategy.id", nullable=False, ondelete="CASCADE"
    )
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    market: str = Field(max_length=64)
    side: OrderSide = Field(
        default=OrderSide.BUY,
        sa_column=sa.Column(ORDER_SIDE_ENUM, nullable=False),
    )
    price: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    size: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    status: OrderStatus = Field(
        default=OrderStatus.QUEUED,
        sa_column=sa.Column(ORDER_STATUS_ENUM, nullable=False),
    )
    external_order_id: str | None = Field(default=None, max_length=128)
    exchange_order_id: str | None = Field(default=None, max_length=128)
    timestamp: datetime | None = None
    created_at: datetime = Field(default_factory=utcnow)


class OrderFill(SQLModel, table=True):
    __table_args__ = (
        sa.Index(
            "ix_orderfill_exchange_market_timestamp", "exchange_id", "market", "timestamp"
        ),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    order_intent_id: uuid.UUID = Field(
        foreign_key="orderintent.id", nullable=False, ondelete="CASCADE"
    )
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    market: str | None = Field(default=None, max_length=64)
    side: OrderSide = Field(
        default=OrderSide.BUY,
        sa_column=sa.Column(ORDER_SIDE_ENUM, nullable=False),
    )
    price: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    size: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    fee_paid: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    fee_asset: str | None = Field(default=None, max_length=32)
    external_order_id: str | None = Field(default=None, max_length=128)
    exchange_order_id: str | None = Field(default=None, max_length=128)
    timestamp: datetime = Field(default_factory=utcnow)
    raw: dict[str, Any] = Field(default_factory=dict, sa_column=sa.Column(sa.JSON))


class PositionSnapshot(SQLModel, table=True):
    __table_args__ = (
        sa.Index(
            "ix_positionsnapshot_strategy_exchange_timestamp",
            "strategy_id",
            "exchange_id",
            "timestamp",
        ),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    strategy_id: uuid.UUID = Field(
        foreign_key="strategy.id", nullable=False, ondelete="CASCADE"
    )
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    market: str = Field(max_length=64)
    side: OrderSide = Field(
        default=OrderSide.BUY,
        sa_column=sa.Column(ORDER_SIDE_ENUM, nullable=False),
    )
    size: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    price: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    entry_price: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    mark_price: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    external_order_id: str | None = Field(default=None, max_length=128)
    exchange_order_id: str | None = Field(default=None, max_length=128)
    timestamp: datetime = Field(default_factory=utcnow)


class PnLSnapshot(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    strategy_id: uuid.UUID = Field(
        foreign_key="strategy.id", nullable=False, ondelete="CASCADE"
    )
    exchange_id: uuid.UUID = Field(
        foreign_key="exchange.id", nullable=False, ondelete="CASCADE"
    )
    realized_pnl: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    unrealized_pnl: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    equity: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    timestamp: datetime = Field(default_factory=utcnow)


class EquitySnapshot(SQLModel, table=True):
    __table_args__ = (
        sa.Index("ix_equitysnapshot_strategy_timestamp", "strategy_id", "timestamp"),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    strategy_id: uuid.UUID = Field(
        foreign_key="strategy.id", nullable=False, ondelete="CASCADE"
    )
    credential_id: uuid.UUID = Field(
        foreign_key="exchangecredential.id", nullable=False, ondelete="CASCADE"
    )
    realized_pnl: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    unrealized_pnl: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    equity: Decimal | None = Field(
        default=None, sa_column=sa.Column(sa.Numeric(36, 18))
    )
    timestamp: datetime = Field(default_factory=utcnow)


class BotRuntimeState(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    bot_run_id: uuid.UUID = Field(
        foreign_key="botrun.id", nullable=False, ondelete="CASCADE"
    )
    payload: dict[str, Any] = Field(default_factory=dict, sa_column=sa.Column(sa.JSON))
    updated_at: datetime = Field(default_factory=utcnow)


class ExchangeAccountPublic(SQLModel):
    model_config = ConfigDict(populate_by_name=True)

    id: str
    name: str
    status: str
    equity: float
    u_pnl: float = Field(alias="uPnl")
    r_pnl: float = Field(alias="rPnl")
    points_label: str = Field(alias="pointsLabel")
    points_value: str = Field(alias="pointsValue")
    color: str | None = None
    balance: str | None = None
    api_key: str | None = Field(default=None, alias="apiKey")
    bias: dict[str, Any] | None = None
    logo_file: str | None = Field(default=None, alias="logoFile")


class StrategyTemplate(SQLModel):
    model_config = ConfigDict(populate_by_name=True)

    id: str
    title: str
    subtitle: str
    venues: list[str]
    type: str
    risk_level: str = Field(alias="riskLevel")
    min_capital: float = Field(alias="minCapital")
    est_yield: str = Field(alias="estYield")
    description: str
    infra_req: str = Field(alias="infraReq")


class StrategySummary(SQLModel):
    model_config = ConfigDict(populate_by_name=True)

    id: uuid.UUID
    name: str
    exchange_slug: str = Field(alias="exchangeSlug")
    exchange_name: str = Field(alias="exchangeName")
    status: str
    market: str
    lifecycle_status: str = Field(alias="lifecycleStatus")
    inventory: dict[str, str]
    error_message: str | None = Field(default=None, alias="errorMessage")
    pnl: dict[str, Any]
    uptime: str
    last_heartbeat_at: datetime | None = Field(default=None, alias="lastHeartbeatAt")
    is_stale: bool = Field(default=False, alias="isStale")
    strategy_type: str = Field(default="", alias="strategyType")
    runtime_state: dict[str, Any] = Field(default_factory=dict, alias="runtimeState")
    created_at: datetime | None = Field(default=None, alias="createdAt")
    config: dict[str, Any] = Field(default_factory=dict)


class RiskState(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    kill_switch: bool = Field(default=False)
    reason: str | None = Field(default=None, max_length=255)
    updated_at: datetime = Field(default_factory=utcnow)


class ActivePositionPublic(SQLModel):
    model_config = ConfigDict(populate_by_name=True)

    id: str
    strategy_id: str = Field(alias="strategyId")
    size: str
    pnl: str
    delta: float
    status: str
    venue: str


class DashboardSummary(SQLModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)

    total_equity: float = Field(alias="totalEquity")
    total_unrealized: float = Field(alias="totalUnrealized")
    total_realized: float = Field(alias="totalRealized")
    active_bots: int = Field(alias="activeBots")
    volume_24h: float = Field(alias="volume24h")


class PerformancePoint(SQLModel):
    time: str
    volume: float
    pnl: float
    equity: float


# Generic message
class Message(SQLModel):
    message: str


class ReferralCodeSet(SQLModel):
    code: str


class ReferralReferredUserPublic(SQLModel):
    indicator: str
    referred_at: datetime | None


class ReferralMePublic(SQLModel):
    referral_code: str | None
    can_set_referral_code: bool
    referred_users: list[ReferralReferredUserPublic] = Field(default_factory=list)


class PublicPlatformStats(SQLModel):
    registered_users: int
    total_volume: float
    total_deployed_strategies: int


# JSON payload containing access token
class Token(SQLModel):
    access_token: str
    token_type: str = "bearer"


# Contents of JWT token
class TokenPayload(SQLModel):
    sub: str | None = None


class NewPassword(SQLModel):
    token: str
    new_password: str = Field(min_length=8, max_length=128)
