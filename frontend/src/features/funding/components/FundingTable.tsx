import { useState, useMemo, useCallback } from 'react';
import { RefreshCw, Info, ChevronUp, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Checkbox } from '@/components/ui/checkbox';
import type { AssetFundingRow, ExchangeInfo, TimePeriod, FundingRate, AvgAprRate, BacktestPeriod } from '../types';
import { EXCHANGE_ALIASES } from '../constants';
import { getExchangeLogo, getFundingRate, getAvgAprSpread } from '../utils';
import FundingTableRow from './FundingTableRow';

interface FundingTableProps {
    rows: AssetFundingRow[];
    exchanges: ExchangeInfo[];
    visibleColumns: string[];
    isLoading: boolean;
    isFetching: boolean;
    error: Error | null;
    selectedAsset: string | null;
    onSelect: (asset: string) => void;
    onRefresh: () => void;
    avgApr: Map<string, Record<string, AvgAprRate>>;
    orderAmount: number;
}

const PERIODS: TimePeriod[] = ['1h', '8h', '1d', '1y'];
const BACKTEST_PERIODS: BacktestPeriod[] = ['1d', '7d', '30d'];

type SortKey = 'asset' | 'spread' | 'spreadLev' | `ex:${string}`;
type SortDir = 'asc' | 'desc';

const getSpread = (rates: Record<string, FundingRate>, visibleColumns: string[], period: TimePeriod): number => {
    const values = visibleColumns
        .filter(slug => rates[slug])
        .map(slug => getFundingRate(rates[slug], period));
    if (values.length < 2) return 0;
    return Math.max(...values) - Math.min(...values);
};

const SortIcon = ({ active, dir }: { active: boolean; dir: SortDir }) => {
    if (!active) {
        return (
            <span className="inline-flex flex-col ml-1 opacity-0 group-hover/th:opacity-40 transition-opacity">
                <ChevronUp className="w-2.5 h-2.5 -mb-0.5" />
                <ChevronDown className="w-2.5 h-2.5 -mt-0.5" />
            </span>
        );
    }
    return dir === 'asc'
        ? <ChevronUp className="w-3 h-3 ml-0.5" />
        : <ChevronDown className="w-3 h-3 ml-0.5" />;
};

