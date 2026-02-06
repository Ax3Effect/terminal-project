import { useState, useMemo } from 'react';
import { Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import type { TickerRow } from '../../data/constants';
import type { ExchangeAccount } from '../../types/types';

const RWA_SYMBOLS = ['ONDO', 'MKR', 'PENDLE', 'SNX', 'COMP', 'AAVE'];

type Category = 'all' | 'gainers' | 'losers' | 'rwa';
type SortColumn = 'pair' | 'price' | 'change' | 'volume' | 'funding' | 'oi'
    | 'priceA' | 'priceB' | 'spread' | 'spreadPct' | 'fundDiff' | 'fundArb';

interface MarketSelectorProps {
    tickers: TickerRow[];
    activeTicker: TickerRow;
    onSelect: (ticker: TickerRow) => void;
    onClose: () => void;
    arbitrageMode?: boolean;
    fundingMode?: boolean;
    arbitrageExchanges?: ExchangeAccount[];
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

// Seeded random for deterministic mock data per symbol
const seededRandom = (seed: string): number => {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
        const char = seed.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash |= 0;
    }
    const x = Math.sin(hash) * 10000;
    return x - Math.floor(x);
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
}

const generateArbitrageData = (ticker: TickerRow, exchanges: ExchangeAccount[]): ArbitrageData => {
    const basePrice = parseFloat((ticker.price || '0').replace(/[$,]/g, ''));
    const pair = getPair(ticker);
    const rand = seededRandom(pair);
    const rand2 = seededRandom(pair + '_b');
    const priceA = basePrice;
    const priceB = basePrice * (1 + (rand * 0.004 - 0.002)); // ±0.2%
    const spread = priceB - priceA;
    const spreadPct = basePrice > 0 ? (spread / priceA) * 100 : 0;

    const fundDiff = (rand2 * 0.008 - 0.004); // ±0.4% difference
    const fundArb = Math.abs(fundDiff) * 24 * 365; // annualized

    const isMulti = exchanges.length >= 3;
    const labelA = isMulti ? 'Min' : (exchanges[0]?.name || 'Exchange A');
    const labelB = isMulti ? 'Max' : (exchanges[1]?.name || 'Exchange B');

    return { priceA, priceB, spread, spreadPct, fundDiff, fundArb, labelA, labelB };
};

const MarketSelector = ({
    tickers,
    activeTicker,
    onSelect,
    onClose: _onClose,
    arbitrageMode,
    fundingMode,
    arbitrageExchanges = [],
}: MarketSelectorProps) => {
    const [searchQuery, setSearchQuery] = useState('');
    const [activeCategory, setActiveCategory] = useState<Category>('all');
    const [sortBy, setSortBy] = useState<SortColumn>(arbitrageMode ? 'spreadPct' : 'oi');
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
    const [fundingPeriod, setFundingPeriod] = useState<'1h' | '8h' | '1d' | '1y'>('1h');

    const isArb = arbitrageMode && arbitrageExchanges.length >= 2;
    const isArbFunding = isArb && fundingMode;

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

    // Pre-compute arbitrage data for all tickers (stable per render)
    const arbDataMap = useMemo(() => {
        if (!isArb) return new Map<string, ArbitrageData>();
        const map = new Map<string, ArbitrageData>();
        for (const t of tickers) {
            map.set(getPair(t), generateArbitrageData(t, arbitrageExchanges));
        }
        return map;
    }, [tickers, isArb, arbitrageExchanges]);

    const filteredTickers = useMemo(() => {
        let data = [...tickers];

        // Search filter
        if (searchQuery) {
            const query = searchQuery.toLowerCase();
            data = data.filter(t => getPair(t).toLowerCase().includes(query));
        }

        // Category filter
        switch (activeCategory) {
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
        return data.sort((a, b) => {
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
                    aVal = Math.abs(arbDataMap.get(aPair)?.spreadPct ?? 0);
                    bVal = Math.abs(arbDataMap.get(bPair)?.spreadPct ?? 0);
                    break;
                case 'fundDiff':
                    aVal = Math.abs(arbDataMap.get(aPair)?.fundDiff ?? 0);
                    bVal = Math.abs(arbDataMap.get(bPair)?.fundDiff ?? 0);
                    break;
                case 'fundArb':
                    aVal = arbDataMap.get(aPair)?.fundArb ?? 0;
                    bVal = arbDataMap.get(bPair)?.fundArb ?? 0;
                    break;
            }
            return sortDir === 'asc' ? (aVal as number) - (bVal as number) : (bVal as number) - (aVal as number);
        });
    }, [sortBy, sortDir, searchQuery, tickers, activeCategory, arbDataMap]);

    // Column label helpers
    const firstArb = arbDataMap.values().next().value;
    const labelA = firstArb?.labelA || 'Price A';
    const labelB = firstArb?.labelB || 'Price B';

    // Grid class based on mode
    const gridCols = isArbFunding ? 'grid-cols-7' : isArb ? 'grid-cols-6' : 'grid-cols-7';

    return (
        <div className="absolute top-[64px] left-0 w-[800px] bg-background border border-border shadow-2xl z-[70] rounded-xl overflow-hidden animate-in fade-in zoom-in-95 duration-100">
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
                {filteredTickers.map((t) => {
                    const pair = getPair(t);
                    const activePairStr = getPair(activeTicker);
                    const arbData = arbDataMap.get(pair);

                    if (isArbFunding && arbData) {
                        return (
                            <div
                                key={pair}
                                onClick={() => onSelect(t)}
                                className={`grid ${gridCols} px-4 py-2.5 hover:bg-accent cursor-pointer border-bg-hover transition-colors items-center group`}
                            >
                                <div className="col-span-2 flex items-center gap-2">
                                    <span className={`text-2xs font-medium ${pair === activePairStr ? 'text-primary' : 'text-foreground group-hover:text-foreground'}`}>
                                        {pair.replace('-PERP', '')}
                                    </span>
                                    {t.leverage && (
                                        <span className="text-3xs font-medium text-muted-foreground bg-input rounded px-1 py-0.5">
                                            {t.leverage}x
                                        </span>
                                    )}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData.priceA.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData.priceB.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${arbData.spreadPct >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData.spreadPct >= 0 ? '+' : ''}{arbData.spreadPct.toFixed(4)}%
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${arbData.fundDiff >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData.fundDiff >= 0 ? '+' : ''}{arbData.fundDiff.toFixed(4)}%
                                </div>
                                <div className="text-right text-2xs text-accent-yellow tabular-nums">
                                    {arbData.fundArb.toFixed(2)}%
                                </div>
                            </div>
                        );
                    }

                    if (isArb && arbData) {
                        return (
                            <div
                                key={pair}
                                onClick={() => onSelect(t)}
                                className={`grid ${gridCols} px-4 py-2.5 hover:bg-accent cursor-pointer border-bg-hover transition-colors items-center group`}
                            >
                                <div className="col-span-2 flex items-center gap-2">
                                    <span className={`text-2xs font-medium ${pair === activePairStr ? 'text-primary' : 'text-foreground group-hover:text-foreground'}`}>
                                        {pair.replace('-PERP', '')}
                                    </span>
                                    {t.leverage && (
                                        <span className="text-3xs font-medium text-muted-foreground bg-input rounded px-1 py-0.5">
                                            {t.leverage}x
                                        </span>
                                    )}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData.priceA.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </div>
                                <div className="text-right text-2xs text-foreground tabular-nums">
                                    {arbData.priceB.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${arbData.spread >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData.spread >= 0 ? '+' : ''}{arbData.spread.toFixed(2)}
                                </div>
                                <div className={`text-right text-2xs tabular-nums ${arbData.spreadPct >= 0 ? 'text-long' : 'text-short'}`}>
                                    {arbData.spreadPct >= 0 ? '+' : ''}{arbData.spreadPct.toFixed(4)}%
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
