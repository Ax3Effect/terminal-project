import { useState, useMemo, useEffect } from 'react';
import { ChevronDown } from 'lucide-react';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { Orderbook } from '../../datafeed/types';

interface TradeOrderbookProps {
    activeExchange: { id: string; name: string; value?: string };
    activeTicker: { pair: string };
}

const TradeOrderbook = ({ activeExchange, activeTicker }: TradeOrderbookProps) => {
    const [activeTab, setActiveTab] = useState<'book' | 'trades'>('book');
    const [precision, setPrecision] = useState('0.01');
    const [isPrecisionOpen, setIsPrecisionOpen] = useState(false);
    const [denomination, setDenomination] = useState<'BTC' | 'USD'>('BTC');

    const precisionOptions = ['0.01', '0.1', '1', '10', '50', '100'];

    // Real-time Orderbook State
    const [orderbookData, setOrderbookData] = useState<Orderbook | null>(null);

    useEffect(() => {
        let subUid: string | null = null;

        const symbol = activeTicker.pair.replace('/', '-').replace('-PERP', '');
        // Use exchange name or value. EXCHANGE_ACCOUNTS provides the display name.
        const exchange = activeExchange.name;

        // Reset data on switch
        setOrderbookData(null);

        subUid = ExtendedDatafeed.subscribeOrderbook(exchange, symbol, (data: Orderbook) => {
            setOrderbookData(data);
        });

        return () => {
            if (subUid) {
                ExtendedDatafeed.unsubscribe(exchange, subUid);
            }
        };
    }, [activeExchange.name, activeTicker.pair]);


    // Process Data for Display
    const { asks, bids, maxVol, spreadPercent, longRatio } = useMemo(() => {
        if (!orderbookData) {
            return { asks: [], bids: [], maxVol: 1, spreadPercent: 0, longRatio: 50 };
        }

        const step = parseFloat(precision);

        // Grouping Helper
        const groupOrders = (orders: { price: number; size: number }[], isBid: boolean) => {
            const groups = new Map<number, number>();

            orders.forEach(o => {
                let p = o.price;
                if (step >= 1) {
                    // Integer steps (1, 10, 50, 100)
                    if (isBid) {
                        p = Math.floor(p / step) * step;
                    } else {
                        p = Math.ceil(p / step) * step;
                    }
                } else {
                    // Decimal steps (0.1, 0.01) - allow float math safety
                    const inv = 1 / step;
                    if (isBid) {
                        p = Math.floor(p * inv) / inv;
                    } else {
                        p = Math.ceil(p * inv) / inv;
                    }
                }

                // Fix floating point epsilon artifacts
                p = Number(p.toFixed(8));

                const currentSize = groups.get(p) || 0;
                groups.set(p, currentSize + o.size);
            });

            return Array.from(groups.entries())
                .map(([price, size]) => ({ price, size }))
                .sort((a, b) => isBid ? b.price - a.price : a.price - b.price);
        };

        const groupedAsks = groupOrders(orderbookData.asks, false).slice(0, 15);
        const groupedBids = groupOrders(orderbookData.bids, true).slice(0, 15);

        // Calculate Cumulative
        let askCum = 0;
        const asksWithCum = groupedAsks.map(a => {
            askCum += a.size;
            return { ...a, total: askCum };
        });

        let bidCum = 0;
        const bidsWithCum = groupedBids.map(b => {
            bidCum += b.size;
            return { ...b, total: bidCum };
        });

        const maxVol = Math.max(askCum, bidCum) || 1; // avoid /0

        const lowestAsk = groupedAsks.length > 0 ? groupedAsks[0].price : 0;
        const highestBid = groupedBids.length > 0 ? groupedBids[0].price : 0;
        const spread = lowestAsk - highestBid;
        const spreadPercent = lowestAsk > 0 ? (spread / lowestAsk) * 100 : 0;

        // Calculate Long/Short ratio based on total volume
        const totalBidVol = bidCum;
        const totalAskVol = askCum;
        const totalVol = totalBidVol + totalAskVol;
        const longRatio = totalVol > 0 ? (totalBidVol / totalVol) * 100 : 50;

        // Reverse asks for display (Highest Price at Top)
        return {
            asks: [...asksWithCum].reverse(),
            bids: bidsWithCum,
            maxVol,
            spreadPercent,
            longRatio
        };
    }, [orderbookData, precision]);

    const trades = useMemo(() => {
        // TODO: Real-time trades subscription
        return Array.from({ length: 20 }, (_, i) => ({
            price: 86420 + (Math.random() * 100 - 50),
            size: Math.random() * 0.5,
            side: Math.random() > 0.5 ? 'buy' : 'sell',
            time: new Date(Date.now() - i * 1000 * 60).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
        }));
    }, []);

    const countDecimals = (val: string) => {
        if (Math.floor(Number(val)) === Number(val)) return 0;
        return val.split('.')[1]?.length || 0;
    };

    const priceDecimals = countDecimals(precision);

    const formatPrice = (val: number) => {
        return val.toLocaleString('en-US', {
            minimumFractionDigits: priceDecimals,
            maximumFractionDigits: priceDecimals
        });
    };

    const formatValue = (val: number) => {
        if (!val && val !== 0) return '-';
        if (denomination === 'USD') {
            // Placeholder conversion
            return (val * (orderbookData?.bids[0]?.price || 1)).toLocaleString('en-US', { maximumFractionDigits: 2 });
        }
        return val.toFixed(4);
    };

    return (
        <div className="h-full bg-bg-primary border border-border rounded-xl flex flex-col overflow-hidden  ">
            {/* Header Section */}
            <div className="p-3 border-b border-border space-y-3">
                {/* 1. Tabs (Segmented Control style) */}
                <div className="flex bg-bg-primary border border-border rounded-xl p-1">
                    {['book', 'trades'].map(tab => (
                        <button
                            key={tab}
                            onClick={() => setActiveTab(tab as 'book' | 'trades')}
                            className={`flex-1 py-1.5 text-2xs font-bold rounded-xl transition-colors ${activeTab === tab ? 'bg-bg-input text-brand-400 shadow-sm' : 'text-text-muted hover:text-text-secondary'
                                }`}
                        >
                            {tab.toUpperCase()}
                        </button>
                    ))}
                </div>

                {/* 2. Controls (Denomination & Precision) */}
                {activeTab === 'book' && (
                    <div className="flex justify-between items-center px-1">
                        <div className="flex items-center gap-2  text-2xs font-bold cursor-pointer select-none">
                            <span
                                className={`transition-colors ${denomination === 'BTC' ? 'text-white' : 'text-text-muted'}`}
                                onClick={() => setDenomination('BTC')}
                            >
                                BTC
                            </span>
                            <span className="text-white/10">|</span>
                            <span
                                className={`transition-colors ${denomination === 'USD' ? 'text-white' : 'text-text-muted'}`}
                                onClick={() => setDenomination('USD')}
                            >
                                USD
                            </span>
                        </div>

                        {/* Precision Dropdown */}
                        <div className="relative">
                            <button
                                onClick={() => setIsPrecisionOpen(!isPrecisionOpen)}
                                className="flex items-center gap-1  text-2xs font-bold text-text-secondary hover:text-white transition-colors"
                            >
                                {precision} <ChevronDown className={`w-3 h-3 transition-transform ${isPrecisionOpen ? 'rotate-180' : ''}`} />
                            </button>

                            {isPrecisionOpen && (
                                <>
                                    <div className="fixed inset-0 z-40" onClick={() => setIsPrecisionOpen(false)}></div>
                                    <div className="absolute right-0 top-full mt-1 bg-bg-dropdown border border-border rounded-md shadow-xl py-1 z-50 w-20 flex flex-col">
                                        {precisionOptions.map((opt) => (
                                            <button
                                                key={opt}
                                                onClick={() => {
                                                    setPrecision(opt);
                                                    setIsPrecisionOpen(false);
                                                }}
                                                className={`px-3 py-1.5 text-right  text-2xs hover:bg-bg-input ${precision === opt ? 'text-long' : 'text-text-secondary'}`}
                                            >
                                                {opt}
                                            </button>
                                        ))}
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                )}
            </div>

            {/* Content Area */}
            <div className="flex-1 overflow-hidden relative flex flex-col">
                {activeTab === 'book' ? (
                    <>
                        {/* 3. Table Headers */}
                        <div className="grid grid-cols-3 px-4 py-2  text-2xs uppercase font-bold text-text-muted select-none">
                            <span>Price</span>
                            <span className="text-right">Size</span>
                            <span className="text-right">Total</span>
                        </div>

                        {/* Asks (Top) */}
                        <div className="flex-1 flex flex-col justify-end overflow-hidden pb-1">
                            {asks.map((ask, i) => (
                                <div key={`ask-${i}`} className="grid grid-cols-3 px-4 py-[2px] cursor-pointer hover:bg-bg-input relative group">
                                    {/* 4. Depth Bars (Transparent & Rounded) */}
                                    <div
                                        className="absolute right-0 top-0 bottom-0 bg-short opacity-[0.15] z-0 rounded-l-sm transition-all duration-300"
                                        style={{ width: `${(ask.total / maxVol) * 100}%` }}
                                    ></div>
                                    {/* 5. Typography (Colored Price, White/Gray Size) */}
                                    <span className="text-short   text-2xs relative z-10">{formatPrice(ask.price)}</span>
                                    <span className="text-gray-300   text-2xs text-right relative z-10">{formatValue(ask.size)}</span>
                                    <span className="text-text-muted   text-2xs text-right relative z-10">{formatValue(ask.total)}</span>
                                </div>
                            ))}
                        </div>

                        {/* 6. Mid Price Section (Card Style) */}
                        <div className="mx-3 my-1 bg-bg-primary border border-border rounded-md py-1.5 flex items-center justify-center gap-3 relative z-20 shrink-0   text-[12px] font-bold">
                            <span className="text-long">
                                {asks.length > 0 && bids.length > 0
                                    ? formatPrice((asks[asks.length - 1].price + bids[0].price) / 2)
                                    : '-'}
                            </span>
                            <span className="text-text-tertiary font-normal">|</span>
                            <span className="text-white">
                                {asks.length > 0 ? formatPrice(asks[asks.length - 1].price) : '-'}
                            </span>
                            <span className="text-text-tertiary font-normal">|</span>
                            <span className="text-text-secondary">{spreadPercent.toFixed(2)}%</span>
                        </div>

                        {/* Bids (Bottom) */}
                        <div className="flex-1 flex flex-col overflow-hidden pt-1">
                            {bids.map((bid, i) => (
                                <div key={`bid-${i}`} className="grid grid-cols-3 px-4 py-[2px] cursor-pointer hover:bg-bg-input relative group">
                                    <div
                                        className="absolute right-0 top-0 bottom-0 bg-long opacity-[0.15] z-0 rounded-l-sm transition-all duration-300"
                                        style={{ width: `${(bid.total / maxVol) * 100}%` }}
                                    ></div>
                                    <span className="text-long   text-2xs relative z-10">{formatPrice(bid.price)}</span>
                                    <span className="text-gray-300   text-2xs text-right relative z-10">{formatValue(bid.size)}</span>
                                    <span className="text-text-muted   text-2xs text-right relative z-10">{formatValue(bid.total)}</span>
                                </div>
                            ))}
                        </div>
                    </>
                ) : (
                    // Trades View
                    <div className="flex-1 overflow-y-auto custom-scrollbar">
                        <div className="sticky top-0 grid grid-cols-3 px-4 py-2  text-2xs uppercase font-bold text-text-muted bg-bg-primary border-b border-border z-10">
                            <span>Price</span>
                            <span className="text-right">Size</span>
                            <span className="text-right">Time</span>
                        </div>
                        {trades.map((trade, i) => (
                            <div key={`trade-${i}`} className="grid grid-cols-3 px-4 py-[2px] hover:bg-bg-input cursor-pointer">
                                <span className={`  text-2xs ${trade.side === 'buy' ? 'text-long' : 'text-short'}`}>
                                    {trade.price.toFixed(2)}
                                </span>
                                <span className="text-right text-gray-300   text-2xs">{trade.size.toFixed(4)}</span>
                                <span className="text-right text-text-muted   text-2xs">{trade.time}</span>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* 7. Footer: Long/Short Ratio (Thick Bar with Internal Text) */}
            <div className="p-4 border-t border-border bg-bg-primary">
                <div className="h-6 w-full flex rounded-md overflow-hidden text-2xs font-bold relative select-none">
                    {/* Green bar (Longs) */}
                    <div
                        className="h-full bg-long transition-all duration-500"
                        style={{ width: `${longRatio}%` }}
                    />
                    {/* Red bar (Shorts) */}
                    <div
                        className="h-full bg-short transition-all duration-500"
                        style={{ width: `${100 - longRatio}%` }}
                    />
                    {/* Overlay text - always visible */}
                    <div className="absolute inset-0 flex items-center justify-between px-2 pointer-events-none">
                        <span className="text-black font-bold text-2xs drop-shadow-sm">
                            {longRatio.toFixed(1)}%
                        </span>
                        <span className="text-black font-bold text-2xs drop-shadow-sm">
                            {(100 - longRatio).toFixed(1)}%
                        </span>
                    </div>
                </div>
                <div className="flex justify-between text-2xs mt-2 px-1 font-bold">
                    <span className="text-long">Longs</span>
                    <span className="text-short">Shorts</span>
                </div>
            </div>
        </div>
    );
};

export default TradeOrderbook;
