import type { FundingRate, TimePeriod, AvgAprRate, BacktestPeriod } from './types';
import { EXCHANGE_LOGOS } from './constants';

export const formatPercent = (val: number) =>
    Number.isFinite(val) ? `${val.toFixed(4)}%` : '—';

export const formatApr = (val: number) =>
    Number.isFinite(val) ? `${val.toFixed(2)}%` : '—';

export const formatLeverage = (value?: number | null) =>
    value ? `${value}x` : '—';

export const formatOiRank = (rank?: string | number | null) => {
    if (rank === null || rank === undefined) return '—';
    const value = String(rank);
    if (!value || value === '—') return '—';
    return value.startsWith('#') ? value : `#${value}`;
};

export const getFundingRate = (funding: FundingRate, period: TimePeriod): number => {
    switch (period) {
        case '1h': return funding.r1h;
        case '1d': return funding.r1d;
        case '8h': return funding.r8h;
        case '1y': return funding.rYear;
    }
};

export const formatFundingRate = (val: number, period: TimePeriod): string =>
    period === '1y' ? formatApr(val) : formatPercent(val);

export const aprToPeriodRate = (apr: number, period: TimePeriod): number => {
    switch (period) {
        case '1y': return apr;
        case '1d': return apr / 365;
        case '8h': return apr / 1095;
        case '1h': return apr / 8760;
    }
};

export const getExchangeLogo = (exchange: string) =>
    EXCHANGE_LOGOS[exchange] || EXCHANGE_LOGOS['Extended'];

export const getAvgAprSpread = (
    avgRates: Record<string, AvgAprRate>,
    visibleColumns: string[],
    period: BacktestPeriod,
): number => {
    const key = `apr_${period}` as keyof AvgAprRate;
    const values = visibleColumns
        .filter(slug => avgRates[slug])
        .map(slug => avgRates[slug][key] as number)
        .filter(v => Number.isFinite(v));
    if (values.length < 2) return 0;
    return Math.max(...values) - Math.min(...values);
};
