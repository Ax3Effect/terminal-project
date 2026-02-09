import { useQuery } from '@tanstack/react-query';
import { ExtendedDatafeed } from '../datafeed/Datafeed';

export type ArbitragePrice = {
  priceA: number;
  priceB: number;
  spread: number;
  spreadPct: number;
};

const BATCH_SIZE = 5;

export const useArbitragePrices = (
  exchangeA: string | undefined,
  exchangeB: string | undefined,
  symbols: string[],
  enabled: boolean,
) => {
  return useQuery<Map<string, ArbitragePrice>>({
    queryKey: ['arb-prices', exchangeA, exchangeB, symbols],
    enabled: enabled && Boolean(exchangeA) && Boolean(exchangeB) && symbols.length > 0,
    queryFn: async () => {
      const map = new Map<string, ArbitragePrice>();

      // Process in small batches to avoid flooding connections
      // (browser allows ~6 concurrent per origin)
      for (let i = 0; i < symbols.length; i += BATCH_SIZE) {
        const batch = symbols.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(
          batch.map(async (symbol) => {
            const [pA, pB] = await Promise.allSettled([
              ExtendedDatafeed.getMidPrice(exchangeA!, symbol),
              ExtendedDatafeed.getMidPrice(exchangeB!, symbol),
            ]);
            return {
              symbol,
              priceA: pA.status === 'fulfilled' ? (pA.value ?? 0) : 0,
              priceB: pB.status === 'fulfilled' ? (pB.value ?? 0) : 0,
            };
          }),
        );

        for (const result of results) {
          if (result.status === 'fulfilled') {
            const { symbol, priceA, priceB } = result.value;
            if (priceA <= 0 || priceB <= 0) continue;
            const spread = priceB - priceA;
            const spreadPct = priceA > 0 ? (spread / priceA) * 100 : 0;
            const pairKey = symbol.replace('-', '/');
            map.set(pairKey, { priceA, priceB, spread, spreadPct });
          }
        }
      }

      return map;
    },
    refetchInterval: 15_000,
    staleTime: 10_000,
  });
};
