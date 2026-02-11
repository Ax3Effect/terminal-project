import { useState, useMemo, useEffect, useRef } from 'react';
import { ChevronDown, Settings } from 'lucide-react';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { ExchangeAccount } from '../../types/types';
import {
    groupOrders,
    derivePrecisionOptions,
    makeFormatPrice,
    makeFormatValue,
} from './orderbook-utils';

/* ── Tailwind text class → hex for bars ── */
const COLOR_MAP: Record<string, string> = {
    'text-emerald-400': '#34d399',
    'text-sky-400': '#38bdf8',
    'text-purple-400': '#a78bfa',
    'text-primary': '#f5f5f5',
};
const resolveHex = (twClass: string) => COLOR_MAP[twClass] ?? '#888';

/* ── localStorage ── */
const ARB_PREFS_KEY = 'terminal:arb-orderbook-prefs';

interface ArbPrefs {
    denomination: 'BTC' | 'USD';
    updateInterval: number;
}

const defaultPrefs: ArbPrefs = {
    denomination: 'USD',
    updateInterval: 0,
};

const loadPrefs = (): ArbPrefs => {
    try {
        const raw = localStorage.getItem(ARB_PREFS_KEY);
        return raw ? { ...defaultPrefs, ...JSON.parse(raw) } : defaultPrefs;
    } catch {
        return defaultPrefs;
    }
};
const savePrefs = (p: ArbPrefs) => localStorage.setItem(ARB_PREFS_KEY, JSON.stringify(p));

/* ── Types ── */
interface RawBook {
    bids: { price: number; size: number }[];
    asks: { price: number; size: number }[];
}

interface MergedLevel {
    price: number;
    sizeA: number;
    sizeB: number;
    totalA: number;
    totalB: number;
}

interface ProcessedSide {
    levels: { price: number; size: number; total: number }[];
    maxTotal: number;
    maxSize: number;
}

interface ArbitrageOrderbookProps {
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
    activeTicker: { pair?: string | null };
    onPriceClick?: (price: number) => void;
    onBestPrices?: (bestBid: number | null, bestAsk: number | null) => void;
}

/* ── Helper: process one side of a single book ── */
function processSide(
    raw: { price: number; size: number }[],
    isBid: boolean,
    step: number,
    limit: number,
): ProcessedSide {
    const grouped = groupOrders(raw, isBid, step).slice(0, limit);
    let cum = 0;
    const levels = grouped.map((l) => {
        cum += l.size;
        return { price: l.price, size: l.size, total: cum };
    });
    const maxTotal = cum || 1;
    const maxSize = Math.max(...grouped.map((l) => l.size), 1);
    return { levels, maxTotal, maxSize };
}

