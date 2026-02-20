export type ExchangeInputType = 'text' | 'password' | 'number' | 'textarea';
export type ExchangeCredentialFlow = 'standard' | 'ethereal_wallet_export';
export type ExchangeTpSlMode = 'inline' | 'separate' | 'none';
export type ExchangeBracketOrderMode =
    | 'limit_reduce_only'
    | 'stop_market_reduce_only'
    | 'none';
export type ExchangeTimeInForce = 'gtc' | 'ioc' | 'fok';

export interface ExchangeCredentialFieldConfig {
    key: string;
    label: string;
    required: boolean;
    secret: boolean;
    input_type: ExchangeInputType;
    placeholder?: string | null;
    help_text?: string | null;
}

export interface ExchangeCredentialFormConfig {
    fields: ExchangeCredentialFieldConfig[];
    docs_url?: string | null;
    flow: ExchangeCredentialFlow;
}

export interface ExchangeRoutingConfig {
    default_pair: string;
    landing_priority: number;
}

export interface ExchangeDataProfileConfig {
    disable_trading_ws: boolean;
    snapshot_poll_interval_ms: number;
    open_orders_poll_interval_ms: number;
    trade_history_poll_interval_ms: number;
    empty_snapshot_threshold: number;
    funding_provider: 'extended_proxy' | 'ethereal_api' | 'none';
    market_stats_provider: 'extended_proxy' | 'none';
    margin_model: 'none' | 'cross_with_dynamic_mmr';
}

export interface ExchangeTradeConfig {
    default_time_in_force: ExchangeTimeInForce;
    supports_post_only: boolean;
    supports_reduce_only: boolean;
    tp_sl_mode: ExchangeTpSlMode;
    bracket_order_mode: ExchangeBracketOrderMode;
}

export interface ExchangeCapabilitiesConfig {
    supports_batch: boolean;
    supports_amend: boolean;
    supports_ws: boolean;
    supports_ws_orders: boolean;
    supports_ws_trades: boolean;
    supports_ws_account: boolean;
    supports_subaccounts: boolean;
    supports_activity_points: boolean;
}

export interface ExchangeConfig {
    slug: string;
    name: string;
    status: string;
    base_url?: string | null;
    logo_file?: string | null;
    points_label: string;
    color: string;
    aliases: string[];
    capabilities: ExchangeCapabilitiesConfig;
    routing: ExchangeRoutingConfig;
    data_profile: ExchangeDataProfileConfig;
    trade: ExchangeTradeConfig;
    credential_form: ExchangeCredentialFormConfig;
    strategy_types: string[];
}
