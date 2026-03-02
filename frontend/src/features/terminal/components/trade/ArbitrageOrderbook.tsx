import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { ChevronDown, Settings } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { ExchangeAccount } from '../../types/types';
import { fetchWithAuth } from '../../utils/requestWithAuth';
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
    'text-amber-400': '#fbbf24',
    'text-rose-400': '#fb7185',
    'text-cyan-400': '#22d3ee',
    'text-orange-400': '#fb923c',
    'text-teal-400': '#2dd4bf',
    'text-primary': '#f5f5f5',
};
const resolveHex = (twClass: string) => COLOR_MAP[twClass] ?? '#888';

/* ── localStorage ── */
const ARB_PREFS_KEY = 'terminal:arb-orderbook-prefs';

interface ArbPrefs {
    denomination: 'BTC' | 'USD';
    updateInterval: number;
    showSizeBg: boolean;
    showTotalBg: boolean;
    feeBpsA: number;
    feeBpsB: number;
    showArbHighlight: boolean;
}

const defaultPrefs: ArbPrefs = {
    denomination: 'USD',
    updateInterval: 0,
    showSizeBg: false,
    showTotalBg: true,
    feeBpsA: 0,
    feeBpsB: 0,
    showArbHighlight: true,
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

/* ── BPS text input — commits on Enter / blur ── */
function BpsInput({ value, onChange, presets }: { value: number; onChange: (v: number) => void; presets: number[] }) {
    const [draft, setDraft] = useState(String(value));
    const prev = useRef(value);

    // sync draft when external value changes (e.g. preset click)
    useEffect(() => {
        if (value !== prev.current) { setDraft(String(value)); prev.current = value; }
    }, [value]);

    const commit = useCallback(() => {
        const n = parseFloat(draft);
        const v = Number.isFinite(n) && n >= 0 ? n : 0;
        prev.current = v;
        onChange(v);
        setDraft(String(v));
    }, [draft, onChange]);

    return (
        <>
            <input
                type="text"
                inputMode="decimal"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
                onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
                className="w-full bg-input border border-border rounded-lg px-2 py-1 text-2xs text-foreground outline-none focus:border-accent"
            />
            <div className="flex gap-1 mt-1.5 flex-wrap">
                {presets.map((v) => (
                    <button key={v} onClick={() => { prev.current = v; onChange(v); setDraft(String(v)); }}
                        className={`px-1.5 py-0.5 rounded text-3xs transition-colors ${value === v ? 'bg-accent text-white' : 'bg-secondary text-muted-foreground hover:text-foreground'}`}>
                        {v}
                    </button>
                ))}
            </div>
        </>
    );
}

/* ── Open orders types ── */
interface OpenOrderRaw {
    id: string;
    market: string;
    side?: string;
    price?: number | string | null;
    size?: number | string | null;
    exchange_slug?: string | null;
}
interface OpenOrdersResponse { ok: boolean; items?: OpenOrderRaw[] }

/** Snap an order price to the same grid as the orderbook level */
function snapPrice(price: number, isBid: boolean, step: number): number {
    if (step >= 1) {
        return isBid ? Math.floor(price / step) * step : Math.ceil(price / step) * step;
    }
    const inv = 1 / step;
    return isBid ? Math.floor(price * inv) / inv : Math.ceil(price * inv) / inv;
}

/** Build a Set of snapped prices from raw open orders */
function buildOrderPriceSet(
    items: OpenOrderRaw[] | undefined,
    step: number,
): Map<number, { side: string; size: number }[]> {
    const map = new Map<number, { side: string; size: number }[]>();
    if (!items) return map;
    for (const o of items) {
        const p = Number(o.price);
        if (!Number.isFinite(p) || p <= 0) continue;
        const side = String(o.side || '').toLowerCase();
        const isBid = side === 'buy';
        const snapped = Number(snapPrice(p, isBid, step).toFixed(8));
        const arr = map.get(snapped) || [];
        arr.push({ side, size: Number(o.size || 0) });
        map.set(snapped, arr);
    }
    return map;
}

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
    activeTickerB?: { pair?: string | null };
    onPriceClick?: (price: number) => void;
    onBestPrices?: (bestBid: number | null, bestAsk: number | null) => void;
    arbColors?: { colorA: string; colorB: string };
    credentialIdA?: string | null;
    credentialIdB?: string | null;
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
    activeTickerB,
    onPriceClick,
    onBestPrices,
    arbColors,
    credentialIdA,
    credentialIdB,
}: ArbitrageOrderbookProps) => {
    const colorA = arbColors?.colorA ?? exchangeA.color;
    const colorB = arbColors?.colorB ?? exchangeB.color;
    const [prefs] = useState(loadPrefs);
    const [denomination, setDenomination] = useState<'BTC' | 'USD'>(prefs.denomination);
    const [updateInterval, setUpdateInterval] = useState(prefs.updateInterval);
    const [showSizeBg, setShowSizeBg] = useState(prefs.showSizeBg);
    const [showTotalBg, setShowTotalBg] = useState(prefs.showTotalBg);
    const [feeBpsA, setFeeBpsA] = useState(prefs.feeBpsA);
    const [feeBpsB, setFeeBpsB] = useState(prefs.feeBpsB);
    const [showArbHighlight, setShowArbHighlight] = useState(prefs.showArbHighlight);
    const [precision, setPrecision] = useState<string | null>(null);
    const [isPrecisionOpen, setIsPrecisionOpen] = useState(false);
    const [isGearOpen, setIsGearOpen] = useState(false);

    const autoPrecisionRef = useRef(true);
    const updateIntervalRef = useRef(0);

    useEffect(() => {
        savePrefs({ denomination, updateInterval, showSizeBg, showTotalBg, feeBpsA, feeBpsB, showArbHighlight });
    }, [denomination, updateInterval, showSizeBg, showTotalBg, feeBpsA, feeBpsB, showArbHighlight]);
    useEffect(() => { updateIntervalRef.current = updateInterval; }, [updateInterval]);

    /* ── Subscriptions ── */
    const activePairA =
        typeof activeTicker.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const pairB = activeTickerB?.pair;
    const activePairB =
        typeof pairB === 'string' && pairB.trim()
            ? pairB
            : activePairA;
    const symbolA = activePairA.replace('/', '-').replace('-PERP', '');
    const symbolB = activePairB.replace('/', '-').replace('-PERP', '');
    const tickerName = (activePairA.includes('/') ? activePairA.split('/')[0] : activePairA.split('-')[0]) || 'BTC';

    /* ── Open orders queries (read from shared React Query cache) ── */
    const openOrdersA = useQuery<OpenOrdersResponse>({
        queryKey: ['terminal', 'open-orders', credentialIdA, symbolA],
        queryFn: () => fetchWithAuth(`/api/v1/accounts/${credentialIdA}/orders/open?market=${symbolA}`),
        enabled: Boolean(credentialIdA),
        staleTime: 10_000,
    });
    const openOrdersB = useQuery<OpenOrdersResponse>({
        queryKey: ['terminal', 'open-orders', credentialIdB, symbolB],
        queryFn: () => fetchWithAuth(`/api/v1/accounts/${credentialIdB}/orders/open?market=${symbolB}`),
        enabled: Boolean(credentialIdB),
        staleTime: 10_000,
    });

    const [bookA, setBookA] = useState<RawBook | null>(null);
    const [bookB, setBookB] = useState<RawBook | null>(null);

    const useObSub = (exchangeId: string, sym: string, setter: React.Dispatch<React.SetStateAction<RawBook | null>>) => {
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

            const subId = ExtendedDatafeed.subscribeOrderbook(exchangeId, sym, (data) => {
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
        }, [exchangeId, sym]);
    };

    useObSub(exchangeA.id, symbolA, setBookA);
    useObSub(exchangeB.id, symbolB, setBookB);

    useEffect(() => {
        autoPrecisionRef.current = true;
        setPrecision(null);
    }, [exchangeA.id, exchangeB.id, symbolA, symbolB]);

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

    /* ── Fee multipliers ── */
    const feeMultA = 1 + feeBpsA / 10000;
    const feeMultB = 1 + feeBpsB / 10000;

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

    /* ── Open order price maps ── */
    const orderMapA = useMemo(
        () => buildOrderPriceSet(openOrdersA.data?.ok ? openOrdersA.data.items : undefined, step),
        [openOrdersA.data, step],
    );
    const orderMapB = useMemo(
        () => buildOrderPriceSet(openOrdersB.data?.ok ? openOrdersB.data.items : undefined, step),
        [openOrdersB.data, step],
    );

    /* ═══════════════════════════════════════════════════════════
       RENDER
    ═══════════════════════════════════════════════════════════ */
    return (
        <div className="h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden tabular-nums">
            {/* ── Header ── */}
            <div className="px-3 py-1.5 border-b border-border space-y-1.5">
                <div className="flex items-center justify-between text-3xs font-bold select-none">
                    <span className={colorA}>{exchangeA.name}</span>
                    <span className="text-muted-foreground">ARB BOOK</span>
                    <span className={colorB}>{exchangeB.name}</span>
                </div>

                <div className="flex justify-end items-center">
                    <div className="flex items-center gap-3">
                        {/* Total / Size toggles */}
                        <div className="flex items-center gap-2 text-3xs font-bold text-muted-foreground uppercase select-none">
                            <label className="flex items-center gap-1 cursor-pointer group">
                                <input type="checkbox" checked={showTotalBg} onChange={() => setShowTotalBg(!showTotalBg)} className="sr-only" />
                                <span className={`w-2 h-2 rounded-sm border transition-colors ${showTotalBg ? 'bg-accent border-accent' : 'border-muted-foreground/40 group-hover:border-muted-foreground'}`} />
                                <span className={showTotalBg ? 'text-foreground' : ''}>Total</span>
                            </label>
                            <label className="flex items-center gap-1 cursor-pointer group">
                                <input type="checkbox" checked={showSizeBg} onChange={() => setShowSizeBg(!showSizeBg)} className="sr-only" />
                                <span className={`w-2 h-2 rounded-sm border transition-colors ${showSizeBg ? 'bg-accent border-accent' : 'border-muted-foreground/40 group-hover:border-muted-foreground'}`} />
                                <span className={showSizeBg ? 'text-foreground' : ''}>Size</span>
                            </label>
                        </div>
                        {/* Denomination */}
                        <div className="flex items-center gap-2 text-2xs font-bold cursor-pointer select-none">
                            <span className={`transition-colors ${denomination === 'BTC' ? 'text-white' : 'text-muted-foreground'}`} onClick={() => setDenomination('BTC')}>{tickerName}</span>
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
                                className={`p-0.5 rounded transition-colors ${updateInterval > 0 || feeBpsA > 0 || feeBpsB > 0 || !showArbHighlight ? 'text-accent' : 'text-muted-foreground hover:text-foreground'}`} title="Settings">
                                <Settings className="w-3 h-3" />
                            </button>
                            {isGearOpen && (
                                <>
                                    <div className="fixed inset-0 z-40" onClick={() => setIsGearOpen(false)} />
                                    <div className="absolute right-0 top-full mt-1 bg-popover border border-border rounded-xl shadow-xl p-2 z-50 w-36 space-y-2.5">
                                        {/* Throttle */}
                                        <div>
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
                                        {/* Arb highlight toggle */}
                                        <div>
                                            <label className="flex items-center gap-1.5 cursor-pointer group">
                                                <input type="checkbox" checked={showArbHighlight} onChange={() => setShowArbHighlight(!showArbHighlight)} className="sr-only" />
                                                <span className={`w-2.5 h-2.5 rounded-sm border transition-colors ${showArbHighlight ? 'bg-yellow-400 border-yellow-400' : 'border-muted-foreground/40 group-hover:border-muted-foreground'}`} />
                                                <span className={`text-3xs ${showArbHighlight ? 'text-foreground' : 'text-muted-foreground'}`}>Arb highlight</span>
                                            </label>
                                        </div>
                                        {/* Fee offset A & B */}
                                        {([
                                            { label: 'A', color: colorA, val: feeBpsA, set: setFeeBpsA },
                                            { label: 'B', color: colorB, val: feeBpsB, set: setFeeBpsB },
                                        ] as const).map((f) => (
                                            <div key={f.label}>
                                                <div className="text-3xs text-muted-foreground mb-1">
                                                    Fee <span className={f.color}>{f.label}</span> (bps)
                                                </div>
                                                <BpsInput value={f.val} onChange={f.set} presets={[0, 2, 2.25, 5, 10]} />
                                            </div>
                                        ))}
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
                    colorA={colorA}
                    colorB={colorB}
                    showSizeBg={showSizeBg}
                    showTotalBg={showTotalBg}
                    showArbHighlight={showArbHighlight}
                    feeMultA={feeMultA}
                    feeMultB={feeMultB}
                    formatPrice={formatPrice}
                    formatValue={formatValue}
                    onPriceClick={onPriceClick}
                    loading={loading}
                    orderMapA={orderMapA}
                    orderMapB={orderMapB}
                />
            </div>

            {/* ── Spread Card ── */}
            <div className="mx-2 my-1 bg-card border border-border rounded-xl py-1 px-2 grid grid-cols-[1fr_auto_1fr_auto_auto_auto_auto] items-center gap-x-1.5 shrink-0">
                <span className={`text-2xs font-medium ${colorA} text-center`} title={`${exchangeA.name} mid price`}>
                    {merged.midA !== null ? formatPrice(merged.midA) : '-'}
                </span>
                <span className="text-muted-foreground text-3xs">←→</span>
                <span className={`text-2xs font-medium ${colorB} text-center`} title={`${exchangeB.name} mid price`}>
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
                <RatioBar label={exchangeA.name} barColor={resolveHex(colorA)} textColor={colorA} ratio={ratioA} />
                <RatioBar label={exchangeB.name} barColor={resolveHex(colorB)} textColor={colorB} ratio={ratioB} />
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
    colorA,
    colorB,
    showSizeBg,
    showTotalBg,
    showArbHighlight,
    feeMultA,
    feeMultB,
    formatPrice,
    formatValue,
    onPriceClick,
    loading,
    orderMapA,
    orderMapB,
}: {
    bookDataA: { asks: ProcessedSide; bids: ProcessedSide; bestBid: number | null; bestAsk: number | null } | null;
    bookDataB: { asks: ProcessedSide; bids: ProcessedSide; bestBid: number | null; bestAsk: number | null } | null;
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
    colorA: string;
    colorB: string;
    showSizeBg: boolean;
    showTotalBg: boolean;
    showArbHighlight: boolean;
    feeMultA: number;
    feeMultB: number;
    formatPrice: (v: number) => string;
    formatValue: (v: number) => string;
    onPriceClick?: (price: number) => void;
    loading: boolean;
    orderMapA: Map<number, { side: string; size: number }[]>;
    orderMapB: Map<number, { side: string; size: number }[]>;
}) {
    // A→B: buy A ask (pay feeA), sell B bid (pay feeB)
    const hasArbAtoB = showArbHighlight && bookDataA?.bestAsk != null && bookDataB?.bestBid != null
        && bookDataA.bestAsk * feeMultA < bookDataB.bestBid / feeMultB;
    // B→A: buy B ask (pay feeB), sell A bid (pay feeA)
    const hasArbBtoA = showArbHighlight && bookDataB?.bestAsk != null && bookDataA?.bestBid != null
        && bookDataB.bestAsk * feeMultB < bookDataA.bestBid / feeMultA;

    return (
        <div className="flex-1 flex gap-px overflow-hidden min-h-0">
            <SplitBookColumn
                data={bookDataA}
                exchange={exchangeA}
                exchangeColor={colorA}
                showSizeBg={showSizeBg}
                showTotalBg={showTotalBg}
                showArbHighlight={showArbHighlight}
                thisFeeMult={feeMultA}
                otherFeeMult={feeMultB}
                formatPrice={formatPrice}
                formatValue={formatValue}
                onPriceClick={onPriceClick}
                loading={loading}
                otherBestBid={bookDataB?.bestBid ?? null}
                otherBestAsk={bookDataB?.bestAsk ?? null}
                otherExchangeName={exchangeB.name}
                orderMap={orderMapA}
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
                exchangeColor={colorB}
                showSizeBg={showSizeBg}
                showTotalBg={showTotalBg}
                showArbHighlight={showArbHighlight}
                thisFeeMult={feeMultB}
                otherFeeMult={feeMultA}
                formatPrice={formatPrice}
                formatValue={formatValue}
                onPriceClick={onPriceClick}
                loading={loading}
                otherBestBid={bookDataA?.bestBid ?? null}
                otherBestAsk={bookDataA?.bestAsk ?? null}
                otherExchangeName={exchangeA.name}
                orderMap={orderMapB}
            />
        </div>
    );
}

function SplitBookColumn({
    data,
    exchange,
    exchangeColor,
    showSizeBg,
    showTotalBg,
    showArbHighlight,
    thisFeeMult,
    otherFeeMult,
    formatPrice,
    formatValue,
    onPriceClick,
    loading,
    otherBestBid,
    otherBestAsk,
    otherExchangeName,
    orderMap,
}: {
    data: { asks: ProcessedSide; bids: ProcessedSide; bestBid: number | null; bestAsk: number | null } | null;
    exchange: ExchangeAccount;
    exchangeColor: string;
    showSizeBg: boolean;
    showTotalBg: boolean;
    showArbHighlight: boolean;
    thisFeeMult: number;
    otherFeeMult: number;
    formatPrice: (v: number) => string;
    formatValue: (v: number) => string;
    onPriceClick?: (price: number) => void;
    loading: boolean;
    otherBestBid: number | null;
    otherBestAsk: number | null;
    otherExchangeName: string;
    orderMap: Map<number, { side: string; size: number }[]>;
}) {
    const midPrice = data?.bestBid != null && data?.bestAsk != null
        ? (data.bestBid + data.bestAsk) / 2 : null;
    const spread = data?.bestBid != null && data?.bestAsk != null && data.bestAsk > 0
        ? ((data.bestAsk - data.bestBid) / data.bestAsk * 100) : null;

    const renderLevel = (
        level: { price: number; size: number; total: number },
        side: 'ask' | 'bid',
        maxTotal: number,
        maxSize: number,
        idx: number,
    ) => {
        const priceColor = side === 'ask' ? 'text-short' : 'text-long';
        const barBg = side === 'ask' ? 'bg-short' : 'bg-long';

        // ask: buy here (pay thisFee), sell other bid (pay otherFee)
        // bid: buy other ask (pay otherFee), sell here (pay thisFee)
        const isArb = showArbHighlight && (side === 'ask'
            ? otherBestBid !== null && level.price * thisFeeMult < otherBestBid / otherFeeMult
            : otherBestAsk !== null && level.price / thisFeeMult > otherBestAsk * otherFeeMult);

        const arbTitle = isArb
            ? side === 'ask'
                ? `Buy here at ${formatPrice(level.price)}, sell on ${otherExchangeName} (bid ${formatPrice(otherBestBid!)})`
                : `Bid ${formatPrice(level.price)} > ${otherExchangeName} ask ${formatPrice(otherBestAsk!)}`
            : undefined;

        const myOrders = orderMap.get(Number(level.price.toFixed(8)));
        const hasMyOrder = myOrders && myOrders.length > 0;

        return (
            <div
                key={`${side}-${idx}`}
                className={`grid grid-cols-[1fr_1fr] px-2 py-px cursor-pointer hover:bg-white/[0.04] relative transition-colors ${isArb ? 'bg-yellow-500/10 border-l-2 border-yellow-400' : ''} ${hasMyOrder ? 'bg-accent/10' : ''}`}
                onClick={() => onPriceClick?.(level.price)}
                title={arbTitle}
            >
                {showTotalBg && (
                    <div
                        className={`absolute right-0 top-0 bottom-0 ${barBg} opacity-[0.15] z-0 rounded-l-sm transition-all duration-300`}
                        style={{ width: `${(level.total / maxTotal) * 100}%` }}
                    />
                )}
                {showSizeBg && (
                    <div
                        className={`absolute right-0 top-0 bottom-0 ${barBg} z-0 rounded-l-sm transition-all duration-300`}
                        style={{ width: `${(level.size / maxSize) * 100}%`, opacity: 0.1 + (level.size / maxSize) * 0.4 }}
                    />
                )}
                {hasMyOrder && (
                    <span
                        className={`absolute left-0.5 top-1/2 -translate-y-1/2 w-1 h-1 rounded-full z-20 ${myOrders[0].side === 'buy' ? 'bg-long' : 'bg-short'}`}
                        title={`My order: ${myOrders[0].side} ${myOrders.reduce((s, o) => s + o.size, 0).toFixed(4)}`}
                    />
                )}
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
            <div className="grid grid-cols-[1fr_1fr] px-2 py-0.5 text-3xs font-bold select-none border-b border-border text-muted-foreground uppercase">
                <span className={exchangeColor}>{exchange.name}</span>
                <span className="text-right">Size</span>
            </div>

            {/* Asks */}
            <div className="flex-1 flex flex-col justify-end overflow-hidden">
                {(loading || !data) && skel(10, 'ask')}
                {data && [...data.asks.levels].reverse().map((l, i) =>
                    renderLevel(l, 'ask', data.asks.maxTotal, data.asks.maxSize, i)
                )}
            </div>

            {/* Mid */}
            <div className="px-2 py-0.5 flex items-center justify-between border-y border-border/50 shrink-0">
                <span className={`text-2xs font-medium ${exchangeColor}`}>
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
                    renderLevel(l, 'bid', data.bids.maxTotal, data.bids.maxSize, i)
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
