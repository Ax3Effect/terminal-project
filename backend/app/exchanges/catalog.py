from __future__ import annotations

from typing import Literal, TypedDict

from app.models import ExchangeStatus


class ExchangeCapabilitySeed(TypedDict):
    supports_batch: bool
    supports_amend: bool
    supports_ws: bool
    supports_ws_orders: bool
    supports_ws_trades: bool
    supports_ws_account: bool
    supports_subaccounts: bool
    supports_activity_points: bool


class ExchangeRoutingSeed(TypedDict):
    default_pair: str
    landing_priority: int


class ExchangeDataProfileSeed(TypedDict):
    disable_trading_ws: bool
    snapshot_poll_interval_ms: int
    open_orders_poll_interval_ms: int
    trade_history_poll_interval_ms: int
    empty_snapshot_threshold: int
    funding_provider: Literal["extended_proxy", "ethereal_api", "none"]
    market_stats_provider: Literal["extended_proxy", "none"]
    margin_model: Literal["none", "cross_with_dynamic_mmr"]


class ExchangeTradeSeed(TypedDict):
    default_time_in_force: Literal["gtc", "ioc", "fok"]
    supports_post_only: bool
    supports_reduce_only: bool
    tp_sl_mode: Literal["inline", "separate", "none"]
    bracket_order_mode: Literal[
        "limit_reduce_only",
        "stop_market_reduce_only",
        "none",
    ]


class ExchangeCredentialFieldSeed(TypedDict):
    key: str
    label: str
    required: bool
    secret: bool
    input_type: Literal["text", "password", "number", "textarea"]
    placeholder: str | None
    help_text: str | None


class ExchangeCredentialFormSeed(TypedDict):
    fields: list[ExchangeCredentialFieldSeed]
    docs_url: str | None
    flow: Literal["standard", "ethereal_wallet_export"]


class ExchangeCollateralGroupSeed(TypedDict, total=False):
    group_id: str
    label: str
    assets: list[str]
    multipliers: dict[str, float]


class ExchangeSeed(TypedDict):
    slug: str
    name: str
    status: ExchangeStatus
    base_url: str | None
    logo_file: str | None
    points_label: str
    color: str
    aliases: list[str]
    capabilities: ExchangeCapabilitySeed
    routing: ExchangeRoutingSeed
    data_profile: ExchangeDataProfileSeed
    trade: ExchangeTradeSeed
    credential_form: ExchangeCredentialFormSeed
    collateral_groups: list[ExchangeCollateralGroupSeed]
    strategy_types: list[str]


_USD_STABLE_ASSETS = ["USD", "USDC", "USDT", "USDH", "USDE", "USDT0"]
_USD_STABLE_MULTIPLIERS = {asset: 1.0 for asset in _USD_STABLE_ASSETS}


