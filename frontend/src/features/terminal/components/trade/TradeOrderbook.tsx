import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Settings } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { ExchangeAccount } from '../../types/types';
import { fetchWithAuth } from '../../utils/requestWithAuth';

const OB_PREFS_KEY = 'terminal:orderbook-prefs';

interface ObPrefs {
    activeTab: 'book' | 'trades';
    viewMode: 'split' | 'bids' | 'asks';
    denomination: 'BTC' | 'USD';
    showSizeBg: boolean;
    showTotalBg: boolean;
    updateInterval: number;
}

const defaultPrefs: ObPrefs = {
    activeTab: 'book',
    viewMode: 'split',
    denomination: 'USD',
    showSizeBg: false,
    showTotalBg: true,
    updateInterval: 0,
};

const loadObPrefs = (): ObPrefs => {
    try {
        const raw = localStorage.getItem(OB_PREFS_KEY);
        return raw ? { ...defaultPrefs, ...JSON.parse(raw) } : defaultPrefs;
    } catch {
        return defaultPrefs;
    }
};

const saveObPrefs = (prefs: ObPrefs) => {
    localStorage.setItem(OB_PREFS_KEY, JSON.stringify(prefs));
};

interface OpenOrderRaw {
    id: string;
    market: string;
    side?: string;
    price?: number | string | null;
    size?: number | string | null;
}
interface OpenOrdersResponse { ok: boolean; items?: OpenOrderRaw[] }

interface TradeOrderbookProps {
    activeExchange: ExchangeAccount;
    activeTicker: { pair?: string | null };
    onPriceClick?: (price: number) => void;
    onBestPrices?: (bestBid: number | null, bestAsk: number | null) => void;
    isGuest?: boolean;
    credentialId?: string | null;
}

interface OrderbookLevel {
    price: number;
    size: number;
}

interface TradeItem {
    price: number;
    size: number;
    side: 'buy' | 'sell';
    time: string;
}

