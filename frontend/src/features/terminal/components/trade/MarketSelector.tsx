import { useState, useMemo, useEffect, useCallback } from 'react';
import { Search, Loader2, Star } from 'lucide-react';
import { Input } from '@/components/ui/input';
import type { TickerRow } from '../../data/constants';
import type { ExchangeAccount } from '../../types/types';
import type { ArbitragePrice } from '../../hooks/useArbitragePrices';

const RWA_SYMBOLS = ['ONDO', 'MKR', 'PENDLE', 'SNX', 'COMP', 'AAVE'];

const formatVolume = (value: number): string => {
    if (value <= 0) return '-';
    const abs = Math.abs(value);
    if (abs >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
    return `$${value.toFixed(0)}`;
};

type Category = 'all' | 'favorites' | 'gainers' | 'losers' | 'rwa';
type SortColumn = 'pair' | 'price' | 'change' | 'volume' | 'funding' | 'oi'
    | 'priceA' | 'priceB' | 'spread' | 'spreadPct' | 'fundDiff' | 'fundArb' | 'totalVol';

const FAVORITES_KEY = 'terminal:favorites';

const loadFavorites = (): Set<string> => {
    try {
        const raw = localStorage.getItem(FAVORITES_KEY);
        return raw ? new Set(JSON.parse(raw)) : new Set();
    } catch {
        return new Set();
    }
};

const saveFavorites = (favs: Set<string>) => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([...favs]));
};

interface MarketSelectorProps {
    tickers: TickerRow[];
    activeTicker: TickerRow;
    onSelect: (ticker: TickerRow) => void;
    onClose: () => void;
    exchangeId: string;
    arbitrageMode?: boolean;
    fundingMode?: boolean;
    arbitrageExchanges?: ExchangeAccount[];
    arbitragePrices?: Map<string, ArbitragePrice>;
    arbitrageFunding?: Map<string, { rateA: number; rateB: number; diff: number; arb: number }>;
    arbPricesLoading?: boolean;
    warningMessage?: string | null;
}

const parseMetric = (value: string | undefined): number => {
    if (!value) return 0;
    const normalized = value.trim().toUpperCase();
    const numeric = parseFloat(normalized.replace(/[$,]/g, ''));
    if (!Number.isFinite(numeric)) return 0;
    if (normalized.endsWith('B')) return numeric * 1_000_000_000;
    if (normalized.endsWith('M')) return numeric * 1_000_000;
    if (normalized.endsWith('K')) return numeric * 1_000;
    return numeric;
};

const CATEGORIES: { key: Category; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'favorites', label: 'Favorites' },
    { key: 'gainers', label: 'Top Gainers' },
    { key: 'losers', label: 'Top Losers' },
    { key: 'rwa', label: 'RWA' },
];

const getPair = (ticker: TickerRow): string => {
    if (typeof ticker.pair === 'string' && ticker.pair.trim()) {
        return ticker.pair;
    }
    return 'BTC-USD';
};

interface ArbitrageData {
    priceA: number;
    priceB: number;
    spread: number;
    spreadPct: number;
    fundDiff: number;
    fundArb: number;
    labelA: string;
    labelB: string;
    volumeA: number;
    volumeB: number;
    totalVolume: number;
}

