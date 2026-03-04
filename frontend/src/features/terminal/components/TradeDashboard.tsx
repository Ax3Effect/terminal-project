import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { Panel, Group, Separator } from 'react-resizable-panels';
import type { TickerRow } from '../data/constants';
import { useExchangeTickers } from '../hooks/useExchangeTickers';
import { useArbitragePrices } from '../hooks/useArbitragePrices';
import { useHyperliquidAllMids } from '../hooks/useHyperliquidAllMids';
import { useFundingData } from '@/features/funding/hooks/useFundingData';
import TradeHeader from './trade/TradeHeader';
import TradeChart from './trade/TradeChart';
import TradeBottomPanel from './trade/TradeBottomPanel';
import TradeOrderbook from './trade/TradeOrderbook';
import ArbitrageOrderbook from './trade/ArbitrageOrderbook';
import ArbitrageOrderForm from './trade/ArbitrageOrderForm';
import TradeOrderForm from './trade/TradeOrderForm';
import TradeBalance from './trade/TradeBalance';
import ArbitrageBalance from './trade/ArbitrageBalance';
import FundingChart from './trade/FundingChart';
import ArbChartTabBar from './trade/ArbChartTabBar';
import type { ArbChartTab } from './trade/ArbChartTabBar';
import { ExtendedDatafeed } from '../datafeed/Datafeed';
import type { ExchangeAccount } from '../types/types';
import { useTradingStream } from '../hooks/useTradingStream';
import { useHyperliquidAccount } from '../hooks/useHyperliquidAccount';
import { useTerminalTabs } from '../hooks/useTerminalTabs';
import { useExchangeConfigs } from '../hooks/useExchangeConfigs';
import { clearGuestMode } from '@/hooks/useAuth';