const TradeOrderbook = ({ activeExchange, activeTicker, onPriceClick, onBestPrices, isGuest = false, credentialId }: TradeOrderbookProps) => {
    const [prefs] = useState(loadObPrefs);
    const [activeTab, setActiveTab] = useState<'book' | 'trades'>(prefs.activeTab);
    const [viewMode, setViewMode] = useState<'split' | 'bids' | 'asks'>(prefs.viewMode);
    const [precision, setPrecision] = useState<string | null>(null);
    const [isPrecisionOpen, setIsPrecisionOpen] = useState(false);
    const [denomination, setDenomination] = useState<'BTC' | 'USD'>(prefs.denomination);
    const [hoveredSide, setHoveredSide] = useState<'ask' | 'bid' | null>(null);
    const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
    const [showSizeBg, setShowSizeBg] = useState(prefs.showSizeBg);
    const [showTotalBg, setShowTotalBg] = useState(prefs.showTotalBg);
    const [updateInterval, setUpdateInterval] = useState(prefs.updateInterval);
    const [isGearOpen, setIsGearOpen] = useState(false);
    const lastRealtimeUpdateRef = useRef(0);

    // Persist preferences on change
    useEffect(() => {
        saveObPrefs({ activeTab, viewMode, denomination, showSizeBg, showTotalBg, updateInterval });
    }, [activeTab, viewMode, denomination, showSizeBg, showTotalBg, updateInterval]);
    const updateIntervalRef = useRef(0);
    const asksContainerRef = useRef<HTMLDivElement>(null);
    const bidsContainerRef = useRef<HTMLDivElement>(null);
    const autoPrecisionRef = useRef(true);

    const handleRowEnter = useCallback((side: 'ask' | 'bid', index: number) => {
        setHoveredSide(side);
        setHoveredIndex(index);
    }, []);

    const handleRowLeave = useCallback(() => {
        setHoveredSide(null);
        setHoveredIndex(null);
    }, []);

    // Real-time Orderbook State
    const [orderbookData, setOrderbookData] = useState<{ bids: OrderbookLevel[]; asks: OrderbookLevel[] } | null>(null);
    const [trades, setTrades] = useState<TradeItem[]>([]);
    const activePair =
        typeof activeTicker.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const symbol = activePair.replace('/', '-').replace('-PERP', '');

    /* ── Open orders query (shared cache with TradeBottomPanel) ── */
    const openOrdersQuery = useQuery<OpenOrdersResponse>({
        queryKey: ['terminal', 'open-orders', credentialId, symbol],
        queryFn: () => fetchWithAuth(`/api/v1/accounts/${credentialId}/orders/open?market=${symbol}`),
        enabled: Boolean(credentialId),
        staleTime: 10_000,
    });

    // Derive tick size from orderbook prices by detecting max decimal places
    const precisionOptions = useMemo(() => {
        if (!orderbookData) return [];
        // Detect decimal places from price values
        const prices = [
            ...orderbookData.asks.slice(0, 20).map(e => e.price),
            ...orderbookData.bids.slice(0, 20).map(e => e.price),
        ];
        let maxDecimals = 0;
        for (const p of prices) {
            const str = String(p);
            const dotIdx = str.indexOf('.');
            if (dotIdx >= 0) {
                const dec = str.length - dotIdx - 1;
                if (dec > maxDecimals) maxDecimals = dec;
            }
        }
        // tick = 10^(-maxDecimals): BTC(0dec)→1, ETH(1dec)→0.1, HYPE(3dec)→0.001
        const tick = Math.pow(10, -maxDecimals);
        const multipliers = [1, 10, 50, 100, 1000];
        const options = multipliers.map(m => {
            const val = tick * m;
            if (val >= 1) return String(Math.round(val));
            const decimals = Math.round(maxDecimals - Math.log10(m));
            return val.toFixed(Math.max(0, decimals));
        });
        return options;
    }, [orderbookData]);

    // Keep precision in auto mode per symbol until user explicitly picks a step.
    useEffect(() => {
        if (precisionOptions.length === 0) return;
        const finest = precisionOptions[0];
        if (autoPrecisionRef.current) {
            if (precision !== finest) {
                setPrecision(finest);
            }
            return;
        }
        if (precision !== null && !precisionOptions.includes(precision)) {
            setPrecision(finest);
        }
    }, [precisionOptions, precision]);

    useEffect(() => { updateIntervalRef.current = updateInterval; }, [updateInterval]);

    useEffect(() => {
        const exchange = activeExchange.id;

        // Reset data on switch
        setOrderbookData(null);
        lastRealtimeUpdateRef.current = 0;
        autoPrecisionRef.current = true;
        setPrecision(null);

        let lastUpdate = 0;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let latestData: { bids: OrderbookLevel[]; asks: OrderbookLevel[] } | null = null;

        const flush = () => {
            if (latestData) {
                setOrderbookData(latestData);
                latestData = null;
            }
            lastUpdate = Date.now();
            timer = null;
        };

        const subId = ExtendedDatafeed.subscribeOrderbook(exchange, symbol, (data) => {
            const bids = (data.bids || []).map((bid) => ({
                price: Number(bid.price),
                size: Number(bid.size),
            }));
            const asks = (data.asks || []).map((ask) => ({
                price: Number(ask.price),
                size: Number(ask.size),
            }));
            const parsed = { bids, asks };
            lastRealtimeUpdateRef.current = Date.now();

            const interval = updateIntervalRef.current;
            if (interval <= 0) {
                setOrderbookData(parsed);
                return;
            }

            latestData = parsed;
            const elapsed = Date.now() - lastUpdate;
            if (elapsed >= interval) {
                flush();
            } else if (!timer) {
                timer = setTimeout(flush, interval - elapsed);
            }
        });

        return () => {
            ExtendedDatafeed.unsubscribe(exchange, subId);
            if (timer) clearTimeout(timer);
        };
    }, [activeExchange.id, symbol, isGuest]);

    // Orderbook data comes entirely from the WS subscription above.
    // No REST fallback polling — the WS stream handles all updates.

    useEffect(() => {
        // Only poll trades when TRADES tab is active
        if (activeTab !== 'trades') return;

        const exchange = activeExchange.id;
        let active = true;

        const loadTrades = async () => {
            try {
                const data = await fetchWithAuth<{ items?: Array<{ price?: number | string; size?: number | string; side?: string; timestamp?: string }> }>(
                    `/api/v1/exchanges/${exchange}/markets/${symbol}/trades?limit=20`,
                );
                if (!active) return;
                const items: TradeItem[] = (data.items || []).map((trade) => {
                    const price = Number(trade.price ?? 0);
                    const size = Number(trade.size ?? 0);
                    const side: TradeItem['side'] =
                        String(trade.side || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
                    const time = trade.timestamp
                        ? new Date(trade.timestamp).toLocaleTimeString([], {
                            hour12: false,
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                        })
                        : new Date().toLocaleTimeString([], {
                            hour12: false,
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                        });
                    return { price, size, side, time };
                });
                setTrades(items);
            } catch {
                if (!active) return;
                setTrades([]);
            }
        };

        loadTrades();
        const interval = setInterval(loadTrades, 3000);
        return () => {
            active = false;
            clearInterval(interval);
        };
    }, [activeExchange.id, symbol, activeTab]);


    // Process Data for Display
    const { asks, bids, maxVol, maxSize, spreadPercent, longRatio } = useMemo(() => {
        if (!orderbookData) {
            return { asks: [], bids: [], maxVol: 1, maxSize: 1, spreadPercent: 0, longRatio: 50 };
        }

        const step = parseFloat(precision ?? '1');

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

        const groupedAsks = groupOrders(orderbookData.asks, false).slice(0, 30);
        const groupedBids = groupOrders(orderbookData.bids, true).slice(0, 30);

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
        const maxSize = Math.max(
            ...groupedAsks.map(a => a.size),
            ...groupedBids.map(b => b.size),
            1
        );

        const lowestAsk = orderbookData.asks.length > 0 ? orderbookData.asks[0].price : 0;
        const highestBid = orderbookData.bids.length > 0 ? orderbookData.bids[0].price : 0;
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
            maxSize,
            spreadPercent,
            longRatio
        };
    }, [orderbookData, precision]);

    // Notify parent of best bid/ask prices
    useEffect(() => {
        if (!onBestPrices) return;
        const bestBid = orderbookData?.bids[0]?.price ?? null;
        const bestAsk = orderbookData?.asks[0]?.price ?? null;
        onBestPrices(bestBid, bestAsk);
    }, [orderbookData, onBestPrices]);

    const tradeRows = useMemo(() => trades, [trades]);

    const countDecimals = (val: string) => {
        if (Math.floor(Number(val)) === Number(val)) return 0;
        return val.split('.')[1]?.length || 0;
    };

    const priceDecimals = countDecimals(precision ?? '1');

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

    const formatTotal = (val: number) => {
        if (!val && val !== 0) return '-';
        if (denomination === 'USD') {
            return Math.round(val * (orderbookData?.bids[0]?.price || 1)).toLocaleString('en-US');
        }
        return val.toFixed(4);
    };

    const tickerName = (activePair.includes('/') ? activePair.split('/')[0] : activePair.split('-')[0]) || 'TICKER';

    /* ── Open order price map ── */
    const orderPriceMap = useMemo(() => {
        const map = new Map<number, { side: string; size: number }[]>();
        const items = openOrdersQuery.data?.ok ? openOrdersQuery.data.items : undefined;
        if (!items) return map;
        const step = parseFloat(precision ?? '1');
        for (const o of items) {
            const p = Number(o.price);
            if (!Number.isFinite(p) || p <= 0) continue;
            const side = String(o.side || '').toLowerCase();
            const isBid = side === 'buy';
            let snapped: number;
            if (step >= 1) {
                snapped = isBid ? Math.floor(p / step) * step : Math.ceil(p / step) * step;
            } else {
                const inv = 1 / step;
                snapped = isBid ? Math.floor(p * inv) / inv : Math.ceil(p * inv) / inv;
            }
            snapped = Number(snapped.toFixed(8));
            const arr = map.get(snapped) || [];
            arr.push({ side, size: Number(o.size || 0) });
            map.set(snapped, arr);
        }
        return map;
    }, [openOrdersQuery.data, precision]);

    const midPrice = asks.length > 0 && bids.length > 0
        ? (asks[asks.length - 1].price + bids[0].price) / 2
        : null;

    const tooltipData = useMemo(() => {
        if (hoveredSide === null || hoveredIndex === null || midPrice === null) return null;

        let levels: { price: number; size: number }[];
        if (hoveredSide === 'ask') {
            // asks are reversed for display: index 0 = highest, last = closest to mid
            // aggregate from mid outward: asks.length-1 down to hoveredIndex
            levels = asks.slice(hoveredIndex, asks.length);
        } else {
            // bids: index 0 = closest to mid, aggregate from 0 to hoveredIndex
            levels = bids.slice(0, hoveredIndex + 1);
        }

        if (levels.length === 0) return null;

        const totalSize = levels.reduce((sum, l) => sum + l.size, 0);
        const totalUsd = levels.reduce((sum, l) => sum + l.size * l.price, 0);
        const avgPrice = totalSize > 0 ? totalUsd / totalSize : 0;
        const hoveredLevel = hoveredSide === 'ask' ? asks[hoveredIndex] : bids[hoveredIndex];
        if (!hoveredLevel) return null;
        const hoveredPrice = hoveredLevel.price;
        const pctDistance = midPrice > 0 ? Math.abs(hoveredPrice - midPrice) / midPrice * 100 : 0;

        return { avgPrice, pctDistance, totalSize, totalUsd };
    }, [hoveredSide, hoveredIndex, asks, bids, midPrice]);

    useEffect(() => {
        if (hoveredSide === null || hoveredIndex === null) return;
        const levels = hoveredSide === 'ask' ? asks : bids;
        if (hoveredIndex < 0 || hoveredIndex >= levels.length) {
            setHoveredSide(null);
            setHoveredIndex(null);
        }
    }, [hoveredSide, hoveredIndex, asks, bids]);

    return (
        <div className="h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden ">
            {/* Header Section */}
            <div className="px-3 py-1.5 border-b border-border space-y-1.5">
                {/* 1. Tabs (Segmented Control style) */}
                <div className="flex bg-card border border-border rounded-xl p-1">
                    {['book', 'trades'].map(tab => (
                        <button
                            key={tab}
                            onClick={() => setActiveTab(tab as 'book' | 'trades')}
                            className={`flex-1 py-1 text-2xs font-bold rounded-xl transition-colors ${activeTab === tab ? 'bg-secondary text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'
                                }`}
                        >
                            {tab.toUpperCase()}
                        </button>
                    ))}
                </div>

                {/* 2. Controls (Denomination & Precision) */}
                {activeTab === 'book' && (
                    <div className="flex justify-between items-center px-1">
                        <div className="flex items-center gap-3">
                            {/* View Mode Icons */}
                            <div className="flex items-center gap-1">
                                {/* Split (default) */}
                                <button
                                    onClick={() => setViewMode('split')}
                                    className={`p-0.5 rounded transition-opacity ${viewMode === 'split' ? 'opacity-100' : 'opacity-40 hover:opacity-70'}`}
                                    title="Split view"
                                >
                                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                                        <rect x="2" y="1" width="10" height="2.5" rx="0.5" className="text-short" fill="currentColor" />
                                        <rect x="2" y="4.5" width="10" height="2.5" rx="0.5" className="text-short" fill="currentColor" />
                                        <rect x="2" y="8" width="10" height="2.5" rx="0.5" className="text-long" fill="currentColor" />
                                        <rect x="2" y="11.5" width="10" height="2.5" rx="0.5" className="text-long" fill="currentColor" />
                                    </svg>
                                </button>
                                {/* Bids only */}
                                <button
                                    onClick={() => setViewMode('bids')}
                                    className={`p-0.5 rounded text-long transition-opacity ${viewMode === 'bids' ? 'opacity-100' : 'opacity-40 hover:opacity-70'}`}
                                    title="Bids only"
                                >
                                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                                        <rect x="2" y="1" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                        <rect x="2" y="4.5" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                        <rect x="2" y="8" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                        <rect x="2" y="11.5" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                    </svg>
                                </button>
                                {/* Asks only */}
                                <button
                                    onClick={() => setViewMode('asks')}
                                    className={`p-0.5 rounded text-short transition-opacity ${viewMode === 'asks' ? 'opacity-100' : 'opacity-40 hover:opacity-70'}`}
                                    title="Asks only"
                                >
                                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                                        <rect x="2" y="1" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                        <rect x="2" y="4.5" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                        <rect x="2" y="8" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                        <rect x="2" y="11.5" width="10" height="2.5" rx="0.5" fill="currentColor" />
                                    </svg>
                                </button>
                            </div>
                        </div>

                        <div className="flex items-center gap-3">
                            {/* Denomination Toggle */}
                            <div className="flex items-center gap-2 text-2xs font-bold cursor-pointer select-none">
                                <span
                                    className={`transition-colors ${denomination === 'BTC' ? 'text-white' : 'text-muted-foreground'}`}
                                    onClick={() => setDenomination('BTC')}
                                >
                                    {tickerName}
                                </span>
                                <span className="text-white/10">|</span>
                                <span
                                    className={`transition-colors ${denomination === 'USD' ? 'text-white' : 'text-muted-foreground'}`}
                                    onClick={() => setDenomination('USD')}
                                >
                                    USD
                                </span>
                            </div>
                            {/* Precision Dropdown */}
                            <div className="relative">
                                <button
                                    onClick={() => setIsPrecisionOpen(!isPrecisionOpen)}
                                    className="flex items-center gap-1 text-2xs font-bold text-foreground hover:text-white transition-colors"
                                >
                                    {precision ?? '-'} <ChevronDown className={`w-3 h-3 transition-transform ${isPrecisionOpen ? 'rotate-180' : ''}`} />
                                </button>

                                {isPrecisionOpen && (
                                    <>
                                        <div className="fixed inset-0 z-40" onClick={() => setIsPrecisionOpen(false)}></div>
                                        <div className="absolute right-0 top-full mt-1 bg-popover border border-border rounded-xl shadow-xl py-1 z-50 w-20 flex flex-col">
                                            {precisionOptions.map((opt) => (
                                                <button
                                                    key={opt}
                                                    onClick={() => {
                                                        autoPrecisionRef.current = false;
                                                        setPrecision(opt);
                                                        setIsPrecisionOpen(false);
                                                    }}
                                                    className={`px-3 py-1.5 text-right text-2xs hover:bg-secondary ${precision === opt ? 'text-long' : 'text-foreground'}`}
                                                >
                                                    {opt}
                                                </button>
                                            ))}
                                        </div>
                                    </>
                                )}
                            </div>
                            {/* Update Frequency Gear */}
                            <div className="relative">
                                <button
                                    onClick={() => setIsGearOpen(!isGearOpen)}
                                    className={`p-0.5 rounded transition-colors ${updateInterval > 0 ? 'text-accent' : 'text-muted-foreground hover:text-foreground'}`}
                                    title="Update frequency"
                                >
                                    <Settings className="w-3 h-3" />
                                </button>
                                {isGearOpen && (
                                    <>
                                        <div className="fixed inset-0 z-40" onClick={() => setIsGearOpen(false)} />
                                        <div className="absolute right-0 top-full mt-1 bg-popover border border-border rounded-xl shadow-xl p-2 z-50 w-28">
                                            <div className="text-3xs text-muted-foreground mb-1">Throttle (ms)</div>
                                            <input
                                                type="number"
                                                min={0}
                                                max={5000}
                                                step={50}
                                                value={updateInterval}
                                                onChange={(e) => setUpdateInterval(Math.max(0, Number(e.target.value)))}
                                                className="w-full bg-input border border-border rounded-lg px-2 py-1 text-2xs text-foreground outline-none focus:border-accent"
                                            />
                                            <div className="flex gap-1 mt-1.5 flex-wrap">
                                                {[0, 100, 250, 500, 1000].map(v => (
                                                    <button
                                                        key={v}
                                                        onClick={() => setUpdateInterval(v)}
                                                        className={`px-1.5 py-0.5 rounded text-3xs transition-colors ${updateInterval === v ? 'bg-accent text-white' : 'bg-secondary text-muted-foreground hover:text-foreground'}`}
                                                    >
                                                        {v === 0 ? 'live' : `${v}`}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* Content Area */}
            <div className="flex-1 overflow-hidden relative flex flex-col">
                {activeTab === 'book' ? (
                    <>
                        {/* 3. Table Headers */}
                        <div className="grid grid-cols-3 px-4 py-0.5 text-3xs uppercase font-bold text-muted-foreground select-none">
                            <span>Price</span>
                            <label className="flex items-center justify-end gap-1 cursor-pointer group">
                                <input
                                    type="checkbox"
                                    checked={showSizeBg}
                                    onChange={() => setShowSizeBg(!showSizeBg)}
                                    className="sr-only peer"
                                />
                                <span className={`w-2 h-2 rounded-sm border transition-colors ${showSizeBg ? 'bg-accent border-accent' : 'border-muted-foreground/40 group-hover:border-muted-foreground'}`} />
                                <span className={showSizeBg ? 'text-foreground' : ''}>Size</span>
                            </label>
                            <label className="flex items-center justify-end gap-1 cursor-pointer group">
                                <input
                                    type="checkbox"
                                    checked={showTotalBg}
                                    onChange={() => setShowTotalBg(!showTotalBg)}
                                    className="sr-only peer"
                                />
                                <span className={`w-2 h-2 rounded-sm border transition-colors ${showTotalBg ? 'bg-accent border-accent' : 'border-muted-foreground/40 group-hover:border-muted-foreground'}`} />
                                <span className={showTotalBg ? 'text-foreground' : ''}>Total</span>
                            </label>
                        </div>

                        {/* Asks (Top) */}
                        {viewMode !== 'bids' && (
                            <div ref={asksContainerRef} className={`${viewMode === 'asks' ? 'flex-[2]' : 'flex-1'} flex flex-col justify-end overflow-hidden`}>
                                {!orderbookData && Array.from({ length: 30 }, (_, i) => (
                                    <div key={`ask-skel-${i}`} className="grid grid-cols-3 px-4 py-px gap-2">
                                        <div className="h-3.5 rounded bg-short/15 animate-pulse" style={{ width: `${55 + (i % 4) * 10}%` }} />
                                        <div className="skeleton h-3.5 ml-auto" style={{ width: `${40 + (i % 3) * 12}%` }} />
                                        <div className="skeleton h-3.5 ml-auto" style={{ width: `${35 + (i % 5) * 8}%` }} />
                                    </div>
                                ))}
                                {asks.map((ask, i) => {
                                    const isInHoveredRange = hoveredSide === 'ask' && hoveredIndex !== null && i >= hoveredIndex && i <= asks.length - 1;
                                    const isHoveredRow = hoveredSide === 'ask' && hoveredIndex === i;
                                    const myOrders = orderPriceMap.get(Number(ask.price.toFixed(8)));
                                    const hasMyOrder = myOrders && myOrders.length > 0;
                                    return (
                                        <div
                                            key={`ask-${i}`}
                                            className={`grid grid-cols-3 min-w-0 px-4 py-px cursor-pointer hover:bg-secondary relative group ${isInHoveredRange ? 'bg-white/5' : ''} ${isHoveredRow ? 'border-t border-short/60' : ''} ${hasMyOrder ? 'bg-accent/10' : ''}`}
                                            onClick={() => onPriceClick?.(ask.price)}
                                            onMouseEnter={() => handleRowEnter('ask', i)}
                                            onMouseLeave={handleRowLeave}
                                        >
                                            {showTotalBg && (
                                                <div
                                                    className="absolute right-0 top-0 bottom-0 bg-short opacity-[0.15] z-0 rounded-l-sm transition-all duration-300"
                                                    style={{ width: `${(ask.total / maxVol) * 100}%` }}
                                                />
                                            )}
                                            {showSizeBg && (
                                                <div
                                                    className="absolute right-0 top-0 bottom-0 bg-short z-0 rounded-l-sm transition-all duration-300"
                                                    style={{ width: `${(ask.size / maxSize) * 100}%`, opacity: 0.1 + (ask.size / maxSize) * 0.4 }}
                                                />
                                            )}
                                            {hasMyOrder && (
                                                <span
                                                    className={`absolute left-1 top-1/2 -translate-y-1/2 w-1.5 h-1.5 rounded-full z-20 ${myOrders[0].side === 'buy' ? 'bg-long' : 'bg-short'}`}
                                                    title={`My order: ${myOrders[0].side} ${myOrders.reduce((s, o) => s + o.size, 0).toFixed(4)}`}
                                                />
                                            )}
                                            <span className="text-short text-2xs relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">{formatPrice(ask.price)}</span>
                                            <span className="text-muted-foreground text-2xs text-right relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">{formatValue(ask.size)}</span>
                                            <span className="text-muted-foreground text-2xs text-right relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">{formatTotal(ask.total)}</span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}

                        {/* 6. Mid Price Section (Card Style) */}
                        <div className="mx-3 my-0.5 bg-card border border-border rounded-xl py-0.5 flex items-center justify-center gap-3 relative z-20 shrink-0 ">
                            <span className="text-long text-2xs">
                                {midPrice !== null ? formatPrice(midPrice) : '-'}
                            </span>
                            <span className="text-muted-foreground font-normal text-2xs">|</span>
                            <span className="text-muted-foreground text-2xs">
                                {asks.length > 0 ? formatPrice(asks[asks.length - 1].price) : '-'}
                            </span>
                            <span className="text-muted-foreground font-normal text-2xs">|</span>
                            <span className="text-muted-foreground text-2xs">{spreadPercent.toFixed(4)}%</span>
                        </div>

                        {/* Bids (Bottom) */}
                        {viewMode !== 'asks' && (
                            <div ref={bidsContainerRef} className={`${viewMode === 'bids' ? 'flex-[2]' : 'flex-1'} flex flex-col overflow-hidden`}>
                                {!orderbookData && Array.from({ length: 30 }, (_, i) => (
                                    <div key={`bid-skel-${i}`} className="grid grid-cols-3 px-4 py-px gap-2">
                                        <div className="h-3.5 rounded bg-long/15 animate-pulse" style={{ width: `${55 + (i % 4) * 10}%` }} />
                                        <div className="skeleton h-3.5 ml-auto" style={{ width: `${40 + (i % 3) * 12}%` }} />
                                        <div className="skeleton h-3.5 ml-auto" style={{ width: `${35 + (i % 5) * 8}%` }} />
                                    </div>
                                ))}
                                {bids.map((bid, i) => {
                                    const isInHoveredRange = hoveredSide === 'bid' && hoveredIndex !== null && i >= 0 && i <= hoveredIndex;
                                    const isHoveredRow = hoveredSide === 'bid' && hoveredIndex === i;
                                    const myOrders = orderPriceMap.get(Number(bid.price.toFixed(8)));
                                    const hasMyOrder = myOrders && myOrders.length > 0;
                                    return (
                                        <div
                                            key={`bid-${i}`}
                                            className={`grid grid-cols-3 min-w-0 px-4 py-px cursor-pointer hover:bg-secondary relative group ${isInHoveredRange ? 'bg-white/5' : ''} ${isHoveredRow ? 'border-b border-long/60' : ''} ${hasMyOrder ? 'bg-accent/10' : ''}`}
                                            onClick={() => onPriceClick?.(bid.price)}
                                            onMouseEnter={() => handleRowEnter('bid', i)}
                                            onMouseLeave={handleRowLeave}
                                        >
                                            {showTotalBg && (
                                                <div
                                                    className="absolute right-0 top-0 bottom-0 bg-long opacity-[0.15] z-0 rounded-l-sm transition-all duration-300"
                                                    style={{ width: `${(bid.total / maxVol) * 100}%` }}
                                                />
                                            )}
                                            {showSizeBg && (
                                                <div
                                                    className="absolute right-0 top-0 bottom-0 bg-long z-0 rounded-l-sm transition-all duration-300"
                                                    style={{ width: `${(bid.size / maxSize) * 100}%`, opacity: 0.1 + (bid.size / maxSize) * 0.4 }}
                                                />
                                            )}
                                            {hasMyOrder && (
                                                <span
                                                    className={`absolute left-1 top-1/2 -translate-y-1/2 w-1.5 h-1.5 rounded-full z-20 ${myOrders[0].side === 'buy' ? 'bg-long' : 'bg-short'}`}
                                                    title={`My order: ${myOrders[0].side} ${myOrders.reduce((s, o) => s + o.size, 0).toFixed(4)}`}
                                                />
                                            )}
                                            <span className="text-long text-2xs relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">{formatPrice(bid.price)}</span>
                                            <span className="text-muted-foreground text-2xs text-right relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">{formatValue(bid.size)}</span>
                                            <span className="text-muted-foreground text-2xs text-right relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">{formatTotal(bid.total)}</span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </>
                ) : (
                    // Trades View
                    <div className="flex-1 overflow-y-auto custom-scrollbar">
                        <div className="sticky top-0 grid grid-cols-3 px-4 py-2 text-2xs uppercase font-bold text-muted-foreground bg-card border-b border-border z-10">
                            <span>Price</span>
                            <span className="text-right">Size</span>
                            <span className="text-right">Time</span>
                        </div>
                        {tradeRows.map((trade, i) => (
                            <div key={`trade-${i}`} className="grid grid-cols-3 px-4 py-[2px] hover:bg-input cursor-pointer">
                                <span className={` text-2xs ${trade.side === 'buy' ? 'text-long' : 'text-short'}`}>
                                    {trade.price.toFixed(2)}
                                </span>
                                <span className="text-right text-gray-300 text-2xs">{trade.size.toFixed(4)}</span>
                                <span className="text-right text-muted-foreground text-2xs">{trade.time}</span>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* 7. Footer: Bid/Ask Ratio Bar */}
            <div className="px-4 py-3 border-t border-border bg-card">
                <div className="h-6 w-full flex rounded-xl overflow-hidden text-2xs font-bold relative select-none">
                    <div
                        className="h-full bg-long-muted transition-all duration-500"
                        style={{ width: `${longRatio}%` }}
                    />
                    <div
                        className="h-full bg-short-muted transition-all duration-500"
                        style={{ width: `${100 - longRatio}%` }}
                    />
                    <div className="absolute inset-0 flex items-center justify-between px-2 pointer-events-none">
                        <span className="text-long font-bold text-2xs drop-shadow-sm">
                            Bid {longRatio.toFixed(2)}%
                        </span>
                        <span className="text-short font-bold text-2xs drop-shadow-sm">
                            {(100 - longRatio).toFixed(2)}% Ask
                        </span>
                    </div>
                </div>
            </div>

            {/* Tooltip via portal — fixed position per side */}
            {tooltipData && hoveredSide && (() => {
                const ref = hoveredSide === 'ask' ? asksContainerRef : bidsContainerRef;
                const rect = ref.current?.getBoundingClientRect();
                if (!rect) return null;
                return createPortal(
                    <div
                        className="fixed z-[9999] bg-card border border-border rounded-xl p-3 text-2xs shadow-xl whitespace-nowrap pointer-events-none"
                        style={{
                            top: rect.top + rect.height / 2,
                            left: rect.left,
                            transform: 'translate(-100%, -50%) translateX(-8px)',
                        }}
                    >
                        <div className="flex justify-between gap-4"><span className="text-muted-foreground">Avg. Price</span><span className="text-white">{formatPrice(tooltipData.avgPrice)}</span></div>
                        <div className="flex justify-between gap-4"><span className="text-muted-foreground">Price Distance</span><span className="text-white">{tooltipData.pctDistance.toFixed(2)}%</span></div>
                        <div className="flex justify-between gap-4"><span className="text-muted-foreground">Total Size ({tickerName})</span><span className="text-white">{tooltipData.totalSize.toFixed(2)}</span></div>
                        <div className="flex justify-between gap-4"><span className="text-muted-foreground">Total Size (USD)</span><span className="text-white">${tooltipData.totalUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>
                    </div>,
                    document.body
                );
            })()}
        </div>
    );
};

export default TradeOrderbook;
