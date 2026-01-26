import { useState, useEffect } from 'react';
import { Panel, Group, Separator } from 'react-resizable-panels';
import type { TickerRow } from '../data/constants';
import { useExtendedTickers } from '../hooks/useExtendedTickers';
import TradeHeader from './trade/TradeHeader';
import TradeChart from './trade/TradeChart';
import TradeBottomPanel from './trade/TradeBottomPanel';
import TradeOrderbook from './trade/TradeOrderbook';
import TradeOrderForm from './trade/TradeOrderForm';
import TradeBalance from './trade/TradeBalance';
import { ExtendedDatafeed } from '../datafeed/Datafeed';
import type { ExchangeAccount } from '../types/types';

interface TradeDashboardProps {
    exchangeAccounts: ExchangeAccount[];
}

const TradeDashboard = ({ exchangeAccounts }: TradeDashboardProps) => {
    const [activeExchange, setActiveExchange] = useState<ExchangeAccount | null>(
        exchangeAccounts[0] ?? null,
    );
    const { tickers } = useExtendedTickers();
    const [activeTicker, setActiveTicker] = useState<TickerRow | null>(null);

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
        const symbol = activeTicker.pair.replace('/', '-').replace('-PERP', '');

        exchangeAccounts.forEach(ex => {
            const uid = ExtendedDatafeed.subscribeTicker(ex.id, symbol, () => { });
            subs.push({ exchange: ex.id, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [activeTicker, exchangeAccounts]);

    const isReady = Boolean(activeExchange && activeTicker);
    const safeExchange = activeExchange ?? exchangeAccounts[0];
    const safeTicker = activeTicker ?? tickers[0];

    const Placeholder = ({ label }: { label: string }) => (
        <div className="h-full w-full bg-bg-primary border border-border rounded-xl flex items-center justify-center text-2xs text-text-muted animate-pulse">
            {label}
        </div>
    );

    return (
        <div className="h-full p-1 flex gap-1 animate-in fade-in duration-500 overflow-hidden bg-bg-secondary">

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
                            <div className="flex-1 min-w-0 h-full flex flex-col">
                                {/* Header - matches chart width */}
                                {isReady ? (
                                    <TradeHeader
                                        activeExchange={safeExchange}
                                        setActiveExchange={setActiveExchange}
                                        activeTicker={safeTicker}
                                        setActiveTicker={setActiveTicker}
                                        tickers={tickers}
                                        exchangeAccounts={exchangeAccounts}
                                    />
                                ) : (
                                    <div className="h-12 bg-bg-primary border border-border rounded-xl flex items-center px-3 text-2xs text-text-muted">
                                        {exchangeAccounts.length ? 'Loading market data…' : 'Connect an exchange to start trading'}
                                    </div>
                                )}
                                {isReady ? (
                                    <TradeChart
                                        activeExchange={safeExchange}
                                        activeTicker={safeTicker}
                                        credentialId={selectedCredentialId}
                                    />
                                ) : (
                                    <div className="flex-1 min-h-0 mt-1">
                                        <Placeholder label="Chart loading" />
                                    </div>
                                )}
                            </div>

                            {/* Orderbook - visible on xl+ screens */}
                            <div
                                className="hidden xl:flex h-full flex-col min-h-0 shrink-0"
                                style={{ width: 'clamp(240px, 18vw, 340px)' }}
                            >
                                {isReady ? (
                                    <TradeOrderbook
                                        activeExchange={safeExchange}
                                        activeTicker={safeTicker}
                                    />
                                ) : (
                                    <Placeholder label="Orderbook loading" />
                                )}
                            </div>
                        </div>
                    </Panel>

                    {/* Resize Handle */}
                    <Separator className="group h-2 flex items-center justify-center cursor-row-resize">
                        <div className="w-16 h-1 rounded-full bg-bg-primary group-hover:bg-gray-200 group-active:bg-gray-200 transition-colors" />
                    </Separator>

                    {/* Bottom: Positions Table */}
                    <Panel id="bottom-panel" defaultSize="30%" minSize="15%" maxSize="75%">
                        <div className="h-full">
                            {isReady ? (
                                <TradeBottomPanel
                                    activeExchange={safeExchange}
                                    credentialId={selectedCredentialId}
                                    activeTicker={safeTicker}
                                />
                            ) : (
                                <Placeholder label="Strategies loading" />
                            )}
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
                    {isReady ? (
                        <TradeOrderForm
                            activeTicker={safeTicker}
                            activeExchange={safeExchange}
                            selectedCredentialId={selectedCredentialId}
                        />
                    ) : (
                        <Placeholder label="Order form loading" />
                    )}
                </div>

                {/* Balance - fixed height at bottom */}
                <div className="shrink-0" style={{ height: 'clamp(180px, 22vh, 280px)' }}>
                    {isReady ? (
                        <TradeBalance
                            activeExchange={safeExchange}
                            selectedCredentialId={selectedCredentialId}
                            onCredentialChange={setSelectedCredentialId}
                        />
                    ) : (
                        <Placeholder label="Account loading" />
                    )}
                </div>
            </div>
        </div>
    );
};

export default TradeDashboard;
