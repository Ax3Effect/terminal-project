from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from enum import Enum
from typing import Any

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator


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


class TriggerPriceType(str, Enum):
    LAST = "last"
    MARK = "mark"
    INDEX = "index"

    @classmethod
    def _missing_(cls, value: object) -> "TriggerPriceType | None":
        if isinstance(value, str):
            lowered = value.lower()
            for member in cls:
                if member.value == lowered:
                    return member
        return None


class TriggerOrderPriceType(str, Enum):
    LIMIT = "limit"
    MARKET = "market"

    @classmethod
    def _missing_(cls, value: object) -> "TriggerOrderPriceType | None":
        if isinstance(value, str):
            lowered = value.lower()
            for member in cls:
                if member.value == lowered:
                    return member
        return None


class TpSlType(str, Enum):
    ORDER = "order"
    POSITION = "position"

    @classmethod
    def _missing_(cls, value: object) -> "TpSlType | None":
        if isinstance(value, str):
            lowered = value.lower()
            for member in cls:
                if member.value == lowered:
                    return member
        return None


class StopType(int, Enum):
    TAKE_PROFIT = 0
    STOP_LOSS = 1

    @classmethod
    def _missing_(cls, value: object) -> "StopType | None":
        if isinstance(value, str):
            lowered = value.strip().lower().replace("-", "_")
            aliases = {
                "0": cls.TAKE_PROFIT,
                "take_profit": cls.TAKE_PROFIT,
                "takeprofit": cls.TAKE_PROFIT,
                "tp": cls.TAKE_PROFIT,
                "gain": cls.TAKE_PROFIT,
                "1": cls.STOP_LOSS,
                "stop_loss": cls.STOP_LOSS,
                "stoploss": cls.STOP_LOSS,
                "sl": cls.STOP_LOSS,
                "loss": cls.STOP_LOSS,
            }
            return aliases.get(lowered)
        if isinstance(value, int):
            if value == 0:
                return cls.TAKE_PROFIT
            if value == 1:
                return cls.STOP_LOSS
        return None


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
    supports_ws_orders: bool = False
    supports_ws_trades: bool = False
    supports_ws_account: bool = False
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


class HyperliquidExchangeCredentials(ExchangeCredentials):
    wallet_address: str = ""
    private_key: str = ""
    use_vault: bool = False
    network: str = "mainnet"


class Market(BaseModel):
    model_config = ConfigDict(extra="ignore")

    symbol: str
    base_asset: str
    quote_asset: str
    tick_size: Decimal | None = None
    lot_size: Decimal | None = None
    min_notional: Decimal | None = None
    exchange_market_id: str | None = None
    display_symbol: str | None = None
    aliases: list[str] = Field(default_factory=list)
    asset_precision: int | None = None
    min_order_size: Decimal | None = None
    order_size_step: Decimal | None = None
    max_leverage: Decimal | None = None
    # Optional live snapshot (populated by connectors that self-provide stats)
    last_price: Decimal | None = None
    volume_24h: Decimal | None = None
    open_interest: Decimal | None = None
    funding_rate: Decimal | None = None
    prev_day_price: Decimal | None = None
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
    funding_usd: Decimal | None = None
    unrealized_pnl: Decimal | None = None
    raw: dict[str, Any] | None = None


class OrderRequest(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    market: str
    side: OrderSide
    order_type: OrderType = OrderType.LIMIT
    price: Decimal | None = None
    size: Decimal | None = None
    client_order_id: str | None = None
    time_in_force: TimeInForce = TimeInForce.GTC
    post_only: bool = False
    reduce_only: bool = False
    stop_price: Decimal | None = Field(
        default=None,
        validation_alias=AliasChoices("stop_price", "stopPrice"),
        serialization_alias="stopPrice",
    )
    stop_type: StopType | None = Field(
        default=None,
        validation_alias=AliasChoices("stop_type", "stopType"),
        serialization_alias="stopType",
    )
    tp_sl_type: TpSlType | None = Field(
        default=None,
        validation_alias=AliasChoices("tp_sl_type", "tpSlType"),
        serialization_alias="tpSlType",
    )
    take_profit: "OrderTpSlTrigger | None" = Field(
        default=None,
        validation_alias=AliasChoices("take_profit", "takeProfit"),
        serialization_alias="takeProfit",
    )
    stop_loss: "OrderTpSlTrigger | None" = Field(
        default=None,
        validation_alias=AliasChoices("stop_loss", "stopLoss"),
        serialization_alias="stopLoss",
    )

    @field_validator("tp_sl_type", mode="before")
    @classmethod
    def _normalize_tp_sl_type(cls, value: Any) -> Any:
        if isinstance(value, str):
            return value.lower()
        return value


class OrderTpSlTrigger(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    trigger_price: Decimal = Field(
        validation_alias=AliasChoices("trigger_price", "triggerPrice"),
        serialization_alias="triggerPrice",
    )
    trigger_price_type: TriggerPriceType = Field(
        default=TriggerPriceType.LAST,
        validation_alias=AliasChoices("trigger_price_type", "triggerPriceType"),
        serialization_alias="triggerPriceType",
    )
    price: Decimal | None = None
    price_type: TriggerOrderPriceType = Field(
        default=TriggerOrderPriceType.LIMIT,
        validation_alias=AliasChoices("price_type", "priceType"),
        serialization_alias="priceType",
    )

    @field_validator("trigger_price_type", mode="before")
    @classmethod
    def _normalize_trigger_price_type(cls, value: Any) -> Any:
        if isinstance(value, str):
            return value.lower()
        return value

    @field_validator("price_type", mode="before")
    @classmethod
    def _normalize_price_type(cls, value: Any) -> Any:
        if isinstance(value, str):
            return value.lower()
        return value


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


@dataclass
class AccountStreamUpdate:
    """Connector-agnostic wrapper for account stream events."""

    fills: list[OrderFill] = field(default_factory=list)
    positions: list[Position] = field(default_factory=list)
    orders: list[Order] = field(default_factory=list)
    is_snapshot: bool = False
    # Optional snapshot metadata used by consumers for safe reconciliation.
    # snapshot_kind: "orders" | "positions" | "fills" | None
    # snapshot_scope: exchange-specific scope (e.g. HL dex name: "", "cash", ...)
    snapshot_kind: str | None = None
    snapshot_scope: str | None = None
