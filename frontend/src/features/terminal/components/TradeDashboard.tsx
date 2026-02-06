import { useState, useEffect, useCallback, useRef } from 'react';
import { Panel, Group, Separator } from 'react-resizable-panels';
import type { TickerRow } from '../data/constants';
import { useExtendedTickers } from '../hooks/useExtendedTickers';
import TradeHeader from './trade/TradeHeader';
import TradeChart from './trade/TradeChart';
import TradeBottomPanel from './trade/TradeBottomPanel';
import TradeOrderbook from './trade/TradeOrderbook';
import TradeOrderForm from './trade/TradeOrderForm';
import TradeBalance from './trade/TradeBalance';
import FundingChart from './trade/FundingChart';
import { ExtendedDatafeed } from '../datafeed/Datafeed';
import type { ExchangeAccount } from '../types/types';
import { useTradingStream } from '../hooks/useTradingStream';

interface TradeDashboardProps {
    exchangeAccounts: ExchangeAccount[];
}

const normalizeTicker = (ticker: TickerRow | null | undefined): TickerRow | null => {
    if (!ticker) return null;
    const pair =
        typeof ticker.pair === 'string' && ticker.pair.trim()
            ? ticker.pair
            : 'BTC-USD';
    return {
        ...ticker,
        pair,
    };
};

