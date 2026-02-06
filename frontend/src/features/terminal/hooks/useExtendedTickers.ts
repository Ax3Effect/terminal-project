import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { TickerRow } from '../data/constants';

type MarketStats = {
  dailyVolume?: string;
  dailyPriceChange?: string;
  lastPrice?: string;
  fundingRate?: string;
  openInterest?: string;
};

type MarketInfo = {
  name?: string | null;
  active?: boolean;
  marketStats?: MarketStats;
};

type MarketsResponse = {
  status?: string;
  data?: MarketInfo[];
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

const fetchMarkets = async (): Promise<MarketInfo[]> => {
  const response = await fetch(`${OpenAPI.BASE}/api/v1/extended/info/markets`);
  if (!response.ok) {
    throw new Error(`Market fetch failed with ${response.status}`);
  }
  const payload = (await response.json()) as MarketsResponse;
  return Array.isArray(payload.data) ? payload.data : [];
};

const buildTickerRow = (market: MarketInfo): TickerRow | null => {
    const stats = market.marketStats;
    if (!stats) return null;
    const marketName = typeof market.name === 'string' ? market.name.trim() : '';
    if (!marketName) return null;

    const lastPrice = toNumber(stats.lastPrice);
    if (!lastPrice) return null;

  const changeAbs = toNumber(stats.dailyPriceChange);
  const prevPrice = lastPrice - changeAbs;
  const changePct = prevPrice ? (changeAbs / prevPrice) * 100 : 0;
  const volume = toNumber(stats.dailyVolume);
  const fundingRate = toNumber(stats.fundingRate) * 100;
  const openInterest = toNumber(stats.openInterest);

    const baseSymbol = marketName.split('-')[0].toUpperCase();
    return {
        pair: marketName.replace('-', '/'),
        price: String(stats.lastPrice ?? lastPrice),
        change: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : 0,
    side: changePct >= 0 ? 'LONG' : 'SHORT',
    volume: formatMetric(volume),
    funding: formatPercent(fundingRate, 4),
    oi: formatMetric(openInterest),
    leverage: MAX_LEVERAGE[baseSymbol] ?? 10,
  };
};

export const useExtendedTickers = () => {
  const query = useQuery<MarketInfo[], Error>({
    queryKey: ['extended', 'markets'],
    queryFn: fetchMarkets,
    staleTime: 10_000,
    refetchInterval: 15_000,
  });

  const tickers = useMemo(() => {
    const markets = (query.data || []).filter((market) => market.active !== false);
    const sortedMarkets = [...markets].sort((a, b) => {
      const aOi = toNumber(a.marketStats?.openInterest);
      const bOi = toNumber(b.marketStats?.openInterest);
      return bOi - aOi;
    });
    const mapped = sortedMarkets
      .map(buildTickerRow)
      .filter((item): item is TickerRow => Boolean(item));
    return mapped;
  }, [query.data]);

  return {
    tickers,
    isLoading: query.isLoading,
    error: query.error,
  };
};
