import { useMemo, useState, useEffect } from 'react';
import {
    RefreshCw,
    Info,
    Activity
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';

// --- Types ---
interface FundingRate {
    r1h: number;
    r8h: number;
    r1d: number;
    rYear: number;
}

type TimePeriod = '1h' | '1d' | '8h' | '1y';

interface ArbOpportunity {
    id: string;
    asset: string;
    longEx: string;
    shortEx: string;
    longLogoKey?: string;
    shortLogoKey?: string;
    longInterval?: number | null;
    shortInterval?: number | null;
    funding: FundingRate;
    longFunding?: FundingRate;
    shortFunding?: FundingRate;
    maxLevLong?: number | null;
    maxLevShort?: number | null;
    spread: number;
    oiRank?: string;
    volume?: number | null;
}

interface LorisExchangeNames {
    name: string;
    display: string;
    interval?: number;
}

interface LorisPayload {
    symbols?: string[];
    exchanges?: {
        exchanges?: string[];
        exchange_names?: LorisExchangeNames[];
    };
    funding_rates?: Record<string, Record<string, number>>;
    oi_rankings?: Record<string, string>;
    default_oi_rank?: string;
    timestamp?: string;
}

// --- Constants ---
const EXCHANGE_LOGOS: Record<string, string> = {
    'Extended': '/exchanges/ExtendedTerminalLogoMini.png',
    'Variational': '/exchanges/VariationalTerminalLogoMini.png',
};

const EXCHANGE_ALIASES: Record<string, string> = {
    extended: 'Extended',
    'Extended': 'Extended',
    extendedexchange: 'Extended',
    variational: 'Variational',
    'variational-omni': 'Variational',
    'Variational': 'Variational',
    variationalomni: 'Variational',
};

// ==========================================
// Main Funding Component
// ==========================================
const Funding = () => {
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [amounts, setAmounts] = useState<Record<string, string>>({});
    const [sliderVal, setSliderVal] = useState<Record<string, number>>({});
    const [orderType, setOrderType] = useState<Record<string, 'LIMIT' | 'MARKET'>>({});
    const [hoveredRow, setHoveredRow] = useState<string | null>(null);
    const [selectedPeriod, setSelectedPeriod] = useState<TimePeriod>('1y');
    const fundingQuery = useQuery<LorisPayload>({
        queryKey: ['funding'],
        queryFn: async () => {
            const response = await fetch(`${OpenAPI.BASE}/api/v1/funding`);
            if (!response.ok) {
                throw new Error(`Funding fetch failed with ${response.status}`);
            }
            return response.json() as Promise<LorisPayload>;
        },
        staleTime: 60_000,
        refetchInterval: 60_000,
    });

    const opportunities = useMemo<ArbOpportunity[]>(() => {
        const payload = fundingQuery.data;
        if (!payload) return [];
        const symbols = payload.symbols ?? [];
        const exchangeMeta = new Map(
            (payload.exchanges?.exchange_names ?? []).map((item) => [item.name, item]),
        );
        const fundingRates = payload.funding_rates ?? {};
        const oiRankings = payload.oi_rankings ?? {};
        const defaultRank = payload.default_oi_rank ?? '—';

        const toFundingRate = (rate8h: number): FundingRate => ({
            r8h: rate8h,
            r1h: rate8h / 8,
            r1d: rate8h * 3,
            rYear: rate8h * 3 * 365,
        });

        const toDisplayName = (exchange: string) =>
            exchangeMeta.get(exchange)?.display || exchange.toUpperCase();

        const toInterval = (exchange: string) =>
            exchangeMeta.get(exchange)?.interval ?? null;

        const toLogoKey = (exchange: string) => {
            const lower = exchange.toLowerCase();
            return EXCHANGE_ALIASES[lower] || exchange;
        };

        return symbols.flatMap((symbol) => {
            const rates = Object.entries(fundingRates).flatMap(([exchange, bySymbol]) => {
                const rawRate = bySymbol?.[symbol];
                if (rawRate === undefined || rawRate === null) return [];
                const rate8h = Number(rawRate) / 100;
                if (!Number.isFinite(rate8h)) return [];
                return [{ exchange, rate8h }];
            });
            if (rates.length < 2) return [];
            const sorted = [...rates].sort((a, b) => a.rate8h - b.rate8h);
            const longRate = sorted[0];
            const shortRate = sorted[sorted.length - 1];
            const spread8h = shortRate.rate8h - longRate.rate8h;
            const longDisplay = toDisplayName(longRate.exchange);
            const shortDisplay = toDisplayName(shortRate.exchange);
            const longLogoKey = toLogoKey(longRate.exchange);
            const shortLogoKey = toLogoKey(shortRate.exchange);
            const longInterval = toInterval(longRate.exchange);
            const shortInterval = toInterval(shortRate.exchange);

            return [
                {
                    id: `${symbol}-${longRate.exchange}-${shortRate.exchange}`,
                    asset: symbol,
                    longEx: longDisplay,
                    shortEx: shortDisplay,
                    longLogoKey,
                    shortLogoKey,
                    longInterval,
                    shortInterval,
                    funding: toFundingRate(spread8h),
                    longFunding: toFundingRate(longRate.rate8h),
                    shortFunding: toFundingRate(shortRate.rate8h),
                    maxLevLong: null,
                    maxLevShort: null,
                    spread: spread8h,
                    oiRank: oiRankings[symbol] ?? defaultRank,
                    volume: null,
                },
            ];
        });
    }, [fundingQuery.data]);

    useEffect(() => {
        if (opportunities.length === 0) {
            setSelectedId(null);
            return;
        }
        if (selectedId && opportunities.some((row) => row.id === selectedId)) {
            return;
        }
        setSelectedId(opportunities[0].id);
    }, [opportunities, selectedId]);

    const handleRefresh = () => fundingQuery.refetch();

    const handleAmountChange = (id: string, value: string) => {
        setAmounts(prev => ({ ...prev, [id]: value }));
        setSliderVal(prev => ({ ...prev, [id]: 0 })); // Reset slider on manual input
    };

    const handleSliderChange = (id: string, val: number) => {
        setSliderVal(prev => ({ ...prev, [id]: val }));
        setAmounts(prev => ({ ...prev, [id]: '' }));
    };

    const handleOrderTypeChange = (id: string, type: 'LIMIT' | 'MARKET') => {
        setOrderType(prev => ({ ...prev, [id]: type }));
    };

    const formatPercent = (val: number) => Number.isFinite(val) ? `${val.toFixed(4)}%` : '—';
    const formatApr = (val: number) => Number.isFinite(val) ? `${val.toFixed(2)}%` : '—';

    const getFundingRate = (funding: FundingRate, period: TimePeriod): number => {
        switch (period) {
            case '1h': return funding.r1h;
            case '1d': return funding.r1d;
            case '8h': return funding.r8h;
            case '1y': return funding.rYear;
        }
    };

    const formatFundingRate = (val: number, period: TimePeriod): string => {
        return period === '1y' ? formatApr(val) : formatPercent(val);
    };

    const selectedOpp = opportunities.find(d => d.id === selectedId);

    const getExchangeLogo = (exchange: string) =>
        EXCHANGE_LOGOS[exchange] || EXCHANGE_LOGOS['Extended'];

    const formatLeverage = (value?: number | null) => (value ? `${value}x` : '—');
    const formatOiRank = (rank?: string | number | null) => {
        if (rank === null || rank === undefined) return '—';
        const value = String(rank);
        if (!value || value === '—') return '—';
        return value.startsWith('#') ? value : `#${value}`;
    };

    return (
        <div className="page-container-padded">
            <div className="mx-[5%] xl:mx-[10%] min-w-0 flex gap-6 h-full">

                {/* Left: Main Table */}
                <div className="flex-1 bg-card rounded-xl overflow-hidden flex flex-col min-h-0 border border-border">
                    {/* Table Header */}
                    <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
                        <div className="flex items-center gap-3">
                            <h2 className="text-xs font-medium text-foreground">Funding Arbitrage Scanner</h2>
                            <span className="text-2xs text-muted-foreground px-2 py-0.5 bg-secondary rounded-md">
                                Delta Neutral
                            </span>
                        </div>
                        <Button
                            variant="ghost"
                            onClick={handleRefresh}
                            className="h-8 w-8 p-0 hover:bg-accent"
                        >
                            <RefreshCw className="w-4 h-4 text-muted-foreground hover:text-foreground" />
                        </Button>
                    </div>
                    {fundingQuery.error && (
                        <div className="px-4 py-2 text-xs text-red-300 bg-red-500/10 border-b border-red-500/20">
                            Failed to load funding data. Please try again.
                        </div>
                    )}

                    {/* Table */}
                    <div className="flex-1 overflow-auto custom-scrollbar">
                        <table className="w-full text-left">
                            <thead className="sticky top-0 z-10">
                                <tr className="bg-secondary text-2xs uppercase text-muted-foreground font-medium">
                                    <th className="p-3 pl-4">Asset</th>
                                    <th className="p-3">Long</th>
                                    <th className="p-3">Short</th>
                                    <th className="p-3 text-right">Spread</th>
                                    <th className="p-3 text-right">
                                        <div className="flex items-center justify-end gap-1.5 relative">
                                            <span>Funding</span>
                                            <Select
                                                value={selectedPeriod}
                                                onValueChange={(value) => setSelectedPeriod(value as TimePeriod)}
                                            >
                                                <SelectTrigger className="h-7 w-[68px] px-2 text-2xs bg-accent border-border text-foreground">
                                                    <SelectValue />
                                                </SelectTrigger>
                                                <SelectContent className="bg-popover border-border text-foreground">
                                                    {(['1h', '1d', '8h', '1y'] as TimePeriod[]).map((period) => (
                                                        <SelectItem key={period} value={period}>
                                                            {period.toUpperCase()}
                                                        </SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                    </th>
                                    <th className="p-3 text-right">OI Rank</th>
                                    <th className="p-3 text-right pr-4">Vol</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                                {fundingQuery.isLoading &&
                                    [...Array(6)].map((_, idx) => (
                                        <tr key={`skeleton-${idx}`} className="border-l-2 border-l-transparent">
                                            <td className="p-3 pl-4">
                                                <Skeleton className="h-4 w-16" />
                                            </td>
                                            <td className="p-3">
                                                <Skeleton className="h-4 w-14" />
                                            </td>
                                            <td className="p-3">
                                                <Skeleton className="h-4 w-14" />
                                            </td>
                                            <td className="p-3 text-right">
                                                <Skeleton className="h-4 w-16 ml-auto" />
                                            </td>
                                            <td className="p-3 text-right">
                                                <Skeleton className="h-4 w-16 ml-auto" />
                                            </td>
                                            <td className="p-3 text-right">
                                                <Skeleton className="h-4 w-12 ml-auto" />
                                            </td>
                                            <td className="p-3 text-right pr-4">
                                                <Skeleton className="h-4 w-12 ml-auto" />
                                            </td>
                                        </tr>
                                    ))}
                                {!fundingQuery.isLoading && opportunities.length === 0 && (
                                    <tr className="border-l-2 border-l-transparent">
                                        <td colSpan={7} className="p-6 text-center text-xs text-muted-foreground">
                                            No funding spreads available right now.
                                        </td>
                                    </tr>
                                )}
                                {!fundingQuery.isLoading && opportunities.map((row) => (
                                    <tr
                                        key={row.id}
                                        onClick={() => setSelectedId(row.id)}
                                        className={`cursor-pointer transition-colors ${selectedId === row.id
                                            ? 'bg-brand-900/20 border-l-2 border-l-brand-500'
                                            : 'hover:bg-accent/50 border-l-2 border-l-transparent'
                                            }`}
                                    >
                                        {/* Asset */}
                                        <td className="p-3 pl-4">
                                            <span className="font-semibold text-sm text-foreground">{row.asset}</span>
                                        </td>

                                        {/* Long Exchange */}
                                        <td className="p-3">
                                            <div className="flex items-center gap-2">
                                                <img
                                                    src={getExchangeLogo(row.longLogoKey ?? row.longEx)}
                                                    alt={row.longEx}
                                                    className="w-5 h-5 rounded-full object-cover"
                                                />
                                                <div className="flex items-center gap-2">
                                                    <span className="text-2xs text-foreground font-semibold">
                                                        {row.longEx}
                                                    </span>
                                                    {row.longInterval ? (
                                                        <span className="text-[10px] text-muted-foreground bg-accent px-1.5 py-0.5 rounded">
                                                            {row.longInterval}h
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </td>

                                        {/* Short Exchange */}
                                        <td className="p-3">
                                            <div className="flex items-center gap-2">
                                                <img
                                                    src={getExchangeLogo(row.shortLogoKey ?? row.shortEx)}
                                                    alt={row.shortEx}
                                                    className="w-5 h-5 rounded-full object-cover"
                                                />
                                                <div className="flex items-center gap-2">
                                                    <span className="text-2xs text-foreground font-semibold">
                                                        {row.shortEx}
                                                    </span>
                                                    {row.shortInterval ? (
                                                        <span className="text-[10px] text-muted-foreground bg-accent px-1.5 py-0.5 rounded">
                                                            {row.shortInterval}h
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </td>

                                        {/* Spread */}
                                        <td className="p-3 text-right">
                                            <span className="text-xs font-medium text-accent-yellow tabular-nums">
                                                {formatPercent(row.spread)}
                                            </span>
                                        </td>

                                        {/* Funding */}
                                        <td
                                            className="p-3 text-right relative"
                                            onMouseEnter={() => setHoveredRow(row.id)}
                                            onMouseLeave={() => setHoveredRow(null)}
                                        >
                                            <span className="text-sm font-semibold text-primary tabular-nums cursor-help">
                                                {formatFundingRate(getFundingRate(row.funding, selectedPeriod), selectedPeriod)}
                                            </span>

                                            {/* Tooltip */}
                                            {hoveredRow === row.id && (
                                                <div className="absolute right-0 top-full z-50 bg-popover border border-border rounded-xl p-3 shadow-2xl min-w-[260px] mt-1 pointer-events-none">
                                                    <div className="text-2xs text-muted-foreground uppercase mb-2 font-medium">Leverage-Adjusted APR</div>
                                                    <div className="space-y-3">
                                                        <div className="pb-2 border-b border-border">
                                                            <div className="flex items-center gap-2 mb-2">
                                                                <img src={getExchangeLogo(row.longLogoKey ?? row.longEx)} alt={row.longEx} className="w-4 h-4 rounded-full" />
                                                                <span className="text-2xs text-foreground">{row.longEx}</span>
                                                                <span className="text-2xs ml-auto text-long bg-long/10 px-1.5 py-0.5 rounded">Long {formatLeverage(row.maxLevLong)}</span>
                                                            </div>
                                                            <div className="grid grid-cols-2 gap-1 text-2xs">
                                                                {(() => {
                                                                    const longFunding = row.longFunding ?? row.funding;
                                                                    const lev = row.maxLevLong ?? 1;
                                                                    return (
                                                                        <>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">1H:</span><span className="text-long">{formatPercent(longFunding.r1h * lev)}</span></div>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">8H:</span><span className="text-long">{formatPercent(longFunding.r8h * lev)}</span></div>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">1D:</span><span className="text-long">{formatPercent(longFunding.r1d * lev)}</span></div>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">APR:</span><span className="text-primary font-semibold">{formatApr(longFunding.rYear * lev)}</span></div>
                                                                        </>
                                                                    );
                                                                })()}
                                                            </div>
                                                        </div>
                                                        <div>
                                                            <div className="flex items-center gap-2 mb-2">
                                                                <img src={getExchangeLogo(row.shortLogoKey ?? row.shortEx)} alt={row.shortEx} className="w-4 h-4 rounded-full" />
                                                                <span className="text-2xs text-foreground">{row.shortEx}</span>
                                                                <span className="text-2xs ml-auto text-short bg-short/10 px-1.5 py-0.5 rounded">Short {formatLeverage(row.maxLevShort)}</span>
                                                            </div>
                                                            <div className="grid grid-cols-2 gap-1 text-2xs">
                                                                {(() => {
                                                                    const shortFunding = row.shortFunding ?? row.funding;
                                                                    const lev = row.maxLevShort ?? 1;
                                                                    return (
                                                                        <>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">1H:</span><span className="text-short">{formatPercent(shortFunding.r1h * lev)}</span></div>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">8H:</span><span className="text-short">{formatPercent(shortFunding.r8h * lev)}</span></div>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">1D:</span><span className="text-short">{formatPercent(shortFunding.r1d * lev)}</span></div>
                                                                            <div className="flex justify-between"><span className="text-muted-foreground">APR:</span><span className="text-primary font-semibold">{formatApr(shortFunding.rYear * lev)}</span></div>
                                                                        </>
                                                                    );
                                                                })()}
                                                            </div>
                                                        </div>
                                                    </div>
                                                </div>
                                            )}
                                        </td>

                                        {/* OI */}
                                        <td className="p-3 text-right">
                                            <span className="text-xs text-foreground tabular-nums">
                                                {formatOiRank(row.oiRank)}
                                            </span>
                                        </td>

                                        {/* Volume */}
                                        <td className="p-3 text-right pr-4">
                                            <span className="text-xs font-medium text-foreground tabular-nums">
                                                {row.volume ? `$${row.volume.toFixed(0)}M` : '—'}
                                            </span>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {/* Footer */}
                    <div className="px-4 py-2 border-t border-border flex items-center gap-2 text-2xs text-muted-foreground shrink-0 bg-card">
                        <Info className="w-3.5 h-3.5" />
                        <span>
                            Funding rate data provided by{' '}
                            <a
                                href="https://loris.tools"
                                target="_blank"
                                rel="noreferrer"
                                className="text-primary hover:text-brand-300 underline-offset-2 hover:underline"
                            >
                                Loris Tools
                            </a>
                            . Rates shown are 8H-normalized.
                        </span>
                    </div>
                </div>

                {/* Right: Execution Panel */}
                <div className="w-[320px] shrink-0 h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden">
                    {/* SCROLLABLE CONTENT */}
                    <div className="flex-1 overflow-auto p-3">
                        {selectedOpp ? (
                            <div className="flex flex-col gap-3">
                                {/* Asset Info Header */}
                                <div className="flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                        <span className="text-lg font-bold text-white">{selectedOpp.asset}</span>
                                        <span className="text-2xs font-bold text-primary bg-primary/10 px-1.5 py-0.5 rounded border border-primary/20">
                                            {formatApr(selectedOpp.funding.rYear)} APR
                                        </span>
                                    </div>
                                    <span className="text-2xs text-muted-foreground">Delta Neutral</span>
                                </div>

                                {/* 1. Order Type Selector */}
                                <div className="flex bg-card border border-border rounded-xl p-1">
                                    {['LIMIT', 'MARKET'].map(type => (
                                        <Button
                                            key={type}
                                            onClick={() => handleOrderTypeChange(selectedOpp.id, type as 'LIMIT' | 'MARKET')}
                                            variant={(orderType[selectedOpp.id] || 'MARKET') === type ? 'secondary' : 'ghost'}
                                            className={`flex-1 py-1.5 text-2xs font-bold rounded-xl ${(orderType[selectedOpp.id] || 'MARKET') === type ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                                        >
                                            {type}
                                        </Button>
                                    ))}
                                </div>

                                {/* 2. Leverage Info */}
                                <div className="flex justify-between items-center text-2xs text-foreground px-1">
                                    <div className="flex items-center gap-1">
                                        <span>Leverage</span>
                                        <Info className="w-2.5 h-2.5 text-muted-foreground" />
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-long font-medium">Long {formatLeverage(selectedOpp.maxLevLong)}</span>
                                        <span className="text-muted-foreground">/</span>
                                        <span className="text-short font-medium">Short {formatLeverage(selectedOpp.maxLevShort)}</span>
                                    </div>
                                </div>

                                {/* 3. Inputs */}
                                <div className="space-y-3">
                                    {/* Price Input (Only for Limit) */}
                                    {orderType[selectedOpp.id] === 'LIMIT' && (
                                        <div className="space-y-1">
                                            <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                                <span>Price</span>
                                                <span className="cursor-pointer hover:text-primary decoration-dotted underline">Last</span>
                                            </div>
                                            <div className="relative group">
                                                <Input
                                                    type="text"
                                                    className="h-11 border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus:outline-none focus:border-primary transition-colors"
                                                    placeholder="0.00"
                                                />
                                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">USD</span>
                                            </div>
                                        </div>
                                    )}

                                    {/* Amount Input */}
                                    <div className="space-y-1">
                                        <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                            <span>Amount</span>
                                            <span className="cursor-pointer hover:text-white text-primary font-bold">USDC</span>
                                        </div>
                                        <div className="relative group">
                                            <Input
                                                type="text"
                                                value={amounts[selectedOpp.id] || ''}
                                                onChange={(e) => handleAmountChange(selectedOpp.id, e.target.value)}
                                                className="h-11 border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus:outline-none focus:border-primary transition-colors"
                                                placeholder="0.00"
                                            />
                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">USDC</span>
                                        </div>
                                    </div>
                                </div>

                                {/* 4. Slider */}
                                <div className="mb-4 mt-2">
                                    <div className="relative h-6 flex items-center">
                                        {/* Track */}
                                        <div className="absolute w-full h-1.5 bg-border rounded-full overflow-hidden">
                                            <div
                                                className="h-full transition-all duration-75 bg-primary/50"
                                                style={{ width: `${sliderVal[selectedOpp.id] || 0}%` }}
                                            />
                                        </div>

                                        {/* Ticks */}
                                        <div className="absolute w-full h-1.5 flex justify-between px-0.5 pointer-events-none">
                                            {[0, 25, 50, 75, 100].map(tick => (
                                                <div key={tick} className={`w-[2px] h-full ${(sliderVal[selectedOpp.id] || 0) >= tick ? 'bg-primary' : 'bg-black/50'}`} />
                                            ))}
                                        </div>

                                        {/* Input Range */}
                                        <input
                                            type="range"
                                            min="0"
                                            max="100"
                                            step="1"
                                            value={sliderVal[selectedOpp.id] || 0}
                                            onChange={(e) => handleSliderChange(selectedOpp.id, Number(e.target.value))}
                                            className="absolute w-full h-full opacity-0 cursor-pointer z-20"
                                        />

                                        {/* Custom Thumb */}
                                        <div
                                            className="absolute h-4 w-4 rounded-full flex items-center justify-center shadow-lg pointer-events-none transition-all duration-75 z-10 bg-primary"
                                            style={{ left: `calc(${sliderVal[selectedOpp.id] || 0}% - 8px)` }}
                                        >
                                            <div className="w-1.5 h-1.5 bg-card rounded-full" />
                                        </div>
                                    </div>

                                    {/* Percentage Labels */}
                                    <div className="flex justify-between mt-1 px-0.5">
                                        {[0, 25, 50, 75, 100].map(tick => (
                                            <button
                                                key={tick}
                                                onClick={() => handleSliderChange(selectedOpp.id, tick)}
                                                className={`text-3xs font-medium transition-colors ${(sliderVal[selectedOpp.id] || 0) === tick ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                                            >
                                                {tick}%
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                {/* BOTTOM SECTION */}
                                <div className="flex flex-col gap-3 mt-4">
                                    {/* Summary Stats */}
                                    <div className="bg-input rounded-xl p-3 space-y-2 border border-border">
                                        <div className="flex justify-between text-2xs">
                                            <span className="text-muted-foreground">Est. Monthly Yield</span>
                                            <span className="text-primary font-bold">+${((Number(amounts[selectedOpp.id] || 0) * (selectedOpp.funding.rYear / 100)) / 12).toFixed(2)}</span>
                                        </div>
                                        <div className="flex justify-between text-2xs">
                                            <span className="text-muted-foreground">Margin Required</span>
                                            <span className="text-white font-bold">${Number(amounts[selectedOpp.id] || 0).toFixed(2)}</span>
                                        </div>
                                        <div className="flex justify-between text-2xs">
                                            <span className="text-muted-foreground">Est. Fees (0.05%)</span>
                                            <span className="text-foreground font-medium">${(Number(amounts[selectedOpp.id] || 0) * 0.0005).toFixed(2)}</span>
                                        </div>
                                        <div className="flex justify-between text-2xs pt-2 border-t border-border mt-2">
                                            <span className="text-muted-foreground">Exchanges</span>
                                            <div className="flex gap-2">
                                                <span className="text-long font-medium">{selectedOpp.longEx.split(' ')[0]}</span>
                                                <span className="text-muted-foreground">/</span>
                                                <span className="text-short font-medium">{selectedOpp.shortEx.split(' ')[0]}</span>
                                            </div>
                                        </div>
                                    </div>

                                    {/* Execute Button */}
                                    <Button className="py-3.5 rounded-xl font-medium text-sm text-black transition-all active:scale-[0.98] shadow-lg flex items-center justify-center gap-2 bg-primary hover:bg-brand-400 disabled:bg-primary/50 disabled:cursor-not-allowed disabled:shadow-none">
                                        Deploy Strategy
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="h-full flex flex-col items-center justify-center text-center text-muted-foreground py-12">
                                <div className="w-12 h-12 rounded-full bg-input flex items-center justify-center mb-4">
                                    <Activity className="w-6 h-6 opacity-50" />
                                </div>
                                <h4 className="font-medium text-foreground mb-1">No Opportunity Selected</h4>
                                <p className="text-xs">Select a funding spread from the table.</p>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default Funding;
