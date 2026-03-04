from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict

from app.exchanges.types import ExchangeCapabilities


class ExchangeCredentialFieldPublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    key: str
    label: str
    required: bool
    secret: bool
    input_type: Literal["text", "password", "number", "textarea"]
    placeholder: str | None = None
    help_text: str | None = None


class ExchangeCredentialFormPublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    fields: list[ExchangeCredentialFieldPublic]
    docs_url: str | None = None
    flow: Literal["standard", "ethereal_wallet_export"] = "standard"


class ExchangeRoutingPublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    default_pair: str
    landing_priority: int = 100


class ExchangeDataProfilePublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    disable_trading_ws: bool = False
    snapshot_poll_interval_ms: int = 15000
    open_orders_poll_interval_ms: int = 15000
    trade_history_poll_interval_ms: int = 15000
    empty_snapshot_threshold: int = 2
    funding_provider: Literal["extended_proxy", "ethereal_api", "none"] = "none"
    market_stats_provider: Literal["extended_proxy", "none"] = "none"
    margin_model: Literal["none", "cross_with_dynamic_mmr"] = "none"


class ExchangeTradePublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    default_time_in_force: Literal["gtc", "ioc", "fok"] = "gtc"
    supports_post_only: bool = True
    supports_reduce_only: bool = True
    tp_sl_mode: Literal["inline", "separate", "none"] = "none"
    bracket_order_mode: Literal[
        "limit_reduce_only",
        "stop_market_reduce_only",
        "none",
    ] = "none"


class ExchangeCollateralGroupPublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    group_id: str
    label: str | None = None
    assets: list[str]
    multipliers: dict[str, float] = {}


class ExchangeConfigPublic(BaseModel):
    model_config = ConfigDict(extra="ignore")

    slug: str
    name: str
    status: str
    base_url: str | None = None
    logo_file: str | None = None
    points_label: str
    color: str
    aliases: list[str]
    capabilities: ExchangeCapabilities
    routing: ExchangeRoutingPublic
    data_profile: ExchangeDataProfilePublic
    trade: ExchangeTradePublic
    credential_form: ExchangeCredentialFormPublic
    collateral_groups: list[ExchangeCollateralGroupPublic] = []
    strategy_types: list[str]
