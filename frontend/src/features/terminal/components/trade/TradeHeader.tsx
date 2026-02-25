import { useState, useEffect, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import MarketSelector from './MarketSelector';
import ArbMarketSelector from './ArbMarketSelector';
import TabBar from './TabBar';
import type { TickerRow } from '../../data/constants';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { Ticker, Orderbook } from '../../datafeed/types';
import type { ExchangeAccount, TerminalTab, ExchangeCredential } from '../../types/types';
import type { ArbitragePrice } from '../../hooks/useArbitragePrices';
import { formatAdaptivePrice, parseNumberLoose } from '../../utils/format';


interface TradeHeaderProps {
    activeExchange: ExchangeAccount;
    activeTicker: TickerRow;
    setActiveTicker: (ticker: TickerRow) => void;
    exchangeAccounts: ExchangeAccount[];
    tickers: TickerRow[];
    streamConnected?: boolean;
    arbitrageMode?: boolean;
    onArbitrageModeChange?: (enabled: boolean, selectedExchanges: ExchangeAccount[]) => void;
    fundingMode?: boolean;
    onFundingModeChange?: (enabled: boolean) => void;
    arbitrageExchanges?: ExchangeAccount[];
    arbitragePrices?: Map<string, ArbitragePrice>;
    arbitrageFunding?: Map<string, { rateA: number; rateB: number; diff: number; arb: number }>;
    arbPricesLoading?: boolean;
    // Tab props
    tabs?: TerminalTab[];
    activeTabId?: string;
    switchTab?: (tabId: string) => void;
    closeTab?: (tabId: string) => void;
    addTab?: (exchangeId: string, credentialId: string | null) => void;
    allCredentials?: ExchangeCredential[];
    credentialsLoading?: boolean;
    reorderTabs?: (fromIndex: number, toIndex: number) => void;
    // New tab settings props
    getTabTicker?: (tabId: string) => string | null;
    tabSettings?: { showLabel: boolean; showTicker: boolean };
    onTabSettingsChange?: (settings: { showLabel: boolean; showTicker: boolean }) => void;
    renameTab?: (tabId: string, newLabel: string) => void;
    forceMarketSelectorOpen?: boolean;
    onForceMarketSelectorHandled?: () => void;
    arbPairWarning?: string | null;
    arbColors?: { colorA: string; colorB: string };
    onArbColorsChange?: (colors: { colorA: string; colorB: string }) => void;
    // Dual-ticker arb props
    tickerB?: TickerRow;
    onSelectB?: (ticker: TickerRow) => void;
    tickersA?: TickerRow[];
    tickersB?: TickerRow[];
    arbLinked?: boolean;
    onArbLinkedChange?: (linked: boolean) => void;
}

const TradeHeader = ({
    activeExchange,
    activeTicker,
    setActiveTicker,
    exchangeAccounts,
    tickers,
    streamConnected = false,
    arbitrageMode,
    onArbitrageModeChange,
    fundingMode,
    onFundingModeChange,
    arbitrageExchanges,
    arbitragePrices,
    arbitrageFunding,
    arbPricesLoading,
    tabs,
    activeTabId,
    switchTab,
    closeTab,
    addTab,
    allCredentials,
    credentialsLoading,
    reorderTabs,
    getTabTicker,
    tabSettings,
    onTabSettingsChange,
    renameTab,
    forceMarketSelectorOpen,
    onForceMarketSelectorHandled,
    arbPairWarning,
    arbColors,
    onArbColorsChange,
    tickerB,
    onSelectB,
    tickersA,
    tickersB,
    arbLinked,
    onArbLinkedChange,
}: TradeHeaderProps) => {
    // Dropdown states
    const [tickerDropdownOpen, setTickerDropdownOpen] = useState(false);

    // Force-open market selector when arb pair is unavailable
    useEffect(() => {
        if (forceMarketSelectorOpen && !tickerDropdownOpen) {
            setTickerDropdownOpen(true);
            onForceMarketSelectorHandled?.();
        }
    }, [forceMarketSelectorOpen]);

    // Real-time Market Data State
    const [tickerData, setTickerData] = useState<Ticker | null>(null);
    const [extraStats, setExtraStats] = useState<any>(null);
    const [orderbookPrice, setOrderbookPrice] = useState<number | null>(null);

    // Funding countdown state
    const [fundingCountdown, setFundingCountdown] = useState<string>('--:--');

    // Ref to track previous price (for flash effect)
    const prevPriceRef = useRef<number | null>(null);
    const activePair =
        typeof activeTicker.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const activeSymbol = activePair.replace('/', '-').replace('-PERP', '') || 'BTC-USD';
    const displayPair = activePair.replace('-PERP', '');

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
        setOrderbookPrice(null);
        prevPriceRef.current = null;

        const symbol = activeSymbol;
        const exchange = activeExchange.id;

        // 1. Subscribe Ticker (Price, 24h Stats)
        const subId = ExtendedDatafeed.subscribeTicker(exchange, symbol, (data: Ticker) => {
            setTickerData(data);
        });

        // 2. Subscribe Orderbook for real-time last price (mid price)
        const obId = ExtendedDatafeed.subscribeOrderbook(exchange, symbol, (orderbook: Orderbook) => {
            const bestBid = orderbook.bids?.[0]?.price || 0;
            const bestAsk = orderbook.asks?.[0]?.price || 0;
            const mid = (bestBid && bestAsk) ? (bestBid + bestAsk) / 2 : (bestBid || bestAsk || 0);
            if (mid > 0) setOrderbookPrice(mid);
        });

        // 3. Poll Extra Stats (Funding, OI, Oracle)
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
            ExtendedDatafeed.unsubscribe(exchange, obId);
            clearInterval(interval);
        };
    }, [activeExchange.id, activeSymbol]);

    // Helper for coloring logic
    const getChangeColor = (val: number) => val >= 0 ? 'text-long' : 'text-short';

    // Loading state — resolved once we have either orderbook or ticker data
    const isLoading = orderbookPrice === null && tickerData === null;

    // Derived Display Values (Prefer Orderbook > Ticker > Static Props)
    // Prefer "lastPrice" from the exchange stats stream; mid-price can be half-tick (e.g. 0.092695)
    // when best bid/ask are 0.09269 / 0.09270 which makes the header look "off" vs the orderbook.
    const rawPrice = tickerData?.lastPrice ?? orderbookPrice ?? null;
    const fallbackPrice = parseNumberLoose(activeTicker.price);
    const marketStats = extraStats?.marketStats ?? extraStats;

    const countDecimals = (value: string): number => {
        const idx = value.indexOf('.');
        if (idx < 0) return 0;
        return value.slice(idx + 1).length;
    };

    // Try to match the exchange tick display by using the number of decimals from bid/ask/last strings.
    const statsPriceText =
        (marketStats && (marketStats.bidPrice ?? marketStats.askPrice ?? marketStats.lastPrice)) ?? null;
    const statsPriceDecimals =
        typeof statsPriceText === 'string' && statsPriceText.trim()
            ? countDecimals(statsPriceText.trim())
            : null;

    const formatHeaderPrice = (value: number | null) => {
        if (value === null) return '-';
        if (statsPriceDecimals === null) return formatAdaptivePrice(value);
        return formatAdaptivePrice(value, { minDecimals: statsPriceDecimals, maxDecimals: statsPriceDecimals });
    };

    // --- Update document title with current price ---
    useEffect(() => {
        const symbol = displayPair;
        const titlePrice = tickerData?.lastPrice ?? orderbookPrice ?? null;
        const price = titlePrice !== null ? formatHeaderPrice(titlePrice) : null;

        if (price) {
            document.title = `${price} | ${symbol} · terminal`;
        } else {
            document.title = `${symbol} · terminal`;
        }

        return () => {
            document.title = 'terminal';
        };
    }, [displayPair, orderbookPrice, tickerData?.lastPrice, statsPriceDecimals]);

    const displayPrice =
        rawPrice !== null
            ? formatHeaderPrice(rawPrice)
            : fallbackPrice !== null
                ? formatHeaderPrice(fallbackPrice)
                : activeTicker.price;
    const displayChangePercent = marketStats?.dailyPriceChangePercentage
        ? parseFloat(marketStats.dailyPriceChangePercentage)
        : activeTicker.change;

    const displayVol = marketStats?.dailyVolume
        ? (parseFloat(marketStats.dailyVolume) / 1000000).toFixed(2) + 'M'
        : activeTicker.volume;

    const oracleRaw = marketStats?.indexPrice
        ? parseNumberLoose(marketStats.indexPrice)
        : (fallbackPrice !== null ? fallbackPrice * 1.0003 : null);
    const displayOracle =
        oracleRaw !== null
            ? formatHeaderPrice(oracleRaw)
            : '-';

    const displayOI = marketStats?.openInterest
        ? (parseFloat(marketStats.openInterest) / 1000000).toFixed(2) + 'M'
        : activeTicker.oi;

    const displayFunding = marketStats?.fundingRate
        ? (parseFloat(marketStats.fundingRate) * 100).toFixed(4) + '%'
        : activeTicker.funding;

    return (
        <div className="flex flex-col gap-1 w-full">
            {/* Global Backdrop for Dropdowns */}
            {tickerDropdownOpen && (
                <div
                    className="fixed inset-0 z-[40]"
                    onClick={() => setTickerDropdownOpen(false)}
                />
            )}

            {/* --- Quick Exchange Choice Bar --- */}
            {tabs && activeTabId && switchTab && closeTab && addTab && (
                <TabBar
                    tabs={tabs}
                    activeTabId={activeTabId}
                    switchTab={switchTab}
                    closeTab={closeTab}
                    addTab={addTab}
                    exchangeAccounts={exchangeAccounts}
                    allCredentials={allCredentials ?? []}
                    credentialsLoading={credentialsLoading ?? false}
                    arbitrageMode={arbitrageMode}
                    onArbitrageModeChange={onArbitrageModeChange}
                    fundingMode={fundingMode}
                    onFundingModeChange={onFundingModeChange}
                    elevated={tickerDropdownOpen}
                    reorderTabs={reorderTabs}
                    getTabTicker={getTabTicker}
                    tabSettings={tabSettings}
                    onTabSettingsChange={onTabSettingsChange}
                    renameTab={renameTab}
                    arbColors={arbColors}
                    onArbColorsChange={onArbColorsChange}
                />
            )}

            {/* --- Info Header --- */}
            <div className="w-full bg-card border border-none rounded-xl h-[64px] flex items-center px-0 relative z-[45]">

                {/* --- 1. Navigation Section (Left) --- */}
                <div className="flex items-center h-full border-r border-border">

                    {/* Ticker Selector */}
                    {arbitrageMode && arbitrageExchanges && arbitrageExchanges.length === 2 && tickerB && onSelectB && tickersA && tickersB && arbColors && onArbLinkedChange != null ? (
                        <ArbMarketSelector
                            tickerA={activeTicker}
                            tickerB={tickerB}
                            onSelectA={setActiveTicker}
                            onSelectB={onSelectB}
                            tickersA={tickersA}
                            tickersB={tickersB}
                            exchangeA={arbitrageExchanges[0]}
                            exchangeB={arbitrageExchanges[1]}
                            arbColors={arbColors}
                            linked={arbLinked ?? true}
                            onLinkedChange={onArbLinkedChange}
                        />
                    ) : (
                        <div className="relative flex items-center h-full">
                            <button
                                onClick={() => {
                                    setTickerDropdownOpen(!tickerDropdownOpen);
                                }}
                                className="flex items-center gap-3 h-full px-4 transition-colors hover:bg-accent group/ticker"
                            >
                                <div className="flex flex-col">
                                    <div className="flex items-center gap-2">
                                        <span className="text-xl font-bold text-foreground tracking-tight group-hover/ticker:text-primary transition-colors">
                                            {displayPair}
                                        </span>
                                        <ChevronDown className={`w-3 h-3 text-muted-foreground transition-transform ${tickerDropdownOpen ? 'rotate-180' : ''}`} />
                                    </div>
                                    <span className="text-2xs text-muted-foreground font-medium text-left">Perpetuals</span>
                                </div>
                            </button>

                            {/* Ticker Dropdown */}
                            {tickerDropdownOpen && (
                                <MarketSelector
                                    tickers={tickers}
                                    activeTicker={activeTicker}
                                    exchangeId={activeExchange.id}
                                    onSelect={(t) => {
                                        setActiveTicker(t);
                                        setTickerDropdownOpen(false);
                                    }}
                                    onClose={() => setTickerDropdownOpen(false)}
                                    arbitrageMode={arbitrageMode}
                                    fundingMode={fundingMode}
                                    arbitrageExchanges={arbitrageExchanges}
                                    arbitragePrices={arbitragePrices}
                                    arbitrageFunding={arbitrageFunding}
                                    arbPricesLoading={arbPricesLoading}
                                    warningMessage={arbPairWarning}
                                />
                            )}
                        </div>
                    )}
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
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">Oracle Price</span>
                            <div className="flex items-center gap-1">
                                {isLoading ? (
                                    <div className="skeleton h-4 w-16" />
                                ) : (
                                    <span className="text-[13px] font-medium text-muted-foreground tabular-nums">
                                        {displayOracle}
                                    </span>
                                )}
                            </div>
                        </div>

                        {/* 2. 24h Change */}
                        <div className="flex flex-col gap-0.5 min-w-[70px]">
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">24h Change</span>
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
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">24h Volume</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-16" />
                            ) : (
                                <span className="text-[13px] font-medium text-muted-foreground tabular-nums">
                                    ${displayVol}
                                </span>
                            )}
                        </div>

                        {/* 4. Open Interest */}
                        <div className="flex flex-col gap-0.5 min-w-[80px]">
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">Open Interest</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-14" />
                            ) : (
                                <span className="text-[13px] font-medium text-muted-foreground tabular-nums">
                                    ${displayOI}
                                </span>
                            )}
                        </div>

                        {/* 5. Funding Rate */}
                        <div className="flex flex-col gap-0.5 min-w-[70px] group/funding relative">
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">Funding Rate</span>
                            {isLoading ? (
                                <div className="skeleton h-4 w-14" />
                            ) : (
                                <span className="text-[13px] font-medium text-long tabular-nums cursor-help">
                                    {displayFunding}
                                </span>
                            )}
                            {/* Tooltip */}
                            <div className="absolute bottom-full left-0 mb-2 px-2 py-1 bg-popover border border-border rounded-xl shadow-lg opacity-0 group-hover/funding:opacity-100 transition-opacity pointer-events-none z-50 whitespace-nowrap">
                                <span className="text-2xs text-foreground">Annualized: </span>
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
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">Next Funding</span>
                            <span className="text-[13px] font-medium text-muted-foreground tabular-nums">
                                {fundingCountdown}
                            </span>
                        </div>

                        {/* 7. Live Stream Status */}
                        <div className="flex items-center gap-2 min-w-[90px]">
                            <span className="text-2xs font-medium text-muted-foreground whitespace-nowrap">Stream</span>
                            <span className="flex items-center gap-2">
                                <span className={streamConnected ? 'live-dot' : 'h-2 w-2 rounded-full bg-border'} />
                                <span className={`text-2xs font-semibold ${streamConnected ? 'text-long' : 'text-muted-foreground'}`}>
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
