// --- API response types (matching funding-service schemas) ---

export interface LatestRate {
    exchange: string;
    exchange_display: string;
    symbol: string;
    canonical: string;
    rate: number;
    rate_1h: number | null;
    rate_8h: number | null;
    rate_1d: number | null;
    rate_annual: number | null;
    max_leverage: number | null;
    timestamp: string;
}

export interface LatestRatesResponse {
    data: LatestRate[];
}

export interface ExchangeInfo {
    slug: string;
    display_name: string;
    funding_interval_h: number;
    active: boolean;
}

// --- UI types ---

export interface AssetFundingRow {
    asset: string;
    rates: Record<string, FundingRate>; // keyed by exchange slug
    maxLev?: number | null;
}

export interface FundingRate {
    r1h: number;
    r8h: number;
    r1d: number;
    rYear: number;
    maxLev: number | null;
}

export type TimePeriod = '1h' | '1d' | '8h' | '1y';

// --- Backtest (avg APR) types ---

export interface AvgAprRate {
    exchange: string;
    exchange_display: string;
    symbol: string;
    canonical: string;
    apr_1d: number;
    apr_7d: number;
    apr_30d: number;
    max_leverage: number;
}

export interface AvgAprResponse {
    data: AvgAprRate[];
}

export type BacktestPeriod = '1d' | '7d' | '30d';

export interface ArbOpportunity {
    id: string;
    asset: string;
    longEx: string;
    shortEx: string;
    longLogoKey?: string;
    shortLogoKey?: string;
    longInterval?: number | null;
    shortInterval?: number | null;
    funding: FundingRate;
    longFunding?: FundingRate;
    shortFunding?: FundingRate;
    maxLevLong?: number | null;
    maxLevShort?: number | null;
    spread: number;
    oiRank?: string;
    volume?: number | null;
}
