import { useState, useEffect } from 'react';
import { Panel, Group, Separator } from 'react-resizable-panels';
import { TICKER_DATA, EXCHANGE_ACCOUNTS, type TickerRow } from '../data/constants';
import { useExtendedTickers } from '../hooks/useExtendedTickers';
import TradeHeader from './trade/TradeHeader';
import TradeChart from './trade/TradeChart';
import TradeBottomPanel from './trade/TradeBottomPanel';
import TradeOrderbook from './trade/TradeOrderbook';
import TradeOrderForm from './trade/TradeOrderForm';
import TradeBalance from './trade/TradeBalance';
import { ExtendedDatafeed } from '../datafeed/Datafeed';
import type { ActivePosition, ExchangeAccount } from '../types/types';

interface TradeDashboardProps {
    exchangeAccounts: ExchangeAccount[];
    activePositions: ActivePosition[];
}

const TradeDashboard = ({ exchangeAccounts, activePositions }: TradeDashboardProps) => {
    const fallbackAccounts = exchangeAccounts.length ? exchangeAccounts : EXCHANGE_ACCOUNTS;
    const [activeExchange, setActiveExchange] = useState<ExchangeAccount>(fallbackAccounts[0]);
    const { tickers } = useExtendedTickers();
    const [activeTicker, setActiveTicker] = useState<TickerRow>(TICKER_DATA[0]);

    useEffect(() => {
        if (!tickers.length) return;
        setActiveTicker((prev) => {
            const stillValid = tickers.find((item) => item.pair === prev.pair);
            return stillValid ?? tickers[0];
        });
    }, [tickers]);
    const [isInitialized, setIsInitialized] = useState(false);
    const [selectedCredentialId, setSelectedCredentialId] = useState<string | null>(null);

    // Persist Active Exchange
    useEffect(() => {
        const savedId = localStorage.getItem('cent_active_exchange');
        if (savedId) {
            const found = fallbackAccounts.find(e => e.id === savedId);
            if (found) setActiveExchange(found);
        } else if (fallbackAccounts[0]) {
            setActiveExchange(fallbackAccounts[0]);
        }
        setIsInitialized(true);
    }, [fallbackAccounts]);

    useEffect(() => {
        const updated = fallbackAccounts.find(e => e.id === activeExchange?.id);
        if (updated && updated !== activeExchange) {
            setActiveExchange(updated);
        }
    }, [fallbackAccounts, activeExchange]);

    useEffect(() => {
        if (isInitialized && activeExchange?.id) {
            localStorage.setItem('cent_active_exchange', activeExchange.id);
        }
    }, [activeExchange, isInitialized]);

    // Warm up connections
    useEffect(() => {
        const subs: { exchange: string; uid: string }[] = [];
        const symbol = activeTicker.pair.replace('/', '-').replace('-PERP', '');

        fallbackAccounts.forEach(ex => {
            const uid = ExtendedDatafeed.subscribeTicker(ex.id, symbol, () => { });
            subs.push({ exchange: ex.id, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [activeTicker.pair, fallbackAccounts]);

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
                                <TradeHeader
                                    activeExchange={activeExchange}
                                    setActiveExchange={setActiveExchange}
                                    activeTicker={activeTicker}
                                    setActiveTicker={setActiveTicker}
                                    tickers={tickers.length ? tickers : TICKER_DATA}
                                    exchangeAccounts={fallbackAccounts}
                                />
                                <TradeChart
                                    activeExchange={activeExchange}
                                    activeTicker={activeTicker}
                                    credentialId={selectedCredentialId}
                                />
                            </div>

                            {/* Orderbook - visible on xl+ screens */}
                            <div
                                className="hidden xl:flex h-full flex-col min-h-0 shrink-0"
                                style={{ width: 'clamp(240px, 18vw, 340px)' }}
                            >
                                <TradeOrderbook
                                    activeExchange={activeExchange}
                                    activeTicker={activeTicker}
                                />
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
                            <TradeBottomPanel
                                activeExchange={activeExchange}
                                credentialId={selectedCredentialId}
                                activeTicker={activeTicker}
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
                        activeTicker={activeTicker}
                        activeExchange={activeExchange}
                        selectedCredentialId={selectedCredentialId}
                    />
                </div>

                {/* Balance - fixed height at bottom */}
                <div className="shrink-0" style={{ height: 'clamp(180px, 22vh, 280px)' }}>
                    <TradeBalance
                        activeExchange={activeExchange}
                        activePositions={activePositions}
                        selectedCredentialId={selectedCredentialId}
                        onCredentialChange={setSelectedCredentialId}
                    />
                </div>
            </div>
        </div>
    );
};

export default TradeDashboard;
