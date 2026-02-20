export interface ExchangeMarket {
    symbol: string;
    base_asset?: string;
    quote_asset?: string;
    tick_size?: string | number | null;
    lot_size?: string | number | null;
    min_notional?: string | number | null;
    exchange_market_id?: string | null;
    display_symbol?: string | null;
    aliases?: string[];
    asset_precision?: number | null;
    min_order_size?: string | number | null;
    order_size_step?: string | number | null;
    max_leverage?: string | number | null;
    // Optional live snapshot (populated by exchanges that self-provide stats)
    last_price?: string | number | null;
    volume_24h?: string | number | null;
    open_interest?: string | number | null;
    funding_rate?: string | number | null;
    prev_day_price?: string | number | null;
}

export interface ExchangeMarketsResponse {
    items: ExchangeMarket[];
}
