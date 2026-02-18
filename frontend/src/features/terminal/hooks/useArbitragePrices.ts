import { useMemo } from 'react';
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

export const useArbitragePrices = (
  tickersA: TickerRow[],
  tickersB: TickerRow[],
  exchangeA: string | undefined,
  exchangeB: string | undefined,
  enabled: boolean,
) => {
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

      // All symbols in parallel — no batching
      const results = await Promise.allSettled(
        commonSymbols.map(async (symbol) => {
          const [tA, tB] = await Promise.allSettled([
            ExtendedDatafeed.getTicker(exchangeA!, symbol),
            ExtendedDatafeed.getTicker(exchangeB!, symbol),
          ]);
          const tickerA = tA.status === 'fulfilled' ? tA.value : null;
          const tickerB = tB.status === 'fulfilled' ? tB.value : null;
          return {
            symbol,
            priceA: tickerA?.midPrice ?? tickerA?.lastPrice ?? 0,
            priceB: tickerB?.midPrice ?? tickerB?.lastPrice ?? 0,
            volumeA: tickerA?.volume24h ?? 0,
            volumeB: tickerB?.volume24h ?? 0,
          };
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

      // Attach metadata for UI consumption
      (map as any)._meta = {
        total: commonSymbols.length,
        resolved: map.size,
        failed: failedCount,
      };

      return map;
    },
    refetchInterval: 15_000,
    staleTime: 10_000,
  });
};
