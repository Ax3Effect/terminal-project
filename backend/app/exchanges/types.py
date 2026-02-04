from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from enum import Enum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class OrderSide(str, Enum):
    BUY = "buy"
    SELL = "sell"


class OrderType(str, Enum):
    LIMIT = "limit"
    MARKET = "market"
    POST_ONLY = "post_only"


class TimeInForce(str, Enum):
    GTC = "gtc"
    IOC = "ioc"
    FOK = "fok"


class OrderStatus(str, Enum):
    QUEUED = "queued"
    SUBMITTED = "submitted"
    OPEN = "open"
    PARTIAL = "partial"
    FILLED = "filled"
    CANCELED = "canceled"
    REJECTED = "rejected"


class ExchangeCapabilities(BaseModel):
    model_config = ConfigDict(extra="ignore")

    supports_batch: bool = False
    supports_amend: bool = False
    supports_ws: bool = False
    supports_subaccounts: bool = False
    supports_activity_points: bool = False


class ExchangeCredentials(BaseModel):
    model_config = ConfigDict(extra="ignore")

    api_key: str
    api_secret: str | None = None
    passphrase: str | None = None
    extra: dict[str, Any] = Field(default_factory=dict)


class ExtendedExchangeCredentials(ExchangeCredentials):
    public_key: str
    private_key: str
    vault: int


class EtherealExchangeCredentials(ExchangeCredentials):
    address: str | None = None
    private_key: str | None = None
    subaccount_id: str | None = None
    subaccount_name: str | None = None
    network: str | None = None
    rpc_url: str | None = None
    base_url: str | None = None
    archive_base_url: str | None = None


class Market(BaseModel):
    model_config = ConfigDict(extra="ignore")

    symbol: str
    base_asset: str
    quote_asset: str
    tick_size: Decimal | None = None
    lot_size: Decimal | None = None
    min_notional: Decimal | None = None
    raw: dict[str, Any] | None = None


class Ticker(BaseModel):
    model_config = ConfigDict(extra="ignore")

    market: str
    last_price: Decimal
    bid: Decimal | None = None
    ask: Decimal | None = None
    volume_24h: Decimal | None = None
    timestamp: datetime | None = None
    raw: dict[str, Any] | None = None


class OrderBookLevel(BaseModel):
    model_config = ConfigDict(extra="ignore")

    price: Decimal
    size: Decimal


class OrderBook(BaseModel):
    model_config = ConfigDict(extra="ignore")

    market: str
    bids: list[OrderBookLevel]
    asks: list[OrderBookLevel]
    timestamp: datetime | None = None
    raw: dict[str, Any] | None = None


class Balance(BaseModel):
    model_config = ConfigDict(extra="ignore")

    asset: str
    total: Decimal
    available: Decimal
    raw: dict[str, Any] | None = None


class Position(BaseModel):
    model_config = ConfigDict(extra="ignore")

    market: str
    side: OrderSide
    size: Decimal
    entry_price: Decimal | None = None
    mark_price: Decimal | None = None
    liquidation_price: Decimal | None = None
    unrealized_pnl: Decimal | None = None
    raw: dict[str, Any] | None = None


class OrderRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    market: str
    side: OrderSide
    order_type: OrderType = OrderType.LIMIT
    price: Decimal | None = None
    size: Decimal | None = None
    client_order_id: str | None = None
    time_in_force: TimeInForce = TimeInForce.GTC
    post_only: bool = False
    reduce_only: bool = False


class OrderAmend(BaseModel):
    model_config = ConfigDict(extra="ignore")

    price: Decimal | None = None
    size: Decimal | None = None


class Order(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    client_order_id: str | None = None
    market: str
    side: OrderSide
    order_type: OrderType
    status: OrderStatus
    price: Decimal | None = None
    size: Decimal | None = None
    filled_size: Decimal | None = None
    time_in_force: TimeInForce | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None
    raw: dict[str, Any] | None = None


class OrderFill(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    order_id: str
    market: str
    side: OrderSide
    price: Decimal
    size: Decimal
    fee_paid: Decimal | None = None
    fee_asset: str | None = None
    timestamp: datetime | None = None
    raw: dict[str, Any] | None = None


class Trade(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    market: str
    price: Decimal
    size: Decimal
    side: OrderSide | None = None
    timestamp: datetime | None = None
    raw: dict[str, Any] | None = None


class FeeSchedule(BaseModel):
    model_config = ConfigDict(extra="ignore")

    maker_fee_bps: Decimal
    taker_fee_bps: Decimal
    raw: dict[str, Any] | None = None


class RateLimit(BaseModel):
    model_config = ConfigDict(extra="ignore")

    limit: int
    remaining: int | None = None
    reset_at: datetime | None = None
    raw: dict[str, Any] | None = None
