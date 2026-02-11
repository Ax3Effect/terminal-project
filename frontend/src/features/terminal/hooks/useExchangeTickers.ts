import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { TickerRow } from '../data/constants';
import { useFundingData } from '@/features/funding/hooks/useFundingData';

type MarketStats = {
  dailyVolume?: string;
  dailyPriceChange?: string;
  lastPrice?: string;
  fundingRate?: string;
  openInterest?: string;
};

type ExtendedMarketInfo = {
  name?: string | null;
  active?: boolean;
  marketStats?: MarketStats;
};

type ExtendedMarketsResponse = {
  status?: string;
  data?: ExtendedMarketInfo[];
};

type ExchangeMarketItem = {
  symbol: string;
  base_asset?: string;
  quote_asset?: string;
  raw?: Record<string, unknown>;
};

type ExchangeMarketsResponse = {
  items: ExchangeMarketItem[];
};

const MAX_LEVERAGE: Record<string, number> = {
  'BTC': 50, 'ETH': 50, 'SOL': 20, 'DOGE': 20, 'XRP': 20,
  'ADA': 20, 'AVAX': 20, 'DOT': 20, 'LINK': 20, 'UNI': 20,
  'MATIC': 20, 'ARB': 20, 'OP': 20, 'ATOM': 20, 'APT': 20,
  'NEAR': 20, 'FTM': 20, 'INJ': 20, 'TIA': 20, 'SEI': 20,
  'SUI': 10, 'PEPE': 10, 'WIF': 10, 'BONK': 10, 'JUP': 10,
  'ONDO': 10, 'RENDER': 10, 'FET': 10, 'AAVE': 10, 'MKR': 10,
  'LDO': 10, 'CRV': 10, 'RUNE': 10, 'JTO': 10, 'PYTH': 10,
  'STX': 10, 'IMX': 10, 'BLUR': 10, 'W': 10, 'ENA': 10,
  'PENDLE': 10, 'HYPE': 20, 'PUMP': 10, 'LIT': 10, 'ZEC': 10,
  'COMP': 10, 'SNX': 10,
};

const parseLeverage = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
};

const marketMaxLeverage = (market: ExchangeMarketItem | undefined): number | null => {
  if (!market?.raw) return null;
  const raw = market.raw;
  const trading =
    (raw.trading_config as Record<string, unknown> | undefined) ||
    (raw.tradingConfig as Record<string, unknown> | undefined) ||
    {};
  const candidate =
    parseLeverage(raw.max_leverage) ??
    parseLeverage(raw.maxLeverage) ??
    parseLeverage(raw.maxLeverageInitial) ??
    parseLeverage(trading.max_leverage) ??
    parseLeverage(trading.maxLeverage);
  return candidate;
};

const toNumber = (value: string | number | undefined): number => {
  if (value === undefined) return 0;
  if (typeof value === 'number') return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const formatMetric = (value: number): string => {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return value.toFixed(2);
};

const formatPercent = (value: number, decimals = 2): string =>
  `${value.toFixed(decimals)}%`;

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
  const token =
    typeof OpenAPI.TOKEN === 'function'
      ? await OpenAPI.TOKEN({ method: 'GET', url: path })
      : OpenAPI.TOKEN;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
  if (!response.ok) {
    throw new Error(`Request failed with ${response.status}`);
  }
  return response.json() as Promise<T>;
};

const fetchExtendedMarkets = async (): Promise<ExtendedMarketInfo[]> => {
  const response = await fetch(`${OpenAPI.BASE}/api/v1/extended/info/markets`);
  if (!response.ok) {
    throw new Error(`Market fetch failed with ${response.status}`);
  }
  const payload = (await response.json()) as ExtendedMarketsResponse;
  return Array.isArray(payload.data) ? payload.data : [];
};