const FundingTable = ({
    rows,
    exchanges,
    visibleColumns,
    isLoading,
    isFetching,
    error,
    selectedAsset,
    onSelect,
    onRefresh,
    avgApr,
    orderAmount,
}: FundingTableProps) => {
    const [selectedPeriod, setSelectedPeriod] = useState<TimePeriod>('1y');
    const [sortKey, setSortKey] = useState<SortKey>('spread');
    const [sortDir, setSortDir] = useState<SortDir>('desc');
    const [backtestEnabled, setBacktestEnabled] = useState(false);
    const [backtestPeriod, setBacktestPeriod] = useState<BacktestPeriod>('7d');

    const exchangeMap = useMemo(
        () => new Map(exchanges.map(e => [e.slug, e])),
        [exchanges],
    );

    const handleSort = useCallback((key: SortKey) => {
        if (sortKey === key) {
            setSortDir(d => d === 'asc' ? 'desc' : 'asc');
        } else {
            setSortKey(key);
            setSortDir(key === 'asset' ? 'asc' : 'desc');
        }
    }, [sortKey]);

    const sortedRows = useMemo(() => {
        const dir = sortDir === 'asc' ? 1 : -1;
        const minExCount = visibleColumns.length >= 2 ? 2 : 1;

        return [...rows]
            .filter(row => {
                const count = visibleColumns.filter(slug => row.rates[slug]).length;
                return count >= minExCount;
            })
            .sort((a, b) => {
            let va: number | string = 0;
            let vb: number | string = 0;

            if (sortKey === 'asset') {
                va = a.asset;
                vb = b.asset;
                return dir * va.localeCompare(vb);
            }

            if (sortKey === 'spread') {
                if (backtestEnabled) {
                    const aAvg = avgApr.get(a.asset);
                    const bAvg = avgApr.get(b.asset);
                    va = aAvg ? getAvgAprSpread(aAvg, visibleColumns, backtestPeriod) : -Infinity;
                    vb = bAvg ? getAvgAprSpread(bAvg, visibleColumns, backtestPeriod) : -Infinity;
                } else {
                    va = getSpread(a.rates, visibleColumns, selectedPeriod);
                    vb = getSpread(b.rates, visibleColumns, selectedPeriod);
                }
            } else if (sortKey === 'spreadLev') {
                if (backtestEnabled) {
                    const aAvg = avgApr.get(a.asset);
                    const bAvg = avgApr.get(b.asset);
                    const saAvg = aAvg ? getAvgAprSpread(aAvg, visibleColumns, backtestPeriod) : 0;
                    const sbAvg = bAvg ? getAvgAprSpread(bAvg, visibleColumns, backtestPeriod) : 0;
                    va = a.maxLev != null ? saAvg * a.maxLev : -Infinity;
                    vb = b.maxLev != null ? sbAvg * b.maxLev : -Infinity;
                } else {
                    const sa = getSpread(a.rates, visibleColumns, selectedPeriod);
                    const sb = getSpread(b.rates, visibleColumns, selectedPeriod);
                    va = a.maxLev != null ? sa * a.maxLev : -Infinity;
                    vb = b.maxLev != null ? sb * b.maxLev : -Infinity;
                }
            } else if (sortKey.startsWith('ex:')) {
                const slug = sortKey.slice(3);
                if (backtestEnabled) {
                    const aprKey = `apr_${backtestPeriod}` as keyof AvgAprRate;
                    const aAvg = avgApr.get(a.asset);
                    const bAvg = avgApr.get(b.asset);
                    va = aAvg?.[slug] ? aAvg[slug][aprKey] as number : -Infinity;
                    vb = bAvg?.[slug] ? bAvg[slug][aprKey] as number : -Infinity;
                } else {
                    va = a.rates[slug] ? getFundingRate(a.rates[slug], selectedPeriod) : -Infinity;
                    vb = b.rates[slug] ? getFundingRate(b.rates[slug], selectedPeriod) : -Infinity;
                }
            }

            return dir * ((va as number) - (vb as number));
        });
    }, [rows, sortKey, sortDir, visibleColumns, selectedPeriod, avgApr, backtestPeriod, backtestEnabled]);

    const getLogoSrc = (slug: string) =>
        getExchangeLogo(EXCHANGE_ALIASES[slug] || slug);

    const totalCols = 1 + visibleColumns.length + 2;

    const thClass = 'p-3 cursor-pointer select-none group/th hover:text-foreground transition-colors';

    return (
        <div className="flex-1 bg-card rounded-xl overflow-hidden flex flex-col min-h-0 border border-border">
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
                <div className="flex items-center gap-3">
                    <h2 className="text-xs font-medium text-foreground">Funding Arbitrage Scanner</h2>
                    <span className="text-2xs text-muted-foreground px-2 py-0.5 bg-secondary rounded-xl">
                        Delta Neutral
                    </span>
                </div>
                <div className="flex items-center gap-2">
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <button className="h-5 px-1.5 text-2xs font-medium bg-accent border border-border rounded-md text-foreground hover:bg-secondary transition-colors flex items-center gap-1 focus:outline-none">
                                {selectedPeriod.toUpperCase()}
                                <ChevronDown className="w-3 h-3 text-muted-foreground" />
                            </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-0">
                            {PERIODS.map((period) => (
                                <DropdownMenuItem
                                    key={period}
                                    onClick={() => setSelectedPeriod(period)}
                                    className={`text-2xs py-1 px-3 ${selectedPeriod === period ? 'bg-secondary text-foreground' : ''}`}
                                >
                                    {period.toUpperCase()}
                                </DropdownMenuItem>
                            ))}
                        </DropdownMenuContent>
                    </DropdownMenu>
                    <Button
                        variant="ghost"
                        onClick={onRefresh}
                        disabled={isFetching}
                        className="h-8 w-8 p-0 hover:bg-accent"
                    >
                        <RefreshCw className={`w-4 h-4 text-muted-foreground hover:text-foreground transition-transform ${isFetching ? 'animate-spin' : ''}`} />
                    </Button>

                    <div className="border-l border-border h-5 mx-1" />

                    <label className="flex items-center gap-1.5 cursor-pointer select-none">
                        <Checkbox
                            checked={backtestEnabled}
                            onCheckedChange={(v) => setBacktestEnabled(v === true)}
                            className="size-3.5"
                        />
                        <span className="text-2xs font-medium text-muted-foreground uppercase">Backtest</span>
                    </label>

                    {backtestEnabled && (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button className="h-5 px-1.5 text-2xs font-medium bg-accent border border-border rounded-md text-foreground hover:bg-secondary transition-colors flex items-center gap-1 focus:outline-none">
                                    {backtestPeriod.toUpperCase()}
                                    <ChevronDown className="w-3 h-3 text-muted-foreground" />
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="min-w-0">
                                {BACKTEST_PERIODS.map((p) => (
                                    <DropdownMenuItem
                                        key={p}
                                        onClick={() => setBacktestPeriod(p)}
                                        className={`text-2xs py-1 px-3 ${backtestPeriod === p ? 'bg-secondary text-foreground' : ''}`}
                                    >
                                        {p.toUpperCase()}
                                    </DropdownMenuItem>
                                ))}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                </div>
            </div>

            {error && (
                <div className="px-4 py-2 text-xs text-red-300 bg-red-500/10 border-b border-red-500/20">
                    Failed to load funding data. Please try again.
                </div>
            )}

            {/* Table */}
            <div className="flex-1 overflow-auto custom-scrollbar">
                <table className="w-full text-left">
                    <thead className="sticky top-0 z-10">
                        <tr className="bg-secondary text-2xs uppercase text-muted-foreground font-medium">
                            <th
                                className={`${thClass} pl-4`}
                                onClick={() => handleSort('asset')}
                            >
                                <div className="flex items-center">
                                    Asset
                                    <SortIcon active={sortKey === 'asset'} dir={sortDir} />
                                </div>
                            </th>

                            {visibleColumns.map(slug => {
                                const ex = exchangeMap.get(slug);
                                const key: SortKey = `ex:${slug}`;
                                const displayName = ex?.display_name ?? slug;
                                return (
                                    <th
                                        key={slug}
                                        className={thClass}
                                        onClick={() => handleSort(key)}
                                    >
                                        <div className="flex items-center gap-1.5">
                                            <img
                                                src={getLogoSrc(slug)}
                                                alt={displayName}
                                                className="w-4 h-4 rounded-full object-cover"
                                            />
                                            <span className="whitespace-nowrap">
                                                {backtestEnabled
                                                    ? `${displayName} (${backtestPeriod.toUpperCase()} AVG)`
                                                    : displayName}
                                            </span>
                                            <SortIcon active={sortKey === key} dir={sortDir} />
                                        </div>
                                    </th>
                                );
                            })}

                            <th
                                className={thClass}
                                onClick={() => handleSort('spread')}
                            >
                                <div className="flex items-center">
                                    <span className="whitespace-nowrap">{backtestEnabled ? 'Avg Spread' : 'Spread'}</span>
                                    <SortIcon active={sortKey === 'spread'} dir={sortDir} />
                                </div>
                            </th>

                            <th
                                className={`${thClass} pr-4`}
                                onClick={() => handleSort('spreadLev')}
                            >
                                <div className="flex items-center">
                                    <span className="whitespace-nowrap">{backtestEnabled ? 'Avg Spread * Max Lev' : 'Spread * Max Lev'}</span>
                                    <SortIcon active={sortKey === 'spreadLev'} dir={sortDir} />
                                </div>
                            </th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                        {isLoading &&
                            [...Array(6)].map((_, idx) => (
                                <tr key={`skeleton-${idx}`} className="border-l-2 border-l-transparent">
                                    <td className="p-3 pl-4"><Skeleton className="h-4 w-16" /></td>
                                    {visibleColumns.map(slug => (
                                        <td key={slug} className="p-3"><Skeleton className="h-4 w-14" /></td>
                                    ))}
                                    <td className="p-3"><Skeleton className="h-4 w-16" /></td>
                                    <td className="p-3 pr-4"><Skeleton className="h-4 w-16" /></td>
                                </tr>
                            ))}
                        {!isLoading && sortedRows.length === 0 && (
                            <tr className="border-l-2 border-l-transparent">
                                <td colSpan={totalCols} className="p-6 text-center text-xs text-muted-foreground">
                                    No funding spreads available right now.
                                </td>
                            </tr>
                        )}
                        {!isLoading &&
                            sortedRows.map((row) => (
                                <FundingTableRow
                                    key={row.asset}
                                    row={row}
                                    visibleColumns={visibleColumns}
                                    selectedPeriod={selectedPeriod}
                                    isSelected={selectedAsset === row.asset}
                                    onSelect={onSelect}
                                    backtestEnabled={backtestEnabled}
                                    backtestPeriod={backtestPeriod}
                                    avgApr={avgApr.get(row.asset)}
                                    orderAmount={orderAmount}
                                />
                            ))}
                    </tbody>
                </table>
            </div>

            {/* Footer */}
            <div className="px-4 py-2 border-t border-border flex items-center gap-2 text-2xs text-muted-foreground shrink-0 bg-card">
                <Info className="w-3.5 h-3.5" />
                <span>
                    Funding rate data powered by{' '}
                    <span className="text-primary">terminal Funding Service</span>
                    . Rates are normalized per interval.
                </span>
            </div>
        </div>
    );
};

export default FundingTable;
