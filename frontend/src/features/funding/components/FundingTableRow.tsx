import type { AssetFundingRow, TimePeriod, AvgAprRate, BacktestPeriod } from '../types';
import { getFundingRate, formatFundingRate, formatLeverage, aprToPeriodRate } from '../utils';

interface FundingTableRowProps {
    row: AssetFundingRow;
    visibleColumns: string[];
    selectedPeriod: TimePeriod;
    isSelected: boolean;
    onSelect: (asset: string) => void;
    backtestEnabled: boolean;
    backtestPeriod: BacktestPeriod;
    avgApr?: Record<string, AvgAprRate>;
    orderAmount: number;
}

const formatUsd = (val: number) => {
    const abs = Math.abs(val);
    const sign = val < 0 ? '-' : '+';
    const formatted = abs.toLocaleString('en-US', {
        minimumFractionDigits: abs >= 1 ? 0 : 2,
        maximumFractionDigits: 2,
    });
    return `${sign}$${formatted}`;
};

const FundingTableRow = ({ row, visibleColumns, selectedPeriod, isSelected, onSelect, backtestEnabled, backtestPeriod, avgApr, orderAmount }: FundingTableRowProps) => {
    const aprKey = `apr_${backtestPeriod}` as keyof AvgAprRate;

    // Get value for a given exchange depending on mode (always in selectedPeriod units)
    const getVal = (slug: string): number | undefined => {
        if (backtestEnabled) {
            const rate = avgApr?.[slug];
            if (!rate) return undefined;
            const apr = rate[aprKey] as number;
            return aprToPeriodRate(apr, selectedPeriod);
        }
        const funding = row.rates[slug];
        if (!funding) return undefined;
        return getFundingRate(funding, selectedPeriod);
    };

    const getLev = (slug: string): number | null => {
        if (backtestEnabled) {
            return avgApr?.[slug]?.max_leverage ?? null;
        }
        return row.rates[slug]?.maxLev ?? null;
    };

    // Compute rate values for highlighting
    const rateEntries = visibleColumns
        .map(slug => ({ slug, val: getVal(slug) }))
        .filter((e): e is { slug: string; val: number } => e.val !== undefined);

    const minSlug = rateEntries.length > 1 ? rateEntries.reduce((a, b) => a.val < b.val ? a : b).slug : null;
    const maxSlug = rateEntries.length > 1 ? rateEntries.reduce((a, b) => a.val > b.val ? a : b).slug : null;

    // Spread (computed from already period-adjusted values)
    const spread = rateEntries.length >= 2
        ? Math.max(...rateEntries.map(e => e.val)) - Math.min(...rateEntries.map(e => e.val))
        : 0;

    const maxLev = row.maxLev ?? null;
    const spreadTimesLev = maxLev != null ? spread * maxLev : null;

    return (
        <tr
            onClick={() => onSelect(row.asset)}
            className={`cursor-pointer transition-colors ${
                isSelected
                    ? 'bg-secondary border-l-2 border-l-primary'
                    : 'hover:bg-accent/50 border-l-2 border-l-transparent'
            }`}
        >
            {/* Asset */}
            <td className="p-3 pl-4">
                <span className="font-semibold text-sm text-foreground">{row.asset}</span>
            </td>

            {/* Exchange rate columns */}
            {visibleColumns.map(slug => {
                const val = getVal(slug);
                if (val === undefined) {
                    return (
                        <td key={slug} className="p-3">
                            <span className="text-xs text-muted-foreground">—</span>
                        </td>
                    );
                }

                const lev = getLev(slug);
                const isMin = slug === minSlug;
                const isMax = slug === maxSlug;

                return (
                    <td key={slug} className="p-3 pl-20 relative">
                        <div className="absolute left-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                            {lev != null && (
                                <span className="text-2xs text-muted-foreground bg-secondary px-1 py-0.5 rounded leading-none w-7 text-center">
                                    {formatLeverage(lev)}
                                </span>
                            )}
                            {isMin && (
                                <span className="text-2xs font-medium text-long bg-long-muted px-1 py-0.5 rounded leading-none w-10 text-center">
                                    Long
                                </span>
                            )}
                            {isMax && (
                                <span className="text-2xs font-medium text-short bg-short-muted px-1 py-0.5 rounded leading-none w-10 text-center">
                                    Short
                                </span>
                            )}
                        </div>
                        <span
                            className={`text-xs font-medium tabular-nums ${
                                isMin ? 'text-long' : isMax ? 'text-short' : 'text-foreground'
                            }`}
                        >
                            {formatFundingRate(val, selectedPeriod)}
                            {orderAmount > 0 && (() => {
                                const pnl = isMin ? -val * orderAmount / 100
                                    : isMax ? val * orderAmount / 100
                                    : val * orderAmount / 100;
                                return (
                                    <span className={`font-normal ml-1 ${pnl >= 0 ? 'text-long' : 'text-short'}`}>
                                        ({formatUsd(pnl)})
                                    </span>
                                );
                            })()}
                        </span>
                    </td>
                );
            })}

            {/* Spread */}
            <td className="p-3">
                <span className="text-xs font-medium text-accent-yellow tabular-nums">
                    {formatFundingRate(spread, selectedPeriod)}
                    {orderAmount > 0 && (
                        <span className="font-normal ml-1 opacity-70">
                            ({formatUsd(orderAmount * spread / 100)})
                        </span>
                    )}
                </span>
            </td>

            {/* Spread * Max Lev */}
            <td className="p-3 pr-4">
                <span className="text-xs font-medium text-primary tabular-nums">
                    {spreadTimesLev != null ? (
                        <>
                            {formatFundingRate(spreadTimesLev, selectedPeriod)}
                            {orderAmount > 0 && (
                                <span className="font-normal ml-1 opacity-70">
                                    ({formatUsd(orderAmount * spreadTimesLev / 100)})
                                </span>
                            )}
                        </>
                    ) : '—'}
                </span>
            </td>
        </tr>
    );
};

export default FundingTableRow;
