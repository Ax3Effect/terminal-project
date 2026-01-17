import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import { TICKER_DATA, type TickerRow } from '../data/constants';

type MarketStats = {
  dailyVolume?: string;
  dailyPriceChange?: string;
  lastPrice?: string;
  fundingRate?: string;
  openInterest?: string;
};

type MarketInfo = {
  name: string;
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

    const lastPrice = toNumber(stats.lastPrice);
    if (!lastPrice) return null;

  const changeAbs = toNumber(stats.dailyPriceChange);
  const prevPrice = lastPrice - changeAbs;
  const changePct = prevPrice ? (changeAbs / prevPrice) * 100 : 0;
  const volume = toNumber(stats.dailyVolume);
  const fundingRate = toNumber(stats.fundingRate) * 100;
  const openInterest = toNumber(stats.openInterest);

    return {
        pair: market.name.replace('-', '/'),
        price: String(stats.lastPrice ?? lastPrice),
        change: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : 0,
    side: changePct >= 0 ? 'LONG' : 'SHORT',
    volume: formatMetric(volume),
    funding: formatPercent(fundingRate, 4),
    oi: formatMetric(openInterest),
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
    if (mapped.length === 0) return TICKER_DATA;
    return mapped;
  }, [query.data]);

  return {
    tickers,
    isLoading: query.isLoading,
    error: query.error,
  };
};