const TradeDashboard = ({ exchangeAccounts }: TradeDashboardProps) => {
    const [activeExchange, setActiveExchange] = useState<ExchangeAccount | null>(
        exchangeAccounts[0] ?? null,
    );
    const { tickers } = useExtendedTickers();
    const [activeTicker, setActiveTicker] = useState<TickerRow | null>(null);
    const [orderbookPrice, setOrderbookPrice] = useState<{ price: number; ts: number } | null>(null);
    const [bestPrices, setBestPrices] = useState<{ bid: number | null; ask: number | null }>({ bid: null, ask: null });
    const handleOrderbookPriceClick = useCallback((price: number) => {
        setOrderbookPrice({ price, ts: Date.now() });
    }, []);
    const handleBestPrices = useCallback((bid: number | null, ask: number | null) => {
        setBestPrices({ bid, ask });
    }, []);

    useEffect(() => {
        if (!tickers.length) return;
        setActiveTicker((prev) => {
            if (!prev) return tickers[0];
            const stillValid = tickers.find((item) => item.pair === prev.pair);
            return stillValid ?? tickers[0];
        });
    }, [tickers]);
    const [isInitialized, setIsInitialized] = useState(false);
    const [selectedCredentialId, setSelectedCredentialId] = useState<string | null>(null);
    const [gridPreviewLines, setGridPreviewLines] = useState<{ id: string; price: number; label: string; color: 'long' | 'short' | 'sl' | 'tp' }[]>([]);
    const [scaledPreviewLines, setScaledPreviewLines] = useState<{ id: string; price: number; label: string; color: 'long' | 'short' | 'sl' | 'tp' }[]>([]);
    const handleGridPreviewLines = useCallback((lines: typeof gridPreviewLines) => setGridPreviewLines(lines), []);
    const handleScaledPreviewLines = useCallback((lines: typeof scaledPreviewLines) => setScaledPreviewLines(lines), []);
    const scaledLineMoveRef = useRef<((id: string, price: number) => void) | null>(null);
    const gridLineMoveRef = useRef<((id: string, price: number) => void) | null>(null);
    const [arbitrageMode, setArbitrageMode] = useState(false);
    const [arbitrageExchanges, setArbitrageExchanges] = useState<ExchangeAccount[]>([]);
    const handleArbitrageModeChange = useCallback((enabled: boolean, exchanges: ExchangeAccount[]) => {
        setArbitrageMode(enabled);
        setArbitrageExchanges(exchanges);
        if (!enabled) setFundingMode(false);
    }, []);
    const [fundingMode, setFundingMode] = useState(false);
    const handleGridLineMove = useCallback((id: string, price: number) => {
        // Route to appropriate handler based on line id prefix
        if (id.startsWith('scaled-')) {
            scaledLineMoveRef.current?.(id, price);
        } else {
            gridLineMoveRef.current?.(id, price);
        }
    }, []);

    // Resize hint tooltip
    const [showResizeHint, setShowResizeHint] = useState(() => {
        return !localStorage.getItem('cent_resize_hint_dismissed');
    });
    const handleResizeHintDismiss = useCallback(() => {
        setShowResizeHint(false);
        localStorage.setItem('cent_resize_hint_dismissed', 'true');
    }, []);

    // Persist Active Exchange
    useEffect(() => {
        if (!exchangeAccounts.length) return;
        const savedId = localStorage.getItem('cent_active_exchange');
        if (savedId) {
            const found = exchangeAccounts.find(e => e.id === savedId);
            if (found) setActiveExchange(found);
        } else if (exchangeAccounts[0]) {
            setActiveExchange(exchangeAccounts[0]);
        }
        setIsInitialized(true);
    }, [exchangeAccounts]);

    useEffect(() => {
        if (!activeExchange) return;
        const updated = exchangeAccounts.find(e => e.id === activeExchange?.id);
        if (updated && updated !== activeExchange) {
            setActiveExchange(updated);
        }
    }, [exchangeAccounts, activeExchange]);

    useEffect(() => {
        if (isInitialized && activeExchange?.id) {
            localStorage.setItem('cent_active_exchange', activeExchange.id);
        }
    }, [activeExchange, isInitialized]);

    // Warm up connections
    useEffect(() => {
        if (!activeTicker) return;
        const subs: { exchange: string; uid: string }[] = [];
        const pair =
            typeof activeTicker.pair === 'string' ? activeTicker.pair : 'BTC-USD';
        const symbol = pair.replace('/', '-').replace('-PERP', '');

        exchangeAccounts.forEach(ex => {
            const uid = ExtendedDatafeed.subscribeTicker(ex.id, symbol, () => { });
            subs.push({ exchange: ex.id, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [activeTicker, exchangeAccounts]);

    const handleMarketSelect = (market: string) => {
        if (!market) return;
        const normalized = market.replace(/[-_:]?PERP$/i, '').toUpperCase();
        const marketKey = normalized.replace('-', '/');
        const marketDash = marketKey.replace('/', '-');
        const match = tickers.find((t) => {
            const pair = typeof t.pair === 'string' ? t.pair : '';
            if (!pair) return false;
            const pairKey = pair.toUpperCase().replace('-PERP', '').replace('-', '/');
            const pairDash = pairKey.replace('/', '-');
            return pairKey === marketKey || pairDash === marketDash;
        });
        if (match) {
            setActiveTicker(match);
            return;
        }
        setActiveTicker({
            pair: marketKey,
            price: '0.00',
            change: 0,
            side: 'LONG',
            volume: '0',
            funding: '0.0000%',
            oi: '0',
        });
    };

    const fallbackExchange: ExchangeAccount = {
        id: 'extended',
        name: 'Extended',
        status: 'disconnected',
        equity: 0,
        uPnl: 0,
        rPnl: 0,
        pointsLabel: '',
        pointsValue: '',
        color: 'text-muted-foreground',
        balance: '$0.00',
        apiKey: null,
        bias: undefined,
        logoFile: '/exchanges/ExtendedTerminalLogoMini.png',
    };

    const fallbackTicker: TickerRow = {
        pair: 'BTC-USD',
        price: '0.00',
        change: 0,
        side: 'LONG',
        volume: '0',
        funding: '0.0000%',
        oi: '0',
    };

    const safeExchange = activeExchange ?? exchangeAccounts[0] ?? fallbackExchange;
    const safeTicker =
        normalizeTicker(activeTicker) ??
        normalizeTicker(tickers[0]) ??
        fallbackTicker;
    const tradingStream = useTradingStream(selectedCredentialId);

    return (
        <div className="h-full p-1 flex gap-1 animate-in fade-in duration-500 overflow-hidden bg-background">

            {/* Left Section: Resizable Chart + BottomPanel */}
            <div className="flex-1 flex flex-col gap-1 min-w-0">

                {/* Resizable vertical split: Chart + BottomPanel */}
                <Group
                    orientation="vertical"
                    className="flex-1"
                    id="trade-dashboard-layout"
                    onLayoutChange={(layout) => {
                        localStorage.setItem('cent_panel_layout', JSON.stringify(layout));
                    }}
                    defaultLayout={(() => {
                        try {
                            const saved = localStorage.getItem('cent_panel_layout');
                            if (saved) return JSON.parse(saved);
                        } catch { }
                        return undefined;
                    })()}
                >
                    {/* Top: Chart + Orderbook */}
                    <Panel id="chart-panel" defaultSize="70%" minSize="25%" maxSize="85%">
                        <div className="h-full flex gap-1">
                            {/* Chart with Header */}
                            <div className="flex-1 min-w-0 h-full flex flex-col gap-1">
                                {/* Header - matches chart width */}
                                <TradeHeader
                                    activeExchange={safeExchange}
                                    setActiveExchange={setActiveExchange}
                                    activeTicker={safeTicker}
                                    setActiveTicker={setActiveTicker}
                                    tickers={tickers}
                                    exchangeAccounts={exchangeAccounts}
                                    streamConnected={tradingStream.isConnected}
                                    arbitrageMode={arbitrageMode}
                                    onArbitrageModeChange={handleArbitrageModeChange}
                                    fundingMode={fundingMode}
                                    onFundingModeChange={setFundingMode}
                                    arbitrageExchanges={arbitrageExchanges}
                                />
                                <TradeChart
                                    activeExchange={safeExchange}
                                    activeTicker={safeTicker}
                                    credentialId={selectedCredentialId}
                                    gridPreviewLines={[...gridPreviewLines, ...scaledPreviewLines]}
                                    onGridLineMove={handleGridLineMove}
                                    arbitrageMode={arbitrageMode}
                                    arbitrageExchanges={arbitrageExchanges}
                                />
                                {fundingMode && arbitrageExchanges.length === 2 && (
                                    <div className="shrink-0 h-[180px] bg-card border border-none rounded-xl overflow-hidden">
                                        <FundingChart
                                            market={safeTicker.pair.replace('/', '-').replace('-PERP', '')}
                                            exchangeA={{ id: arbitrageExchanges[0].id, name: arbitrageExchanges[0].name }}
                                            exchangeB={{ id: arbitrageExchanges[1].id, name: arbitrageExchanges[1].name }}
                                        />
                                    </div>
                                )}
                            </div>

                            {/* Orderbook */}
                            <div
                                className="flex h-full flex-col min-h-0 shrink-0"
                                style={{ width: 'clamp(200px, 16vw, 340px)' }}
                            >
                                <TradeOrderbook
                                    activeExchange={safeExchange}
                                    activeTicker={safeTicker}
                                    onPriceClick={handleOrderbookPriceClick}
                                    onBestPrices={handleBestPrices}
                                />
                            </div>
                        </div>
                    </Panel>

                    {/* Resize Handle */}
                    <Separator
                        className="group h-1 flex items-center justify-center cursor-row-resize relative"
                        onDrag={showResizeHint ? handleResizeHintDismiss : undefined}
                        onMouseDown={showResizeHint ? handleResizeHintDismiss : undefined}
                    >
                        {showResizeHint && (
                            <div className="absolute left-1/2 -translate-x-1/2 -top-8 z-40 pointer-events-none animate-in fade-in duration-300">
                                <div className="bg-popover border border-border rounded-lg px-3 py-1.5 shadow-lg flex items-center gap-2 whitespace-nowrap pointer-events-auto">
                                    <span className="text-xs text-foreground">Drag to resize chart</span>
                                    <button
                                        onClick={handleResizeHintDismiss}
                                        className="text-2xs text-muted-foreground hover:text-foreground"
                                    >
                                        ✕
                                    </button>
                                </div>
                            </div>
                        )}
                    </Separator>

                    {/* Bottom: Positions Table */}
                    <Panel id="bottom-panel" defaultSize="30%" minSize="15%" maxSize="75%">
                        <div className="h-full">
                            <TradeBottomPanel
                                activeExchange={safeExchange}
                                credentialId={selectedCredentialId}
                                activeTicker={safeTicker}
                                onSelectMarket={handleMarketSelect}
                                streamConnected={tradingStream.isConnected}
                                onGridPreviewLines={handleGridPreviewLines}
                                gridLineMoveRef={gridLineMoveRef}
                            />
                        </div>
                    </Panel>
                </Group>
            </div>

            {/* Right Column: OrderForm + Balance - Fixed Width */}
            <div
                className="h-full flex flex-col gap-1 shrink-0"
                style={{ width: 'clamp(220px, 16vw, 320px)' }}
            >
                {/* Order Form - takes available space */}
                <div className="flex-1 min-h-0 overflow-hidden">
                    <TradeOrderForm
                        activeTicker={safeTicker}
                        activeExchange={safeExchange}
                        selectedCredentialId={selectedCredentialId}
                        orderbookPrice={orderbookPrice}
                        bestBid={bestPrices.bid}
                        bestAsk={bestPrices.ask}
                        onScaledPreviewLines={handleScaledPreviewLines}
                        scaledLineMoveRef={scaledLineMoveRef}
                    />
                </div>

                {/* Balance - fixed height at bottom */}
                <div className="shrink-0" style={{ height: 'clamp(180px, 22vh, 280px)' }}>
                    <TradeBalance
                        activeExchange={safeExchange}
                        selectedCredentialId={selectedCredentialId}
                        onCredentialChange={setSelectedCredentialId}
                        streamConnected={tradingStream.isConnected}
                    />
                </div>
            </div>
        </div>
    );
};

export default TradeDashboard;
