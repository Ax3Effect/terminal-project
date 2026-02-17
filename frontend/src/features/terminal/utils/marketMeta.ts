import type { ExchangeMarket } from '../types/market';

export const normalizeSymbolKey = (value: string): string =>
    value.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/PERP$/, '');

export const parseNumberSafe = (value: number | string | null | undefined): number | null => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const cleaned = value.replace(/[$,]/g, '');
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
};

export const getMarketAliases = (market: ExchangeMarket): string[] => {
    const aliases = [
        market.symbol,
        market.display_symbol ?? undefined,
        market.exchange_market_id ?? undefined,
        ...(Array.isArray(market.aliases) ? market.aliases : []),
    ];
    const normalized = aliases
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map((value) => value.trim());
    return Array.from(new Set(normalized));
};

export const getMarketRules = (market: ExchangeMarket): {
    assetPrecision: number | null;
    minOrderSize: string | number | null;
    orderSizeStep: string | number | null;
    maxLeverage: number | null;
    exchangeMarketId: string | null;
} => {
    const precisionCandidate =
        typeof market.asset_precision === 'number'
            ? market.asset_precision
            : parseNumberSafe(market.asset_precision ?? null);
    const minOrderSize = market.min_order_size ?? null;
    const orderSizeStep = market.order_size_step ?? market.lot_size ?? null;
    const maxLeverage = parseNumberSafe(market.max_leverage ?? null);
    const exchangeMarketId = market.exchange_market_id ?? null;

    return {
        assetPrecision:
            typeof precisionCandidate === 'number' && Number.isFinite(precisionCandidate)
                ? Number(precisionCandidate)
                : null,
        minOrderSize,
        orderSizeStep,
        maxLeverage: maxLeverage && maxLeverage > 0 ? maxLeverage : null,
        exchangeMarketId,
    };
};

export const findMarketBySymbol = (
    markets: ExchangeMarket[],
    marketSymbolKey: string,
    asset: string,
    quoteAsset: string,
): ExchangeMarket | null => {
    const marketBaseQuoteKey = `${asset.toUpperCase()}${quoteAsset}`;
    const byAlias = markets.find((market) =>
        getMarketAliases(market).some((alias) => normalizeSymbolKey(alias) === marketSymbolKey),
    );
    if (byAlias) return byAlias;
    const byPair = markets.find(
        (market) => normalizeSymbolKey(market.symbol) === marketBaseQuoteKey,
    );
    if (byPair) return byPair;
    const byUsd = markets.find(
        (market) => normalizeSymbolKey(market.symbol) === `${asset.toUpperCase()}USD`,
    );
    return byUsd ?? null;
};