/* ── Component ── */
const ArbitrageOrderbook = ({
    exchangeA,
    exchangeB,
    activeTicker,
    onPriceClick,
    onBestPrices,
}: ArbitrageOrderbookProps) => {
    const [prefs] = useState(loadPrefs);
    const [denomination, setDenomination] = useState<'BTC' | 'USD'>(prefs.denomination);
    const [updateInterval, setUpdateInterval] = useState(prefs.updateInterval);
    const [precision, setPrecision] = useState<string | null>(null);
    const [isPrecisionOpen, setIsPrecisionOpen] = useState(false);
    const [isGearOpen, setIsGearOpen] = useState(false);

    const autoPrecisionRef = useRef(true);
    const updateIntervalRef = useRef(0);

    useEffect(() => {
        savePrefs({ denomination, updateInterval });
    }, [denomination, updateInterval]);
    useEffect(() => { updateIntervalRef.current = updateInterval; }, [updateInterval]);

    /* ── Subscriptions ── */
    const activePair =
        typeof activeTicker.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const symbol = activePair.replace('/', '-').replace('-PERP', '');

    const [bookA, setBookA] = useState<RawBook | null>(null);
    const [bookB, setBookB] = useState<RawBook | null>(null);

    const useObSub = (exchangeId: string, setter: React.Dispatch<React.SetStateAction<RawBook | null>>) => {
        useEffect(() => {
            setter(null);
            let lastUpdate = 0;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let latestData: RawBook | null = null;

            const flush = () => {
                if (latestData) { setter(latestData); latestData = null; }
                lastUpdate = Date.now();
                timer = null;
            };

            const subId = ExtendedDatafeed.subscribeOrderbook(exchangeId, symbol, (data) => {
                const parsed: RawBook = {
                    bids: (data.bids || []).map((b) => ({ price: Number(b.price), size: Number(b.size) })),
                    asks: (data.asks || []).map((a) => ({ price: Number(a.price), size: Number(a.size) })),
                };
                const interval = updateIntervalRef.current;
                if (interval <= 0) { setter(parsed); return; }
                latestData = parsed;
                const elapsed = Date.now() - lastUpdate;
                if (elapsed >= interval) flush();
                else if (!timer) timer = setTimeout(flush, interval - elapsed);
            });

            return () => {
                ExtendedDatafeed.unsubscribe(exchangeId, subId);
                if (timer) clearTimeout(timer);
            };
        }, [exchangeId, symbol]);
    };

    useObSub(exchangeA.id, setBookA);
    useObSub(exchangeB.id, setBookB);

    useEffect(() => {
        autoPrecisionRef.current = true;
        setPrecision(null);
    }, [exchangeA.id, exchangeB.id, symbol]);

    /* ── Precision ── */
    const precisionOptions = useMemo(() => {
        const prices: number[] = [];
        for (const book of [bookA, bookB]) {
            if (!book) continue;
            prices.push(...book.asks.slice(0, 20).map((e) => e.price));
            prices.push(...book.bids.slice(0, 20).map((e) => e.price));
        }
        if (prices.length === 0) return [];
        return derivePrecisionOptions(prices);
    }, [bookA, bookB]);

    useEffect(() => {
        if (precisionOptions.length === 0) return;
        const finest = precisionOptions[0];
        if (autoPrecisionRef.current) {
            if (precision !== finest) setPrecision(finest);
            return;
        }
        if (precision !== null && !precisionOptions.includes(precision)) setPrecision(finest);
    }, [precisionOptions, precision]);

    const step = parseFloat(precision ?? '1');

    /* ── Per-exchange processed books (for split mode) ── */
    const bookDataA = useMemo(() => {
        if (!bookA) return null;
        return {
            asks: processSide(bookA.asks, false, step, 20),
            bids: processSide(bookA.bids, true, step, 20),
            bestBid: bookA.bids[0]?.price ?? null,
            bestAsk: bookA.asks[0]?.price ?? null,
        };
    }, [bookA, step]);

    const bookDataB = useMemo(() => {
        if (!bookB) return null;
        return {
            asks: processSide(bookB.asks, false, step, 20),
            bids: processSide(bookB.bids, true, step, 20),
            bestBid: bookB.bids[0]?.price ?? null,
            bestAsk: bookB.asks[0]?.price ?? null,
        };
    }, [bookB, step]);

    /* ── Merged data ── */
    const merged = useMemo(() => {
        const empty = { asks: [] as MergedLevel[], bids: [] as MergedLevel[], midA: null as number | null, midB: null as number | null, bestBidA: null as number | null, bestAskA: null as number | null, bestBidB: null as number | null, bestAskB: null as number | null };
        if (!bookA && !bookB) return empty;

        const asksA = bookA ? groupOrders(bookA.asks, false, step) : [];
        const bidsA = bookA ? groupOrders(bookA.bids, true, step) : [];
        const asksB = bookB ? groupOrders(bookB.asks, false, step) : [];
        const bidsB = bookB ? groupOrders(bookB.bids, true, step) : [];

        const askMapA = new Map(asksA.map((a) => [a.price, a.size]));
        const askMapB = new Map(asksB.map((a) => [a.price, a.size]));
        const askPrices = [...new Set([...asksA.map((a) => a.price), ...asksB.map((a) => a.price)])].sort((a, b) => a - b);
        const askLevels: MergedLevel[] = [];
        let acA = 0, acB = 0;
        for (const p of askPrices.slice(0, 25)) {
            const sA = askMapA.get(p) || 0;
            const sB = askMapB.get(p) || 0;
            acA += sA; acB += sB;
            askLevels.push({ price: p, sizeA: sA, sizeB: sB, totalA: acA, totalB: acB });
        }

        const bidMapA = new Map(bidsA.map((b) => [b.price, b.size]));
        const bidMapB = new Map(bidsB.map((b) => [b.price, b.size]));
        const bidPrices = [...new Set([...bidsA.map((b) => b.price), ...bidsB.map((b) => b.price)])].sort((a, b) => b - a);
        const bidLevels: MergedLevel[] = [];
        let bcA = 0, bcB = 0;
        for (const p of bidPrices.slice(0, 25)) {
            const sA = bidMapA.get(p) || 0;
            const sB = bidMapB.get(p) || 0;
            bcA += sA; bcB += sB;
            bidLevels.push({ price: p, sizeA: sA, sizeB: sB, totalA: bcA, totalB: bcB });
        }

        const bestBidA = bidsA[0]?.price ?? null;
        const bestAskA = asksA[0]?.price ?? null;
        const bestBidB = bidsB[0]?.price ?? null;
        const bestAskB = asksB[0]?.price ?? null;
        const midA = bestBidA !== null && bestAskA !== null ? (bestBidA + bestAskA) / 2 : null;
        const midB = bestBidB !== null && bestAskB !== null ? (bestBidB + bestAskB) / 2 : null;

        return { asks: askLevels, bids: bidLevels, midA, midB, bestBidA, bestAskA, bestBidB, bestAskB };
    }, [bookA, bookB, step]);

    /* ── Best prices callback ── */
    useEffect(() => {
        if (!onBestPrices) return;
        const allBids = [merged.bestBidA, merged.bestBidB].filter((v): v is number => v !== null);
        const allAsks = [merged.bestAskA, merged.bestAskB].filter((v): v is number => v !== null);
        onBestPrices(
            allBids.length > 0 ? Math.max(...allBids) : null,
            allAsks.length > 0 ? Math.min(...allAsks) : null,
        );
    }, [merged.bestBidA, merged.bestBidB, merged.bestAskA, merged.bestAskB, onBestPrices]);

    /* ── Cross spread (%) ── */
    const crossSpread = useMemo(() => {
        const aToB = merged.bestAskA && merged.bestBidB
            ? ((merged.bestBidB - merged.bestAskA) / merged.bestAskA) * 100 : null;
        const bToA = merged.bestAskB && merged.bestBidA
            ? ((merged.bestBidA - merged.bestAskB) / merged.bestAskB) * 100 : null;
        return { aToB, bToA };
    }, [merged.bestAskA, merged.bestBidB, merged.bestAskB, merged.bestBidA]);

    /* ── Footer ratios ── */
    const ratioA = useMemo(() => {
        const bidVol = merged.bids.reduce((s, l) => s + l.sizeA, 0);
        const askVol = merged.asks.reduce((s, l) => s + l.sizeA, 0);
        const total = bidVol + askVol;
        return total > 0 ? (bidVol / total) * 100 : 50;
    }, [merged]);
    const ratioB = useMemo(() => {
        const bidVol = merged.bids.reduce((s, l) => s + l.sizeB, 0);
        const askVol = merged.asks.reduce((s, l) => s + l.sizeB, 0);
        const total = bidVol + askVol;
        return total > 0 ? (bidVol / total) * 100 : 50;
    }, [merged]);

    /* ── Formatters ── */
    const formatPrice = useMemo(() => makeFormatPrice(precision ?? '1'), [precision]);
    const refPrice = merged.bestBidA ?? merged.bestBidB ?? 1;
    const formatValue = useMemo(() => makeFormatValue(denomination, refPrice), [denomination, refPrice]);

    const loading = !bookA && !bookB;

    /* ═══════════════════════════════════════════════════════════
       RENDER
    ═══════════════════════════════════════════════════════════ */
    return (
        <div className="h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden tabular-nums">
            {/* ── Header ── */}
            <div className="px-3 py-1.5 border-b border-border space-y-1.5">
                <div className="flex items-center justify-between text-3xs font-bold select-none">
                    <span className={exchangeA.color}>{exchangeA.name}</span>
                    <span className="text-muted-foreground">ARB BOOK</span>
                    <span className={exchangeB.color}>{exchangeB.name}</span>
                </div>

                <div className="flex justify-end items-center">
                    <div className="flex items-center gap-3">
                        {/* Denomination */}
                        <div className="flex items-center gap-2 text-2xs font-bold cursor-pointer select-none">
                            <span className={`transition-colors ${denomination === 'BTC' ? 'text-white' : 'text-muted-foreground'}`} onClick={() => setDenomination('BTC')}>BTC</span>
                            <span className="text-white/10">|</span>
                            <span className={`transition-colors ${denomination === 'USD' ? 'text-white' : 'text-muted-foreground'}`} onClick={() => setDenomination('USD')}>USD</span>
                        </div>
                        {/* Precision */}
                        <div className="relative">
                            <button onClick={() => setIsPrecisionOpen(!isPrecisionOpen)} className="flex items-center gap-1 text-2xs font-bold text-foreground hover:text-white transition-colors">
                                {precision ?? '-'} <ChevronDown className={`w-3 h-3 transition-transform ${isPrecisionOpen ? 'rotate-180' : ''}`} />
                            </button>
                            {isPrecisionOpen && (
                                <>
                                    <div className="fixed inset-0 z-40" onClick={() => setIsPrecisionOpen(false)} />
                                    <div className="absolute right-0 top-full mt-1 bg-popover border border-border rounded-xl shadow-xl py-1 z-50 w-20 flex flex-col">
                                        {precisionOptions.map((opt) => (
                                            <button key={opt} onClick={() => { autoPrecisionRef.current = false; setPrecision(opt); setIsPrecisionOpen(false); }}
                                                className={`px-3 py-1.5 text-right text-2xs hover:bg-secondary ${precision === opt ? 'text-long' : 'text-foreground'}`}>{opt}</button>
                                        ))}
                                    </div>
                                </>
                            )}
                        </div>
                        {/* Gear */}
                        <div className="relative">
                            <button onClick={() => setIsGearOpen(!isGearOpen)}
                                className={`p-0.5 rounded transition-colors ${updateInterval > 0 ? 'text-accent' : 'text-muted-foreground hover:text-foreground'}`} title="Update frequency">
                                <Settings className="w-3 h-3" />
                            </button>
                            {isGearOpen && (
                                <>
                                    <div className="fixed inset-0 z-40" onClick={() => setIsGearOpen(false)} />
                                    <div className="absolute right-0 top-full mt-1 bg-popover border border-border rounded-xl shadow-xl p-2 z-50 w-28">
                                        <div className="text-3xs text-muted-foreground mb-1">Throttle (ms)</div>
                                        <input type="number" min={0} max={5000} step={50} value={updateInterval}
                                            onChange={(e) => setUpdateInterval(Math.max(0, Number(e.target.value)))}
                                            className="w-full bg-input border border-border rounded-lg px-2 py-1 text-2xs text-foreground outline-none focus:border-accent" />
                                        <div className="flex gap-1 mt-1.5 flex-wrap">
                                            {[0, 100, 250, 500, 1000].map((v) => (
                                                <button key={v} onClick={() => setUpdateInterval(v)}
                                                    className={`px-1.5 py-0.5 rounded text-3xs transition-colors ${updateInterval === v ? 'bg-accent text-white' : 'bg-secondary text-muted-foreground hover:text-foreground'}`}>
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
            </div>

            {/* ── Content ── */}
            <div className="flex-1 overflow-hidden flex flex-col min-h-0">
                <SplitView
                    bookDataA={bookDataA}
                    bookDataB={bookDataB}
                    exchangeA={exchangeA}
                    exchangeB={exchangeB}
                    formatPrice={formatPrice}
                    formatValue={formatValue}
                    onPriceClick={onPriceClick}
                    loading={loading}
                />
            </div>

            {/* ── Spread Card ── */}
            <div className="mx-2 my-1 bg-card border border-border rounded-xl py-1 px-2 grid grid-cols-[1fr_auto_1fr_auto_auto_auto_auto] items-center gap-x-1.5 shrink-0">
                <span className={`text-2xs font-medium ${exchangeA.color} text-center`} title={`${exchangeA.name} mid price`}>
                    {merged.midA !== null ? formatPrice(merged.midA) : '-'}
                </span>
                <span className="text-muted-foreground text-3xs">←→</span>
                <span className={`text-2xs font-medium ${exchangeB.color} text-center`} title={`${exchangeB.name} mid price`}>
                    {merged.midB !== null ? formatPrice(merged.midB) : '-'}
                </span>
                <span className="text-muted-foreground text-3xs">|</span>
                <span className={`text-2xs font-bold text-center ${crossSpread.aToB !== null && crossSpread.aToB > 0 ? 'text-yellow-400' : 'text-muted-foreground'}`}
                    title={`Buy ${exchangeA.name} ask → Sell ${exchangeB.name} bid`}>
                    <span className="text-3xs text-muted-foreground font-normal">A→B</span>{' '}
                    {crossSpread.aToB !== null ? `${crossSpread.aToB > 0 ? '+' : ''}${crossSpread.aToB.toFixed(3)}%` : '-'}
                </span>
                <span className="text-muted-foreground text-3xs">/</span>
                <span className={`text-2xs font-bold text-center ${crossSpread.bToA !== null && crossSpread.bToA > 0 ? 'text-yellow-400' : 'text-muted-foreground'}`}
                    title={`Buy ${exchangeB.name} ask → Sell ${exchangeA.name} bid`}>
                    <span className="text-3xs text-muted-foreground font-normal">B→A</span>{' '}
                    {crossSpread.bToA !== null ? `${crossSpread.bToA > 0 ? '+' : ''}${crossSpread.bToA.toFixed(3)}%` : '-'}
                </span>
            </div>

            {/* ── Footer ── */}
            <div className="px-3 py-1.5 border-t border-border bg-card space-y-1">
                <RatioBar label={exchangeA.name} barColor={resolveHex(exchangeA.color)} textColor={exchangeA.color} ratio={ratioA} />
                <RatioBar label={exchangeB.name} barColor={resolveHex(exchangeB.color)} textColor={exchangeB.color} ratio={ratioB} />
            </div>
        </div>
    );
};

/* ═══════════════════════════════════════════════════════════
   SPLIT VIEW — two independent orderbooks side-by-side
   ─────────────────────────────────────────────────────────
   Left: Exchange A's full book (asks + mid + bids)
   Right: Exchange B's full book (asks + mid + bids)

   Each side looks like a mini TradeOrderbook with:
   - Its own asks/bids colored red/green
   - Depth bars in exchange color
   - Its own mid price
═══════════════════════════════════════════════════════════ */
function SplitView({
    bookDataA,
    bookDataB,
    exchangeA,
    exchangeB,
    formatPrice,
    formatValue,
    onPriceClick,
    loading,
}: {
    bookDataA: { asks: ProcessedSide; bids: ProcessedSide; bestBid: number | null; bestAsk: number | null } | null;
    bookDataB: { asks: ProcessedSide; bids: ProcessedSide; bestBid: number | null; bestAsk: number | null } | null;
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
    formatPrice: (v: number) => string;
    formatValue: (v: number) => string;
    onPriceClick?: (price: number) => void;
    loading: boolean;
}) {
    const hasArbAtoB = bookDataA?.bestAsk != null && bookDataB?.bestBid != null && bookDataA.bestAsk < bookDataB.bestBid;
    const hasArbBtoA = bookDataB?.bestAsk != null && bookDataA?.bestBid != null && bookDataB.bestAsk < bookDataA.bestBid;

    return (
        <div className="flex-1 flex gap-px overflow-hidden min-h-0">
            <SplitBookColumn
                data={bookDataA}
                exchange={exchangeA}
                barColor={resolveHex(exchangeA.color)}
                formatPrice={formatPrice}
                formatValue={formatValue}
                onPriceClick={onPriceClick}
                loading={loading}
                otherBestBid={bookDataB?.bestBid ?? null}
                otherBestAsk={bookDataB?.bestAsk ?? null}
                otherExchangeName={exchangeB.name}
            />
            {/* Arb direction connector */}
            <div className="w-5 shrink-0 flex flex-col items-center">
                <div className="flex-1" />
                <div className="py-0.5 shrink-0 flex flex-col items-center gap-0.5">
                    {hasArbAtoB && <span className="text-yellow-400 text-3xs font-bold" title={`Buy ${exchangeA.name} → Sell ${exchangeB.name}`}>→</span>}
                    {hasArbBtoA && <span className="text-yellow-400 text-3xs font-bold" title={`Buy ${exchangeB.name} → Sell ${exchangeA.name}`}>←</span>}
                    {!hasArbAtoB && !hasArbBtoA && <span className="text-border text-3xs">·</span>}
                </div>
                <div className="flex-1" />
            </div>
            <SplitBookColumn
                data={bookDataB}
                exchange={exchangeB}
                barColor={resolveHex(exchangeB.color)}
                formatPrice={formatPrice}
                formatValue={formatValue}
                onPriceClick={onPriceClick}
                loading={loading}
                otherBestBid={bookDataA?.bestBid ?? null}
                otherBestAsk={bookDataA?.bestAsk ?? null}
                otherExchangeName={exchangeA.name}
            />
        </div>
    );
}

function SplitBookColumn({
    data,
    exchange,
    barColor,
    formatPrice,
    formatValue,
    onPriceClick,
    loading,
    otherBestBid,
    otherBestAsk,
    otherExchangeName,
}: {
    data: { asks: ProcessedSide; bids: ProcessedSide; bestBid: number | null; bestAsk: number | null } | null;
    exchange: ExchangeAccount;
    barColor: string;
    formatPrice: (v: number) => string;
    formatValue: (v: number) => string;
    onPriceClick?: (price: number) => void;
    loading: boolean;
    otherBestBid: number | null;
    otherBestAsk: number | null;
    otherExchangeName: string;
}) {
    const midPrice = data?.bestBid != null && data?.bestAsk != null
        ? (data.bestBid + data.bestAsk) / 2 : null;
    const spread = data?.bestBid != null && data?.bestAsk != null && data.bestAsk > 0
        ? ((data.bestAsk - data.bestBid) / data.bestAsk * 100) : null;

    const renderLevel = (
        level: { price: number; size: number; total: number },
        side: 'ask' | 'bid',
        maxTotal: number,
        idx: number,
    ) => {
        const pctBar = (level.total / maxTotal) * 100;
        const priceColor = side === 'ask' ? 'text-short' : 'text-long';

        const isArb = side === 'ask'
            ? otherBestBid !== null && level.price < otherBestBid
            : otherBestAsk !== null && level.price > otherBestAsk;

        const arbTitle = isArb
            ? side === 'ask'
                ? `Buy here at ${formatPrice(level.price)}, sell on ${otherExchangeName} (bid ${formatPrice(otherBestBid!)})`
                : `Bid ${formatPrice(level.price)} > ${otherExchangeName} ask ${formatPrice(otherBestAsk!)}`
            : undefined;

        return (
            <div
                key={`${side}-${idx}`}
                className={`grid grid-cols-[1fr_1fr] px-2 py-px cursor-pointer hover:bg-white/[0.04] relative transition-colors ${isArb ? 'bg-yellow-500/10 border-l-2 border-yellow-400' : ''}`}
                onClick={() => onPriceClick?.(level.price)}
                title={arbTitle}
            >
                <div
                    className="absolute inset-y-0 right-0 rounded-l-sm transition-all duration-200"
                    style={{ width: `${pctBar}%`, backgroundColor: barColor, opacity: 0.12 }}
                />
                <span className={`${priceColor} text-2xs relative z-10 overflow-hidden text-ellipsis whitespace-nowrap`}>
                    {formatPrice(level.price)}
                </span>
                <span className="text-muted-foreground text-2xs text-right relative z-10 overflow-hidden text-ellipsis whitespace-nowrap">
                    {formatValue(level.size)}
                </span>
            </div>
        );
    };

    const skel = (count: number, side: 'ask' | 'bid') =>
        Array.from({ length: count }, (_, i) => (
            <div key={`${side}-skel-${i}`} className="grid grid-cols-2 px-2 py-px gap-2">
                <div className={`h-3.5 rounded ${side === 'ask' ? 'bg-short/10' : 'bg-long/10'} animate-pulse`} style={{ width: `${50 + (i % 4) * 10}%` }} />
                <div className="h-3.5 ml-auto rounded bg-white/5 animate-pulse" style={{ width: `${35 + (i % 3) * 12}%` }} />
            </div>
        ));

    return (
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
            {/* Header */}
            <div className="px-2 py-0.5 text-3xs font-bold select-none border-b border-border flex justify-between">
                <span className={exchange.color}>{exchange.name}</span>
                <span className="text-muted-foreground uppercase">Size</span>
            </div>

            {/* Asks */}
            <div className="flex-1 flex flex-col justify-end overflow-hidden">
                {(loading || !data) && skel(10, 'ask')}
                {data && [...data.asks.levels].reverse().map((l, i) =>
                    renderLevel(l, 'ask', data.asks.maxTotal, i)
                )}
            </div>

            {/* Mid */}
            <div className="px-2 py-0.5 flex items-center justify-between border-y border-border/50 shrink-0">
                <span className={`text-2xs font-medium ${exchange.color}`}>
                    {midPrice !== null ? formatPrice(midPrice) : '-'}
                </span>
                <span className="text-3xs text-muted-foreground">
                    {spread !== null ? `${spread.toFixed(4)}%` : '-'}
                </span>
            </div>

            {/* Bids */}
            <div className="flex-1 flex flex-col overflow-hidden">
                {(loading || !data) && skel(10, 'bid')}
                {data?.bids.levels.map((l, i) =>
                    renderLevel(l, 'bid', data.bids.maxTotal, i)
                )}
            </div>
        </div>
    );
}

/* ── Ratio Bar ── */
function RatioBar({ label, barColor, textColor, ratio }: { label: string; barColor: string; textColor: string; ratio: number }) {
    return (
        <div className="h-4 w-full flex rounded-lg overflow-hidden text-3xs font-bold relative select-none">
            <div className="h-full transition-all duration-500" style={{ width: `${ratio}%`, backgroundColor: barColor, opacity: 0.2 }} />
            <div className="h-full transition-all duration-500" style={{ width: `${100 - ratio}%`, backgroundColor: barColor, opacity: 0.08 }} />
            <div className="absolute inset-0 flex items-center justify-between px-1.5 pointer-events-none">
                <span className={`${textColor} text-3xs`}>{label} {ratio.toFixed(0)}%</span>
                <span className="text-muted-foreground text-3xs">{(100 - ratio).toFixed(0)}%</span>
            </div>
        </div>
    );
}

export default ArbitrageOrderbook;