SUPPORTED_EXCHANGES: list[ExchangeSeed] = [
    {
        "slug": "extended",
        "name": "Extended",
        "status": ExchangeStatus.ACTIVE,
        "base_url": "https://api.starknet.extended.exchange",
        "logo_file": "/exchanges/extended_mini.svg",
        "points_label": "Extended Points",
        "color": "text-emerald-400",
        "aliases": ["extended", "Extended", "extendedexchange"],
        "capabilities": {
            "supports_batch": False,
            "supports_amend": False,
            "supports_ws": True,
            "supports_ws_orders": True,
            "supports_ws_trades": True,
            "supports_ws_account": True,
            "supports_subaccounts": False,
            "supports_activity_points": False,
        },
        "routing": {
            "default_pair": "BTC-USD",
            "landing_priority": 10,
        },
        "data_profile": {
            "disable_trading_ws": False,
            "snapshot_poll_interval_ms": 15000,
            "open_orders_poll_interval_ms": 15000,
            "trade_history_poll_interval_ms": 15000,
            "empty_snapshot_threshold": 3,
            "funding_provider": "extended_proxy",
            "market_stats_provider": "extended_proxy",
            "margin_model": "none",
        },
        "trade": {
            "default_time_in_force": "gtc",
            "supports_post_only": True,
            "supports_reduce_only": True,
            "tp_sl_mode": "inline",
            "bracket_order_mode": "none",
        },
        "credential_form": {
            "fields": [
                {
                    "key": "api_key",
                    "label": "API Key",
                    "required": True,
                    "secret": True,
                    "input_type": "password",
                    "placeholder": "Enter your API key",
                    "help_text": None,
                },
                {
                    "key": "public_key",
                    "label": "Stark Key Public",
                    "required": True,
                    "secret": True,
                    "input_type": "password",
                    "placeholder": "Enter your Stark key public",
                    "help_text": None,
                },
                {
                    "key": "private_key",
                    "label": "Stark Key Private",
                    "required": True,
                    "secret": True,
                    "input_type": "textarea",
                    "placeholder": "Enter your Stark key private",
                    "help_text": None,
                },
                {
                    "key": "vault",
                    "label": "Vault Number",
                    "required": True,
                    "secret": False,
                    "input_type": "number",
                    "placeholder": "Enter your vault number",
                    "help_text": None,
                },
            ],
            "docs_url": None,
            "flow": "standard",
        },
        "collateral_groups": [
            {
                "group_id": "USD_STABLE",
                "label": "USD Stable",
                "assets": _USD_STABLE_ASSETS,
                "multipliers": _USD_STABLE_MULTIPLIERS,
            }
        ],
        "strategy_types": ["grid", "range_grid", "avellaneda", "funding_arbitrage", "hedged_mm", "spread_grid"],
    },
    {
        "slug": "variational-omni",
        "name": "Variational",
        "status": ExchangeStatus.ACTIVE,
        "base_url": None,
        "logo_file": "/exchanges/vari_mini.svg",
        "points_label": "Omni Points",
        "color": "text-sky-400",
        "aliases": [
            "variational",
            "Variational",
            "variational-omni",
            "variationalomni",
        ],
        "capabilities": {
            "supports_batch": False,
            "supports_amend": False,
            "supports_ws": True,
            "supports_ws_orders": False,
            "supports_ws_trades": False,
            "supports_ws_account": False,
            "supports_subaccounts": False,
            "supports_activity_points": False,
        },
        "routing": {
            "default_pair": "BTC-USD",
            "landing_priority": 20,
        },
        "data_profile": {
            "disable_trading_ws": False,
            "snapshot_poll_interval_ms": 15000,
            "open_orders_poll_interval_ms": 15000,
            "trade_history_poll_interval_ms": 15000,
            "empty_snapshot_threshold": 2,
            "funding_provider": "none",
            "market_stats_provider": "extended_proxy",
            "margin_model": "none",
        },
        "trade": {
            "default_time_in_force": "gtc",
            "supports_post_only": True,
            "supports_reduce_only": True,
            "tp_sl_mode": "separate",
            "bracket_order_mode": "limit_reduce_only",
        },
        "credential_form": {
            "fields": [
                {
                    "key": "api_key",
                    "label": "Variational Token (vr-token)",
                    "required": True,
                    "secret": True,
                    "input_type": "password",
                    "placeholder": "Paste the vr-token value",
                    "help_text": "Obtain from omni.variational.io cookie: vr-token",
                }
            ],
            "docs_url": None,
            "flow": "standard",
        },
        "collateral_groups": [
            {
                "group_id": "USD_STABLE",
                "label": "USD Stable",
                "assets": _USD_STABLE_ASSETS,
                "multipliers": _USD_STABLE_MULTIPLIERS,
            }
        ],
        "strategy_types": ["grid", "range_grid", "funding_arbitrage", "hedged_mm"],
    },
    {
        "slug": "ethereal",
        "name": "Ethereal",
        "status": ExchangeStatus.ACTIVE,
        "base_url": "https://tradingview.ethereal.trade",
        "logo_file": "/exchanges/ethereal_mini.svg",
        "points_label": "Ethereal Points",
        "color": "text-purple-400",
        "aliases": ["ethereal", "Ethereal"],
        "capabilities": {
            "supports_batch": False,
            "supports_amend": False,
            "supports_ws": False,
            "supports_ws_orders": False,
            "supports_ws_trades": False,
            "supports_ws_account": True,
            "supports_subaccounts": True,
            "supports_activity_points": False,
        },
        "routing": {
            "default_pair": "BTC-USD",
            "landing_priority": 30,
        },
        "data_profile": {
            "disable_trading_ws": True,
            "snapshot_poll_interval_ms": 15000,
            "open_orders_poll_interval_ms": 15000,
            "trade_history_poll_interval_ms": 15000,
            "empty_snapshot_threshold": 2,
            "funding_provider": "ethereal_api",
            "market_stats_provider": "extended_proxy",
            "margin_model": "cross_with_dynamic_mmr",
        },
        "trade": {
            "default_time_in_force": "gtc",
            "supports_post_only": False,
            "supports_reduce_only": True,
            "tp_sl_mode": "separate",
            "bracket_order_mode": "stop_market_reduce_only",
        },
        "credential_form": {
            "fields": [
                {
                    "key": "wallet_export",
                    "label": "Wallet Export",
                    "required": True,
                    "secret": True,
                    "input_type": "textarea",
                    "placeholder": "Private Key: 0x...\\nAddress: 0x...",
                    "help_text": "Paste the exported signer payload from Ethereal.",
                },
                {
                    "key": "sender_address",
                    "label": "Owner Wallet Address (Sender)",
                    "required": True,
                    "secret": False,
                    "input_type": "text",
                    "placeholder": "0x... (wallet used to link signer)",
                    "help_text": "Use the owner wallet address that linked the signer.",
                },
            ],
            "docs_url": None,
            "flow": "ethereal_wallet_export",
        },
        "collateral_groups": [
            {
                "group_id": "USD_STABLE",
                "label": "USD Stable",
                "assets": _USD_STABLE_ASSETS,
                "multipliers": _USD_STABLE_MULTIPLIERS,
            }
        ],
        "strategy_types": ["grid", "range_grid", "funding_arbitrage"],
    },
    {
        "slug": "hyperliquid",
        "name": "Hyperliquid",
        "status": ExchangeStatus.ACTIVE,
        "base_url": "https://app.hyperliquid.xyz",
        "logo_file": "/exchanges/hyperliquid_mini.svg",
        "points_label": "Hyperliquid Points",
        "color": "text-green-400",
        "aliases": ["hyperliquid", "Hyperliquid", "HL"],
        "capabilities": {
            "supports_batch": True,
            "supports_amend": True,
            "supports_ws": True,
            "supports_ws_orders": True,
            "supports_ws_trades": True,
            "supports_ws_account": True,
            "supports_subaccounts": False,
            "supports_activity_points": False,
        },
        "routing": {
            "default_pair": "BTC-USD",
            "landing_priority": 5,
        },
        "data_profile": {
            "disable_trading_ws": False,
            "snapshot_poll_interval_ms": 15000,
            "open_orders_poll_interval_ms": 15000,
            "trade_history_poll_interval_ms": 15000,
            "empty_snapshot_threshold": 3,
            "funding_provider": "none",
            "market_stats_provider": "none",
            "margin_model": "none",
        },
        "trade": {
            "default_time_in_force": "gtc",
            "supports_post_only": True,
            "supports_reduce_only": True,
            "tp_sl_mode": "none",
            "bracket_order_mode": "none",
        },
        "credential_form": {
            "fields": [
                {
                    "key": "wallet_address",
                    "label": "Wallet Address",
                    "required": True,
                    "secret": False,
                    "input_type": "text",
                    "placeholder": "0x...",
                    "help_text": "Ethereum/Arbitrum or Vault address",
                },
                {
                    "key": "private_key",
                    "label": "Private Key",
                    "required": True,
                    "secret": True,
                    "input_type": "password",
                    "placeholder": "Private key",
                    "help_text": "Arbitrum wallet or API wallet key",
                },
                {
                    "key": "use_vault",
                    "label": "Use Vault",
                    "required": False,
                    "secret": False,
                    "input_type": "text",
                    "placeholder": "false",
                    "help_text": "true if wallet is a Vault address",
                },
            ],
            "docs_url": "https://hyperliquid.gitbook.io/hyperliquid-docs",
            "flow": "standard",
        },
        "collateral_groups": [
            {
                "group_id": "USD_STABLE",
                "label": "USD Stable",
                "assets": _USD_STABLE_ASSETS,
                "multipliers": _USD_STABLE_MULTIPLIERS,
            }
        ],
        "strategy_types": [
            "grid",
            "range_grid",
            "avellaneda",
            "funding_arbitrage",
            "hedged_mm",
            "spread_grid",
        ],
    },
]


def get_exchange_seed(slug: str) -> ExchangeSeed | None:
    for exchange in SUPPORTED_EXCHANGES:
        if exchange["slug"] == slug:
            return exchange
    return None


def uses_live_account_stream(slug: str) -> bool:
    exchange = get_exchange_seed(slug)
    if exchange is None:
        return False
    return bool(
        exchange["capabilities"].get("supports_ws_account")
        and not exchange["data_profile"].get("disable_trading_ws")
    )