/** Normalize symbol strings to a comparable key: "BTC/USD", "BTC-USD", "BTC-USD-PERP" → "BTC-USD" */
const normalizeSymbol = (s: string): string =>
  s.toUpperCase().replace(/\//g, '-').replace(/-?PERP$/i, '').trim();

/** Map from funding service exchange aliases to the exchange ids used in EXCHANGE_ACCOUNTS */
const FUNDING_EXCHANGE_MAP: Record<string, string> = {
  extended: 'extended',
  'Extended': 'extended',
  variational: 'variational-omni',
  'variational-omni': 'variational-omni',
  'Variational': 'variational-omni',
  ethereal: 'ethereal',
  'Ethereal': 'ethereal',
  hype: 'hype',
  'Hype': 'hype',
  hyperliquid: 'hype',
};

const resolveFundingExchange = (exchangeId: string): string[] => {
  // Return all funding service slugs that map to this exchangeId
  const slugs: string[] = [];
  for (const [slug, mapped] of Object.entries(FUNDING_EXCHANGE_MAP)) {
    if (mapped === exchangeId) slugs.push(slug);
  }
  if (slugs.length === 0) slugs.push(exchangeId);
  return slugs;
};

export const useExchangeTickers = (exchangeId: string) => {
  // 1. Fetch the market list for this specific exchange
  const exchangeMarketsQuery = useQuery<ExchangeMarketsResponse, Error>({
    queryKey: ['exchange-markets', exchangeId],
    queryFn: () => fetchWithAuth<ExchangeMarketsResponse>(`/api/v1/exchanges/${exchangeId}/markets`),
    staleTime: 60_000,
    refetchInterval: 60_000,
    enabled: Boolean(exchangeId),
  });

  // 2. Fetch Extended stats (shared queryKey — reuses cache across components)
  const extendedQuery = useQuery<ExtendedMarketInfo[], Error>({
    queryKey: ['extended', 'markets'],
    queryFn: fetchExtendedMarkets,
    staleTime: 10_000,
    refetchInterval: 15_000,
  });

  // 3. Real per-exchange funding rates
  const { rows: fundingRows } = useFundingData();

  // 4. Build TickerRow[] for selected exchange
  const tickers = useMemo(() => {
    const exchangeMarkets = exchangeMarketsQuery.data?.items;
    const extendedMarkets = (extendedQuery.data || []).filter(m => m.active !== false);

    // Build a lookup from normalized symbol → Extended data
    const extendedBySymbol = new Map<string, ExtendedMarketInfo>();
    for (const m of extendedMarkets) {
      const name = typeof m.name === 'string' ? m.name.trim() : '';
      if (!name) continue;
      extendedBySymbol.set(normalizeSymbol(name), m);
    }

    // Build funding lookup: normalized asset → FundingRate for this exchange
    const fundingSlugs = resolveFundingExchange(exchangeId);
    const fundingByAsset = new Map<string, number>();
    for (const row of fundingRows) {
      for (const slug of fundingSlugs) {
        const rate = row.rates[slug];
        if (rate) {
          fundingByAsset.set(row.asset.toUpperCase(), rate.r1h);
          break;
        }
      }
    }

    // If we have exchange-specific market list, use it to filter
    if (exchangeMarkets && exchangeMarkets.length > 0) {
      const rows: TickerRow[] = [];

      for (const market of exchangeMarkets) {
        const sym = normalizeSymbol(market.symbol);
        const extended = extendedBySymbol.get(sym);
        const stats = extended?.marketStats;

        const baseSymbol = sym.split('-')[0].toUpperCase();
        const pair = sym.replace('-', '/');

        const lastPrice = stats ? toNumber(stats.lastPrice) : 0;
        if (!lastPrice) continue;

        const changeAbs = toNumber(stats?.dailyPriceChange);
        const prevPrice = lastPrice - changeAbs;
        const changePct = prevPrice ? (changeAbs / prevPrice) * 100 : 0;
        const volume = toNumber(stats?.dailyVolume);
        const openInterest = toNumber(stats?.openInterest);

        // Prefer per-exchange funding from funding service, fallback to Extended data
        let fundingRate: number;
        const perExchangeFunding = fundingByAsset.get(baseSymbol);
        if (perExchangeFunding !== undefined) {
          fundingRate = perExchangeFunding;
        } else {
          fundingRate = toNumber(stats?.fundingRate) * 100;
        }

        rows.push({
          pair,
          price: String(stats?.lastPrice ?? lastPrice),
          change: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : 0,
          side: changePct >= 0 ? 'LONG' : 'SHORT',
          volume: formatMetric(volume),
          funding: formatPercent(fundingRate, 4),
          oi: formatMetric(openInterest),
          leverage: marketMaxLeverage(market) ?? MAX_LEVERAGE[baseSymbol] ?? 10,
        });
      }

      // Sort by OI descending
      rows.sort((a, b) => {
        const aOi = parseMetric(a.oi);
        const bOi = parseMetric(b.oi);
        return bOi - aOi;
      });

      return rows;
    }

    // Fallback: if no exchange market list available, use Extended data directly
    // (same behavior as useExtendedTickers)
    const sorted = [...extendedMarkets].sort((a, b) => {
      const aOi = toNumber(a.marketStats?.openInterest);
      const bOi = toNumber(b.marketStats?.openInterest);
      return bOi - aOi;
    });

    const rows: TickerRow[] = [];
    for (const market of sorted) {
      const stats = market.marketStats;
      if (!stats) continue;
      const marketName = typeof market.name === 'string' ? market.name.trim() : '';
      if (!marketName) continue;

      const lastPrice = toNumber(stats.lastPrice);
      if (!lastPrice) continue;

      const changeAbs = toNumber(stats.dailyPriceChange);
      const prevPrice = lastPrice - changeAbs;
      const changePct = prevPrice ? (changeAbs / prevPrice) * 100 : 0;
      const volume = toNumber(stats.dailyVolume);
      const openInterest = toNumber(stats.openInterest);

      const baseSymbol = marketName.split('-')[0].toUpperCase();

      let fundingRate: number;
      const perExchangeFunding = fundingByAsset.get(baseSymbol);
      if (perExchangeFunding !== undefined) {
        fundingRate = perExchangeFunding;
      } else {
        fundingRate = toNumber(stats.fundingRate) * 100;
      }

      rows.push({
        pair: marketName.replace('-', '/'),
        price: String(stats.lastPrice ?? lastPrice),
        change: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : 0,
        side: changePct >= 0 ? 'LONG' : 'SHORT',
        volume: formatMetric(volume),
        funding: formatPercent(fundingRate, 4),
        oi: formatMetric(openInterest),
        leverage: MAX_LEVERAGE[baseSymbol] ?? 10,
      });
    }
    return rows;
  }, [exchangeMarketsQuery.data, extendedQuery.data, fundingRows, exchangeId]);

  return {
    tickers,
    isLoading: exchangeMarketsQuery.isLoading || extendedQuery.isLoading,
    error: exchangeMarketsQuery.error || extendedQuery.error,
  };
};

/** Parse formatted metric string back to number (for sorting) */
const parseMetric = (value: string | undefined): number => {
  if (!value) return 0;
  const normalized = value.trim().toUpperCase();
  const numeric = parseFloat(normalized.replace(/[$,]/g, ''));
  if (!Number.isFinite(numeric)) return 0;
  if (normalized.endsWith('B')) return numeric * 1_000_000_000;
  if (normalized.endsWith('M')) return numeric * 1_000_000;
  if (normalized.endsWith('K')) return numeric * 1_000;
  return numeric;
};