interface TradeDashboardProps {
    exchangeAccounts: ExchangeAccount[];
    routeExchangeId?: string;
    routePair?: string;
    isGuest?: boolean;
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

const normalizeSymbolKey = (value: string): string => {
    const upper = value.toUpperCase();
    return upper.replace(/[^A-Z0-9:]/g, '').replace(/PERP$/, '');
};

const normalizeExchangeKey = (value: string): string => value.trim().toLowerCase();

const toRoutePair = (value: string): string => {
    const raw = value.trim();
    if (!raw) return 'BTC-USD';
    let cleaned: string;
    if (raw.includes(':')) {
        const [prefix, ...rest] = raw.split(':');
        cleaned = prefix.toLowerCase() + ':' + rest.join(':').toUpperCase();
    } else {
        cleaned = raw.toUpperCase();
    }
    cleaned = cleaned.replace(/_+/g, '-').replace(/-PERP$/i, '');
    return cleaned.includes('/') ? cleaned.replace('/', '-') : cleaned;
};

const fromRoutePair = (value: string): string => {
    let cleaned: string;
    if (value.includes(':')) {
        const [prefix, ...rest] = value.split(':');
        cleaned = prefix.toLowerCase() + ':' + rest.join(':').toUpperCase();
    } else {
        cleaned = value.trim().toUpperCase();
    }
    cleaned = cleaned.replace(/_+/g, '-').replace(/-PERP$/i, '');
    if (!cleaned) return 'BTC-USD';
    const splitIndex = cleaned.lastIndexOf('-');
    if (splitIndex <= 0 || splitIndex >= cleaned.length - 1) return cleaned;
    return `${cleaned.slice(0, splitIndex)}/${cleaned.slice(splitIndex + 1)}`;
};

const findFundingRate = (
    rates: Record<string, { r1h: number }>,
    exchangeId: string,
    aliases: string[],
): number | null => {
    const slugs = Array.from(new Set([exchangeId, ...aliases]));
    for (const slug of slugs) {
        if (rates[slug]) return rates[slug].r1h;
    }
    return null;
};

/* ── Arb color presets ── */
const ARB_COLOR_PRESETS: { tw: string; hex: string }[] = [
    { tw: 'text-emerald-400', hex: '#34d399' },
    { tw: 'text-sky-400', hex: '#38bdf8' },
    { tw: 'text-purple-400', hex: '#a78bfa' },
    { tw: 'text-amber-400', hex: '#fbbf24' },
    { tw: 'text-rose-400', hex: '#fb7185' },
    { tw: 'text-cyan-400', hex: '#22d3ee' },
    { tw: 'text-orange-400', hex: '#fb923c' },
    { tw: 'text-teal-400', hex: '#2dd4bf' },
];

export interface ArbColors {
    colorA: string; // Tailwind text class
    colorB: string;
}

export { ARB_COLOR_PRESETS };

const ARB_COLORS_KEY = 'cent_arb_colors';

const TradeDashboard = ({ exchangeAccounts, routeExchangeId, routePair, isGuest = false }: TradeDashboardProps) => {
    const { getConfig, configs: exchangeConfigs } = useExchangeConfigs();
    const navigate = useNavigate();
    const location = useLocation();
    const queryClient = useQueryClient();
    const routeExchangeKey = routeExchangeId ? normalizeExchangeKey(routeExchangeId) : null;
    const routePairKey = routePair ? normalizeSymbolKey(routePair) : '';
    const [activeExchange, setActiveExchange] = useState<ExchangeAccount | null>(() => {
        if (routeExchangeKey) {
            const routeExchange = exchangeAccounts.find((exchange) => normalizeExchangeKey(exchange.id) === routeExchangeKey);
            if (routeExchange) return routeExchange;
            return {
                id: routeExchangeKey,
                name: routeExchangeKey,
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
            };
        }
        const savedId = localStorage.getItem('cent_active_exchange');
        if (savedId) {
            const found = exchangeAccounts.find(e => e.id === savedId);
            if (found) return found;
        }
        return exchangeAccounts[0] ?? null;
    });
    const [arbitrageMode, setArbitrageModeRaw] = useState(() => {
        try { return localStorage.getItem('cent_arbitrage_mode') === 'true'; } catch { return false; }
    });
    const [arbitrageExchanges, setArbitrageExchanges] = useState<ExchangeAccount[]>([]);
    // Check if we have saved arb exchange IDs — used to avoid flashing normal layout while exchanges load
    const savedArbIdsRef = useRef<string[] | null>(
        arbitrageMode ? (() => {
            try {
                const ids = JSON.parse(localStorage.getItem('cent_arb_exchange_ids') ?? '[]');
                return Array.isArray(ids) && ids.length >= 2 ? ids as string[] : null;
            } catch { return null; }
        })() : null
    );
    // Clear the ref once we can attempt restore (or restore is already complete),
    // so the placeholder never blocks indefinitely.
    if (savedArbIdsRef.current && (arbitrageExchanges.length >= 2 || exchangeAccounts.length > 0)) {
        savedArbIdsRef.current = null;
    }
    const arbPendingRestore = !isGuest && arbitrageMode && savedArbIdsRef.current !== null && exchangeAccounts.length === 0;
    const [fundingMode, setFundingModeRaw] = useState(() => {
        try { return localStorage.getItem('cent_funding_mode') === 'true'; } catch { return false; }
    });
    const setArbitrageMode = useCallback((v: boolean) => {
        setArbitrageModeRaw(v);
        try { localStorage.setItem('cent_arbitrage_mode', String(v)); } catch {}
    }, []);
    const setFundingMode = useCallback((v: boolean) => {
        setFundingModeRaw(v);
        try { localStorage.setItem('cent_funding_mode', String(v)); } catch {}
    }, []);

    useEffect(() => {
        if (!isGuest) return;
        if (arbitrageMode) {
            setArbitrageMode(false);
            setArbitrageExchanges([]);
        }
        if (fundingMode) {
            setFundingMode(false);
        }
    }, [isGuest, arbitrageMode, fundingMode, setArbitrageMode, setFundingMode]);

    // Arb A/B colors
    const [arbColors, setArbColorsRaw] = useState<ArbColors | null>(() => {
        try {
            const raw = localStorage.getItem(ARB_COLORS_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch { return null; }
    });
    const setArbColors = useCallback((colors: ArbColors) => {
        setArbColorsRaw(colors);
        try { localStorage.setItem(ARB_COLORS_KEY, JSON.stringify(colors)); } catch {}
    }, []);

    // Arb chart tab selector
    const [arbChartTab, setArbChartTab] = useState<ArbChartTab>('combined');

    // Reset tab when arb mode turns off
    useEffect(() => {
        if (!arbitrageMode || arbitrageExchanges.length < 2) setArbChartTab('combined');
    }, [arbitrageMode, arbitrageExchanges.length]);

    // Bidirectional fundingMode ↔ funding tab sync
    useEffect(() => {
        if (fundingMode && arbitrageMode && arbitrageExchanges.length === 2) {
            setArbChartTab('funding');
        }
    }, [fundingMode, arbitrageMode, arbitrageExchanges.length]);

    useEffect(() => {
        if (arbChartTab === 'funding') {
            if (!fundingMode) setFundingMode(true);
        } else {
            if (fundingMode) setFundingMode(false);
        }
    }, [arbChartTab]);

    // Restore arbitrage exchanges from localStorage after exchangeAccounts loads.
    // Keep trying until both exchanges are available (accounts can arrive incrementally).
    useEffect(() => {
        if (!arbitrageMode || !exchangeAccounts.length) return;
        try {
            const savedIds = JSON.parse(localStorage.getItem('cent_arb_exchange_ids') ?? '[]') as string[];
            if (!Array.isArray(savedIds) || savedIds.length === 0) {
                setArbitrageExchanges((prev) => (prev.length === 0 ? prev : []));
                return;
            }
            const restored = savedIds
                .map(id => exchangeAccounts.find(e => e.id === id))
                .filter((e): e is ExchangeAccount => e !== undefined)
                .slice(0, 2);
            setArbitrageExchanges((prev) => {
                if (
                    prev.length === restored.length
                    && prev.every((exchange, index) => exchange.id === restored[index]?.id)
                ) {
                    return prev;
                }
                return restored;
            });
        } catch {}
    }, [arbitrageMode, exchangeAccounts]);

    // --- Tab Mode ---
    const terminalTabs = useTerminalTabs({ disableCredentialsQuery: isGuest });
    const {
        tabs, activeTabId,
        activeExchangeId: tabExchangeId, activeCredentialId: tabCredentialId,
        setActiveTabCredentialId,
        addTab, closeTab, switchTab, reorderTabs, renameTab,
        setTabTicker, getTabTicker,
        tabSettings, setTabSettings,
        allCredentials, credentialsLoading,
    } = terminalTabs;

    // Auto-select credential for active tab when it's null.
    // TradeBalance normally does this, but in arb mode ArbitrageBalance replaces it
    // and the auto-select stops running, leaving credentialId null.
    useEffect(() => {
        if (tabCredentialId) return;
        if (!tabExchangeId || credentialsLoading) return;
        const match = allCredentials.find((c) => c.exchange_slug === tabExchangeId);
        if (match) setActiveTabCredentialId(match.id);
    }, [tabCredentialId, tabExchangeId, allCredentials, credentialsLoading, setActiveTabCredentialId]);

    // Derive effective exchange from active tab
    const tabDerivedExchange = useMemo(() => {
        if (!tabExchangeId) return null;
        return exchangeAccounts.find((e) => e.id === tabExchangeId) ?? {
            id: tabExchangeId,
            name: tabExchangeId,
            status: 'disconnected' as const,
            equity: 0,
            uPnl: 0,
            rPnl: 0,
            pointsLabel: '',
            pointsValue: '',
            color: 'text-muted-foreground',
            balance: '$0.00',
            apiKey: null,
            bias: undefined,
        };
    }, [tabExchangeId, exchangeAccounts]);

    const effectiveExchange = isGuest ? activeExchange : tabDerivedExchange;
    const defaultExchangeSlug = useMemo(() => {
        const ranked = [...exchangeConfigs].sort(
            (a, b) => a.routing.landing_priority - b.routing.landing_priority,
        );
        return ranked[0]?.slug || exchangeAccounts[0]?.id || '';
    }, [exchangeAccounts, exchangeConfigs]);

    const safeExchangeForHook = effectiveExchange ?? exchangeAccounts[0] ?? { id: defaultExchangeSlug };
    const { tickers } = useExchangeTickers(safeExchangeForHook.id);

    // Arb exchange tickers (for computing common symbols)
    const arbExA = arbitrageExchanges[0]?.id;
    const arbExB = arbitrageExchanges[1]?.id;
    const { tickers: arbTickersA } = useExchangeTickers(arbExA ?? defaultExchangeSlug);
    const { tickers: arbTickersB } = useExchangeTickers(arbExB ?? defaultExchangeSlug);

    // Hyperliquid allMids WS — enabled when at least one arb exchange is HL
    const anyArbExchangeHL = Boolean(
        (arbExA && arbExA.toLowerCase().includes('hyperliquid')) ||
        (arbExB && arbExB.toLowerCase().includes('hyperliquid')),
    );
    const { midsRef: hlMidsRef } = useHyperliquidAllMids({
        enabled: !isGuest && arbitrageMode && arbitrageExchanges.length >= 2 && anyArbExchangeHL,
    });

    // Real arb prices — reads hlMidsRef inside queryFn (no re-renders from WS)
    const { data: arbPrices, isLoading: arbPricesLoading } = useArbitragePrices(
        arbTickersA, arbTickersB, arbExA, arbExB,
        !isGuest && arbitrageMode && arbitrageExchanges.length >= 2,
        hlMidsRef,
    );

    // In arb mode, show the first arb exchange's tickers (so we see all arb-available pairs)
    const displayTickers = (!isGuest && arbitrageMode && arbitrageExchanges.length >= 2 && arbTickersA.length > 0)
        ? arbTickersA
        : tickers;

    // Real funding diffs for arb mode
    const { rows: fundingRows } = useFundingData();
    const arbFundingMap = useMemo(() => {
        if (isGuest || !arbitrageMode || arbitrageExchanges.length < 2) return new Map<string, { rateA: number; rateB: number; diff: number; arb: number }>();
        const exA = arbitrageExchanges[0].id;
        const exB = arbitrageExchanges[1].id;
        const aliasesA = getConfig(exA)?.aliases ?? [];
        const aliasesB = getConfig(exB)?.aliases ?? [];
        const map = new Map<string, { rateA: number; rateB: number; diff: number; arb: number }>();
        for (const row of fundingRows) {
            const rateA = findFundingRate(row.rates, exA, aliasesA);
            const rateB = findFundingRate(row.rates, exB, aliasesB);
            if (rateA === null && rateB === null) continue;
            const a = rateA ?? 0;
            const b = rateB ?? 0;
            const diff = a - b;
            const arb = Math.abs(diff) * 24 * 365;
            // Map from asset to pair format — funding rows use canonical asset like "BTC"
            // We need to match with pair format "BTC/USD"
            const pairKey = `${row.asset.toUpperCase()}/USD`;
            map.set(pairKey, { rateA: a, rateB: b, diff, arb });
        }
        return map;
    }, [isGuest, arbitrageMode, arbitrageExchanges, fundingRows, getConfig]);

    // Effective arb colors (fallback to exchange default colors)
    const effectiveArbColors = useMemo<ArbColors>(() => {
        const defaultA = arbitrageExchanges[0]?.color ?? 'text-emerald-400';
        const defaultB = arbitrageExchanges[1]?.color ?? 'text-purple-400';
        return {
            colorA: arbColors?.colorA ?? defaultA,
            colorB: arbColors?.colorB ?? defaultB,
        };
    }, [arbColors, arbitrageExchanges[0]?.color, arbitrageExchanges[1]?.color]);

    const [activeTicker, setActiveTicker] = useState<TickerRow | null>(() =>
        routePair
            ? {
                pair: fromRoutePair(routePair),
                price: '0.00',
                change: 0,
                side: 'LONG',
                volume: '0',
                funding: '0.0000%',
                oi: '0',
            }
            : null,
    );
    const [orderbookPrice, setOrderbookPrice] = useState<{ price: number; ts: number } | null>(null);
    const [bestPrices, setBestPrices] = useState<{ bid: number | null; ask: number | null }>({ bid: null, ask: null });
    const handleOrderbookPriceClick = useCallback((price: number) => {
        setOrderbookPrice({ price, ts: Date.now() });
    }, []);
    const handleBestPrices = useCallback((bid: number | null, ask: number | null) => {
        setBestPrices({ bid, ask });
    }, []);

    // Wrapped setActiveTicker that also saves per-tab ticker
    const handleSetActiveTicker = useCallback((ticker: TickerRow | null | ((prev: TickerRow | null) => TickerRow | null)) => {
        setActiveTicker((prev) => {
            const next = typeof ticker === 'function' ? ticker(prev) : ticker;
            if (next?.pair) {
                setTabTicker(next.pair);
            }
            return next;
        });
        setArbPairWarning(null);
    }, [setTabTicker]);

    useEffect(() => {
        if (!tickers.length) return;
        setActiveTicker((prev) => {
            if (routePairKey) {
                const routeMatch = tickers.find((item) => {
                    const pair = typeof item.pair === 'string' ? item.pair : '';
                    return normalizeSymbolKey(pair) === routePairKey;
                });
                if (routeMatch) return routeMatch;
            }
            if (!prev) return tickers[0];
            const stillValid = tickers.find((item) => item.pair === prev.pair);
            return stillValid ?? tickers[0];
        });
    }, [tickers, routePairKey]);
    const [isInitialized, setIsInitialized] = useState(false);
    const [gridPreviewLines, setGridPreviewLines] = useState<{ id: string; price: number; label: string; color: 'long' | 'short' | 'sl' | 'tp' }[]>([]);
    const [scaledPreviewLines, setScaledPreviewLines] = useState<{ id: string; price: number; label: string; color: 'long' | 'short' | 'sl' | 'tp' }[]>([]);
    const handleGridPreviewLines = useCallback((lines: typeof gridPreviewLines) => setGridPreviewLines(lines), []);
    const handleScaledPreviewLines = useCallback((lines: typeof scaledPreviewLines) => setScaledPreviewLines(lines), []);
    const scaledLineMoveRef = useRef<((id: string, price: number) => void) | null>(null);
    const gridLineMoveRef = useRef<((id: string, price: number) => void) | null>(null);
    const getVisiblePriceRangeRef = useRef<(() => { min: number; max: number } | null) | null>(null);
    const handleVisibleRangeGetter = useCallback((getter: (() => { min: number; max: number } | null) | null) => {
        getVisiblePriceRangeRef.current = getter;
    }, []);

    // ── Arb dual-ticker support ─────────────────────────────────────────
    const [activeTickerB, setActiveTickerB] = useState<TickerRow | null>(null);
    const [arbLinked, setArbLinkedRaw] = useState(() => {
        try { return localStorage.getItem('cent_arb_linked') !== 'false'; } catch { return true; }
    });
    const setArbLinked = useCallback((v: boolean) => {
        setArbLinkedRaw(v);
        try { localStorage.setItem('cent_arb_linked', String(v)); } catch {}
    }, []);
    // Auto-unlink when same exchange on both sides
    useEffect(() => {
        if (arbitrageExchanges.length === 2 && arbitrageExchanges[0].id === arbitrageExchanges[1].id) {
            setArbLinked(false);
        }
    }, [arbitrageExchanges, setArbLinked]);
    // When linked, sync B to A on A change
    const handleSetActiveTickerA = useCallback((ticker: TickerRow | null | ((prev: TickerRow | null) => TickerRow | null)) => {
        handleSetActiveTicker(ticker);
        if (arbLinked) {
            if (typeof ticker === 'function') {
                setActiveTickerB((prev) => ticker(prev));
            } else {
                setActiveTickerB(ticker);
            }
        }
    }, [handleSetActiveTicker, arbLinked]);
    const handleSetActiveTickerB = useCallback((ticker: TickerRow) => {
        setActiveTickerB(ticker);
        if (arbLinked) handleSetActiveTicker(ticker);
    }, [arbLinked, handleSetActiveTicker]);

    const handleArbitrageModeChange = useCallback((enabled: boolean, exchanges: ExchangeAccount[]) => {
        setArbitrageMode(enabled);
        setArbitrageExchanges(exchanges);
        try { localStorage.setItem('cent_arb_exchange_ids', JSON.stringify(exchanges.map(e => e.id))); } catch {}
        if (!enabled) {
            setFundingMode(false);
            try { localStorage.removeItem('cent_arb_exchange_ids'); } catch {}
        }
        // Invalidate stale arb prices so new exchange pair fetches immediately
        queryClient.invalidateQueries({ queryKey: ['arb-prices'] });
    }, [queryClient, setArbitrageMode, setFundingMode]);

    // Detect when current ticker is unavailable for arb pair trading
    const [forceMarketSelectorOpen, setForceMarketSelectorOpen] = useState(false);
    const [arbPairWarning, setArbPairWarning] = useState<string | null>(null);
    const arbPairCheckedRef = useRef<string>('');

    useEffect(() => {
        if (!arbitrageMode || arbitrageExchanges.length < 2) {
            setArbPairWarning(null);
            arbPairCheckedRef.current = '';
            return;
        }

        // Wait for both ticker lists to load
        if (!arbTickersA.length || !arbTickersB.length) return;

        const currentPair = activeTicker?.pair;
        if (!currentPair) return;

        // Build a unique key for this check so we only trigger once per combination
        const checkKey = `${arbitrageExchanges[0].id}:${arbitrageExchanges[1].id}:${currentPair}`;
        if (arbPairCheckedRef.current === checkKey) return;
        arbPairCheckedRef.current = checkKey;

        const setB = new Set(arbTickersB.map(t => t.pair));
        const isCommon = setB.has(currentPair);

        if (!isCommon) {
            const exA = arbitrageExchanges[0]?.name ?? arbitrageExchanges[0]?.id;
            const exB = arbitrageExchanges[1]?.name ?? arbitrageExchanges[1]?.id;
            setArbPairWarning(`${currentPair} is not available for pair trading between ${exA} and ${exB}. Select a common market.`);
            setForceMarketSelectorOpen(true);
        } else {
            setArbPairWarning(null);
        }
    }, [arbitrageMode, arbitrageExchanges, arbTickersA.length, arbTickersB.length, activeTicker?.pair]);

    // When tab switches, restore per-tab ticker
    const prevActiveTabIdRef = useRef(activeTabId);
    useEffect(() => {
        if (prevActiveTabIdRef.current === activeTabId) return;
        prevActiveTabIdRef.current = activeTabId;

        const savedPair = getTabTicker(activeTabId);
        if (!savedPair) return;

        // Try to find matching ticker in current ticker list
        setActiveTicker((prev) => {
            if (!prev) return prev;
            const match = tickers.find((t) => t.pair === savedPair);
            return match ?? prev;
        });
    }, [activeTabId, getTabTicker, tickers]);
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

    // Mark as initialized (localStorage is read synchronously in useState)
    useEffect(() => {
        if (exchangeAccounts.length) {
            setIsInitialized(true);
        }
    }, [exchangeAccounts]);

    useEffect(() => {
        if (!routeExchangeKey || !exchangeAccounts.length) return;
        const matched = exchangeAccounts.find((exchange) => normalizeExchangeKey(exchange.id) === routeExchangeKey);
        setActiveExchange((prev) => {
            if (matched) return prev?.id === matched.id ? prev : matched;
            if (!prev || normalizeExchangeKey(prev.id) === routeExchangeKey) {
                return exchangeAccounts[0] ?? prev;
            }
            return prev;
        });
    }, [routeExchangeKey, exchangeAccounts]);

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

    const warmupSymbol = useMemo(() => {
        const pair = typeof activeTicker?.pair === 'string' ? activeTicker.pair : 'BTC-USD';
        return pair.replace('/', '-').replace('-PERP', '');
    }, [activeTicker?.pair]);

    useEffect(() => {
        const debugEthereal =
            typeof window !== 'undefined' &&
            window.localStorage.getItem('cent_debug_ethereal') === '1';
        if (!debugEthereal) return;
        console.log(
            `[TradeDashboard] exchange=${safeExchangeForHook.id} effectiveCred=${tabCredentialId ?? 'null'}`,
        );
    }, [tabCredentialId, safeExchangeForHook.id]);

    const exchangeWarmupKey = useMemo(
        () => exchangeAccounts.map(ex => ex.id).sort().join('|'),
        [exchangeAccounts],
    );

    // Warm up connections
    useEffect(() => {
        const subs: { exchange: string; uid: string }[] = [];

        exchangeAccounts.forEach(ex => {
            const uid = ExtendedDatafeed.subscribeTicker(ex.id, warmupSymbol, () => { });
            subs.push({ exchange: ex.id, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [warmupSymbol, exchangeWarmupKey]);

    const handleMarketSelect = (market: string) => {
        if (!market) return;
        const targetKey = normalizeSymbolKey(market);
        const normalized = market.replace(/[-_:]?PERP$/i, '').toUpperCase().trim();
        const marketKey = normalized.replace('-', '/');
        const match = tickers.find((t) => {
            const pair = typeof t.pair === 'string' ? t.pair : '';
            if (!pair) return false;
            return normalizeSymbolKey(pair) === targetKey;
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

    const fallbackExchange = useMemo<ExchangeAccount>(() => ({
        id: defaultExchangeSlug,
        name: getConfig(defaultExchangeSlug)?.name || defaultExchangeSlug,
        status: 'disconnected',
        equity: 0,
        uPnl: 0,
        rPnl: 0,
        pointsLabel: '',
        pointsValue: '',
        color: getConfig(defaultExchangeSlug)?.color || 'text-muted-foreground',
        balance: '$0.00',
        apiKey: null,
        bias: undefined,
    }), [defaultExchangeSlug, getConfig]);

    const fallbackTicker = useMemo<TickerRow>(() => ({
        pair: 'BTC-USD',
        price: '0.00',
        change: 0,
        side: 'LONG',
        volume: '0',
        funding: '0.0000%',
        oi: '0',
    }), []);

    const safeExchange = effectiveExchange ?? exchangeAccounts[0] ?? fallbackExchange;
    const safeTicker = useMemo(() =>
        normalizeTicker(activeTicker) ??
        normalizeTicker(tickers[0]) ??
        fallbackTicker,
    [activeTicker, tickers, fallbackTicker]);
    const safeTickerB = useMemo(() =>
        normalizeTicker(activeTickerB) ?? safeTicker,
    [activeTickerB, safeTicker]);

    const nextRouteExchange = normalizeExchangeKey(safeExchange.id);
    const nextRoutePair = toRoutePair(safeTicker.pair);

    useEffect(() => {
        const normalizedPath = location.pathname.toLowerCase();
        // Only sync URL when we're actually on the trade page — avoid hijacking
        // navigations to other pages (e.g. /funding) that may update location
        // before this component unmounts.
        if (!normalizedPath.startsWith('/trade')) return;
        if (!nextRouteExchange || !nextRoutePair) return;
        const targetPath = `/trade/${nextRouteExchange}/${nextRoutePair}`.toLowerCase();
        if (normalizedPath === targetPath) return;
        void navigate({
            to: '/trade/$exchange/$pair',
            params: {
                exchange: nextRouteExchange,
                pair: nextRoutePair,
            },
            replace: true,
        });
    }, [location.pathname, navigate, nextRouteExchange, nextRoutePair]);

    const effectiveCredId = isGuest ? null : tabCredentialId;

    // Resolve credential for the second arb exchange from tabs (more accurate than generic lookup)
    const arbSecondCredentialId = useMemo(() => {
        if (isGuest || !arbitrageMode || arbitrageExchanges.length < 2) return null;
        const secondExId = arbitrageExchanges[1].id;
        // Prefer a tab that isn't the active one (the other arb leg)
        const match =
            tabs.find((t) => t.exchangeId === secondExId && t.id !== activeTabId) ??
            tabs.find((t) => t.exchangeId === secondExId);
        if (match?.credentialId) return match.credentialId;
        // Fallback: first credential for that exchange
        return allCredentials.find((c) => c.exchange_slug === secondExId)?.id ?? null;
    }, [isGuest, arbitrageMode, arbitrageExchanges, tabs, activeTabId, allCredentials]);

    // For Hyperliquid: skip backend trading stream — data comes from direct HL WS
    const tradingStreamCredId = safeExchange.id === 'hyperliquid' ? null : effectiveCredId;
    const tradingStream = useTradingStream(tradingStreamCredId, safeExchange.id);
    const hlWalletAddress = allCredentials.find((c) => c.id === effectiveCredId)?.wallet_address;
    // Extract HIP-3 DEX names from market list (e.g. "cash:USA500/USDT" → "cash")
    const hlDexNames = useMemo(() => {
        if (safeExchange.id !== 'hyperliquid') return [];
        const dexSet = new Set<string>();
        for (const t of tickers) {
            const pair = t.pair || '';
            const colonIdx = pair.indexOf(':');
            if (colonIdx > 0) dexSet.add(pair.slice(0, colonIdx).toLowerCase());
        }
        return Array.from(dexSet);
    }, [safeExchange.id, tickers]);
    const hlAccount = useHyperliquidAccount(
        safeExchange.id === 'hyperliquid' ? hlWalletAddress : null,
        hlDexNames,
    );
    const showArbitrage = !isGuest && arbitrageMode && arbitrageExchanges.length === 2;
    const handleExitGuestToLogin = useCallback(() => {
        clearGuestMode();
        queryClient.clear();
        navigate({ to: '/login' });
    }, [navigate, queryClient]);

    // Arbitrage mode is saved but exchanges haven't loaded yet — show empty container to prevent layout flash
    if (arbPendingRestore) {
        return <div className="h-full bg-background" />;
    }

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
                                <div className="relative">
                                    <div className={isGuest ? 'pointer-events-none opacity-75 select-none' : ''}>
                                        <TradeHeader
                                            activeExchange={safeExchange}
                                            activeTicker={safeTicker}
                                            setActiveTicker={handleSetActiveTickerA}
                                            tickers={displayTickers}
                                            exchangeAccounts={exchangeAccounts}
                                            streamConnected={tradingStream.isConnected}
                                            arbitrageMode={isGuest ? false : arbitrageMode}
                                            onArbitrageModeChange={isGuest ? undefined : handleArbitrageModeChange}
                                            fundingMode={isGuest ? false : fundingMode}
                                            onFundingModeChange={isGuest ? undefined : setFundingMode}
                                            arbitrageExchanges={arbitrageExchanges}
                                            arbitragePrices={arbPrices}
                                            arbitrageFunding={arbFundingMap}
                                            arbPricesLoading={arbPricesLoading && !isGuest && arbitrageMode}
                                            tabs={tabs}
                                            activeTabId={activeTabId}
                                            switchTab={switchTab}
                                            closeTab={closeTab}
                                            addTab={addTab}
                                            allCredentials={allCredentials}
                                            credentialsLoading={credentialsLoading}
                                            reorderTabs={reorderTabs}
                                            getTabTicker={getTabTicker}
                                            tabSettings={tabSettings}
                                            onTabSettingsChange={setTabSettings}
                                            renameTab={renameTab}
                                            forceMarketSelectorOpen={forceMarketSelectorOpen}
                                            onForceMarketSelectorHandled={() => setForceMarketSelectorOpen(false)}
                                            arbPairWarning={arbPairWarning}
                                            arbColors={effectiveArbColors}
                                            onArbColorsChange={setArbColors}
                                            tickerB={safeTickerB}
                                            onSelectB={handleSetActiveTickerB}
                                            tickersA={arbTickersA}
                                            tickersB={arbTickersB}
                                            arbLinked={arbLinked}
                                            onArbLinkedChange={setArbLinked}
                                        />
                                    </div>
                                    {isGuest && (
                                        <div className="absolute inset-0 z-10 cursor-not-allowed" />
                                    )}
                                </div>
                                {/* Arb chart tab bar — visually attached to chart via negative margin */}
                                {showArbitrage && (
                                    <div className="-mb-1">
                                        <ArbChartTabBar
                                            activeTab={arbChartTab}
                                            onTabChange={setArbChartTab}
                                            exchangeA={arbitrageExchanges[0]}
                                            exchangeB={arbitrageExchanges[1]}
                                        />
                                    </div>
                                )}

                                {/* Chart — hidden (not unmounted) when Tick/Funding active to preserve TV widget state */}
                                <div className={
                                    arbChartTab === 'tick' || arbChartTab === 'funding'
                                        ? 'hidden'
                                        : showArbitrage
                                            ? 'contents [&>div]:rounded-t-none'
                                            : 'contents'
                                }>
                                    <TradeChart
                                        activeExchange={
                                            arbChartTab === 'chartB' ? arbitrageExchanges[1] ?? safeExchange
                                            : arbChartTab === 'chartA' ? arbitrageExchanges[0] ?? safeExchange
                                            : safeExchange
                                        }
                                        activeTicker={safeTicker}
                                        credentialId={effectiveCredId}
                                        gridPreviewLines={[...gridPreviewLines, ...scaledPreviewLines]}
                                        onGridLineMove={handleGridLineMove}
                                        onVisibleRangeGetter={handleVisibleRangeGetter}
                                        activeTickerB={safeTickerB}
                                        arbitrageMode={showArbitrage && arbChartTab === 'combined'}
                                        arbitrageExchanges={arbitrageExchanges}
                                    />
                                </div>

                                {/* Funding tab — full height */}
                                {arbChartTab === 'funding' && showArbitrage && (
                                    <div className="flex-1 min-h-0 bg-card border border-none rounded-xl overflow-hidden">
                                        <FundingChart
                                            market={safeTicker.pair.replace('/', '-').replace('-PERP', '')}
                                            exchangeA={{ id: arbitrageExchanges[0].id, name: arbitrageExchanges[0].name }}
                                            exchangeB={{ id: arbitrageExchanges[1].id, name: arbitrageExchanges[1].name }}
                                        />
                                    </div>
                                )}

                                {/* Tick tab — placeholder */}
                                {arbChartTab === 'tick' && (
                                    <div className="flex-1 min-h-0 bg-card rounded-xl flex items-center justify-center">
                                        <span className="text-xs text-muted-foreground">Tick chart coming soon</span>
                                    </div>
                                )}
                            </div>

                            {/* Orderbook */}
                            <div
                                className="flex h-full flex-col min-h-0 shrink-0"
                                style={{
                                    width: showArbitrage
                                        ? 'clamp(340px, 26vw, 500px)'
                                        : 'clamp(200px, 16vw, 340px)',
                                    transition: 'width 200ms ease-in-out',
                                }}
                            >
                                {showArbitrage ? (
                                    <ArbitrageOrderbook
                                        exchangeA={arbitrageExchanges[0]}
                                        exchangeB={arbitrageExchanges[1]}
                                        activeTicker={safeTicker}
                                        activeTickerB={safeTickerB}
                                        onPriceClick={handleOrderbookPriceClick}
                                        onBestPrices={handleBestPrices}
                                        arbColors={effectiveArbColors}
                                        credentialIdA={effectiveCredId}
                                        credentialIdB={arbSecondCredentialId}
                                    />
                                ) : (
                                    <TradeOrderbook
                                        activeExchange={safeExchange}
                                        activeTicker={safeTicker}
                                        onPriceClick={handleOrderbookPriceClick}
                                        onBestPrices={handleBestPrices}
                                        isGuest={isGuest}
                                        credentialId={effectiveCredId}
                                    />
                                )}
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
                        <div className="h-full min-h-0">
                            <div className="relative h-full min-h-0">
                                <div className={`h-full min-h-0 ${isGuest ? 'pointer-events-none select-none blur-[1.5px] opacity-75' : ''}`}>
                                    <TradeBottomPanel
                                        activeExchange={safeExchange}
                                        credentialId={effectiveCredId}
                                        activeTicker={safeTicker}
                                        onSelectMarket={handleMarketSelect}
                                        streamConnected={tradingStream.isConnected}
                                        onGridPreviewLines={handleGridPreviewLines}
                                        gridLineMoveRef={gridLineMoveRef}
                                        getVisiblePriceRangeRef={getVisiblePriceRangeRef}
                                        arbitrageMode={arbitrageMode}
                                        arbitrageExchanges={arbitrageExchanges}
                                        arbColors={effectiveArbColors}
                                        arbSecondCredentialId={arbSecondCredentialId}
                                        readOnly={isGuest}
                                        hlAccount={hlAccount}
                                    />
                                </div>
                                {isGuest && (
                                    <div className="absolute inset-0 z-10 flex items-center justify-center">
                                        <div className="rounded-lg border border-border bg-card/85 backdrop-blur px-3 py-2 text-center">
                                            <p className="text-xs font-medium text-foreground">Log in to access terminal</p>
                                            <button
                                                type="button"
                                                onClick={handleExitGuestToLogin}
                                                className="mt-2 inline-flex items-center justify-center rounded-md border border-border px-2.5 py-1.5 text-2xs font-medium text-foreground hover:bg-secondary"
                                            >
                                                Connect Wallet
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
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
                <div className="relative flex-1 min-h-0 overflow-hidden">
                    <div className={`h-full ${isGuest ? 'pointer-events-none select-none blur-[1.5px] opacity-75' : ''}`}>
                        {showArbitrage ? (
                            <ArbitrageOrderForm
                                exchangeA={arbitrageExchanges[0]}
                                exchangeB={arbitrageExchanges[1]}
                                activeTicker={safeTicker}
                                activeTickerB={safeTickerB}
                                bestBid={bestPrices.bid}
                                bestAsk={bestPrices.ask}
                                orderbookPrice={orderbookPrice}
                                arbColors={effectiveArbColors}
                                streamConnected={tradingStream.isConnected}
                            />
                        ) : (
                            <TradeOrderForm
                                activeTicker={safeTicker}
                                activeExchange={safeExchange}
                                selectedCredentialId={effectiveCredId}
                                orderbookPrice={orderbookPrice}
                                bestBid={bestPrices.bid}
                                bestAsk={bestPrices.ask}
                                onScaledPreviewLines={handleScaledPreviewLines}
                                scaledLineMoveRef={scaledLineMoveRef}
                                getVisiblePriceRangeRef={getVisiblePriceRangeRef}
                                streamConnected={tradingStream.isConnected}
                            />
                        )}
                    </div>
                </div>

                {/* Balance - fixed height at bottom */}
                <div className="relative shrink-0" style={{ height: 'clamp(180px, 22vh, 280px)' }}>
                    <div className={`h-full ${isGuest ? 'pointer-events-none select-none blur-[1.5px] opacity-75' : ''}`}>
                        {showArbitrage ? (
                            <ArbitrageBalance
                                exchangeA={arbitrageExchanges[0]}
                                exchangeB={arbitrageExchanges[1]}
                                arbColors={effectiveArbColors}
                                streamConnected={tradingStream.isConnected}
                            />
                        ) : (
                            <TradeBalance
                                activeExchange={safeExchange}
                                selectedCredentialId={effectiveCredId}
                                onCredentialChange={setActiveTabCredentialId}
                                streamConnected={tradingStream.isConnected}
                                readOnly={isGuest}
                            />
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default TradeDashboard;
