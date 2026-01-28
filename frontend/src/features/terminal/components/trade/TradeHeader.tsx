import { useState, useMemo, useEffect, useRef } from 'react';
import {
    ChevronDown,
    Search,
    Check,
    Settings
} from 'lucide-react';
import type { TickerRow } from '../../data/constants';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { Ticker } from '../../datafeed/types';
import type { ExchangeAccount } from '../../types/types';

// Detect if user is on Mac
const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);

// Map symbol to CryptoLogos.cc slug
const COIN_SLUGS: Record<string, string> = {
    'BTC': 'bitcoin-btc',
    'ETH': 'ethereum-eth',
    'SOL': 'solana-sol',
    'SUI': 'sui-sui',
    'AVAX': 'avalanche-avax',
    'DOGE': 'dogecoin-doge',
    'XRP': 'xrp-xrp',
    'ADA': 'cardano-ada',
    'DOT': 'polkadot-new-dot',
    'LINK': 'chainlink-link',
    'UNI': 'uniswap-uni',
    'MATIC': 'polygon-matic',
    'ARB': 'arbitrum-arb',
    'OP': 'optimism-ethereum-op',
    'ATOM': 'cosmos-atom',
    'APT': 'aptos-apt',
    'NEAR': 'near-protocol-near',
    'FTM': 'fantom-ftm',
    'INJ': 'injective-inj',
    'TIA': 'celestia-tia',
    'SEI': 'sei-sei',
    'PEPE': 'pepe-pepe',
    'WIF': 'dogwifhat-wif',
    'BONK': 'bonk-bonk',
    'JUP': 'jupiter-ag-jup',
    'ONDO': 'ondo-ondo',
    'RENDER': 'render-token-rndr',
    'FET': 'fetch-ai-fet',
    'AAVE': 'aave-aave',
    'MKR': 'maker-mkr',
    'LDO': 'lido-dao-ldo',
    'CRV': 'curve-dao-token-crv',
    'RUNE': 'thorchain-rune',
    'JTO': 'jito-jto',
    'PYTH': 'pyth-network-pyth',
    'STX': 'stacks-stx',
    'IMX': 'immutable-x-imx',
    'BLUR': 'blur-blur',
    'W': 'wormhole-w',
    'ENA': 'ethena-ena',
    'PENDLE': 'pendle-pendle',
};

const getCoinSlug = (symbol: string): string => {
    return COIN_SLUGS[symbol.toUpperCase()] || `${symbol.toLowerCase()}-${symbol.toLowerCase()}`;
};

interface TradeHeaderProps {
    activeExchange: ExchangeAccount;
    setActiveExchange: (exchange: ExchangeAccount) => void;
    activeTicker: TickerRow;
    setActiveTicker: (ticker: TickerRow) => void;
    exchangeAccounts: ExchangeAccount[];
    tickers: TickerRow[];
    streamConnected?: boolean;
}

