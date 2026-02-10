import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FUNDING_API_URL } from '../constants';
import type {
    LatestRate,
    LatestRatesResponse,
    ExchangeInfo,
    FundingRate,
    AssetFundingRow,
    AvgAprRate,
    AvgAprResponse,
} from '../types';

const toPercent = (v: number | null): number => (v ?? 0) * 100;

const toFundingRate = (r: LatestRate): FundingRate => ({
    r1h: toPercent(r.rate_1h),
    r8h: toPercent(r.rate_8h),
    r1d: toPercent(r.rate_1d),
    rYear: toPercent(r.rate_annual),
    maxLev: r.max_leverage ?? null,
});

export const useFundingData = () => {
    const ratesQuery = useQuery<LatestRatesResponse>({
        queryKey: ['funding', 'rates', 'latest'],
        queryFn: async () => {
            const res = await fetch(`${FUNDING_API_URL}/api/v1/funding/rates/latest`);
            if (!res.ok) throw new Error(`Rates fetch failed: ${res.status}`);
            return res.json();
        },
        staleTime: 60_000,
        refetchInterval: 60_000,
    });

    const exchangesQuery = useQuery<ExchangeInfo[]>({
        queryKey: ['funding', 'exchanges'],
        queryFn: async () => {
            const res = await fetch(`${FUNDING_API_URL}/api/v1/funding/exchanges`);
            if (!res.ok) throw new Error(`Exchanges fetch failed: ${res.status}`);
            return res.json();
        },
        staleTime: 300_000,
    });

    const avgAprQuery = useQuery<AvgAprResponse>({
        queryKey: ['funding', 'rates', 'avg-apr'],
        queryFn: async () => {
            const res = await fetch(`${FUNDING_API_URL}/api/v1/funding/rates/avg-apr`);
            if (!res.ok) throw new Error(`Avg APR fetch failed: ${res.status}`);
            return res.json();
        },
        staleTime: 300_000,
    });

    const avgApr = useMemo<Map<string, Record<string, AvgAprRate>>>(() => {
        const data = avgAprQuery.data?.data;
        if (!data) return new Map();

        const byAsset = new Map<string, Record<string, AvgAprRate>>();
        for (const rate of data) {
            const existing = byAsset.get(rate.canonical) || {};
            existing[rate.exchange] = {
                ...rate,
                apr_1d: rate.apr_1d * 100,
                apr_7d: rate.apr_7d * 100,
                apr_30d: rate.apr_30d * 100,
            };
            byAsset.set(rate.canonical, existing);
        }
        return byAsset;
    }, [avgAprQuery.data]);

    const rows = useMemo<AssetFundingRow[]>(() => {
        const rates = ratesQuery.data?.data;
        if (!rates) return [];

        const byAsset = new Map<string, Record<string, FundingRate>>();
        for (const rate of rates) {
            const existing = byAsset.get(rate.canonical) || {};
            existing[rate.exchange] = toFundingRate(rate);
            byAsset.set(rate.canonical, existing);
        }

        return Array.from(byAsset, ([asset, rates]) => {
            const levValues = Object.values(rates)
                .map(r => r.maxLev)
                .filter((v): v is number => v != null);
            const maxLev = levValues.length > 0 ? Math.min(...levValues) : null;
            return { asset, rates, maxLev };
        });
    }, [ratesQuery.data]);

    return {
        rows,
        exchanges: exchangesQuery.data ?? [],
        avgApr,
        isLoading: ratesQuery.isLoading || exchangesQuery.isLoading,
        isFetching: ratesQuery.isFetching || exchangesQuery.isFetching,
        isBacktestLoading: avgAprQuery.isLoading,
        error: ratesQuery.error || exchangesQuery.error,
        refetch: () => {
            ratesQuery.refetch();
            exchangesQuery.refetch();
            avgAprQuery.refetch();
        },
    };
};
