import { useMemo, type MutableRefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { TickerRow } from '../data/constants';
import { ExtendedDatafeed } from '../datafeed/Datafeed';

export type ArbitragePrice = {
  priceA: number;
  priceB: number;
  spread: number;
  spreadPct: number;
  volumeA: number;
  volumeB: number;
};

const isHLExchange = (id: string | undefined): boolean =>
  Boolean(id && id.toLowerCase().includes('hyperliquid'));

export const useArbitragePrices = (
  tickersA: TickerRow[],
  tickersB: TickerRow[],
  exchangeA: string | undefined,
  exchangeB: string | undefined,
  enabled: boolean,
  hlMidsRef?: MutableRefObject<Map<string, number>>,
) => {
  const isAHL = isHLExchange(exchangeA);
  const isBHL = isHLExchange(exchangeB);
  const bothHL = isAHL && isBHL;

  // Memoize common symbols so queryKey stays stable across renders
  const commonSymbols = useMemo(() => {
    if (!enabled || !tickersA.length || !tickersB.length) return [];
    const setB = new Set(tickersB.map(t => t.pair));
    return tickersA
      .filter(t => setB.has(t.pair))
      .map(t => (typeof t.pair === 'string' ? t.pair : '').replace('/', '-'))
      .filter(Boolean);
  }, [enabled, tickersA, tickersB]);

  // Stable string key for queryKey (array refs change, but stringified value won't)
  const symbolsKey = useMemo(() => commonSymbols.join(','), [commonSymbols]);

  return useQuery<Map<string, ArbitragePrice>>({
    queryKey: ['arb-prices', exchangeA, exchangeB, symbolsKey],
    enabled: enabled && Boolean(exchangeA) && Boolean(exchangeB) && commonSymbols.length > 0,
    queryFn: async () => {
      const map = new Map<string, ArbitragePrice>();
      const mids = hlMidsRef?.current;

      const results = await Promise.allSettled(
        commonSymbols.map(async (symbol) => {
          const coin = symbol.split('-')[0];

          const [priceA, volA] = await resolvePrice(exchangeA!, symbol, coin, isAHL, mids);
          const [priceB, volB] = await resolvePrice(exchangeB!, symbol, coin, isBHL, mids);

          return { symbol, priceA, priceB, volumeA: volA, volumeB: volB };
        }),
      );

      let failedCount = 0;
      for (const result of results) {
        if (result.status === 'fulfilled') {
          const { symbol, priceA, priceB, volumeA, volumeB } = result.value;
          if (priceA <= 0 || priceB <= 0) {
            failedCount++;
            continue;
          }
          const spread = priceB - priceA;
          const spreadPct = priceA > 0 ? (spread / priceA) * 100 : 0;
          const pairKey = symbol.replace('-', '/');
          map.set(pairKey, { priceA, priceB, spread, spreadPct, volumeA, volumeB });
        } else {
          failedCount++;
        }
      }

      (map as any)._meta = {
        total: commonSymbols.length,
        resolved: map.size,
        failed: failedCount,
      };

      return map;
    },
    // Both HL: queryFn is instant (ref read), poll every 3s for fresh display
    // Mixed: queryFn does HTTP for non-HL side, poll every 15s
    refetchInterval: bothHL ? 3_000 : 15_000,
    staleTime: bothHL ? 2_000 : 10_000,
  });
};

/** Resolve price for one side: hlMids ref lookup (sync) for HL, HTTP for others. */
async function resolvePrice(
  exchange: string,
  symbol: string,
  coin: string,
  isHL: boolean,
  mids?: Map<string, number>,
): Promise<[price: number, volume: number]> {
  if (isHL && mids && mids.size > 0) {
    const mid = mids.get(coin);
    return [mid && mid > 0 ? mid : 0, 0];
  }
  try {
    const ticker = await ExtendedDatafeed.getTicker(exchange, symbol);
    return [
      ticker?.midPrice ?? ticker?.lastPrice ?? 0,
      ticker?.volume24h ?? 0,
    ];
  } catch {
    return [0, 0];
  }
}