const MarketSelector = ({
    tickers,
    activeTicker,
    onSelect,
    onClose: _onClose,
    exchangeId,
    arbitrageMode,
    fundingMode,
    arbitrageExchanges = [],
    arbitragePrices,
    arbitrageFunding,
    arbPricesLoading,
    warningMessage,
}: MarketSelectorProps) => {
    const [searchQuery, setSearchQuery] = useState('');
    const [activeCategory, setActiveCategory] = useState<Category>('all');
    const [sortBy, setSortBy] = useState<SortColumn>(arbitrageMode ? 'totalVol' : 'oi');
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
    const [fundingPeriod, setFundingPeriod] = useState<'1h' | '8h' | '1d' | '1y'>('1h');
    const [favorites, setFavorites] = useState<Set<string>>(loadFavorites);

    const isFavorite = useCallback((pair: string) => favorites.has(`${exchangeId}:${pair}`), [favorites, exchangeId]);

    const toggleFavorite = useCallback((e: React.MouseEvent, pair: string) => {
        e.stopPropagation();
        const key = `${exchangeId}:${pair}`;
        setFavorites(prev => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key); else next.add(key);
            saveFavorites(next);
            return next;
        });
    }, [exchangeId]);

    const isArb = arbitrageMode && arbitrageExchanges.length >= 2;
    const isArbFunding = isArb && fundingMode;

    // Reset sort column when switching between arb / normal modes
    useEffect(() => {
        if (arbitrageMode) {
            setSortBy('totalVol');
        } else {
            setSortBy('oi');
        }
        setSortDir('desc');
    }, [arbitrageMode]);

    const cycleFundingPeriod = () => {
        setFundingPeriod(prev => {
            const cycle: typeof prev[] = ['1h', '8h', '1d', '1y'];
            return cycle[(cycle.indexOf(prev) + 1) % cycle.length];
        });
    };

    const fundingMultiplier = (period: typeof fundingPeriod) => {
        switch (period) {
            case '1h': return 1;
            case '8h': return 8;
            case '1d': return 24;
            case '1y': return 24 * 365;
        }
    };

    const handleSort = (column: SortColumn) => {
        if (sortBy === column) {
            setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
        } else {
            setSortBy(column);
            setSortDir('desc');
        }
    };

    // Build arbDataMap from real data props
    const arbDataMap = useMemo(() => {
        if (!isArb || !arbitragePrices) return new Map<string, ArbitrageData>();
        const map = new Map<string, ArbitrageData>();
        for (const [symbol, prices] of arbitragePrices) {
            const funding = arbitrageFunding?.get(symbol);
            const fundDiffRaw = funding?.diff ?? 0;
            const volA = prices.volumeA ?? 0;
            const volB = prices.volumeB ?? 0;
            map.set(symbol, {
                priceA: prices.priceA,
                priceB: prices.priceB,
                spread: prices.spread,
                spreadPct: prices.spreadPct,
                fundDiff: fundDiffRaw,
                fundArb: funding?.arb ?? Math.abs(fundDiffRaw) * 24 * 365,
                labelA: arbitrageExchanges[0]?.name || 'Exchange A',
                labelB: arbitrageExchanges[1]?.name || 'Exchange B',
                volumeA: volA,
                volumeB: volB,
                totalVolume: volA + volB,
            });
        }
        return map;
    }, [isArb, arbitragePrices, arbitrageFunding, arbitrageExchanges]);

    const filteredTickers = useMemo(() => {
        let data = [...tickers];

        // In arb mode with loaded data, filter to only common pairs
        if (isArb && arbDataMap.size > 0) {
            data = data.filter(t => arbDataMap.has(getPair(t)));
        }

        // Search filter
        if (searchQuery) {
            const query = searchQuery.toLowerCase();
            data = data.filter(t => getPair(t).toLowerCase().includes(query));
        }

        // Category filter
        switch (activeCategory) {
            case 'favorites':
                data = data.filter(t => isFavorite(getPair(t)));
                break;
            case 'gainers':
                data = data.filter(t => t.change > 0);
                break;
            case 'losers':
                data = data.filter(t => t.change < 0);
                break;
            case 'rwa':
                data = data.filter(t => {
                    const pair = getPair(t).toUpperCase();
                    return RWA_SYMBOLS.some(s => pair.startsWith(s));
                });
                break;
        }

        // Category-specific default sort
        if (activeCategory === 'gainers') {
            data.sort((a, b) => b.change - a.change);
            if (sortBy !== 'change') {
                // Apply user sort on top
            } else {
                return sortDir === 'desc' ? data : data.reverse();
            }
        } else if (activeCategory === 'losers') {
            data.sort((a, b) => a.change - b.change);
            if (sortBy !== 'change') {
                // Apply user sort on top
            } else {
                return sortDir === 'asc' ? data : data.reverse();
            }
        }

        // User sort
        data.sort((a, b) => {
            // Pin favorites to top in "all" category
            if (activeCategory === 'all') {
                const aFav = isFavorite(getPair(a)) ? 1 : 0;
                const bFav = isFavorite(getPair(b)) ? 1 : 0;
                if (aFav !== bFav) return bFav - aFav;
            }

            let aVal: number | string = 0, bVal: number | string = 0;
            const aPair = getPair(a);
            const bPair = getPair(b);
            switch (sortBy) {
                case 'pair': return sortDir === 'asc' ? aPair.localeCompare(bPair) : bPair.localeCompare(aPair);
                case 'price':
                    aVal = parseFloat(a.price.replace(/[$,]/g, ''));
                    bVal = parseFloat(b.price.replace(/[$,]/g, ''));
                    break;
                case 'change':
                    aVal = a.change;
                    bVal = b.change;
                    break;
                case 'volume':
                    aVal = parseMetric(a.volume);
                    bVal = parseMetric(b.volume);
                    break;
                case 'funding':
                    aVal = parseFloat((a.funding || '0').replace('%', ''));
                    bVal = parseFloat((b.funding || '0').replace('%', ''));
                    break;
                case 'oi':
                    aVal = parseMetric(a.oi);
                    bVal = parseMetric(b.oi);
                    break;
                case 'priceA':
                    aVal = arbDataMap.get(aPair)?.priceA ?? 0;
                    bVal = arbDataMap.get(bPair)?.priceA ?? 0;
                    break;
                case 'priceB':
                    aVal = arbDataMap.get(aPair)?.priceB ?? 0;
                    bVal = arbDataMap.get(bPair)?.priceB ?? 0;
                    break;
                case 'spread':
                    aVal = Math.abs(arbDataMap.get(aPair)?.spread ?? 0);
                    bVal = Math.abs(arbDataMap.get(bPair)?.spread ?? 0);
                    break;
                case 'spreadPct':
                    // Sort by signed value so direction is visible
                    aVal = arbDataMap.get(aPair)?.spreadPct ?? 0;
                    bVal = arbDataMap.get(bPair)?.spreadPct ?? 0;
                    break;
                case 'fundDiff':
                    aVal = Math.abs(arbDataMap.get(aPair)?.fundDiff ?? 0);
                    bVal = Math.abs(arbDataMap.get(bPair)?.fundDiff ?? 0);
                    break;
                case 'fundArb':
                    aVal = arbDataMap.get(aPair)?.fundArb ?? 0;
                    bVal = arbDataMap.get(bPair)?.fundArb ?? 0;
                    break;
                case 'totalVol':
                    aVal = arbDataMap.get(aPair)?.totalVolume ?? 0;
                    bVal = arbDataMap.get(bPair)?.totalVolume ?? 0;
                    break;
            }
            return sortDir === 'asc' ? (aVal as number) - (bVal as number) : (bVal as number) - (aVal as number);
        });

        return data;
    }, [sortBy, sortDir, searchQuery, tickers, activeCategory, arbDataMap, isArb, isFavorite]);

    // Column labels from exchange names
    const labelA = arbitrageExchanges[0]?.name || 'Price A';
    const labelB = arbitrageExchanges[1]?.name || 'Price B';

    // Grid class based on mode
    const gridCols = isArbFunding ? 'grid-cols-8' : isArb ? 'grid-cols-7' : 'grid-cols-7';

    return (
        <div className="absolute top-[64px] left-0 w-[800px] bg-background border border-border shadow-2xl z-[70] rounded-xl overflow-hidden animate-in fade-in zoom-in-95 duration-100">
            {/* Warning Banner */}
            {warningMessage && (
                <div className="px-4 py-2.5 bg-accent-yellow/10 border-b border-accent-yellow/30 flex items-center gap-2">
                    <span className="text-accent-yellow text-xs font-medium">{warningMessage}</span>
                </div>
            )}
            {/* Search Bar */}
            <div className="p-3 border-b border-border">
                <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input
                        autoFocus
                        type="text"
                        placeholder="Search market..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className="pl-9 text-2xs"
                    />
                </div>
            </div>

            {/* Category Tabs */}
            <div className="flex items-center gap-2 px-4 py-2 border-b border-border">
                {CATEGORIES.map(cat => (
                    <button
                        key={cat.key}
                        onClick={() => setActiveCategory(cat.key)}
                        className={`px-3 py-1 rounded-xl text-2xs font-medium transition-colors ${
                            activeCategory === cat.key
                                ? 'bg-input text-foreground'
                                : 'text-muted-foreground hover:text-foreground'
                        }`}
                    >
                        {cat.label}
                    </button>
                ))}
            </div>

            {/* Header */}
            {isArbFunding ? (
                <div className={`grid ${gridCols} px-4 py-2 bg-popover border-b border-border text-2xs text-muted-foreground uppercase`}>
                    <div className="col-span-2 cursor-pointer hover:text-foreground" onClick={() => handleSort('pair')}>Market</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('totalVol')}>Total Vol</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('priceA')}>
                        <div>{labelA}</div>
                    </div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('priceB')}>
                        <div>{labelB}</div>
                    </div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('spreadPct')}>Spread %</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('fundDiff')}>Fund Diff</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('fundArb')}>Fund Arb</div>
                </div>
            ) : isArb ? (
                <div className={`grid ${gridCols} px-4 py-2 bg-popover border-b border-border text-2xs text-muted-foreground uppercase`}>
                    <div className="col-span-2 cursor-pointer hover:text-foreground" onClick={() => handleSort('pair')}>Market</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('totalVol')}>Total Vol</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('priceA')}>
                        <div>{labelA}</div>
                    </div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('priceB')}>
                        <div>{labelB}</div>
                    </div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('spread')}>Spread $</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('spreadPct')}>Spread %</div>
                </div>
            ) : (
                <div className={`grid ${gridCols} px-4 py-2 bg-popover border-b border-border text-2xs text-muted-foreground uppercase`}>
                    <div className="col-span-2 cursor-pointer hover:text-foreground" onClick={() => handleSort('pair')}>Market</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('price')}>Price</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('change')}>24h %</div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('volume')}>Vol</div>
                    <div className="text-right flex items-center justify-end gap-1">
                        <span className="cursor-pointer hover:text-foreground" onClick={cycleFundingPeriod}>{fundingPeriod}</span>
                        <span className="cursor-pointer hover:text-foreground" onClick={() => handleSort('funding')}>Funding</span>
                    </div>
                    <div className="text-right cursor-pointer hover:text-foreground" onClick={() => handleSort('oi')}>OI</div>
                </div>
            )}

            {/* List */}
            <div className="max-h-[400px] overflow-y-auto custom-scrollbar">
                {/* Loading / error indicator for arb mode */}
                {isArb && arbPricesLoading && arbDataMap.size === 0 && (
                    <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span className="text-2xs">
                            {arbitrageExchanges.length < 2
                                ? 'Select 2 exchanges to compare...'
                                : 'Loading prices from both exchanges...'}
                        </span>
                    </div>
                )}
                {isArb && !arbPricesLoading && arbDataMap.size === 0 && (
                    <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
                        <span className="text-2xs">No common markets found between exchanges</span>
                    </div>
                )}
                {isArb && arbDataMap.size > 0 && (() => {
                    const meta = (arbitragePrices as any)?._meta;
                    if (meta && meta.failed > 0) {
                        return (
                            <div className="flex items-center justify-center gap-2 py-1 text-muted-foreground border-b border-border">
                                <span className="text-3xs">
                                    {meta.resolved}/{meta.total} markets loaded ({meta.failed} unavailable)
                                </span>
                            </div>
                        );
                    }
                    return null;
                })()}

                {/* Show rows only when we have data (or not in arb mode) */}
                {(!isArb || !arbPricesLoading || arbDataMap.size > 0) && filteredTickers.map((t) => {
                    const pair = getPair(t);
                    const activePairStr = getPair(activeTicker);
                    const arbData = arbDataMap.get(pair);

                    if (isArbFunding) {
                        const displayFundDiff = (arbData?.fundDiff ?? 0) * fundingMultiplier(fundingPeriod);
                        const displayFundArb = fundingPeriod === '1y'
                            ? (arbData?.fundArb ?? 0)
                            : Math.abs(arbData?.fundDiff ?? 0) * fundingMultiplier(fundingPeriod);
                        return (
                            <div
                                key={pair}
                                onClick={() => onSelect(t)}
                                className={`grid ${gridCols} px-4 py-2.5 hover:bg-accent cursor-pointer border-bg-hover transition-colors items-center group`}
                            >
                                <div className="col-span-2 flex items-center gap-2">
                                    <Star
                                        className={`w-3 h-3 shrink-0 cursor-pointer transition-colors ${isFavorite(pair) ? 'fill-yellow-400 text-yellow-400' : 'text-muted-foreground/40 hover:text-yellow-400'}`}
                                        onClick={(e) => toggleFavorite(e, pair)}
                                    />
                                    <span className={`text-2xs font-medium ${pair === activePairStr ? 'text-primary' : 'text-foreground group-hover:text-foreground'}`}>
                                        {pair.replace('-PERP', '')}
                                    </span>
                                    {t.leverage && (
                                        <span className="text-3xs font-medium text-muted-foreground bg-input rounded px-1 py-0.5">
                                            {t.leverage}x
                                        </span>
                                    )}
                                </div>
                                <div className="text-right text-2xs text-muted-foreground tabular-nums relative group/vol">
                                    {arbData ? formatVolume(arbData.totalVolume) : '-'}
                                    {arbData && arbData.totalVolume > 0 && (
                                        <div className="absolute right-0 top-full mt-1 z-[80] hidden group-hover/vol:block bg-popover border border-border rounded-lg px-3 py-2 shadow-xl whitespace-nowrap">
                                            <div className="text-3xs text-muted-foreground mb-1">Volume breakdown</div>
                                            <div className="flex flex-col gap-0.5">
                                                <div className="flex justify-between gap-4 text-2xs">
                                                    <span className="text-muted-foreground">{arbData.labelA}</span>
                                                    <span className="text-foreground tabular-nums">{formatVolume(arbData.volumeA)}</span>
                                                </div>
                                                <div className="flex justify-between gap-4 text-2xs">
                                                    <span className="text-muted-foreground">{arbData.labelB}</span>
                                                    <span className="text-foreground tabular-nums">{formatVolume(arbData.volumeB)}</span>
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData ? arbData.priceA.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-'}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData ? arbData.priceB.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-'}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${(arbData?.spreadPct ?? 0) >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData ? `${arbData.spreadPct >= 0 ? '+' : ''}${arbData.spreadPct.toFixed(4)}%` : '-'}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${displayFundDiff >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData ? `${displayFundDiff >= 0 ? '+' : ''}${displayFundDiff.toFixed(4)}%` : '-'}
                                </div>
                                <div className="text-right text-2xs text-accent-yellow tabular-nums">
                                    {arbData ? `${displayFundArb.toFixed(2)}%` : '-'}
                                </div>
                            </div>
                        );
                    }

                    if (isArb) {
                        return (
                            <div
                                key={pair}
                                onClick={() => onSelect(t)}
                                className={`grid ${gridCols} px-4 py-2.5 hover:bg-accent cursor-pointer border-bg-hover transition-colors items-center group`}
                            >
                                <div className="col-span-2 flex items-center gap-2">
                                    <Star
                                        className={`w-3 h-3 shrink-0 cursor-pointer transition-colors ${isFavorite(pair) ? 'fill-yellow-400 text-yellow-400' : 'text-muted-foreground/40 hover:text-yellow-400'}`}
                                        onClick={(e) => toggleFavorite(e, pair)}
                                    />
                                    <span className={`text-2xs font-medium ${pair === activePairStr ? 'text-primary' : 'text-foreground group-hover:text-foreground'}`}>
                                        {pair.replace('-PERP', '')}
                                    </span>
                                    {t.leverage && (
                                        <span className="text-3xs font-medium text-muted-foreground bg-input rounded px-1 py-0.5">
                                            {t.leverage}x
                                        </span>
                                    )}
                                </div>
                                <div className="text-right text-2xs text-muted-foreground tabular-nums relative group/vol">
                                    {arbData ? formatVolume(arbData.totalVolume) : '-'}
                                    {arbData && arbData.totalVolume > 0 && (
                                        <div className="absolute right-0 top-full mt-1 z-[80] hidden group-hover/vol:block bg-popover border border-border rounded-lg px-3 py-2 shadow-xl whitespace-nowrap">
                                            <div className="text-3xs text-muted-foreground mb-1">Volume breakdown</div>
                                            <div className="flex flex-col gap-0.5">
                                                <div className="flex justify-between gap-4 text-2xs">
                                                    <span className="text-muted-foreground">{arbData.labelA}</span>
                                                    <span className="text-foreground tabular-nums">{formatVolume(arbData.volumeA)}</span>
                                                </div>
                                                <div className="flex justify-between gap-4 text-2xs">
                                                    <span className="text-muted-foreground">{arbData.labelB}</span>
                                                    <span className="text-foreground tabular-nums">{formatVolume(arbData.volumeB)}</span>
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData ? arbData.priceA.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-'}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData ? arbData.priceB.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-'}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${(arbData?.spread ?? 0) >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData ? `${arbData.spread >= 0 ? '+' : ''}${arbData.spread.toFixed(2)}` : '-'}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${(arbData?.spreadPct ?? 0) >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData ? `${arbData.spreadPct >= 0 ? '+' : ''}${arbData.spreadPct.toFixed(4)}%` : '-'}
                                </div>
                            </div>
                        );
                    }

                    // Normal mode
                    const rawFunding = parseFloat((t.funding || '0').replace('%', ''));
                    const displayFundingVal = rawFunding * fundingMultiplier(fundingPeriod);

                    return (
                        <div
                            key={pair}
                            onClick={() => onSelect(t)}
                            className={`grid ${gridCols} px-4 py-2.5 hover:bg-accent cursor-pointer border-bg-hover transition-colors items-center group`}
                        >
                            <div className="col-span-2 flex items-center gap-2">
                                <Star
                                    className={`w-3 h-3 shrink-0 cursor-pointer transition-colors ${isFavorite(pair) ? 'fill-yellow-400 text-yellow-400' : 'text-muted-foreground/40 hover:text-yellow-400'}`}
                                    onClick={(e) => toggleFavorite(e, pair)}
                                />
                                <span className={`text-2xs font-medium ${pair === activePairStr ? 'text-primary' : 'text-foreground group-hover:text-foreground'}`}>
                                    {pair.replace('-PERP', '')}
                                </span>
                                {t.leverage && (
                                    <span className="text-3xs font-medium text-muted-foreground bg-input rounded px-1 py-0.5">
                                        {t.leverage}x
                                    </span>
                                )}
                            </div>
                            <div className="text-right text-2xs text-foreground">{t.price}</div>
                            <div className={`text-right text-2xs ${t.change >= 0 ? 'text-long' : 'text-short'}`}>
                                {t.change > 0 ? '+' : ''}{t.change}%
                            </div>
                            <div className="text-right text-2xs text-muted-foreground">{t.volume}</div>
                            <div className="text-right text-2xs text-muted-foreground">
                                {displayFundingVal.toFixed(4)}%
                            </div>
                            <div className="text-right text-2xs text-muted-foreground">{t.oi || '-'}</div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

export default MarketSelector;
