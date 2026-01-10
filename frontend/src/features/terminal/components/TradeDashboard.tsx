import { useState, useEffect } from 'react';
import { TICKER_DATA, EXCHANGE_ACCOUNTS } from '../data/constants';
import TradeHeader from './trade/TradeHeader';
import TradeChart from './trade/TradeChart';
import TradeBottomPanel from './trade/TradeBottomPanel';
import TradeOrderbook from './trade/TradeOrderbook';
import TradeOrderForm from './trade/TradeOrderForm';
import TradeBalance from './trade/TradeBalance';
import { ExtendedDatafeed } from '../datafeed/Datafeed';

const TradeDashboard = () => {
    const [activeExchange, setActiveExchange] = useState(EXCHANGE_ACCOUNTS[0]);
    const [activeTicker, setActiveTicker] = useState(TICKER_DATA[0]);
    const [isInitialized, setIsInitialized] = useState(false);

    // Persist Active Exchange
    useEffect(() => {
        // Run once on mount
        const savedId = localStorage.getItem('cent_active_exchange');
        if (savedId) {
            const found = EXCHANGE_ACCOUNTS.find(e => e.id === savedId);
            if (found) setActiveExchange(found);
        }
        setIsInitialized(true);
    }, []);

    useEffect(() => {
        // Only save AFTER we've attempted to load (prevent overwriting with default on mount)
        if (isInitialized && activeExchange?.id) {
            localStorage.setItem('cent_active_exchange', activeExchange.id);
        }
    }, [activeExchange, isInitialized]);

    // --- WARM UP CONNECTIONS ---
    // Subscribe to Ticker for ALL exchanges for the current pair.
    // This ensures WebSockets are open and data is ready when switching.
    useEffect(() => {
        const subs: { exchange: string; uid: string }[] = [];
        const symbol = activeTicker.pair.replace('/', '-').replace('-PERP', '');

        EXCHANGE_ACCOUNTS.forEach(ex => {
            // We don't necessarily need to DO anything with the data here, 
            // just keeping the subscription active keeps the socket open.
            const uid = ExtendedDatafeed.subscribeTicker(ex.name, symbol, () => { });
            subs.push({ exchange: ex.name, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [activeTicker.pair]);

    return (
        <div className="h-full p-1 flex flex-col gap-1 animate-in fade-in duration-500 overflow-hidden bg-bg-secondary">

            {/* 2. Main Content Area: Chart, Orderbook, OrderForm */}
            <div className="flex-1 grid grid-cols-12 gap-1 min-h-0">

                {/* Left Column: Header + Chart + Orderbook Container */}
                <div className="col-span-12 lg:col-span-10 flex gap-1 h-full min-h-0">

                    {/* Chart Area (Header + Chart) */}
                    <div className="flex-1 flex flex-col gap-1 min-w-0">
                        <TradeHeader
                            activeExchange={activeExchange}
                            setActiveExchange={setActiveExchange}
                            activeTicker={activeTicker}
                            setActiveTicker={setActiveTicker}
                        />
                        <TradeChart
                            activeExchange={activeExchange}
                            activeTicker={activeTicker}
                        />
                    </div>

                    {/* Orderbook (Fixed Width) */}
                    <div className="hidden lg:flex w-[318px] h-full flex-col min-h-0 shrink-0">
                        <TradeOrderbook
                            activeExchange={activeExchange}
                            activeTicker={activeTicker}
                        />
                    </div>
                </div>

                {/* Right Column: Order Form */}
                <div className="col-span-12 lg:col-span-2 h-full min-h-0">
                    <TradeOrderForm
                        activeTicker={activeTicker}
                        activeExchange={activeExchange}
                    />
                </div>
            </div>

            {/* 3. Bottom Section: Positions + Balances (Fixed Height) */}
            <div className="h-[380px] grid grid-cols-12 gap-1 shrink-0">

                {/* Left: Positions Table */}
                <div className="col-span-12 lg:col-span-10 h-full min-h-0">
                    <TradeBottomPanel activeExchange={activeExchange} />
                </div>

                {/* Right: Account Balances */}
                <div className="col-span-12 lg:col-span-2 h-full min-h-0">
                    <TradeBalance activeExchange={activeExchange} />
                </div>
            </div>

        </div>
    );
};

export default TradeDashboard;