const TradeHeader = ({
    activeExchange,
    setActiveExchange,
    activeTicker,
    setActiveTicker,
    exchangeAccounts,
    tickers,
    streamConnected = false,
}: TradeHeaderProps) => {
    // Dropdown states
    const [tickerDropdownOpen, setTickerDropdownOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [fundingPeriod, setFundingPeriod] = useState<'1h' | '1y'>('1h');

    // Sorting state
    const [sortBy, setSortBy] = useState<'volume' | 'change' | 'funding' | 'oi' | 'pair' | 'price'>('oi');
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

    // Real-time Market Data State
    const [tickerData, setTickerData] = useState<Ticker | null>(null);
    const [extraStats, setExtraStats] = useState<any>(null);

    // Funding countdown state
    const [fundingCountdown, setFundingCountdown] = useState<string>('--:--');

    // Ref to track previous price (for flash effect)
    const prevPriceRef = useRef<number | null>(null);

    // --- Funding Countdown (Mock: countdown to next hour) ---
    useEffect(() => {
        const calculateCountdown = () => {
            const now = new Date();
            const nextHour = new Date(now);
            nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);

            const diff = nextHour.getTime() - now.getTime();
            const mins = Math.floor(diff / 60000);
            const secs = Math.floor((diff % 60000) / 1000);
            setFundingCountdown(`${mins.toString().padStart(2, '0')}m ${secs.toString().padStart(2, '0')}s`);
        };

        calculateCountdown();
        const interval = setInterval(calculateCountdown, 1000);
        return () => clearInterval(interval);
    }, []);

    // --- Subscription & Polling ---
    useEffect(() => {
        // Reset State on Ticker Change
        setTickerData(null);
        setExtraStats(null);
        prevPriceRef.current = null;

        const symbol = activeTicker.pair.replace('/', '-').replace('-PERP', '') || 'BTC-USD';
        const exchange = activeExchange.id;

        // 1. Subscribe Ticker (Price, 24h Stats)
        const subId = ExtendedDatafeed.subscribeTicker(exchange, symbol, (data: Ticker) => {
            setTickerData(data);
        });

        // 2. Poll Extra Stats (Funding, OI, Oracle)
        const fetchStats = async () => {
            try {
                const stats = await ExtendedDatafeed.getMarketStats(exchange, symbol);
                setExtraStats(stats);
            } catch (e) {
                console.error("Failed to fetch market stats", e);
            }
        };

        fetchStats(); // Initial
        const interval = setInterval(fetchStats, 10000); // Every 10s

        return () => {
            ExtendedDatafeed.unsubscribe(exchange, subId);
            clearInterval(interval);
        };
    }, [activeExchange.name, activeTicker.pair]);

    useEffect(() => {
        if (exchangeAccounts.length) {
            setVisibleExchangeIds(exchangeAccounts.map(e => e.id));
        }
    }, [exchangeAccounts]);




    // Filter and Sort ticker data (Static list for dropdown logic)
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

    const sortedTickers = useMemo(() => {
        let data = [...tickers];

        if (searchQuery) {
            data = data.filter(t => t.pair.toLowerCase().includes(searchQuery.toLowerCase()));
        }

        return data.sort((a, b) => {
            let aVal: number | string = 0, bVal: number | string = 0;
            switch (sortBy) {
                case 'pair': return sortDir === 'asc' ? a.pair.localeCompare(b.pair) : b.pair.localeCompare(a.pair);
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
            }
            return sortDir === 'asc' ? (aVal as number) - (bVal as number) : (bVal as number) - (aVal as number);
        });
    }, [sortBy, sortDir, searchQuery, tickers]);

    const handleSort = (column: typeof sortBy) => {
        if (sortBy === column) {
            setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
        } else {
            setSortBy(column);
            setSortDir('desc');
        }
    };

    // Helper for coloring logic
    const getChangeColor = (val: number) => val >= 0 ? 'text-long' : 'text-short';

    // Loading state
    const isLoading = tickerData === null;

    // Derived Display Values (Prefer Real Data > extraStats > Static Props)
    const displayPrice = tickerData?.lastPrice ? tickerData.lastPrice.toLocaleString('en-US', { minimumFractionDigits: 2 }) : activeTicker.price;
    const marketStats = extraStats?.marketStats ?? extraStats;
    const displayChangePercent = marketStats?.dailyPriceChangePercentage
        ? parseFloat(marketStats.dailyPriceChangePercentage)
        : activeTicker.change;

    const displayVol = marketStats?.dailyVolume
        ? (parseFloat(marketStats.dailyVolume) / 1000000).toFixed(2) + 'M'
        : activeTicker.volume;

    const displayOracle = marketStats?.indexPrice
        ? parseFloat(marketStats.indexPrice).toFixed(2)
        : (parseFloat(activeTicker.price.replace(/,/g, '')) * 1.0003).toFixed(2);

    const displayOI = marketStats?.openInterest
        ? (parseFloat(marketStats.openInterest) / 1000000).toFixed(2) + 'M'
        : activeTicker.oi;

    const displayFunding = marketStats?.fundingRate
        ? (parseFloat(marketStats.fundingRate) * 100).toFixed(4) + '%'
        : activeTicker.funding;

    // State for Quick Access Bar
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [visibleExchangeIds, setVisibleExchangeIds] = useState<string[]>(
        exchangeAccounts.map(e => e.id)
    );

    const toggleExchangeVisibility = (id: string) => {
        if (visibleExchangeIds.includes(id)) {
            setVisibleExchangeIds(visibleExchangeIds.filter(e => e !== id));
        } else {
            setVisibleExchangeIds([...visibleExchangeIds, id]);
        }
    };

    // Keyboard Shortcuts for Exchange Selection (⌘ + Number on Mac, Alt + Number on Windows/Linux)
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            // Check for modifier key + Number (1-9)
            // Mac: ⌘ (metaKey), Windows/Linux: Alt (altKey)
            const modifierPressed = isMac ? (e.metaKey && !e.altKey) : (e.altKey && !e.metaKey);

            if (modifierPressed && !e.ctrlKey && !e.shiftKey) {
                const key = parseInt(e.key);
                if (!isNaN(key) && key > 0 && key <= 9) {
                    const visibleExchanges = exchangeAccounts.filter(ex => visibleExchangeIds.includes(ex.id));
                    const targetIndex = key - 1;

                    if (visibleExchanges[targetIndex]) {
                        e.preventDefault(); // Prevent default browser behavior
                        setActiveExchange(visibleExchanges[targetIndex]);
                    }
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [visibleExchangeIds, setActiveExchange]);

    return (
        <div className="flex flex-col gap-1 w-full">
            {/* Global Backdrop for Dropdowns */}
            {(tickerDropdownOpen || settingsOpen) && (
                <div
                    className="fixed inset-0 z-[40]"
                    onClick={() => {
                        setTickerDropdownOpen(false);
                        setSettingsOpen(false);
                    }}
                />
            )}

            {/* --- Quick Exchange Choice Bar --- */}
            <div className="w-full bg-bg-primary border border-none rounded-xl h-[40px] flex items-center justify-between overflow-hidden relative z-[30]">
                {/* Shortcut Prefix + Horizontal List of Visible Exchanges */}
                <div className="flex items-center h-full overflow-x-auto no-scrollbar">
                    {/* Keyboard Shortcut Prefix - simple title tooltip */}
                    <div className="flex items-center h-full px-3  shrink-0">
                        <kbd
                            className="px-1.5 py-0.5 border border-border-subtle rounded text-2xs font-medium cursor-help"
                            style={{ backgroundColor: '#2e2e2e38', color: '#3d3d3d' }}
                            title={`Fast Access to Active Exchanges\n${isMac ? '⌘' : 'Alt'} + number to switch`}
                        >
                            {isMac ? '⌘' : 'Alt+'}
                        </kbd>
                    </div>

                    {/* Exchange Buttons */}
                    {exchangeAccounts
                        .filter(ex => visibleExchangeIds.includes(ex.id))
                        .map((ex, index) => (
                        <button
                            key={ex.id}
                            onClick={() => setActiveExchange(ex)}
                            className={`flex items-center gap-2.5 px-4 h-full transition-all duration-200 group/btn  ${activeExchange.id === ex.id
                                ? 'bg-bg-input text-text-primary'
                                : 'bg-transparent hover:bg-bg-hover text-text-muted hover:text-text-secondary'
                                }`}
                        >
                            <img
                                src={ex.logoFile || "/exchanges/ExtendedTerminalLogoMini.png"}
                                alt={ex.name}
                                className={`w-4 h-4 object-contain transition-opacity ${activeExchange.id === ex.id ? 'opacity-100' : 'opacity-60 group-hover/btn:opacity-100'}`}
                            />
                            <span className="text-2xs font-semibold tracking-wide whitespace-nowrap">{ex.name}</span>

                            {/* Keyboard Number Badge - always visible, muted */}
                            {index < 9 && (
                                <kbd
                                    className={`min-w-[18px] h-[18px] flex items-center justify-center border rounded text-3xs font-medium tabular-nums transition-all ${activeExchange.id === ex.id
                                        ? 'bg-bg-tertiary border-border-subtle'
                                        : 'border-transparent group-hover/btn:border-border-subtle'
                                        }`}
                                    style={activeExchange.id === ex.id
                                        ? { color: '#9d9d9d' }
                                        : { backgroundColor: '#2e2e2e38', color: '#3d3d3d' }
                                    }
                                >
                                    {index + 1}
                                </kbd>
                            )}
                        </button>
                        ))}
                </div>

                {/* Settings Gear */}
                <div className="flex items-center h-full border-l border-border px-2">
                    <button
                        onClick={() => setSettingsOpen(!settingsOpen)}
                        className={`p-1.5 rounded-lg hover:bg-bg-hover transition-colors ${settingsOpen ? 'text-text-primary' : 'text-text-muted'}`}
                    >
                        <Settings className="w-4 h-4" />
                    </button>

                    {/* Settings Dropdown */}
                    {settingsOpen && (
                        <div className="absolute top-[44px] right-0 w-[240px] bg-bg-dropdown border border-border shadow-2xl z-[70] rounded-md overflow-hidden animate-in fade-in zoom-in-95 duration-100">
                            <div className="px-3 py-2 border-b border-border flex justify-between items-center">
                                <span className=" text-2xs font-bold text-text-muted uppercase ">Quick Access</span>
                            </div>
                            <div className="py-1 max-h-[300px] overflow-y-auto">
                                {exchangeAccounts.map((ex) => (
                                    <button
                                        key={ex.id}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            toggleExchangeVisibility(ex.id);
                                        }}
                                        className="w-full px-4 py-2 flex items-center justify-between hover:bg-bg-hoverAlt transition-colors group"
                                    >
                                        <div className="flex items-center gap-3">
                                            <div className={`w-4 h-4 flex items-center justify-center border rounded border-text-muted transition-colors ${visibleExchangeIds.includes(ex.id) ? 'bg-brand-500 border-border-500' : 'group-hover:border-text-secondary'}`}>
                                                {visibleExchangeIds.includes(ex.id) && <Check className="w-3 h-3 text-black" />}
                                            </div>
                                            <span className={`text-xs font-medium ${ex.status === 'connected' ? 'text-text-primary' : 'text-text-muted'}`}>
                                                {ex.name}
                                            </span>
                                        </div>
                                        {ex.status === 'connected' && (
                                            <div className="w-1.5 h-1.5 rounded-full bg-green-500 shadow-[0_0_4px_rgba(34,197,94,0.5)]" />
                                        )}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* --- Info Header --- */}
            <div className="w-full bg-bg-primary border border-none rounded-xl h-[64px] flex items-center px-0 relative z-[45]">

                {/* --- 1. Navigation Section (Left) --- */}
                <div className="flex items-center h-full border-r border-border group/ticker hover:bg-bg-hover transition-colors">

                    {/* Ticker Selector */}
                    <div className="relative flex items-center h-full">
                        <button
                            onClick={() => {
                                setTickerDropdownOpen(!tickerDropdownOpen);
                            }}
                            className="flex items-center gap-3 h-full px-4 transition-colors"
                        >
                            {/* Crypto Icon */}
                            <img
                                src={`https://cryptologos.cc/logos/${getCoinSlug(activeTicker.pair.split('/')[0])}-logo.svg`}
                                alt={activeTicker.pair.split('/')[0]}
                                className="w-7 h-7"
                            />
                            <div className="flex flex-col">
                                <div className="flex items-center gap-2">
                                    <span className="text-xl font-bold text-text-primary tracking-tight group-hover/ticker:text-brand-400 transition-colors">
                                        {activeTicker.pair.replace('-PERP', '')}
                                    </span>
                                    <ChevronDown className={`w-3 h-3 text-text-muted transition-transform ${tickerDropdownOpen ? 'rotate-180' : ''}`} />
                                </div>
                                <span className="text-2xs text-text-muted font-medium text-left">Perpetuals</span>
                            </div>
                        </button>

                        {/* Ticker Dropdown */}
                        {tickerDropdownOpen && (
                            <div className="absolute top-[64px] left-0 w-[800px] bg-bg-dark border border-border shadow-2xl z-[70] rounded-md overflow-hidden animate-in fade-in zoom-in-95 duration-100">
                                {/* Search Bar */}
                                <div className="p-3 border-b border-border">
                                    <div className="relative">
                                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
                                        <input
                                            autoFocus
                                            type="text"
                                            placeholder="Search market..."
                                            value={searchQuery}
                                            onChange={(e) => setSearchQuery(e.target.value)}
                                            className="w-full bg-bg-input border border-border rounded-md pl-9 pr-4 py-2 text-sm text-text-primary placeholder-text-muted focus:outline-none focus:border-border-500 focus:ring-1 focus:ring-brand-500/50 transition-all "
                                        />
                                    </div>
                                </div>

                                {/* Header */}
                                <div className="grid grid-cols-7 px-4 py-2 bg-bg-dropdown border-b border-border text-2xs text-text-muted uppercase">
                                    <div className="col-span-2 cursor-pointer hover:text-text-primary" onClick={() => handleSort('pair')}>Market</div>
                                    <div className="text-right cursor-pointer hover:text-text-primary" onClick={() => handleSort('price')}>Price</div>
                                    <div className="text-right cursor-pointer hover:text-text-primary" onClick={() => handleSort('change')}>24h %</div>
                                    <div className="text-right cursor-pointer hover:text-text-primary" onClick={() => handleSort('volume')}>Vol</div>
                                    <div className="text-right cursor-pointer hover:text-text-primary" onClick={() => setFundingPeriod(prev => prev === '1h' ? '1y' : '1h')}>
                                        {fundingPeriod === '1h' ? '1h Funding' : '1y Funding'}
                                    </div>
                                    <div className="text-right cursor-pointer hover:text-text-primary" onClick={() => handleSort('oi')}>OI</div>
                                </div>

                                {/* List */}
                                <div className="max-h-[400px] overflow-y-auto custom-scrollbar">
                                    {sortedTickers.map((t) => {
                                        const rawFunding = parseFloat((t.funding || '0').replace('%', ''));
                                        const displayFundingVal = fundingPeriod === '1h' ? rawFunding : rawFunding * 24 * 365;

                                        return (
                                            <div
                                                key={t.pair}
                                                onClick={() => {
                                                    setActiveTicker(t);
                                                    setTickerDropdownOpen(false);
                                                }}
                                                className="grid grid-cols-7 px-4 py-2.5 hover:bg-bg-hover cursor-pointer border-b border-bg-hover transition-colors items-center group"
                                            >
                                                <div className="col-span-2 flex items-center gap-2">
                                                    <span className={`text-sm font-bold ${t.pair === activeTicker.pair ? 'text-brand-400' : 'text-text-secondary group-hover:text-text-primary'}`}>
                                                        {t.pair.replace('-PERP', '')}
                                                    </span>
                                                </div>
                                                <div className="text-right text-sm text-text-primary group-hover:text-brand-200">{t.price}</div>
                                                <div className={`text-right text-sm ${t.change >= 0 ? 'text-long' : 'text-short'}`}>
                                                    {t.change > 0 ? '+' : ''}{t.change}%
                                                </div>
                                                <div className="text-right text-sm text-text-muted">{t.volume}</div>
                                                <div className={`text-right text-sm ${displayFundingVal >= 0 ? 'text-accent-yellow' : 'text-blue-400'}`}>
                                                    {displayFundingVal.toFixed(4)}%
                                                </div>
                                                <div className="text-right text-sm text-text-muted">{t.oi || '-'}</div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* --- 2. Data Strip Section --- */}
                <div className="flex items-center gap-6 overflow-x-auto no-scrollbar ml-6 flex-1">

                    {/* Main Big Price */}
                    <div className="">
                        {isLoading ? (
                            <div className="skeleton h-7 w-28" />
                        ) : (
                            <div className={`text-2xl font-bold tracking-tight tabular-nums ${getChangeColor(displayChangePercent)}`}>
                                {displayPrice}
                            </div>
                        )}
                    </div>

                    {/* Separator */}
                    <div className="h-[64px] w-px bg-border shrink-0"></div>

                    {/* Stats Grid - fixed width columns to prevent jumping */}
                    <div className="flex items-center gap-4">

                        {/* 1. Oracle Price */}
                        <div className="flex flex-col gap-0.5 min-w-[80px]">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">Oracle Price</span>
                            <div className="flex items-center gap-1">
                                {isLoading ? (
                                    <div className="skeleton h-4 w-16" />
                                ) : (
                                    <span className="text-[13px] font-medium text-text-tertiary tabular-nums">{displayOracle}</span>
                                )}
                            </div>
                        </div>

                        {/* 2. 24h Change */}
                        <div className="flex flex-col gap-0.5 min-w-[70px]">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">24h Change</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-14" />
                            ) : (
                                <span className={`text-[13px] font-medium tabular-nums ${getChangeColor(displayChangePercent)}`}>
                                    {displayChangePercent > 0 ? '+' : ''}{displayChangePercent}%
                                </span>
                            )}
                        </div>

                        {/* 3. 24h Volume */}
                        <div className="flex flex-col gap-0.5 min-w-[70px]">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">24h Volume</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-16" />
                            ) : (
                                <span className="text-[13px] font-medium text-text-tertiary tabular-nums">
                                    ${displayVol}
                                </span>
                            )}
                        </div>

                        {/* 4. Open Interest */}
                        <div className="flex flex-col gap-0.5 min-w-[80px]">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">Open Interest</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-14" />
                            ) : (
                                <span className="text-[13px] font-medium text-text-tertiary tabular-nums">
                                    ${displayOI}
                                </span>
                            )}
                        </div>

                        {/* 5. Funding Rate */}
                        <div className="flex flex-col gap-0.5 min-w-[70px] group/funding relative">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">Funding Rate</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-14" />
                            ) : (
                                <span className="text-[13px] font-medium text-long tabular-nums cursor-help">
                                    {displayFunding}
                                </span>
                            )}
                            {/* Tooltip */}
                            <div className="absolute bottom-full left-0 mb-2 px-2 py-1 bg-bg-dropdown border border-border rounded-md shadow-lg opacity-0 group-hover/funding:opacity-100 transition-opacity pointer-events-none z-50 whitespace-nowrap">
                                <span className="text-2xs text-text-secondary">Annualized: </span>
                                <span className="text-2xs text-accent-yellow font-medium tabular-nums">
                                    {marketStats?.fundingRate
                                        ? (parseFloat(marketStats.fundingRate) * 100 * 24 * 365).toFixed(2) + '%'
                                        : (parseFloat((activeTicker.funding || '0').replace('%', '')) * 24 * 365).toFixed(2) + '%'
                                    }
                                </span>
                            </div>
                        </div>

                        {/* 6. Next Funding (with live countdown) */}
                        <div className="flex flex-col gap-0.5 min-w-[70px]">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">Next Funding</span>
                            <span className="text-[13px] font-medium text-text-tertiary tabular-nums">
                                {fundingCountdown}
                            </span>
                        </div>

                        {/* 7. Live Stream Status */}
                        <div className="flex items-center gap-2 min-w-[90px]">
                            <span className="text-2xs font-medium text-text-muted whitespace-nowrap">Stream</span>
                            <span className="flex items-center gap-2">
                                <span className={streamConnected ? 'live-dot' : 'h-2 w-2 rounded-full bg-border'} />
                                <span className={`text-2xs font-semibold ${streamConnected ? 'text-long' : 'text-text-muted'}`}>
                                    {streamConnected ? 'Live' : 'Offline'}
                                </span>
                            </span>
                        </div>
                    </div>

                </div>
            </div>
        </div>
    );
};

export default TradeHeader;
