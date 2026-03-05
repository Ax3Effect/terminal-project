import { useCallback, useMemo, useState, useEffect, useRef } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDown, ChevronUp, Inbox, Loader2, Trash2, Repeat2 } from 'lucide-react';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { Orderbook } from '../../datafeed/types';
import TablePanel, { TabConfig, StrategyButtonConfig } from '../common/TablePanel';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ExchangeAccount } from '../../types/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { GridConfigurator, MMConfigurator, DNConfigurator, FundingConfigurator, AvellanedaConfigurator, HedgedMMConfigurator, RangeGridConfigurator, SpreadGridConfigurator } from './configurators';
import type { MappedFill, MappedOrder, MappedPosition, MappedBalance } from '../../hooks/useHyperliquidAccount';
import type { GridPreviewLine } from './configurators';
import { formatAdaptivePrice } from '../../utils/format';
import { useExchangeConfigs } from '../../hooks/useExchangeConfigs';
import {
    refreshStrategySummaryQueries,
    useStrategySummary,
} from '../../hooks/useStrategySummary';
import { fetchWithAuth, requestWithAuth } from '../../utils/requestWithAuth';
import type { ExchangeMarketsResponse } from '../../types/market';
import {
    getMarketAliases,
    getMarketRules,
    normalizeSymbolKey,
} from '../../utils/marketMeta';
import {
    buildTerminalToastTitle,
    formatStrategyToastDescription,
    formatTradeToastDescription,
    showTerminalError,
    showTerminalSuccess,
} from '../../utils/terminalToast';

// Inline Type Definitions
interface Position {
    id: string;
    market: string;
    side?: 'long' | 'short';
    leverage?: string;
    sizeValue?: number;
    markPriceValue?: number;
    size: { token: string; symbol: string; usd: string };
    entryPrice: string;
    oraclePrice: string;
    pnl: { value: string; percent: string; isPositive: boolean };
    liqPrice: string;
    funding: string;
    mm: string;
    tpSl: { tp: string; sl: string } | null;
    exchangeLogo?: string;
    exchangeName?: string;
    exchangeId?: string;
    credentialId?: string;
}

interface OpenOrder {
    id: string;
    market: string;
    type: string;
    direction: string;
    directionType: 'long' | 'short';
    filled: { token: string; symbol: string; usd: string };
    total: { token: string; symbol: string; usd: string };
    price: string;
    reduceOnly: string;
    trigger: string;
    time: string;
    expires: string;
    exchangeLogo?: string;
    exchangeName?: string;
    exchangeId?: string;
}

interface OrderHistory {
    id: string;
    market: string;
    type: string;
    direction: string;
    filled: { token: string; symbol: string; usd: string | null };
    total: { token: string; symbol: string; usd: string | null };
    price: string;
    reduceOnly: string;
    status: string;
    time: string;
    exchangeLogo?: string;
    exchangeName?: string;
    exchangeId?: string;
}

interface TradeHistory {
    id: string;
    market: string;
    type: string;
    direction: string;
    filledSize: { token: string; symbol: string; usd: string };
    filledPrice: string;
    fees: string;
    time: string;
    exchangeLogo?: string;
    exchangeName?: string;
    exchangeId?: string;
}

interface PnL {
    id: string;
    market: string;
    direction: string;
    size: { token: string; symbol: string; usd: string };
    avgEntry: string;
    avgExit: string;
    closedPnl: { value: string; percent: string; isPositive: boolean };
    fees: string;
    funding: string;
    duration: string;
    openTime: string;
    closeTime: string;
}

interface Strategy {
    id: string;
    name: string;
    market: string;
    status: 'Running' | 'Paused' | 'Stopped';
    inventory: { token: string; symbol: string; usd: string };
    errorMessage?: string | null;
    pnl: { value: string; percent: string; isPositive: boolean };
    uptime: string;
    createdAt?: string | null;
    volume: string;
    cpm: string;
    strategyType?: string;
    runtimeState?: Record<string, unknown>;
    config?: Record<string, unknown>;
}

interface ExchangeCredential {
    id: string;
    exchange_slug: string;
    label: string | null;
    api_key_hint: string | null;
}

interface TradeBottomPanelProps {
    activeExchange: ExchangeAccount;
    credentialId?: string | null;
    activeTicker?: { pair: string };
    onSelectMarket?: (market: string) => void;
    streamConnected?: boolean;
    onGridPreviewLines?: (lines: GridPreviewLine[]) => void;
    gridLineMoveRef?: React.MutableRefObject<((id: string, price: number) => void) | null>;
    getVisiblePriceRangeRef?: React.MutableRefObject<(() => { min: number; max: number } | null) | null>;
    arbitrageMode?: boolean;
    arbitrageExchanges?: ExchangeAccount[];
    arbColors?: { colorA: string; colorB: string };
    arbSecondCredentialId?: string | null;
    readOnly?: boolean;
    hlAccount?: {
        fills: MappedFill[];
        orderUpdates: MappedOrder[];
        openOrders: MappedOrder[];
        positions: MappedPosition[];
        balances: MappedBalance[];
        isConnected: boolean;
        positionsReady: boolean;
        ordersReady: boolean;
    };
}

interface SnapshotBalance {
    asset: string;
    total: number | string;
    available?: number | string;
}

interface SnapshotPosition {
    market: string;
    side?: string;
    size: number | string;
    entry_price?: number | string;
    mark_price?: number | string;
    liquidation_price?: number | string;
    funding_usd?: number | string;
    unrealized_pnl?: number | string;
    leverage?: number | string;
    raw?: Record<string, unknown>;
}

interface AccountSnapshot {
    ok: boolean;
    balances?: SnapshotBalance[];
    positions?: SnapshotPosition[];
    reason?: string;
    detail?: string;
    is_temporary?: boolean;
}

type SnapshotError = Error & { snapshot?: AccountSnapshot };

interface OrdersResponse {
    ok: boolean;
    items?: BackendOrder[];
    reason?: string;
}

interface TradesResponse {
    ok: boolean;
    items?: BackendFill[];
    reason?: string;
}

interface BackendOrder {
    id: string;
    market: string;
    side?: string;
    order_type?: string;
    orderType?: string;
    status?: string;
    price?: number | string | null;
    size?: number | string | null;
    filled_size?: number | string | null;
    filledSize?: number | string | null;
    reduce_only?: boolean | null;
    reduceOnly?: boolean | null;
    created_at?: string | null;
    updated_at?: string | null;
    exchange_slug?: string | null;
}

interface BackendFill {
    id: string;
    market: string;
    side?: string;
    price?: number | string | null;
    size?: number | string | null;
    fee_paid?: number | string | null;
    feePaid?: number | string | null;
    timestamp?: string | null;
    exchange_slug?: string | null;
}

interface CloseConfirmState {
    open: boolean;
    row: Position | null;
    mode: 'market' | 'limit';
    limitPrice: string;
}

const getInitialCloseConfirmState = (): CloseConfirmState => ({
    open: false,
    row: null,
    mode: 'market',
    limitPrice: '',
});

const getLiveRefreshInterval = (intervalMs: number) =>
    Math.max(1000, Math.min(intervalMs, 5000));

const TradeBottomPanel = ({
    activeExchange,
    credentialId,
    activeTicker,
    onSelectMarket,
    streamConnected = false,
    onGridPreviewLines,
    gridLineMoveRef,
    getVisiblePriceRangeRef,
    arbitrageMode = false,
    arbitrageExchanges = [],
    arbColors,
    arbSecondCredentialId: arbSecondCredentialIdProp,
    readOnly = false,
    hlAccount,
}: TradeBottomPanelProps) => {
    const { getDataProfile, getTradeConfig } = useExchangeConfigs();
    const activeExchangeDataProfile = getDataProfile(activeExchange.id);
    const activeMarginModel = activeExchangeDataProfile.margin_model;
    const queryClient = useQueryClient();

    // HL direct WS data (hook lives in TradeDashboard to survive child remounts)
    const hlWsActive = Boolean(hlAccount?.isConnected && hlAccount?.positionsReady && hlAccount?.ordersReady && activeExchange.id === 'hyperliquid');

    const refreshAfterTrade = useCallback(
        (nextCredentialId: string) => {
            const refetchIfIdle = () => {
                const snapshotKey = ['terminal', 'account-snapshot', nextCredentialId] as const;
                const snapshotState = queryClient.getQueryState(snapshotKey);
                if (snapshotState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
                }

                const ordersKey = ['terminal', 'open-orders', nextCredentialId] as const;
                const ordersState = queryClient.getQueryState(ordersKey);
                if (ordersState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: ordersKey });
                }

                const tradesKey = ['terminal', 'trade-history', nextCredentialId] as const;
                const tradesState = queryClient.getQueryState(tradesKey);
                if (tradesState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: tradesKey });
                }

                const orderHistoryKey = ['terminal', 'order-history', nextCredentialId] as const;
                const orderHistoryState = queryClient.getQueryState(orderHistoryKey);
                if (orderHistoryState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: orderHistoryKey });
                }
            };

            queryClient.invalidateQueries({
                queryKey: ['terminal', 'account-snapshot', nextCredentialId],
            });
            queryClient.invalidateQueries({
                queryKey: ['terminal', 'open-orders', nextCredentialId],
            });
            queryClient.invalidateQueries({
                queryKey: ['terminal', 'trade-history', nextCredentialId],
            });
            queryClient.invalidateQueries({
                queryKey: ['terminal', 'order-history', nextCredentialId],
            });

            refetchIfIdle();
            window.setTimeout(refetchIfIdle, 2000);
            window.setTimeout(refetchIfIdle, 6000);
        },
        [queryClient],
    );
    const [activePanel, setActivePanel] = useState('positions');
    const [activeConfigurator, setActiveConfigurator] = useState<'grid' | 'range_grid' | 'spread_grid' | 'mm' | 'dn' | 'funding' | 'avellaneda' | 'hedged_mm' | null>(null);
    const [repeatConfig, setRepeatConfig] = useState<Record<string, unknown> | null>(null);
    const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' } | null>(null);
    const [allMarkets, setAllMarkets] = useState(() => {
        const stored = localStorage.getItem('trade-all-markets');
        return stored === null ? true : stored === 'true';
    });
    const handleAllMarketsChange = (v: boolean) => {
        setAllMarkets(v);
        localStorage.setItem('trade-all-markets', String(v));
    };

    const strategyButtons: StrategyButtonConfig[] = [
        { id: 'spread_grid', label: 'Spread Grid' },
        { id: 'range_grid', label: 'Range Grid' },
        { id: 'hedged_mm', label: 'Hedged MM' },
        { id: 'funding', label: 'Funding' },
    ];

    const handleRepeat = (row: Strategy) => {
        const typeMap: Record<string, 'grid' | 'range_grid' | 'spread_grid'> = {
            range_grid: 'range_grid',
            spread_grid: 'spread_grid',
            grid: 'grid',
            grid_v2: 'grid',
        };
        const configurator = typeMap[row.strategyType || ''];
        if (!configurator) return;
        if (onSelectMarket && row.market) {
            onSelectMarket(row.market);
        }
        setRepeatConfig(row.config || {});
        setActiveConfigurator(configurator);
    };

    const renderConfigurator = () => {
        const commonProps = {
            credentialId,
            activeTicker,
            activeExchange,
            onClose: () => { setActiveConfigurator(null); setRepeatConfig(null); },
            getVisiblePriceRangeRef,
            streamConnected,
        };

        switch (activeConfigurator) {
            case 'grid':
                return <GridConfigurator {...commonProps} onPreviewLines={onGridPreviewLines} gridLineMoveRef={gridLineMoveRef} initialConfig={repeatConfig} />;
            case 'mm':
                return <MMConfigurator {...commonProps} />;
            case 'dn':
                return <DNConfigurator {...commonProps} />;
            case 'funding':
                return <FundingConfigurator {...commonProps} />;
            case 'avellaneda':
                return <AvellanedaConfigurator {...commonProps} />;
            case 'hedged_mm':
                return <HedgedMMConfigurator {...commonProps} />;
            case 'range_grid':
                return <RangeGridConfigurator {...commonProps} onPreviewLines={onGridPreviewLines} gridLineMoveRef={gridLineMoveRef} initialConfig={repeatConfig} />;
            case 'spread_grid':
                return <SpreadGridConfigurator {...commonProps} onPreviewLines={onGridPreviewLines} initialConfig={repeatConfig} />;
            default:
                return null;
        }
    };
    const [prices, setPrices] = useState<{ [key: string]: number }>({});
    const [cancelingOrderId, setCancelingOrderId] = useState<string | null>(null);
    const [cancelAllLoading, setCancelAllLoading] = useState(false);
    const [cancelAllConfirmOpen, setCancelAllConfirmOpen] = useState(false);
    const [cancelError, setCancelError] = useState<string | null>(null);
    const [strategyError, setStrategyError] = useState<string | null>(null);
    const [closeLoadingId, setCloseLoadingId] = useState<string | null>(null);
    const [marketClosePendingKeys, setMarketClosePendingKeys] = useState<Set<string>>(new Set());
    const [limitPendingKeys, setLimitPendingKeys] = useState<Set<string>>(new Set());
    const limitInFlightRef = useRef<Set<string>>(new Set());
    const [reversePendingKeys, setReversePendingKeys] = useState<Set<string>>(new Set());
    const reverseInFlightRef = useRef<Set<string>>(new Set());
    const [strategyActionId, setStrategyActionId] = useState<string | null>(null);
    const [deleteAllLoading, setDeleteAllLoading] = useState(false);
    const [reverseConfirm, setReverseConfirm] = useState<{ open: boolean; row: Position | null }>({
        open: false,
        row: null,
    });
    const [closeConfirm, setCloseConfirm] = useState<CloseConfirmState>(getInitialCloseConfirmState);

    // TP/SL Modal State
    const [tpSlModal, setTpSlModal] = useState<{
        isOpen: boolean;
        position: Position | null;
        tp: string;
        sl: string;
    }>({
        isOpen: false,
        position: null,
        tp: '',
        sl: ''
    });
    const [tpSlError, setTpSlError] = useState<string | null>(null);

    const openTpSlModal = (position: Position) => {
        setTpSlModal({
            isOpen: true,
            position,
            tp: position.tpSl?.tp || '',
            sl: position.tpSl?.sl || ''
        });
        setTpSlError(null);
    };

    const closeTpSlModal = () => {
        setTpSlModal(prev => ({ ...prev, isOpen: false }));
        setTpSlError(null);
    };

    const handleTpSlSave = async () => {
        const position = tpSlModal.position;
        const cred = position?.credentialId || credentialId;
        if (!cred || !position) return;
        const positionExchangeId = position.exchangeId || activeExchange.id;
        const positionTradeConfig = getTradeConfig(positionExchangeId);
        const size = Math.abs(position.sizeValue ?? 0);
        if (!size) {
            setTpSlError('Position size unavailable.');
            return;
        }
        const side = getCloseSide(position);
        const tp = tpSlModal.tp ? Number(tpSlModal.tp) : null;
        const sl = tpSlModal.sl ? Number(tpSlModal.sl) : null;
        const orders: Array<{ price: number; kind: 'tp' | 'sl' }> = [];

        if (tp !== null && Number.isFinite(tp)) {
            orders.push({ price: tp, kind: 'tp' });
        }

        if (sl !== null && Number.isFinite(sl)) {
            orders.push({ price: sl, kind: 'sl' });
        }

        if (orders.length === 0) {
            setTpSlError('Enter a take profit and/or stop loss price.');
            return;
        }
        if (positionTradeConfig.bracket_order_mode === 'none') {
            setTpSlError('TP/SL is not available for this exchange.');
            return;
        }

        try {
            for (const order of orders) {
                let body: Record<string, unknown>;
                if (positionTradeConfig.bracket_order_mode === 'stop_market_reduce_only') {
                    body = {
                        market: position.market,
                        side,
                        order_type: 'market',
                        size,
                        reduce_only: true,
                        stop_price: order.price,
                        stop_type: order.kind === 'tp' ? 0 : 1,
                    };
                } else {
                    body = {
                        market: position.market,
                        side,
                        order_type: 'limit',
                        price: order.price,
                        size,
                        time_in_force: positionTradeConfig.default_time_in_force,
                        post_only: false,
                        reduce_only: true,
                    };
                }
                await requestWithAuth(`/api/v1/accounts/${cred}/orders`, {
                    method: 'POST',
                    body,
                });
            }
            refreshAfterTrade(cred);
            const tpSlParts = [
                formatTradeToastDescription({
                    market: position.market,
                    side,
                    size,
                    orderType:
                        positionTradeConfig.bracket_order_mode === 'stop_market_reduce_only'
                            ? 'market'
                            : 'limit',
                    reduceOnly: true,
                }),
                tp !== null ? `TP @ ${tp}` : null,
                sl !== null ? `SL @ ${sl}` : null,
            ].filter(Boolean);
            showTerminalSuccess(
                buildTerminalToastTitle('TP/SL updated', position.exchangeName || activeExchange.name),
                tpSlParts.join(' | '),
            );
            closeTpSlModal();
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to save TP/SL';
            setTpSlError(message);
            showTerminalError('Failed to save TP/SL', message);
        }
    };

    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(
                `/api/v1/accounts/${credentialId}/snapshot`,
            );
            if (!data.ok && data.is_temporary) {
                const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable');
                err.snapshot = data;
                throw err;
            }
            return data;
        },
        // Hyperliquid: never REST — data comes from direct WS via useHyperliquidAccount
        enabled: !readOnly && Boolean(credentialId) && activeExchange.id !== 'hyperliquid',
        staleTime: 10_000,
        refetchInterval:
            activeExchangeDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(activeExchangeDataProfile.snapshot_poll_interval_ms)
                : getLiveRefreshInterval(activeExchangeDataProfile.snapshot_poll_interval_ms),
    });

    const marketParamRaw = activeTicker?.pair
        ? activeTicker.pair.replace('/', '-').replace('-PERP', '')
        : undefined;
    const marketParam = allMarkets ? undefined : marketParamRaw;

    const openOrdersQuery = useQuery<OrdersResponse, Error>({
        queryKey: ['terminal', 'open-orders', credentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${credentialId}/orders/open${marketParam ? `?market=${marketParam}` : ''}`,
            ),
        // Hyperliquid: never REST — open orders come from direct WS
        enabled: !readOnly && Boolean(credentialId) && activeExchange.id !== 'hyperliquid',
        staleTime: 10_000,
        refetchInterval:
            activeExchangeDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(activeExchangeDataProfile.open_orders_poll_interval_ms)
                : getLiveRefreshInterval(activeExchangeDataProfile.open_orders_poll_interval_ms),
    });

    // For HL: override query data with direct WS data (memoized to avoid render loops)
    const effectiveSnapshotData: AccountSnapshot | undefined = useMemo(
        () => hlWsActive
            ? { ok: true, exchange_slug: 'hyperliquid', positions: hlAccount?.positions as any, balances: hlAccount?.balances as any }
            : snapshotQuery.data,
        [hlWsActive, hlAccount?.positions, hlAccount?.balances, snapshotQuery.data],
    );
    const effectiveOpenOrdersData: OrdersResponse | undefined = useMemo(
        () => hlWsActive
            ? { ok: true, exchange_slug: 'hyperliquid', items: hlAccount?.openOrders as any }
            : openOrdersQuery.data,
        [hlWsActive, hlAccount?.openOrders, openOrdersQuery.data],
    );

    // Disable REST trades+orders queries when HL WS is active
    const tradesQuery = useQuery<TradesResponse, Error>({
        queryKey: ['terminal', 'trade-history', credentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${credentialId}/trades${marketParam ? `?market=${marketParam}` : ''}`,
            ),
        enabled: !readOnly && Boolean(credentialId) && activeExchange.id !== 'hyperliquid',
        staleTime: 10_000,
        refetchInterval:
            activeExchangeDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(activeExchangeDataProfile.trade_history_poll_interval_ms)
                : getLiveRefreshInterval(activeExchangeDataProfile.trade_history_poll_interval_ms),
    });

    const orderHistoryQuery = useQuery<OrdersResponse, Error>({
        queryKey: ['terminal', 'order-history', credentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${credentialId}/orders/history?status=filled${marketParam ? `&market=${marketParam}` : ''}`,
            ),
        enabled: !readOnly && Boolean(credentialId) && activeExchange.id !== 'hyperliquid',
        staleTime: 10_000,
        refetchInterval:
            activeExchangeDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(activeExchangeDataProfile.trade_history_poll_interval_ms)
                : getLiveRefreshInterval(activeExchangeDataProfile.trade_history_poll_interval_ms),
    });

    const strategiesQuery = useStrategySummary({
        credentialId,
        enabled: !readOnly && Boolean(credentialId),
    });

    // Refetch strategies after successful deploy
    useEffect(() => {
        const handler = () => {
            refreshStrategySummaryQueries(queryClient);
        };
        window.addEventListener('strategy-deployed', handler);
        return () => window.removeEventListener('strategy-deployed', handler);
    }, [queryClient]);

    const marketsQuery = useQuery<ExchangeMarketsResponse, Error>({
        queryKey: ['exchange-markets', activeExchange.id],
        queryFn: () => ExtendedDatafeed.getExchangeMarkets(activeExchange.id),
        enabled: Boolean(activeExchange.id),
        staleTime: 60_000,
    });

    // --- Arbitrage mode: second exchange data ---
    const arbSecondExchange = arbitrageMode && arbitrageExchanges.length === 2
        ? (arbitrageExchanges[0].id === activeExchange.id ? arbitrageExchanges[1] : arbitrageExchanges[0])
        : null;
    const arbSecondDataProfile = getDataProfile(arbSecondExchange?.id ?? null);
    const arbSecondMarginModel = arbSecondDataProfile.margin_model;

    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
        enabled: !readOnly && Boolean(arbSecondExchange),
    });

    const arbSecondCredentialId = useMemo(() => {
        if (!arbSecondExchange) return null;
        // Prefer credential passed from tab system; fall back to generic lookup
        if (arbSecondCredentialIdProp) return arbSecondCredentialIdProp;
        return (credentialsQuery.data || []).find(c => c.exchange_slug === arbSecondExchange.id)?.id ?? null;
    }, [arbSecondExchange, arbSecondCredentialIdProp, credentialsQuery.data]);

    const arbSecondSnapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', arbSecondCredentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${arbSecondCredentialId}/snapshot`);
            if (!data.ok && data.is_temporary) {
                const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable');
                err.snapshot = data;
                throw err;
            }
            return data;
        },
        enabled: !readOnly && Boolean(arbSecondCredentialId),
        staleTime: 10_000,
        refetchInterval:
            arbSecondDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(arbSecondDataProfile.snapshot_poll_interval_ms)
                : getLiveRefreshInterval(arbSecondDataProfile.snapshot_poll_interval_ms),
    });

    const arbSecondOrdersQuery = useQuery<OrdersResponse, Error>({
        queryKey: ['terminal', 'open-orders', arbSecondCredentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${arbSecondCredentialId}/orders/open${marketParam ? `?market=${marketParam}` : ''}`,
            ),
        enabled: !readOnly && Boolean(arbSecondCredentialId),
        staleTime: 10_000,
        refetchInterval:
            arbSecondDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(arbSecondDataProfile.open_orders_poll_interval_ms)
                : getLiveRefreshInterval(arbSecondDataProfile.open_orders_poll_interval_ms),
    });

    const arbSecondTradesQuery = useQuery<TradesResponse, Error>({
        queryKey: ['terminal', 'trade-history', arbSecondCredentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${arbSecondCredentialId}/trades${marketParam ? `?market=${marketParam}` : ''}`,
            ),
        enabled: !readOnly && Boolean(arbSecondCredentialId),
        staleTime: 10_000,
        refetchInterval:
            arbSecondDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(arbSecondDataProfile.trade_history_poll_interval_ms)
                : getLiveRefreshInterval(arbSecondDataProfile.trade_history_poll_interval_ms),
    });

    const arbSecondOrderHistoryQuery = useQuery<OrdersResponse, Error>({
        queryKey: ['terminal', 'order-history', arbSecondCredentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${arbSecondCredentialId}/orders/history?status=filled${marketParam ? `&market=${marketParam}` : ''}`,
            ),
        enabled: !readOnly && Boolean(arbSecondCredentialId),
        staleTime: 10_000,
        refetchInterval:
            arbSecondDataProfile.disable_trading_ws
                ? getLiveRefreshInterval(arbSecondDataProfile.trade_history_poll_interval_ms)
                : getLiveRefreshInterval(arbSecondDataProfile.trade_history_poll_interval_ms),
    });

    const arbSecondMarketsQuery = useQuery<ExchangeMarketsResponse, Error>({
        queryKey: ['exchange-markets', arbSecondExchange?.id],
        queryFn: () => ExtendedDatafeed.getExchangeMarkets(arbSecondExchange!.id),
        enabled: Boolean(arbSecondExchange?.id),
        staleTime: 60_000,
    });

    const toNumber = (value: number | string | null | undefined): number => {
        if (value === undefined || value === null) return 0;
        if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
        const cleaned = value.replace(/[$,]/g, '');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : 0;
    };

    const formatAmount = (value: number, decimals: number) =>
        value.toLocaleString('en-US', {
            minimumFractionDigits: decimals,
            maximumFractionDigits: decimals,
        });

    const formatPrice = (value: number | string | undefined) => {
        const parsed = toNumber(value);
        if (!parsed) return '-';
        return formatAdaptivePrice(parsed);
    };

    const formatLimitPriceInputValue = (value: number): string => {
        if (!Number.isFinite(value) || value <= 0) return '';
        // Reuse adaptive price formatting, then strip separators for editable input.
        return formatAdaptivePrice(value).replace(/,/g, '');
    };

    const roundUpToTwoDecimals = (value: number): number => {
        if (!Number.isFinite(value)) return 0;
        return value >= 0 ? Math.ceil(value * 100) / 100 : Math.floor(value * 100) / 100;
    };

    const parseSymbol = (market: string) => {
        if (!market) return 'USD';
        if (market.includes('/')) return market.split('/')[0];
        if (market.includes('-')) return market.split('-')[0];
        return market;
    };

    const getCloseSide = (row: Position): 'buy' | 'sell' => {
        const inferred = (row.sizeValue ?? 0) < 0 ? 'short' : 'long';
        const side = row.side ?? inferred;
        return side === 'short' ? 'buy' : 'sell';
    };

    const getPositionPendingKey = (row: Pick<Position, 'market' | 'side'>): string =>
        `${row.market}:${row.side ?? 'long'}`;

    const getCloseLimitReferencePrice = (row: Position): number | null => {
        const priceCandidates = [
            row.markPriceValue,
            toNumber(row.oraclePrice),
            toNumber(row.entryPrice),
        ];
        const price = priceCandidates.find((value) => Number.isFinite(value) && Number(value) > 0);
        if (!price || !Number.isFinite(price) || price <= 0) {
            return null;
        }
        return price;
    };

    const handleCloseMarket = async (row: Position) => {
        const cred = row.credentialId || credentialId;
        if (!cred) return;
        const size = Math.abs(row.sizeValue ?? 0);
        if (!size) return;
        const pendingKey = getPositionPendingKey(row);
        setMarketClosePendingKeys((prev) => {
            const next = new Set(prev);
            next.add(pendingKey);
            return next;
        });
        setCloseLoadingId(row.id);
        setCancelError(null);
        try {
            await requestWithAuth(`/api/v1/accounts/${cred}/orders`, {
                method: 'POST',
                body: {
                    market: row.market,
                    side: getCloseSide(row),
                    order_type: 'market',
                    size,
                    reduce_only: true,
                },
            });
            showTerminalSuccess(
                buildTerminalToastTitle('Close order submitted', row.exchangeName || activeExchange.name),
                formatTradeToastDescription({
                    market: row.market,
                    side: getCloseSide(row),
                    size,
                    orderType: 'market',
                    reduceOnly: true,
                }),
            );
            refreshAfterTrade(cred);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to close position';
            setCancelError(message);
            showTerminalError('Failed to close position', message);
            setMarketClosePendingKeys((prev) => {
                const next = new Set(prev);
                next.delete(pendingKey);
                return next;
            });
        } finally {
            setCloseLoadingId(null);
        }
    };

    const handleCloseLimit = async (row: Position, explicitPrice?: number) => {
        const cred = row.credentialId || credentialId;
        if (!cred) return;
        const pendingKey = getPositionPendingKey(row);
        if (limitInFlightRef.current.has(pendingKey)) return;
        limitInFlightRef.current.add(pendingKey);
        const size = Math.abs(row.sizeValue ?? 0);
        if (!size) {
            limitInFlightRef.current.delete(pendingKey);
            setCancelError('Position size unavailable');
            return;
        }
        const fallbackPrice = getCloseLimitReferencePrice(row) ?? 0;
        const price = explicitPrice && Number.isFinite(explicitPrice) && explicitPrice > 0 ? explicitPrice : fallbackPrice;
        if (!price || !Number.isFinite(price) || price <= 0) {
            limitInFlightRef.current.delete(pendingKey);
            setCancelError('Reference price unavailable for close limit');
            return;
        }
        setLimitPendingKeys((prev) => {
            const next = new Set(prev);
            next.add(pendingKey);
            return next;
        });
        setCloseLoadingId(row.id);
        setCancelError(null);
        try {
            await requestWithAuth(`/api/v1/accounts/${cred}/orders`, {
                method: 'POST',
                body: {
                    market: row.market,
                    side: getCloseSide(row),
                    order_type: 'limit',
                    price,
                    size,
                    reduce_only: true,
                },
            });
            showTerminalSuccess(
                buildTerminalToastTitle('Close limit submitted', row.exchangeName || activeExchange.name),
                formatTradeToastDescription({
                    market: row.market,
                    side: getCloseSide(row),
                    size,
                    price,
                    orderType: 'limit',
                    reduceOnly: true,
                }),
            );
            refreshAfterTrade(cred);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to place close limit';
            setCancelError(message);
            showTerminalError('Failed to place close limit', message);
        } finally {
            limitInFlightRef.current.delete(pendingKey);
            setLimitPendingKeys((prev) => {
                const next = new Set(prev);
                next.delete(pendingKey);
                return next;
            });
            setCloseLoadingId(null);
        }
    };

    const handleReverse = async (row: Position) => {
        const cred = row.credentialId || credentialId;
        if (!cred) return;
        const pendingKey = getPositionPendingKey(row);
        if (reverseInFlightRef.current.has(pendingKey)) return;
        reverseInFlightRef.current.add(pendingKey);
        const size = Math.abs(row.sizeValue ?? 0);
        if (!size) {
            reverseInFlightRef.current.delete(pendingKey);
            setCancelError('Position size unavailable');
            return;
        }
        setReversePendingKeys((prev) => {
            const next = new Set(prev);
            next.add(pendingKey);
            return next;
        });
        setCloseLoadingId(row.id);
        setCancelError(null);
        try {
            await requestWithAuth(`/api/v1/accounts/${cred}/orders`, {
                method: 'POST',
                body: {
                    market: row.market,
                    side: getCloseSide(row),
                    order_type: 'market',
                    size: size * 2,
                    reduce_only: false,
                },
            });
            showTerminalSuccess(
                buildTerminalToastTitle('Reverse order submitted', row.exchangeName || activeExchange.name),
                formatTradeToastDescription({
                    market: row.market,
                    side: getCloseSide(row),
                    size: size * 2,
                    orderType: 'market',
                }),
            );
            refreshAfterTrade(cred);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to reverse position';
            setCancelError(message);
            showTerminalError('Failed to reverse position', message);
            setReversePendingKeys((prev) => {
                const next = new Set(prev);
                next.delete(pendingKey);
                return next;
            });
        } finally {
            reverseInFlightRef.current.delete(pendingKey);
            setCloseLoadingId(null);
        }
    };

    const handleStrategyStop = async (row: Strategy) => {
        setStrategyActionId(row.id);
        setStrategyError(null);
        try {
            await requestWithAuth(`/api/v1/strategies/${row.id}/stop`, { method: 'POST' });
            refreshStrategySummaryQueries(queryClient);
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy stopped', activeExchange.name),
                formatStrategyToastDescription({
                    name: row.name,
                    market: row.market,
                    strategyType: row.strategyType,
                }),
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to stop strategy';
            setStrategyError(message);
            showTerminalError('Failed to stop strategy', message);
        } finally {
            setStrategyActionId(null);
        }
    };

    const handleStrategyResume = async (row: Strategy) => {
        setStrategyActionId(row.id);
        setStrategyError(null);
        try {
            await requestWithAuth(`/api/v1/strategies/${row.id}/start`, { method: 'POST' });
            refreshStrategySummaryQueries(queryClient);
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy started', activeExchange.name),
                formatStrategyToastDescription({
                    name: row.name,
                    market: row.market,
                    strategyType: row.strategyType,
                }),
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to start strategy';
            setStrategyError(message);
            showTerminalError('Failed to start strategy', message);
        } finally {
            setStrategyActionId(null);
        }
    };

    const handleDeleteAllStrategies = async () => {
        const confirmed = window.confirm('Stop and delete ALL strategies? This cannot be undone.');
        if (!confirmed) return;
        setDeleteAllLoading(true);
        setStrategyError(null);
        try {
            const items = strategiesQuery.data ?? [];
            // First stop all running strategies
            for (const item of items) {
                if (item.status === 'Running') {
                    try {
                        await requestWithAuth(`/api/v1/strategies/${item.id}/stop`, { method: 'POST' });
                    } catch { /* continue */ }
                }
            }
            // Then delete all
            for (const item of items) {
                try {
                    await requestWithAuth(`/api/v1/strategies/${item.id}`, { method: 'DELETE' });
                } catch { /* continue */ }
            }
            refreshStrategySummaryQueries(queryClient);
            showTerminalSuccess(
                buildTerminalToastTitle('All strategies deleted', activeExchange.name),
                `${(strategiesQuery.data ?? []).length} strategies removed`,
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete all strategies';
            setStrategyError(message);
            showTerminalError('Failed to delete all strategies', message);
        } finally {
            setDeleteAllLoading(false);
        }
    };

    const handleQuickDelete = async (row: Strategy) => {
        setStrategyActionId(row.id);
        setStrategyError(null);
        try {
            // If running, stop first
            if (row.status === 'Running') {
                await requestWithAuth(`/api/v1/strategies/${row.id}/stop`, { method: 'POST' });
            }
            await requestWithAuth(`/api/v1/strategies/${row.id}`, { method: 'DELETE' });
            refreshStrategySummaryQueries(queryClient);
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy deleted', activeExchange.name),
                formatStrategyToastDescription({
                    name: row.name,
                    market: row.market,
                    strategyType: row.strategyType,
                }),
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete strategy';
            setStrategyError(message);
            showTerminalError('Failed to delete strategy', message);
        } finally {
            setStrategyActionId(null);
        }
    };

    const normalizedStrategies = useMemo<Strategy[]>(() => {
        const items = strategiesQuery.data ?? [];
        const normalizeStatus = (rawStatus: string | undefined): Strategy['status'] => {
            const normalized = String(rawStatus || '').trim().toLowerCase();
            if (normalized === 'running') return 'Running';
            if (normalized === 'stopped') return 'Stopped';
            return 'Paused';
        };
        const mapped = items.map((item, index) => ({
            id: item.id ?? `strategy-${index}`,
            name: item.name ?? 'Strategy',
            market: item.market ?? '-',
            status: normalizeStatus(item.status),
            inventory: {
                token: item.inventory?.token ?? '0.0000',
                symbol: item.inventory?.symbol ?? parseSymbol(item.market ?? ''),
                usd: item.inventory?.usd ?? '$0.00',
            },
            errorMessage: (item as any).errorMessage ?? (item as any).error_message ?? null,
            pnl: {
                value: item.pnl?.value ?? '$0.00',
                percent: item.pnl?.percent ?? '0.00%',
                isPositive: item.pnl?.isPositive ?? true,
            },
            uptime: item.uptime ?? '—',
            createdAt: (item as any).createdAt ?? (item as any).created_at ?? null,
            volume: (() => {
                const rs = (item as any).runtimeState ?? (item as any).runtime_state;
                if (!rs || typeof rs !== 'object') return '$0.00';
                const raw = String(rs.total_volume ?? rs.volume ?? rs.volume_done ?? '0');
                const num = parseFloat(raw);
                if (!Number.isFinite(num)) return '$0.00';
                return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            })(),
            cpm: (() => {
                const rs = (item as any).runtimeState ?? (item as any).runtime_state;
                if (!rs || typeof rs !== 'object') return '—';
                const vol = parseFloat(String(rs.total_volume ?? rs.volume ?? rs.volume_done ?? '0'));
                if (!Number.isFinite(vol) || vol <= 0) return '—';
                const fees = parseFloat(String(rs.total_fees ?? rs.total_cost ?? '0'));
                const pnl = parseFloat(String(rs.session_pnl ?? rs.total_pnl ?? '0'));
                const netCost = (Number.isFinite(fees) ? fees : 0) - (Number.isFinite(pnl) ? pnl : 0);
                const cpm = (netCost / vol) * 1_000_000;
                const sign = cpm >= 0 ? '' : '-';
                return `${sign}$${Math.abs(cpm).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            })(),
            strategyType: (item as any).strategyType ?? (item as any).strategy_type ?? '',
            runtimeState: (item as any).runtimeState ?? (item as any).runtime_state ?? {},
            config: (item as any).config ?? {},
        }));
        // Sort: Running first, then by createdAt newest-first
        mapped.sort((a, b) => {
            const aRunning = a.status === 'Running' ? 0 : 1;
            const bRunning = b.status === 'Running' ? 0 : 1;
            if (aRunning !== bRunning) return aRunning - bRunning;
            const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return bTime - aTime;
        });
        return mapped;
    }, [strategiesQuery.data]);

    const formatTimestamp = (value: string | null | undefined) => {
        if (!value) return '-';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return date.toLocaleString('en-US', { hour12: false }).replace(',', '');
    };

    const mappedSnapshotPositions: Position[] | null = useMemo(() => {
        if (!effectiveSnapshotData?.ok) return null;
        const usesDynamicMmr = activeMarginModel === 'cross_with_dynamic_mmr';
        const marketItems = marketsQuery.data?.items || [];
        const riskByMarket = new Map<string, { maxLeverage: number | null }>();

        marketItems.forEach((item) => {
            const maxLeverage = getMarketRules(item).maxLeverage;
            getMarketAliases(item).forEach((candidate) => {
                riskByMarket.set(normalizeSymbolKey(candidate), {
                    maxLeverage: maxLeverage && maxLeverage > 0 ? maxLeverage : null,
                });
            });
        });

        const snapshotPositions = effectiveSnapshotData.positions || [];
        const totalBalance = (effectiveSnapshotData.balances || []).reduce(
            (acc, bal) => acc + toNumber(bal.total),
            0,
        );
        const totalUnrealized = snapshotPositions.reduce(
            (acc, pos) => acc + toNumber(pos.unrealized_pnl),
            0,
        );
        const notionalByIndex = snapshotPositions.map((pos) => {
            const sizeAbs = Math.abs(toNumber(pos.size));
            const markPrice = toNumber(pos.mark_price ?? pos.entry_price);
            return sizeAbs * markPrice;
        });
        const mmrByIndex = snapshotPositions.map((pos) => {
            const risk = riskByMarket.get(normalizeSymbolKey(pos.market));
            const maxLeverage = risk?.maxLeverage ?? null;
            return maxLeverage && maxLeverage > 0 ? 1 / (2 * maxLeverage) : 0.005;
        });
        const mmByIndex = snapshotPositions.map(
            (_, idx) => (usesDynamicMmr ? notionalByIndex[idx] * mmrByIndex[idx] : 0),
        );
        const totalMM = mmByIndex.reduce((acc, value) => acc + value, 0);

        return snapshotPositions.map((pos, idx) => {
            const markPrice = toNumber(pos.mark_price ?? pos.entry_price);
            const size = toNumber(pos.size);
            const notional = size * markPrice;
            const symbol = parseSymbol(pos.market);
            const fundingRaw = pos.funding_usd;
            const fundingValue = fundingRaw === undefined || fundingRaw === null
                ? null
                : roundUpToTwoDecimals(toNumber(fundingRaw));
            const pnlValue = toNumber(pos.unrealized_pnl);
            const pnlPercent = notional ? (pnlValue / Math.abs(notional)) * 100 : 0;
            const isPositive = pnlValue >= 0;
            const side = typeof pos.side === 'string'
                ? pos.side.toLowerCase().includes('short')
                    ? 'short'
                    : pos.side.toLowerCase().includes('sell')
                        ? 'short'
                        : 'long'
                : size < 0
                    ? 'short'
                    : 'long';
            const mmr = mmrByIndex[idx];
            const mmValue = usesDynamicMmr ? mmByIndex[idx] : null;
            const entry = toNumber(pos.entry_price);
            const sizeAbs = Math.abs(size);
            const upnlOthers = totalUnrealized - pnlValue;
            const mmOthers = totalMM - mmByIndex[idx];
            const balanceAdjustedOthers = totalBalance + upnlOthers;
            const liqComputed =
                usesDynamicMmr &&
                entry > 0 &&
                sizeAbs > 0
                    ? (side === 'long'
                        ? (
                            (mmOthers - balanceAdjustedOthers + sizeAbs * entry) /
                            (sizeAbs * (1 - mmr))
                        )
                        : (
                            (balanceAdjustedOthers + sizeAbs * entry - mmOthers) /
                            (sizeAbs * (1 + mmr))
                        ))
                    : null;
            const liqForDisplay =
                toNumber(pos.liquidation_price) > 0
                    ? pos.liquidation_price
                    : (liqComputed && Number.isFinite(liqComputed) && liqComputed > 0
                        ? liqComputed
                        : undefined);
            // Leverage: use backend value if available, otherwise estimate from entry/liq price
            let leverage: string = '-';
            const backendLev = toNumber(pos.leverage);
            if (backendLev > 0) {
                leverage = `${backendLev.toFixed(1)}x`;
            } else {
                const liq = toNumber(liqForDisplay);
                if (entry > 0 && liq > 0) {
                    const diff = side === 'long' ? entry - liq : liq - entry;
                    if (diff > 0) {
                        leverage = `${(entry / diff).toFixed(1)}x`;
                    }
                }
            }
            return {
                id: `${pos.market}-${idx}`,
                market: pos.market,
                side,
                leverage,
                sizeValue: size,
                markPriceValue: markPrice,
                size: {
                    token: formatAmount(size, 4),
                    symbol,
                    usd: formatAmount(Math.abs(notional), 2),
                },
                entryPrice: formatPrice(pos.entry_price),
                oraclePrice: formatPrice(pos.mark_price),
                pnl: {
                    value: `${isPositive ? '+' : ''}${formatAmount(pnlValue, 2)}`,
                    percent: `${isPositive ? '+' : ''}${pnlPercent.toFixed(2)}%`,
                    isPositive,
                },
                liqPrice: formatPrice(liqForDisplay),
                funding:
                    fundingValue === null
                        ? '-'
                        : `${fundingValue >= 0 ? '+' : ''}${formatAmount(fundingValue, 2)}`,
                mm: mmValue && mmValue > 0 ? `$${formatAmount(mmValue, 2)}` : '-',
                tpSl: null,
                exchangeLogo: activeExchange.logoFile,
                exchangeName: activeExchange.name,
                exchangeId: activeExchange.id,
                credentialId: credentialId ?? undefined,
            };
        });
    }, [effectiveSnapshotData, activeMarginModel, marketsQuery.data, activeExchange.logoFile, activeExchange.name, activeExchange.id, credentialId]);

    // Keep last known-good positions per credential to avoid UI flicker when credentialId
    // or snapshot briefly goes unavailable (e.g. transient auth/network).
    const lastOkPositionsRef = useRef<{ credentialId: string | null; items: Position[] }>({
        credentialId: null,
        items: [],
    });
    useEffect(() => {
        if (!credentialId) return;
        if (mappedSnapshotPositions === null) return;
        lastOkPositionsRef.current = { credentialId, items: mappedSnapshotPositions };
    }, [credentialId, mappedSnapshotPositions]);

    const primaryPositions: Position[] = useMemo(() => {
        if (mappedSnapshotPositions !== null) return mappedSnapshotPositions;
        if (!credentialId) return [];
        // Keep stale data only for the same credential to avoid cross-exchange bleed.
        if (lastOkPositionsRef.current.credentialId === credentialId) {
            return lastOkPositionsRef.current.items;
        }
        return [];
    }, [credentialId, mappedSnapshotPositions]);

    // Second exchange positions (arb mode)
    const arbSecondPositions: Position[] = useMemo(() => {
        if (!arbSecondExchange || !arbSecondSnapshotQuery.data?.ok) return [];
        const usesDynamicMmr = arbSecondMarginModel === 'cross_with_dynamic_mmr';
        const marketItems = arbSecondMarketsQuery.data?.items || [];
        const riskByMarket = new Map<string, { maxLeverage: number | null }>();
        marketItems.forEach((item) => {
            const maxLeverage = getMarketRules(item).maxLeverage;
            getMarketAliases(item).forEach((candidate) => {
                riskByMarket.set(normalizeSymbolKey(candidate), {
                    maxLeverage: maxLeverage && maxLeverage > 0 ? maxLeverage : null,
                });
            });
        });
        const positions = arbSecondSnapshotQuery.data.positions || [];
        const totalBalance = (arbSecondSnapshotQuery.data.balances || []).reduce((acc, bal) => acc + toNumber(bal.total), 0);
        const totalUnrealized = positions.reduce((acc, pos) => acc + toNumber(pos.unrealized_pnl), 0);
        const notionalByIndex = positions.map((pos) => Math.abs(toNumber(pos.size)) * toNumber(pos.mark_price ?? pos.entry_price));
        const mmrByIndex = positions.map((pos) => { const risk = riskByMarket.get(normalizeSymbolKey(pos.market)); const ml = risk?.maxLeverage ?? null; return ml && ml > 0 ? 1 / (2 * ml) : 0.005; });
        const mmByIndex = positions.map((_, idx) => usesDynamicMmr ? notionalByIndex[idx] * mmrByIndex[idx] : 0);
        const totalMM = mmByIndex.reduce((acc, v) => acc + v, 0);
        return positions.map((pos, idx) => {
            const markPrice = toNumber(pos.mark_price ?? pos.entry_price);
            const size = toNumber(pos.size);
            const notional = size * markPrice;
            const symbol = parseSymbol(pos.market);
            const fundingRaw = pos.funding_usd;
            const fundingValue = fundingRaw == null ? null : roundUpToTwoDecimals(toNumber(fundingRaw));
            const pnlValue = toNumber(pos.unrealized_pnl);
            const pnlPercent = notional ? (pnlValue / Math.abs(notional)) * 100 : 0;
            const isPositive = pnlValue >= 0;
            const side = typeof pos.side === 'string' ? (pos.side.toLowerCase().includes('short') || pos.side.toLowerCase().includes('sell') ? 'short' : 'long') : size < 0 ? 'short' : 'long';
            const mmr = mmrByIndex[idx]; const mmValue = usesDynamicMmr ? mmByIndex[idx] : null;
            const entry = toNumber(pos.entry_price); const sizeAbs = Math.abs(size);
            const upnlOthers = totalUnrealized - pnlValue; const mmOthers = totalMM - mmByIndex[idx];
            const balanceAdjustedOthers = totalBalance + upnlOthers;
            const liqComputed = usesDynamicMmr && entry > 0 && sizeAbs > 0
                ? (side === 'long' ? (mmOthers - balanceAdjustedOthers + sizeAbs * entry) / (sizeAbs * (1 - mmr)) : (balanceAdjustedOthers + sizeAbs * entry - mmOthers) / (sizeAbs * (1 + mmr)))
                : null;
            const liqForDisplay = toNumber(pos.liquidation_price) > 0 ? pos.liquidation_price : (liqComputed && Number.isFinite(liqComputed) && liqComputed > 0 ? liqComputed : undefined);
            let leverage: string = '-';
            const backendLev = toNumber(pos.leverage);
            if (backendLev > 0) { leverage = `${backendLev.toFixed(1)}x`; } else { const liq = toNumber(liqForDisplay); if (entry > 0 && liq > 0) { const diff = side === 'long' ? entry - liq : liq - entry; if (diff > 0) leverage = `${(entry / diff).toFixed(1)}x`; } }
            return {
                id: `arb-b-${pos.market}-${idx}`, market: pos.market, side, leverage,
                sizeValue: size, markPriceValue: markPrice,
                size: { token: formatAmount(size, 4), symbol, usd: formatAmount(Math.abs(notional), 2) },
                entryPrice: formatPrice(pos.entry_price), oraclePrice: formatPrice(pos.mark_price),
                pnl: { value: `${isPositive ? '+' : ''}${formatAmount(pnlValue, 2)}`, percent: `${isPositive ? '+' : ''}${pnlPercent.toFixed(2)}%`, isPositive },
                liqPrice: formatPrice(liqForDisplay),
                funding: fundingValue === null ? '-' : `${fundingValue >= 0 ? '+' : ''}${formatAmount(fundingValue, 2)}`,
                mm: mmValue && mmValue > 0 ? `$${formatAmount(mmValue, 2)}` : '-',
                tpSl: null,
                exchangeLogo: arbSecondExchange.logoFile,
                exchangeName: arbSecondExchange.name,
                exchangeId: arbSecondExchange.id,
                credentialId: arbSecondCredentialId ?? undefined,
            } as Position;
        });
    }, [arbSecondSnapshotQuery.data, arbSecondExchange, arbSecondMarketsQuery.data, arbSecondMarginModel, arbSecondCredentialId]);

    const snapshotPositions: Position[] = useMemo(() => {
        if (arbitrageMode && arbSecondExchange) {
            return [...primaryPositions, ...arbSecondPositions];
        }
        return primaryPositions;
    }, [arbitrageMode, arbSecondExchange, primaryPositions, arbSecondPositions]);

    useEffect(() => {
        setMarketClosePendingKeys((prev) => {
            if (prev.size === 0) return prev;
            const activeKeys = new Set(snapshotPositions.map((row) => getPositionPendingKey(row)));
            const next = new Set<string>();
            prev.forEach((key) => {
                if (activeKeys.has(key)) next.add(key);
            });
            return next.size === prev.size ? prev : next;
        });
    }, [snapshotPositions]);

    useEffect(() => {
        setLimitPendingKeys((prev) => {
            if (prev.size === 0) return prev;
            const activeKeys = new Set(snapshotPositions.map((row) => getPositionPendingKey(row)));
            const next = new Set<string>();
            prev.forEach((key) => {
                if (activeKeys.has(key)) next.add(key);
            });
            return next.size === prev.size ? prev : next;
        });
    }, [snapshotPositions]);

    useEffect(() => {
        setReversePendingKeys((prev) => {
            if (prev.size === 0) return prev;
            const activeKeys = new Set(snapshotPositions.map((row) => getPositionPendingKey(row)));
            const next = new Set<string>();
            prev.forEach((key) => {
                if (activeKeys.has(key)) next.add(key);
            });
            return next.size === prev.size ? prev : next;
        });
    }, [snapshotPositions]);

    useEffect(() => {
        setMarketClosePendingKeys(new Set());
        setLimitPendingKeys(new Set());
        limitInFlightRef.current.clear();
        setReversePendingKeys(new Set());
        reverseInFlightRef.current.clear();
    }, [credentialId]);

    const resolveExchangeInfo = (
        exchangeSlug?: string | null,
        fallback?: ExchangeAccount | null,
    ): { id: string; name: string; logo?: string } => {
        const slug = exchangeSlug || fallback?.id || activeExchange.id;
        const candidates = [activeExchange, arbSecondExchange, ...arbitrageExchanges].filter(
            (value): value is ExchangeAccount => Boolean(value),
        );
        const matched = candidates.find((item) => item.id === slug) || fallback || activeExchange;
        return {
            id: slug,
            name: matched.name || slug,
            logo: matched.logoFile,
        };
    };

    const formatStatusLabel = (status: string | null | undefined): string => {
        const raw = String(status || '').trim().toLowerCase();
        if (!raw) return '-';
        return raw.charAt(0).toUpperCase() + raw.slice(1);
    };

    const openOrdersFromApi: OpenOrder[] = useMemo(() => {
        if (!effectiveOpenOrdersData?.ok) return [];
        const items = (effectiveOpenOrdersData.items || []).filter(
            (order): order is BackendOrder => Boolean(order && typeof order === 'object'),
        );
        return items.map((order, idx) => {
            const market = typeof order.market === 'string' ? order.market : '';
            const price = toNumber(order.price ?? 0);
            const totalSize = toNumber(order.size ?? 0);
            const filledSize = toNumber(order.filled_size ?? order.filledSize ?? 0);
            const symbol = parseSymbol(market);
            const notionalTotal = price * totalSize;
            const notionalFilled = price * filledSize;
            const side = String(order.side || '').toLowerCase();
            const isLong = side === 'buy';
            const orderType = String(order.order_type ?? order.orderType ?? '').toUpperCase();
            const reduceOnly = Boolean(order.reduce_only ?? order.reduceOnly);
            const createdAt = formatTimestamp(order.created_at);
            const exchange = resolveExchangeInfo(order.exchange_slug, activeExchange);

            return {
                id: order.id || `${market}-${idx}`,
                market,
                type: orderType || 'LIMIT',
                direction: isLong ? 'Buy' : 'Sell',
                directionType: isLong ? 'long' : 'short',
                filled: {
                    token: formatAmount(filledSize, 4),
                    symbol,
                    usd: formatAmount(notionalFilled, 2),
                },
                total: {
                    token: formatAmount(totalSize, 4),
                    symbol,
                    usd: formatAmount(notionalTotal, 2),
                },
                price: formatPrice(price),
                reduceOnly: reduceOnly ? 'Yes' : 'No',
                trigger: '-',
                time: createdAt,
                expires: '-',
                exchangeLogo: exchange.logo,
                exchangeName: exchange.name,
                exchangeId: exchange.id,
            };
        });
    }, [effectiveOpenOrdersData, activeExchange, arbSecondExchange, arbitrageExchanges]);

    // Second exchange open orders (arb mode)
    const arbSecondOpenOrders: OpenOrder[] = useMemo(() => {
        if (!arbSecondExchange || !arbSecondOrdersQuery.data?.ok) return [];
        const items = (arbSecondOrdersQuery.data.items || []).filter(
            (order): order is BackendOrder => Boolean(order && typeof order === 'object'),
        );
        return items.map((order, idx) => {
            const market = typeof order.market === 'string' ? order.market : '';
            const price = toNumber(order.price ?? 0);
            const totalSize = toNumber(order.size ?? 0);
            const filledSize = toNumber(order.filled_size ?? order.filledSize ?? 0);
            const symbol = parseSymbol(market);
            const side = String(order.side || '').toLowerCase();
            const isLong = side === 'buy';
            const exchange = resolveExchangeInfo(order.exchange_slug, arbSecondExchange);
            return {
                id: order.id || `arb-b-${market}-${idx}`,
                market,
                type: String(order.order_type ?? order.orderType ?? '').toUpperCase() || 'LIMIT',
                direction: isLong ? 'Buy' : 'Sell',
                directionType: (isLong ? 'long' : 'short') as 'long' | 'short',
                filled: { token: formatAmount(filledSize, 4), symbol, usd: formatAmount(price * filledSize, 2) },
                total: { token: formatAmount(totalSize, 4), symbol, usd: formatAmount(price * totalSize, 2) },
                price: formatPrice(price),
                reduceOnly: Boolean(order.reduce_only ?? order.reduceOnly) ? 'Yes' : 'No',
                trigger: '-',
                time: formatTimestamp(order.created_at),
                expires: '-',
                exchangeLogo: exchange.logo,
                exchangeName: exchange.name,
                exchangeId: exchange.id,
            };
        });
    }, [arbSecondOrdersQuery.data, arbSecondExchange, activeExchange, arbitrageExchanges]);

    const handleCancelOrder = async (row: OpenOrder) => {
        const orderId = row.id;
        if (!credentialId) {
            setCancelError('Connect an API key to cancel orders.');
            return;
        }
        setCancelError(null);
        setCancelingOrderId(orderId);
        try {
            const response = await requestWithAuth<{ ok?: boolean; reason?: string }>(
                `/api/v1/accounts/${credentialId}/orders/cancel?order_id=${encodeURIComponent(orderId)}`,
                { method: 'POST' },
            );
            if (!response.ok) {
                const message = response.reason || 'Failed to cancel order.';
                setCancelError(message);
                showTerminalError('Failed to cancel order', message);
            } else {
                showTerminalSuccess(
                    buildTerminalToastTitle('Order canceled', row.exchangeName),
                    formatTradeToastDescription({
                        market: row.market,
                        side: row.directionType === 'long' ? 'buy' : 'sell',
                        size: row.total.token,
                        price: row.price,
                        orderType: row.type,
                        reduceOnly: row.reduceOnly === 'Yes',
                    }),
                );
                refreshAfterTrade(credentialId);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to cancel order.';
            setCancelError(message);
            showTerminalError('Failed to cancel order', message);
        } finally {
            setCancelingOrderId(null);
        }
    };

    const handleCancelAll = async () => {
        if (!credentialId) {
            setCancelError('Connect an API key to cancel orders.');
            return;
        }
        setCancelError(null);
        setCancelAllLoading(true);
        setCancelAllConfirmOpen(false);
        try {
            const response = await requestWithAuth<{ ok?: boolean; reason?: string }>(
                `/api/v1/accounts/${credentialId}/orders/cancel-all${marketParam ? `?market=${marketParam}` : ''}`,
                { method: 'POST' },
            );
            if (!response.ok) {
                const message = response.reason || 'Failed to cancel orders.';
                setCancelError(message);
                showTerminalError('Failed to cancel all orders', message);
            } else {
                const scope = marketParam
                    ? `${currentData.openOrders.length} open orders for ${marketParam}`
                    : `${currentData.openOrders.length} open orders across all markets`;
                const exchangeScope =
                    arbitrageMode && arbSecondExchange
                        ? `${activeExchange.name} + ${arbSecondExchange.name}`
                        : activeExchange.name;
                showTerminalSuccess(
                    buildTerminalToastTitle('All open orders canceled', exchangeScope),
                    scope,
                );
                refreshAfterTrade(credentialId);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to cancel orders.';
            setCancelError(message);
            showTerminalError('Failed to cancel all orders', message);
        } finally {
            setCancelAllLoading(false);
        }
    };

    const mapTradeHistory = (
        response: TradesResponse | undefined,
        fallbackExchange: ExchangeAccount,
        rowPrefix: string,
    ): TradeHistory[] => {
        if (!response?.ok) return [];
        const items = (response.items || []).filter(
            (fill): fill is BackendFill => Boolean(fill && typeof fill === 'object'),
        );
        return items.map((fill, idx) => {
            const market = typeof fill.market === 'string' ? fill.market : '';
            const price = toNumber(fill.price ?? 0);
            const size = toNumber(fill.size ?? 0);
            const symbol = parseSymbol(market);
            const notional = price * size;
            const side = String(fill.side || '').toLowerCase();
            const isLong = side === 'buy';
            const feePaid = toNumber(fill.fee_paid ?? fill.feePaid ?? 0);
            const timestamp = formatTimestamp(fill.timestamp);
            const exchange = resolveExchangeInfo(fill.exchange_slug, fallbackExchange);
            const rowId = fill.id
                ? `${exchange.id}-${fill.id}`
                : `${rowPrefix}-${exchange.id}-${market}-${idx}`;

            return {
                id: rowId,
                market,
                type: 'Trade',
                direction: isLong ? 'Buy' : 'Sell',
                filledSize: {
                    token: formatAmount(size, 4),
                    symbol,
                    usd: formatAmount(notional, 2),
                },
                filledPrice: formatPrice(price),
                fees: feePaid ? `$${formatAmount(feePaid, 2)}` : '-',
                time: timestamp,
                exchangeLogo: exchange.logo,
                exchangeName: exchange.name,
                exchangeId: exchange.id,
            };
        });
    };

    // When HL WS is active, use fills from direct WS; otherwise use REST query
    const effectiveTradesData: TradesResponse | undefined = hlWsActive
        ? { ok: true, items: hlAccount?.fills as unknown as BackendFill[] }
        : tradesQuery.data;

    // When HL WS is active, use order updates from direct WS; otherwise use REST query
    const effectiveOrderHistoryData: OrdersResponse | undefined = hlWsActive
        ? {
            ok: true,
            items: hlAccount?.orderUpdates
                .filter((o) => {
                    const s = o.status.toLowerCase();
                    return s === 'filled' || s === 'canceled' || s === 'rejected';
                }) as unknown as BackendOrder[],
        }
        : orderHistoryQuery.data;

    const primaryTradeHistory = useMemo(
        () => mapTradeHistory(effectiveTradesData, activeExchange, 'primary-trade'),
        [effectiveTradesData, activeExchange, arbSecondExchange, arbitrageExchanges],
    );

    const arbSecondTradeHistory = useMemo(
        () =>
            arbSecondExchange
                ? mapTradeHistory(
                    arbSecondTradesQuery.data,
                    arbSecondExchange,
                    'arb-second-trade',
                )
                : [],
        [arbSecondTradesQuery.data, arbSecondExchange, activeExchange, arbitrageExchanges],
    );

    const tradeHistoryFromApi = useMemo(() => {
        if (arbitrageMode && arbSecondExchange) {
            return [...primaryTradeHistory, ...arbSecondTradeHistory];
        }
        return primaryTradeHistory;
    }, [arbitrageMode, arbSecondExchange, primaryTradeHistory, arbSecondTradeHistory]);

    const mapOrderHistory = (
        response: OrdersResponse | undefined,
        fallbackExchange: ExchangeAccount,
        rowPrefix: string,
    ): OrderHistory[] => {
        if (!response?.ok) return [];
        const items = (response.items || []).filter(
            (order): order is BackendOrder => Boolean(order && typeof order === 'object'),
        );
        return items.map((order, idx) => {
            const market = typeof order.market === 'string' ? order.market : '';
            const price = toNumber(order.price ?? 0);
            const totalSize = toNumber(order.size ?? 0);
            const filledSize = toNumber(order.filled_size ?? order.filledSize ?? 0);
            const symbol = parseSymbol(market);
            const side = String(order.side || '').toLowerCase();
            const isLong = side === 'buy';
            const exchange = resolveExchangeInfo(order.exchange_slug, fallbackExchange);
            const rowId = order.id
                ? `${exchange.id}-${order.id}`
                : `${rowPrefix}-${exchange.id}-${market}-${idx}`;
            return {
                id: rowId,
                market,
                type: String(order.order_type ?? order.orderType ?? '').toUpperCase() || 'LIMIT',
                direction: isLong ? 'Buy' : 'Sell',
                filled: {
                    token: formatAmount(filledSize, 4),
                    symbol,
                    usd: formatAmount(price * filledSize, 2),
                },
                total: {
                    token: formatAmount(totalSize, 4),
                    symbol,
                    usd: formatAmount(price * totalSize, 2),
                },
                price: formatPrice(price),
                reduceOnly: Boolean(order.reduce_only ?? order.reduceOnly) ? 'Yes' : 'No',
                status: formatStatusLabel(order.status),
                time: formatTimestamp(order.updated_at ?? order.created_at),
                exchangeLogo: exchange.logo,
                exchangeName: exchange.name,
                exchangeId: exchange.id,
            };
        });
    };

    const primaryOrderHistory = useMemo(
        () => mapOrderHistory(effectiveOrderHistoryData, activeExchange, 'primary-order-history'),
        [effectiveOrderHistoryData, activeExchange, arbSecondExchange, arbitrageExchanges],
    );

    const arbSecondOrderHistory = useMemo(
        () =>
            arbSecondExchange
                ? mapOrderHistory(
                    arbSecondOrderHistoryQuery.data,
                    arbSecondExchange,
                    'arb-second-order-history',
                )
                : [],
        [arbSecondOrderHistoryQuery.data, arbSecondExchange, activeExchange, arbitrageExchanges],
    );

    const orderHistoryFromApi = useMemo(() => {
        if (arbitrageMode && arbSecondExchange) {
            return [...primaryOrderHistory, ...arbSecondOrderHistory];
        }
        return primaryOrderHistory;
    }, [arbitrageMode, arbSecondExchange, primaryOrderHistory, arbSecondOrderHistory]);

    const mergedOpenOrders = useMemo(() => {
        if (arbitrageMode && arbSecondExchange) {
            return [...openOrdersFromApi, ...arbSecondOpenOrders];
        }
        return openOrdersFromApi;
    }, [arbitrageMode, arbSecondExchange, openOrdersFromApi, arbSecondOpenOrders]);

    const gridTypes = ['range_grid', 'spread_grid', 'grid', 'grid_v2'];
    const nonGridStrategies = useMemo(() => normalizedStrategies.filter(s => !gridTypes.includes(s.strategyType || '')), [normalizedStrategies]);
    const gridStrategies = useMemo(() => normalizedStrategies.filter(s => gridTypes.includes(s.strategyType || '')), [normalizedStrategies]);

    const snapshotData = useMemo(() => ({
        strategies: nonGridStrategies,
        grids: gridStrategies,
        positions: snapshotPositions,
        openOrders: mergedOpenOrders,
        orderHistory: orderHistoryFromApi,
        tradeHistory: tradeHistoryFromApi,
        pnl: [] as PnL[],
    }), [nonGridStrategies, gridStrategies, snapshotPositions, mergedOpenOrders, orderHistoryFromApi, tradeHistoryFromApi]);

    // 1. Select Data Source
    const currentData = snapshotData;

    // 2. Real-time Price Subscription for Positions - USE ORDERBOOK LIKE TradeOrderbook.tsx
    // Stable key: only changes when the set of (exchange, symbol) pairs changes
    const positionSubKey = useMemo(() => {
        return currentData.positions
            .map(pos => {
                const symbol = pos.market;
                const exchangeId = pos.exchangeId || activeExchange.id;
                return `${exchangeId}:${symbol}`;
            })
            .sort()
            .join(',');
    }, [currentData.positions, activeExchange.id]);

    useEffect(() => {
        const subs: { exchange: string; uid: string }[] = [];

        currentData.positions.forEach(pos => {
            const symbol = pos.market;

            // In arb mode, use the position's own exchange; otherwise use activeExchange
            const exchangeId = pos.exchangeId || activeExchange.id;

            // SUBSCRIBE TO ORDERBOOK INSTEAD OF TICKER - SAME AS TradeOrderbook.tsx
            const uid = ExtendedDatafeed.subscribeOrderbook(exchangeId, symbol, (orderbook: Orderbook) => {
                // Calculate mid price from best bid and ask
                const bestBid = orderbook.bids?.[0]?.price || 0;
                const bestAsk = orderbook.asks?.[0]?.price || 0;
                const midPrice = (bestBid && bestAsk) ? (bestBid + bestAsk) / 2 : (bestBid || bestAsk || 0);

                const priceKey = pos.exchangeId ? `${pos.exchangeId}:${pos.market}` : pos.market;
                setPrices(prev => ({ ...prev, [priceKey]: midPrice }));
            });
            subs.push({ exchange: exchangeId, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [positionSubKey]); // only re-sub when actual position set changes

    const getPriceKey = (row: Position) => row.exchangeId ? `${row.exchangeId}:${row.market}` : row.market;

    // Helper to render dual-row cells (Value + SubValue)
    const renderDualRow = (top: string, bottom: string, bottomClass: string = "text-muted-foreground") => (
        <div className="flex flex-col">
            <span className="text-foreground font-medium">{top}</span>
            <span className={`text-2xs ${bottomClass}`}>{bottom}</span>
        </div>
    );

    // Direction Badge
    const renderDirection = (direction: string, type: 'long' | 'short' | string) => {
        const isLong = type.toLowerCase().includes('long') || direction.toLowerCase().includes('buy');
        const isShort = type.toLowerCase().includes('short') || direction.toLowerCase().includes('sell');

        let colorClass = "text-muted-foreground bg-card";
        if (isLong) colorClass = "text-long bg-long/20";
        if (isShort) colorClass = "text-short bg-short/20";

        return (
            <span className={`${colorClass} px-1.5 py-0.5 rounded-lg text-2xs font-medium`}>
                {direction}
            </span>
        );
    };

    const renderMarketCell = (row: {
        market: string;
        exchangeId?: string;
        exchangeLogo?: string;
        exchangeName?: string;
    }) => (
        <div className="flex items-center gap-1.5 min-w-0">
            {arbitrageMode && row.exchangeId && (() => {
                const isA = arbitrageExchanges[0]?.id === row.exchangeId;
                const badgeColor = arbColors ? (isA ? arbColors.colorA : arbColors.colorB) : 'text-accent-yellow';
                return <span className={`text-3xs font-bold shrink-0 ${badgeColor}`}>{isA ? 'A' : 'B'}</span>;
            })()}
            <span className="truncate">{row.market}</span>
        </div>
    );

    const renderExchangeCell = (row: {
        exchangeId?: string;
        exchangeLogo?: string;
        exchangeName?: string;
    }) => (
        <div className="flex items-center gap-1.5 min-w-0">
            {row.exchangeLogo && (
                <img src={row.exchangeLogo} alt={row.exchangeName || row.exchangeId || ''} className="w-4 h-4 rounded-full shrink-0" title={row.exchangeName || row.exchangeId || ''} />
            )}
            <span className="truncate text-muted-foreground">{row.exchangeName || row.exchangeId || '-'}</span>
        </div>
    );

    // Columns Configuration
    const columns = {
        strategies: [
            {
                header: 'Strategy Name',
                accessor: 'name',
                width: 'minmax(240px, 1.75fr)',
                className: 'text-foreground font-medium',
                render: (row: Strategy) => {
                    const st = row.strategyType;
                    const algoTypes: Record<string, string> = {
                        twap: 'TWAP', vwap: 'VWAP', chase: 'CHASE', scale: 'SCALE', delta_neutral: 'DN',
                    };
                    const badge = st && algoTypes[st];
                    return (
                        <div className="flex items-center gap-1.5">
                            {badge && (
                                <span className="text-3xs font-bold px-1 py-0.5 rounded bg-primary/15 text-primary shrink-0">{badge}</span>
                            )}
                            <span className="truncate">{row.name}</span>
                        </div>
                    );
                },
            },
            {
                header: 'Status',
                accessor: 'status',
                width: 'minmax(110px, 0.75fr)',
                render: (row: Strategy) => {
                    const isRunning = row.status === 'Running' && !row.errorMessage;
                    const isError = !!row.errorMessage;
                    const isStopped = row.status === 'Stopped' && !row.errorMessage;
                    const textColor = isRunning ? 'text-long bg-long/20' : (isError || isStopped) ? 'text-short bg-short/20' : 'text-muted-foreground bg-accent';
                    const dotColor = isRunning ? 'bg-long' : (isError || isStopped) ? 'bg-short' : 'bg-muted-foreground';
                    return (
                        <div className="flex flex-col">
                            <span className={`${textColor} px-1.5 py-0.5 rounded-xl text-2xs font-medium flex items-center gap-1 w-fit`}>
                                <div className={`w-1.5 h-1.5 rounded-full ${dotColor}`}></div>
                                {row.status}
                            </span>
                            {row.errorMessage && (
                                <span className="text-2xs text-short mt-1 max-w-[220px] truncate" title={row.errorMessage}>
                                    {row.errorMessage}
                                </span>
                            )}
                        </div>
                    );
                }
            },
            { header: 'Market', accessor: 'market', className: 'text-foreground' },
            {
                header: 'Inventory (OI)',
                accessor: 'inventory',
                render: (row: Strategy) => renderDualRow(`${row.inventory.token} ${row.inventory.symbol}`, `$${row.inventory.usd}`)
            },
            {
                header: 'Total P&L',
                accessor: 'pnl',
                render: (row: Strategy) => (
                    <div className="flex flex-col font-medium">
                        <span className={`font-medium ${row.pnl.isPositive ? 'text-long' : 'text-short'}`}>
                            {row.pnl.value}
                        </span>
                        <span className={` text-2xs px-1 rounded-xl w-fit mt-0.5 ${row.pnl.isPositive ? 'text-long bg-long/10' : 'text-short bg-short/10'}`}>
                            {row.pnl.percent}
                        </span>
                    </div>
                )
            },
            {
                header: 'Volume / Progress',
                accessor: 'volume',
                render: (row: Strategy) => {
                    const rs = row.runtimeState;
                    const st = row.strategyType;
                    if (!rs || !st) return <span className="text-foreground">{row.volume}</span>;

                    const algoTypes = ['twap', 'vwap', 'chase', 'scale', 'delta_neutral'];
                    if (!algoTypes.includes(st)) return <span className="text-foreground">{row.volume}</span>;

                    const safeNumber = (value: unknown): number => {
                        const n = typeof value === 'number' ? value : parseFloat(String(value ?? '0'));
                        return Number.isFinite(n) ? n : 0;
                    };
                    const clampPct = (value: number) => Math.max(0, Math.min(100, value));

                    const reportedFillPct = safeNumber(rs.fill_pct);
                    const filledQtyNum = safeNumber(rs.filled_qty);
                    const totalQtyNum = safeNumber(rs.total_qty);
                    const qtyFillPct = totalQtyNum > 0 ? (filledQtyNum / totalQtyNum) * 100 : 0;

                    const currentSlice = safeNumber(rs.current_slice);
                    const totalSlices = safeNumber(rs.total_slices);
                    const slicePct = totalSlices > 0 ? (currentSlice / totalSlices) * 100 : 0;

                    // TWAP/VWAP completion should track schedule progress (slice count),
                    // while still showing real filled amount beside it.
                    const displayPct = st === 'twap' || st === 'vwap'
                        ? clampPct(Math.max(slicePct, reportedFillPct, qtyFillPct))
                        : clampPct(Math.max(reportedFillPct, qtyFillPct));

                    // Progress bar + percentage
                    const label = st === 'twap' || st === 'vwap'
                        ? `${rs.current_slice ?? '?'}/${rs.total_slices ?? '?'} slices`
                        : st === 'chase'
                            ? `${rs.num_chases ?? 0} chases`
                            : st === 'scale'
                                ? `${rs.num_fills ?? 0}/${rs.num_orders ?? '?'} orders`
                                : st === 'delta_neutral'
                                    ? `${(rs.leg_a as any)?.status ?? '?'} / ${(rs.leg_b as any)?.status ?? '?'}`
                                    : '';

                    return (
                        <div className="flex flex-col gap-1 min-w-[100px]">
                            <div className="flex items-center justify-between text-2xs">
                                <span className="text-foreground font-medium">{displayPct.toFixed(1)}%</span>
                                <span className="text-muted-foreground">{filledQtyNum.toFixed(4)}/{totalQtyNum.toFixed(4)}</span>
                            </div>
                            <div className="w-full h-1.5 bg-border rounded-full overflow-hidden">
                                <div
                                    className="h-full bg-primary rounded-full transition-all duration-300"
                                    style={{ width: `${displayPct}%` }}
                                />
                            </div>
                            <span className="text-3xs text-muted-foreground">{label}</span>
                        </div>
                    );
                },
            },
            { header: 'CPM', accessor: 'cpm', className: 'text-foreground', width: 'minmax(72px, 0.55fr)' },
            {
                header: 'Uptime / Info',
                accessor: 'uptime',
                render: (row: Strategy) => {
                    const rs = row.runtimeState;
                    const st = row.strategyType;
                    if (!rs || !st) return <span className="text-muted-foreground">{row.uptime}</span>;

                    const vwapPrice = parseFloat(String(rs.vwap_price ?? '0'));
                    const vwapStr = vwapPrice > 0 ? `VWAP: $${vwapPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : '';

                    if (st === 'twap' || st === 'vwap') {
                        const remaining = parseInt(String(rs.time_remaining ?? '0'), 10);
                        const mins = Math.floor(remaining / 60);
                        const secs = remaining % 60;
                        return (
                            <div className="flex flex-col">
                                <span className="text-muted-foreground">{row.uptime}</span>
                                <span className="text-3xs text-primary">{mins > 0 ? `${mins}m ${secs}s left` : `${secs}s left`}</span>
                                {vwapStr && <span className="text-3xs text-muted-foreground">{vwapStr}</span>}
                            </div>
                        );
                    }
                    if (st === 'chase') {
                        const devBps = parseFloat(String(rs.deviation_bps ?? '0'));
                        const maxDevBps = parseFloat(String(rs.max_deviation_bps ?? '0'));
                        const orderPrice = String(rs.current_order_price ?? '—');
                        return (
                            <div className="flex flex-col">
                                <span className="text-muted-foreground">{row.uptime}</span>
                                <span className="text-3xs text-muted-foreground">Dev: {devBps.toFixed(1)}/{maxDevBps}bps</span>
                                <span className="text-3xs text-muted-foreground">@ {orderPrice}</span>
                            </div>
                        );
                    }
                    if (st === 'scale') {
                        return (
                            <div className="flex flex-col">
                                <span className="text-muted-foreground">{row.uptime}</span>
                                {vwapStr && <span className="text-3xs text-muted-foreground">{vwapStr}</span>}
                            </div>
                        );
                    }
                    return <span className="text-muted-foreground">{row.uptime}</span>;
                },
            },
            {
                header: '',
                accessor: 'delete',
                width: '40px',
                render: (row: Strategy) => (
                    <Button
                        onClick={() => handleQuickDelete(row)}
                        disabled={strategyActionId === row.id}
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground hover:text-short hover:bg-short/10"
                        aria-label="Delete strategy"
                    >
                        <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                )
            },
            {
                header: 'Actions',
                accessor: 'actions',
                width: 'minmax(80px, 0.7fr)',
                render: (row: Strategy) => (
                    <div className="flex items-center gap-2">
                        {row.status === 'Running' ? (
                            <Button
                                onClick={() => handleStrategyStop(row)}
                                disabled={strategyActionId === row.id}
                                className="h-7 px-2 py-1 bg-short/10 hover:bg-short/20 text-short rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {strategyActionId === row.id ? 'Stopping...' : 'Stop'}
                            </Button>
                        ) : (
                            <Button
                                onClick={() => handleStrategyResume(row)}
                                disabled={strategyActionId === row.id}
                                className="h-7 px-2 py-1 bg-long/10 hover:bg-long/20 text-long rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {strategyActionId === row.id ? 'Starting...' : 'Resume'}
                            </Button>
                        )}
                    </div>
                )
            }
        ],
        grids: [
            {
                header: 'Name',
                accessor: 'name',
                className: 'text-foreground font-medium',
                render: (row: Strategy) => {
                    const typeLabels: Record<string, string> = { range_grid: 'RG', spread_grid: 'SG', grid: 'G', grid_v2: 'G2' };
                    const badge = row.strategyType ? typeLabels[row.strategyType] : null;
                    return (
                        <div className="flex items-center gap-1.5">
                            {badge && <span className="text-3xs font-bold px-1 py-0.5 rounded bg-primary/15 text-primary shrink-0">{badge}</span>}
                            <span className="truncate">{row.name}</span>
                        </div>
                    );
                },
            },
            {
                header: 'Status',
                accessor: 'status',
                render: (row: Strategy) => {
                    const isRunning = row.status === 'Running' && !row.errorMessage;
                    const isError = !!row.errorMessage;
                    const isStopped = row.status === 'Stopped' && !row.errorMessage;
                    const textColor = isRunning ? 'text-long bg-long/20' : (isError || isStopped) ? 'text-short bg-short/20' : 'text-muted-foreground bg-accent';
                    const dotColor = isRunning ? 'bg-long' : (isError || isStopped) ? 'bg-short' : 'bg-muted-foreground';
                    return (
                        <span className={`${textColor} px-1.5 py-0.5 rounded-xl text-2xs font-medium flex items-center gap-1 w-fit`}>
                            <div className={`w-1.5 h-1.5 rounded-full ${dotColor}`}></div>
                            {row.status}
                        </span>
                    );
                }
            },
            { header: 'Market', accessor: 'market', className: 'text-foreground' },
            {
                header: 'Mode',
                accessor: 'direction',
                width: '90px',
                render: (row: Strategy) => {
                    const cfg = row.config || {};
                    if (row.strategyType === 'spread_grid') {
                        const bps = Number(cfg.spacing_bps ?? 0);
                        if (bps === -1) return <span className="text-sky-400 bg-sky-500/20 px-1.5 py-0.5 rounded-lg text-2xs font-medium">BBA</span>;
                        if (bps === -2) return <span className="text-orange-400 bg-orange-500/20 px-1.5 py-0.5 rounded-lg text-2xs font-medium">Taker</span>;
                        return <span className="text-foreground bg-accent px-1.5 py-0.5 rounded-lg text-2xs font-medium">{bps}bps</span>;
                    }
                    const dir = String(cfg.direction || 'RANGE').toUpperCase();
                    const color = dir === 'LONG' ? 'text-long bg-long/20' : dir === 'SHORT' ? 'text-short bg-short/20' : 'text-muted-foreground bg-accent';
                    return <span className={`${color} px-1.5 py-0.5 rounded-lg text-2xs font-medium`}>{dir}</span>;
                },
            },
            {
                header: 'Range',
                accessor: 'range',
                render: (row: Strategy) => {
                    const cfg = row.config || {};
                    const low = cfg.lower_price;
                    const high = cfg.upper_price;
                    if (!low && !high) return <span className="text-muted-foreground">—</span>;
                    return (
                        <div className="flex flex-col">
                            <span className="text-foreground text-2xs">${Number(low).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
                            <span className="text-foreground text-2xs">${Number(high).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
                        </div>
                    );
                },
            },
            {
                header: 'Stop Loss',
                accessor: 'stopLoss',
                render: (row: Strategy) => {
                    const cfg = row.config || {};
                    const slLow = cfg.stop_loss_lower;
                    const slHigh = cfg.stop_loss_upper;
                    const sessionSl = cfg.session_stop_loss_usd;
                    if (!slLow && !slHigh && !sessionSl) return <span className="text-muted-foreground">—</span>;
                    if (sessionSl && !slLow && !slHigh) {
                        return <span className="text-short">-${Number(sessionSl).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>;
                    }
                    return (
                        <div className="flex flex-col">
                            {slLow != null && <span className="text-short text-2xs">${Number(slLow).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>}
                            {slHigh != null && <span className="text-short text-2xs">${Number(slHigh).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>}
                        </div>
                    );
                },
            },
            {
                header: 'Margin',
                accessor: 'margin',
                render: (row: Strategy) => {
                    const cfg = row.config || {};
                    const margin = cfg.margin ?? cfg.margin_budget;
                    if (!margin) return <span className="text-muted-foreground">—</span>;
                    return <span className="text-foreground">${Number(margin).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>;
                },
            },
            {
                header: 'Leverage',
                accessor: 'leverage',
                render: (row: Strategy) => {
                    const cfg = row.config || {};
                    const lev = cfg.leverage;
                    if (!lev) return <span className="text-muted-foreground">—</span>;
                    return <span className="text-foreground">{Number(lev)}x</span>;
                },
            },
            {
                header: 'Total P&L',
                accessor: 'pnl',
                render: (row: Strategy) => (
                    <div className="flex flex-col font-medium">
                        <span className={`font-medium ${row.pnl.isPositive ? 'text-long' : 'text-short'}`}>{row.pnl.value}</span>
                        <span className={`text-2xs px-1 rounded-xl w-fit mt-0.5 ${row.pnl.isPositive ? 'text-long bg-long/10' : 'text-short bg-short/10'}`}>{row.pnl.percent}</span>
                    </div>
                )
            },
            { header: 'Volume', accessor: 'volume', className: 'text-foreground' },
            { header: 'CPM', accessor: 'cpm', className: 'text-foreground' },
            {
                header: 'Exposure',
                accessor: 'exposure',
                render: (row: Strategy) => {
                    const rs = row.runtimeState || {};
                    const pos = Number(rs.position ?? rs.net_position ?? 0);
                    const entry = Number(rs.avg_entry ?? rs.avg_entry_price ?? 0);
                    if (!pos) return <span className="text-muted-foreground">—</span>;
                    const isLong = pos > 0;
                    const notional = Math.abs(pos) * (entry || 1);
                    return (
                        <div className="flex flex-col">
                            <span className={isLong ? 'text-long' : 'text-short'}>{pos > 0 ? '+' : ''}{pos.toFixed(4)}</span>
                            {entry > 0 && <span className="text-2xs text-muted-foreground">${notional.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>}
                        </div>
                    );
                },
            },
            {
                header: 'Fees',
                accessor: 'fees',
                render: (row: Strategy) => {
                    const rs = row.runtimeState || {};
                    const fees = Number(rs.total_fees ?? 0);
                    if (!fees) return <span className="text-muted-foreground">—</span>;
                    return <span className="text-short">-${fees.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>;
                },
            },
            {
                header: '',
                accessor: 'delete',
                width: '40px',
                render: (row: Strategy) => (
                    <Button
                        onClick={() => handleQuickDelete(row)}
                        disabled={strategyActionId === row.id}
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground hover:text-short hover:bg-short/10"
                        aria-label="Delete strategy"
                    >
                        <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                )
            },
            {
                header: 'Actions',
                accessor: 'actions',
                width: 'minmax(110px, 0.8fr)',
                render: (row: Strategy) => (
                    <div className="flex items-center gap-2">
                        <Button
                            onClick={() => handleRepeat(row)}
                            variant="ghost"
                            size="icon-sm"
                            className="text-muted-foreground hover:text-primary hover:bg-primary/10"
                            title="Repeat"
                        >
                            <Repeat2 className="w-3.5 h-3.5" />
                        </Button>
                        {row.status === 'Running' ? (
                            <Button
                                onClick={() => handleStrategyStop(row)}
                                disabled={strategyActionId === row.id}
                                className="h-7 px-2 py-1 bg-short/10 hover:bg-short/20 text-short rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {strategyActionId === row.id ? 'Stopping...' : 'Stop'}
                            </Button>
                        ) : (
                            <Button
                                onClick={() => handleStrategyResume(row)}
                                disabled={strategyActionId === row.id}
                                className="h-7 px-2 py-1 bg-long/10 hover:bg-long/20 text-long rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {strategyActionId === row.id ? 'Starting...' : 'Resume'}
                            </Button>
                        )}
                    </div>
                )
            }
        ],
        positions: [
            {
                header: 'Market',
                accessor: 'market',
                className: 'text-foreground font-medium',
                width: 'minmax(220px, 1.8fr)',
                render: (row: Position) => {
                    const market = row.market;
                    const isLong = row.side === 'long';
                    const sideLabel = isLong ? 'Long' : 'Short';
                    const sideColor = isLong ? 'text-long bg-long/20' : 'text-short bg-short/20';
                    return (
                        <div className="flex items-center gap-1.5 min-w-0">
                            {arbitrageMode && row.exchangeId && (() => {
                                const isA = arbitrageExchanges[0]?.id === row.exchangeId;
                                const badgeColor = arbColors ? (isA ? arbColors.colorA : arbColors.colorB) : 'text-accent-yellow';
                                return <span className={`text-3xs font-bold shrink-0 ${badgeColor}`}>{isA ? 'A' : 'B'}</span>;
                            })()}
                            {arbitrageMode && row.exchangeLogo && (
                                <img src={row.exchangeLogo} alt={row.exchangeName || ''} className="w-4 h-4 rounded-full shrink-0" title={row.exchangeName} />
                            )}
                            {onSelectMarket ? (
                                <Button
                                    onClick={() => onSelectMarket(market)}
                                    variant="link"
                                    size="sm"
                                    className="h-auto px-0 text-foreground hover:text-primary underline-offset-4 hover:underline max-w-[140px] truncate"
                                >
                                    {market}
                                </Button>
                            ) : (
                                <span className="max-w-[140px] truncate">{market}</span>
                            )}
                            <span className={`${sideColor} px-1.5 py-0.5 rounded-lg text-2xs font-medium`}>{sideLabel}</span>
                            {row.leverage && row.leverage !== '-' && (
                                <span className="text-muted-foreground bg-card px-1.5 py-0.5 rounded-lg text-2xs font-medium">{row.leverage}</span>
                            )}
                        </div>
                    );
                }
            },
            {
                header: 'Size',
                accessor: 'size',
                sortKey: 'size',
                width: 'minmax(130px, 1.05fr)',
                render: (row: Position) => renderDualRow(`${row.size.token} ${row.size.symbol}`, `$${row.size.usd}`)
            },
            { header: 'Entry Price', accessor: 'entryPrice', className: 'text-foreground ' },
            {
                header: 'Mid Price',
                accessor: 'midPrice',
                className: 'text-foreground font-medium',
                render: (row: Position) => {
                    const price = prices[getPriceKey(row)];
                    return price ? price.toFixed(2) : <span className="animate-pulse">Loading...</span>;
                }
            },
            {
                header: 'P&L',
                accessor: 'pnl',
                sortKey: 'pnl',
                render: (row: Position) => {
                    const currentPrice = prices[getPriceKey(row)];
                    const entryPrice = parseFloat(row.entryPrice.replace(/,/g, ''));
                    const absSize = Math.abs(row.sizeValue ?? 0);

                    if (!currentPrice || isNaN(entryPrice) || !absSize) {
                        return <span className="text-muted-foreground text-xs">...</span>;
                    }

                    const priceDiff = row.side === 'short'
                        ? entryPrice - currentPrice
                        : currentPrice - entryPrice;
                    const pnlValue = priceDiff * absSize;
                    const invested = entryPrice * absSize;
                    const pnlPercent = invested ? (pnlValue / invested) * 100 : 0;

                    const isPositive = pnlValue >= 0;
                    const color = isPositive ? 'text-long' : 'text-short';
                    const bgColor = isPositive ? 'bg-long/10' : 'bg-short/10';

                    return (
                        <div className="flex flex-col font-medium">
                            <span className={`font-medium ${color}`}>
                                {pnlValue >= 0 ? '+' : ''}{pnlValue.toFixed(2)}
                            </span>
                            <span className={`text-2xs px-1 rounded-xl w-fit mt-0.5 ${color} ${bgColor}`}>
                                {pnlPercent >= 0 ? '+' : ''}{pnlPercent.toFixed(2)}%
                            </span>
                        </div>
                    );
                }
            },
            { header: 'Est. Liq. Price', accessor: 'liqPrice', className: 'text-accent-yellow ' },
            { header: 'Funding', accessor: 'funding', sortKey: 'funding', className: 'text-muted-foreground ' },
            {
                header: 'MM',
                accessor: 'mm',
                sortKey: 'mm',
                className: 'text-muted-foreground ',
                width: 'minmax(64px, 0.55fr)',
            },
            {
                header: 'TP/SL',
                accessor: 'tpSl',
                width: 'minmax(90px, 0.75fr)',
                render: (row: Position) => row.tpSl ? (
                    <Button
                        onClick={() => openTpSlModal(row)}
                        variant="ghost"
                        size="sm"
                        className="h-auto px-0 flex flex-col text-2xs font-medium hover:opacity-80"
                    >
                        <span className="text-long">TP: {row.tpSl.tp}</span>
                        <span className="text-short">SL: {row.tpSl.sl}</span>
                    </Button>
                ) : (
                    <Button
                        onClick={() => openTpSlModal(row)}
                        className="h-7 px-2 py-1 bg-primary/10 hover:bg-primary/20 text-primary hover:text-brand-300 rounded-lg text-2xs font-medium transition-colors"
                    >
                        Add+
                    </Button>
                )
            },
            {
                header: 'Close By',
                accessor: 'actions',
                width: 'minmax(220px, 1.9fr)',
                render: (row: Position) => {
                    const isMarketPending = marketClosePendingKeys.has(getPositionPendingKey(row));
                    const isLimitPending = limitPendingKeys.has(getPositionPendingKey(row));
                    const isReversePending = reversePendingKeys.has(getPositionPendingKey(row));
                    const isBusy = closeLoadingId === row.id || isMarketPending || isLimitPending || isReversePending;
                    return (
                        <div className="flex gap-1">
                            <Button
                                onClick={() => {
                                    const defaultPrice = getCloseLimitReferencePrice(row);
                                    setCancelError(null);
                                    setCloseConfirm({
                                        open: true,
                                        row,
                                        mode: 'limit',
                                        limitPrice: defaultPrice ? formatLimitPriceInputValue(defaultPrice) : '',
                                    });
                                }}
                                disabled={isBusy}
                                className="h-7 px-1.5 py-1 bg-accent hover:bg-accent rounded-lg text-2xs text-foreground transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {isLimitPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Limit'}
                            </Button>
                            <Button
                                onClick={() => {
                                    setCancelError(null);
                                    setCloseConfirm({
                                        open: true,
                                        row,
                                        mode: 'market',
                                        limitPrice: '',
                                    });
                                }}
                                disabled={isBusy}
                                className="h-7 px-1.5 py-1 bg-accent hover:bg-accent rounded-lg text-2xs text-foreground transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {isMarketPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Market'}
                            </Button>
                            <Button
                                onClick={() => setReverseConfirm({ open: true, row })}
                                disabled={isBusy}
                                className="h-7 px-1.5 py-1 bg-accent hover:bg-accent rounded-lg text-2xs text-foreground transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {isReversePending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Reverse'}
                            </Button>
                        </div>
                    );
                }
            }
        ],
        'open-orders': [
            {
                header: 'Market',
                accessor: 'market',
                className: 'text-foreground font-medium',
                render: arbitrageMode ? (row: OpenOrder) => (
                    <div className="flex items-center gap-1.5 min-w-0">
                        {row.exchangeId && (() => {
                            const isA = arbitrageExchanges[0]?.id === row.exchangeId;
                            const badgeColor = arbColors ? (isA ? arbColors.colorA : arbColors.colorB) : 'text-accent-yellow';
                            return <span className={`text-3xs font-bold shrink-0 ${badgeColor}`}>{isA ? 'A' : 'B'}</span>;
                        })()}
                        {row.exchangeLogo && <img src={row.exchangeLogo} alt={row.exchangeName || ''} className="w-4 h-4 rounded-full shrink-0" title={row.exchangeName} />}
                        <span className="truncate">{row.market}</span>
                    </div>
                ) : undefined,
            },
            { header: 'Type', accessor: 'type', className: 'text-muted-foreground' },
            {
                header: 'Direction',
                accessor: 'direction',
                render: (row: OpenOrder) => renderDirection(row.direction, row.directionType)
            },
            {
                header: 'Filled Size',
                accessor: 'filled',
                render: (row: OpenOrder) => renderDualRow(`${row.filled.token} ${row.filled.symbol}`, `$${row.filled.usd}`)
            },
            {
                header: 'Total Size',
                accessor: 'total',
                render: (row: OpenOrder) => renderDualRow(`${row.total.token} ${row.total.symbol}`, `$${row.total.usd}`)
            },
            { header: 'Order Price', accessor: 'price', className: 'text-foreground font-medium' },
            { header: 'Reduce Only', accessor: 'reduceOnly', className: 'text-muted-foreground text-center' },
            { header: 'Trigger Condition', accessor: 'trigger', className: 'text-muted-foreground text-center' },
            {
                header: 'Time',
                accessor: 'time',
                render: (row: OpenOrder) => renderDualRow(row.time.split(' ')[0], row.time.split(' ')[1] || '')
            },
            {
                header: 'Action',
                accessor: 'action',
                render: (row: OpenOrder) => (
                    <Button
                        onClick={() => handleCancelOrder(row)}
                        disabled={cancelingOrderId === row.id}
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 py-1 text-short hover:text-red-300 hover:bg-short/10 rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        {cancelingOrderId === row.id ? 'Canceling...' : 'Cancel'}
                    </Button>
                )
            }
        ],
        'order-history': [
            {
                header: 'Market',
                accessor: 'market',
                className: 'text-foreground font-medium',
                render: (row: OrderHistory) => renderMarketCell(row),
            },
            {
                header: 'Exchange',
                accessor: 'exchangeName',
                render: (row: OrderHistory) => renderExchangeCell(row),
            },
            { header: 'Type', accessor: 'type', className: 'text-muted-foreground' },
            {
                header: 'Direction',
                accessor: 'direction',
                render: (row: OrderHistory) => renderDirection(row.direction, row.direction)
            },
            {
                header: 'Filled Size',
                accessor: 'filled',
                render: (row: OrderHistory) => renderDualRow(`${row.filled.token} ${row.filled.symbol}`, row.filled.usd ? `$${row.filled.usd}` : '')
            },
            {
                header: 'Total Size',
                accessor: 'total',
                render: (row: OrderHistory) => renderDualRow(`${row.total.token} ${row.total.symbol}`, row.total.usd ? `$${row.total.usd}` : '')
            },
            { header: 'Order Price', accessor: 'price', className: 'text-foreground font-medium' },
            { header: 'Reduce Only', accessor: 'reduceOnly', className: 'text-muted-foreground text-center' },
            {
                header: 'Status',
                accessor: 'status',
                render: (row: OrderHistory) => {
                    let color = "text-muted-foreground";
                    if (row.status === 'Filled') color = "text-long";
                    if (row.status === 'Cancelled') color = "text-short";
                    return <span className={color}>{row.status}</span>;
                }
            },
            {
                header: 'Time',
                accessor: 'time',
                render: (row: OrderHistory) => renderDualRow(row.time.split(' ')[0], row.time.split(' ')[1] || '')
            },
        ],
        'trade-history': [
            {
                header: 'Market',
                accessor: 'market',
                className: 'text-foreground font-medium',
                render: (row: TradeHistory) => renderMarketCell(row),
            },
            {
                header: 'Exchange',
                accessor: 'exchangeName',
                render: (row: TradeHistory) => renderExchangeCell(row),
            },
            { header: 'Type', accessor: 'type', className: 'text-muted-foreground' },
            {
                header: 'Direction',
                accessor: 'direction',
                render: (row: TradeHistory) => renderDirection(row.direction, row.direction)
            },
            {
                header: 'Filled Size',
                accessor: 'filledSize',
                render: (row: TradeHistory) => renderDualRow(`${row.filledSize.token} ${row.filledSize.symbol}`, `$${row.filledSize.usd}`)
            },
            { header: 'Filled Price', accessor: 'filledPrice', className: 'text-foreground font-medium' },
            { header: 'Fees', accessor: 'fees', className: 'text-short ' },
            {
                header: 'Time',
                accessor: 'time',
                render: (row: TradeHistory) => renderDualRow(row.time.split(' ')[0], row.time.split(' ')[1] || '')
            },
        ],
        'pnl': [
            { header: 'Market', accessor: 'market', className: 'text-foreground font-medium' },
            {
                header: 'Direction',
                accessor: 'direction',
                render: (row: PnL) => renderDirection(row.direction, row.direction)
            },
            {
                header: 'Size',
                accessor: 'size',
                render: (row: PnL) => renderDualRow(`${row.size.token} ${row.size.symbol}`, `$${row.size.usd}`)
            },
            { header: 'Avg. Entry', accessor: 'avgEntry', className: 'text-foreground ' },
            { header: 'Avg. Exit', accessor: 'avgExit', className: 'text-foreground ' },
            {
                header: 'Closed P&L',
                accessor: 'closedPnl',
                render: (row: PnL) => (
                    <div className="flex flex-col font-medium">
                        <span className={`font-medium ${row.closedPnl.isPositive ? 'text-long' : 'text-short'}`}>
                            {row.closedPnl.value}
                        </span>
                        <span className={` text-2xs ${row.closedPnl.isPositive ? 'text-long' : 'text-short'}`}>
                            {row.closedPnl.percent}
                        </span>
                    </div>
                )
            },
            { header: 'Fees', accessor: 'fees', className: 'text-short ' },
            { header: 'Funding', accessor: 'funding', className: 'text-accent-yellow ' },
            { header: 'Duration', accessor: 'duration', className: 'text-muted-foreground ' },
            {
                header: 'Open Time',
                accessor: 'openTime',
                render: (row: PnL) => renderDualRow(row.openTime.split(' ')[0], row.openTime.split(' ')[1] || '')
            },
            {
                header: 'Close Time',
                accessor: 'closeTime',
                render: (row: PnL) => renderDualRow(row.closeTime.split(' ')[0], row.closeTime.split(' ')[1] || '')
            },
            {
                header: 'Action',
                accessor: 'action',
                render: () => (
                    <Button
                        variant="link"
                        size="sm"
                        className="h-auto px-0 text-primary hover:text-brand-300 text-2xs underline"
                    >
                        Details
                    </Button>
                )
            }
        ]
    };

    const getPositionPnlValue = (row: Position): number => {
        const currentPrice = prices[getPriceKey(row)];
        const entryPrice = parseFloat(row.entryPrice.replace(/,/g, ''));
        const absSize = Math.abs(row.sizeValue ?? 0);
        if (!currentPrice || isNaN(entryPrice) || !absSize) return 0;
        const priceDiff = row.side === 'short' ? entryPrice - currentPrice : currentPrice - entryPrice;
        return priceDiff * absSize;
    };

    const parseNumericString = (val: string): number => {
        const cleaned = val.replace(/[^0-9.\-]/g, '');
        const num = parseFloat(cleaned);
        return isNaN(num) ? 0 : num;
    };

    const handleSort = (key: string) => {
        setSortConfig(prev => {
            if (prev?.key === key) {
                if (prev.direction === 'desc') return { key, direction: 'asc' };
                return null; // third click clears sort
            }
            return { key, direction: 'desc' };
        });
    };

    const getActiveData = () => {
        switch (activePanel) {
            case 'strategies': return currentData.strategies;
            case 'grids': return currentData.grids;
            case 'positions': {
                if (allMarkets || !marketParamRaw) return currentData.positions;
                const key = normalizeSymbolKey(marketParamRaw);
                return currentData.positions.filter(p => normalizeSymbolKey(p.market) === key);
            }
            case 'open-orders': return currentData.openOrders;
            // For now share history or split it too if needed
            case 'order-history': return currentData.orderHistory;
            case 'trade-history': return currentData.tradeHistory;
            case 'pnl': return currentData.pnl;
            default: return [];
        }
    };

    const activeColumns = columns[activePanel as keyof typeof columns] || [];
    const rawActiveData = getActiveData();

    const activeData = useMemo(() => {
        if (activePanel !== 'positions' || !sortConfig) return rawActiveData;
        const sorted = [...rawActiveData] as Position[];
        const { key, direction } = sortConfig;
        sorted.sort((a, b) => {
            let aVal = 0, bVal = 0;
            switch (key) {
                case 'size':
                    aVal = parseFloat(a.size.usd.replace(/,/g, '')) || 0;
                    bVal = parseFloat(b.size.usd.replace(/,/g, '')) || 0;
                    break;
                case 'pnl':
                    aVal = getPositionPnlValue(a);
                    bVal = getPositionPnlValue(b);
                    break;
                case 'funding':
                    aVal = parseNumericString(a.funding);
                    bVal = parseNumericString(b.funding);
                    break;
                case 'mm':
                    aVal = parseNumericString(a.mm);
                    bVal = parseNumericString(b.mm);
                    break;
            }
            return direction === 'asc' ? aVal - bVal : bVal - aVal;
        });
        return sorted;
    }, [rawActiveData, sortConfig, activePanel, prices]);
    const showMissingCredentialState = activePanel === 'positions' && !credentialId;

    const filteredPositionsCount = (() => {
        if (allMarkets || !marketParamRaw) return currentData.positions.length;
        const key = normalizeSymbolKey(marketParamRaw);
        return currentData.positions.filter(p => normalizeSymbolKey(p.market) === key).length;
    })();

    // Tab configuration for TablePanel
    const tabs: TabConfig[] = [
        { id: 'strategies', label: 'Strategies', count: currentData.strategies.length },
        { id: 'grids', label: 'Grids', count: currentData.grids.length },
        { id: 'positions', label: 'Positions', count: filteredPositionsCount },
        { id: 'open-orders', label: 'Open Orders', count: currentData.openOrders.length },
        { id: 'order-history', label: 'Order History' },
        { id: 'trade-history', label: 'Trade History' },
        { id: 'pnl', label: 'PnL' }
    ];

    // Generate grid template based on column count
    const gridTemplate = activeColumns
        .map((col: any) => col.width || 'minmax(100px, 1fr)')
        .join(' ');

    // Render table header row
    const renderTableHeader = () => {
        if ((activePanel === 'strategies' || activePanel === 'grids') && activeData.length === 0) return null;
        return (
            <>
                {activePanel === 'open-orders' && (
                    <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-card">
                        <span className="text-xs text-muted-foreground">
                            {marketParam ? `Cancel all for ${marketParam}` : 'Cancel all open orders'}
                        </span>
                        <Button
                            onClick={() => {
                                setCancelError(null);
                                setCancelAllConfirmOpen(true);
                            }}
                            disabled={cancelAllLoading || currentData.openOrders.length === 0}
                            className="h-7 px-3 py-1 rounded-lg text-2xs font-medium text-short bg-short/10 hover:bg-short/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {cancelAllLoading ? 'Canceling...' : 'Cancel All'}
                        </Button>
                    </div>
                )}
                {cancelError && (
                    <div className="px-4 py-2 text-2xs text-short bg-short/10 border-b border-short/30">
                        {cancelError}
                    </div>
                )}
                {(activePanel === 'strategies' || activePanel === 'grids') && strategyError && (
                    <div className="px-4 py-2 text-2xs text-short bg-short/10 border-b border-short/30">
                        {strategyError}
                    </div>
                )}
                {activePanel === 'strategies' && (
                    <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-card">
                        <span className="text-xs text-muted-foreground">Manage your strategies or create a new one.</span>
                        <div className="flex items-center gap-2">
                            {currentData.strategies.length > 0 && (
                                <Button
                                    onClick={handleDeleteAllStrategies}
                                    disabled={deleteAllLoading}
                                    className="h-8 px-3 text-xs bg-short/10 hover:bg-short/20 text-short rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    {deleteAllLoading ? 'Deleting...' : 'Delete All'}
                                </Button>
                            )}
                            <Button
                                asChild
                                className="h-8 px-3 text-xs bg-primary text-black hover:bg-primary/80"
                            >
                                <Link to="/execution">Create a strategy</Link>
                            </Button>
                        </div>
                    </div>
                )}
                <div
                    className="grid border-b border-border bg-card text-2xs text-muted-foreground"
                    style={{ gridTemplateColumns: gridTemplate }}
                >
                    {activeColumns.map((col: any, index: number) => {
                        const isSortable = !!col.sortKey;
                        const isActive = sortConfig?.key === col.sortKey;
                        return (
                            <div
                                key={index}
                                className={`px-3 py-1.5 font-normal whitespace-nowrap ${col.className?.includes('text-right') ? 'text-right' : 'text-left'} ${isSortable ? 'cursor-pointer select-none hover:text-foreground transition-colors' : ''}`}
                                onClick={isSortable ? () => handleSort(col.sortKey) : undefined}
                            >
                                <span className="inline-flex items-center gap-0.5">
                                    {col.header}
                                    {isSortable && isActive && (
                                        sortConfig!.direction === 'desc'
                                            ? <ChevronDown className="h-3 w-3" />
                                            : <ChevronUp className="h-3 w-3" />
                                    )}
                                </span>
                            </div>
                        );
                    })}
                </div>
            </>
        );
    };

    return (
        <>
            <TablePanel
                tabs={tabs}
                activeTab={activePanel}
                onTabChange={setActivePanel}
                tableHeader={activeConfigurator ? undefined : renderTableHeader()}
                headerExtra={['positions', 'open-orders', 'order-history', 'trade-history'].includes(activePanel) ? (
                    <div className="flex items-center gap-1.5">
                        <Checkbox
                            id="all-markets"
                            checked={allMarkets}
                            onCheckedChange={(v) => handleAllMarketsChange(v === true)}
                            className="size-3"
                        />
                        <label htmlFor="all-markets" className="text-2xs text-muted-foreground cursor-pointer select-none">
                            All Markets
                        </label>
                    </div>
                ) : undefined}
                className="h-full"
                strategyButtons={strategyButtons}
                activeConfigurator={activeConfigurator}
                onConfiguratorChange={(id) => setActiveConfigurator(id as typeof activeConfigurator)}
            >
                {activeConfigurator ? (
                    renderConfigurator()
                ) : activeData.length > 0 ? (
                    <div className="text-2xs">
                        {activeData.map((row: any) => (
                            <div
                                key={row.id}
                                className="grid items-center border-b border-border/50 hover:bg-accent/50 transition-colors"
                                style={{ gridTemplateColumns: gridTemplate }}
                            >
                                {activeColumns.map((col: any, index: number) => (
                                    <div
                                        key={index}
                                        className={`px-3 py-1 whitespace-nowrap ${col.className || ''}`}
                                    >
                                        {col.render ? col.render(row) : row[col.accessor]}
                                    </div>
                                ))}
                            </div>
                        ))}
                    </div>
                ) : showMissingCredentialState ? (
                    <div className="flex flex-col items-center justify-center flex-1 h-full text-muted-foreground pt-15">
                        <Inbox className="w-10 h-10 mb-2 opacity-30" />
                        <span className="text-xs text-muted-foreground/70">
                            No configured API key for {activeExchange.name}
                        </span>
                        <span className="text-xs text-muted-foreground/70 mt-0.5 mb-3">
                            Add credentials to view positions for this exchange
                        </span>
                        <Button asChild className="h-8 px-3 text-xs bg-primary text-black hover:bg-primary/80">
                            <Link to="/keys">Add API Key</Link>
                        </Button>
                    </div>
                ) : (
                    <div className="flex flex-col items-center justify-center flex-1 h-full text-muted-foreground pt-15">
                        <Inbox className="w-10 h-10 mb-2 opacity-30" />
                        <span className="text-xs text-muted-foreground/70">No data available</span>
                        <span className="text-xs text-muted-foreground/70 mt-0.5">Your {activePanel.replace('-', ' ')} will appear here</span>
                    </div>
                )}
            </TablePanel>

            {/* TP/SL Modal */}
            <Dialog open={tpSlModal.isOpen} onOpenChange={(open) => !open && closeTpSlModal()}>
                <DialogContent className="max-w-sm bg-card border border-border rounded-xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">Set TP/SL</DialogTitle>
                        {tpSlModal.position && (
                            <DialogDescription className="text-muted-foreground text-xs">
                                {tpSlModal.position.market} • {tpSlModal.position.size.token} {tpSlModal.position.size.symbol}
                            </DialogDescription>
                        )}
                    </DialogHeader>
                    <div className="flex flex-col gap-4">
                        {/* Current Price Reference */}
                        {tpSlModal.position && (
                            <div className="flex justify-between items-center text-2xs bg-accent rounded-lg px-3 py-2">
                                <span className="text-muted-foreground">Entry Price</span>
                                <span className="text-foreground font-medium">{tpSlModal.position.entryPrice}</span>
                            </div>
                        )}

                        {/* TP/SL Inputs */}
                        <div className="grid grid-cols-2 gap-3">
                            <div className="flex flex-col gap-1.5">
                                <label className="text-2xs font-medium text-long">Take Profit</label>
                                <Input
                                    value={tpSlModal.tp}
                                    onChange={(e) => setTpSlModal(prev => ({ ...prev, tp: e.target.value }))}
                                    placeholder="Price"
                                    className="h-8 text-xs text-right bg-input border-border focus-visible:ring-0 focus-visible:border-long"
                                />
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <label className="text-2xs font-medium text-short">Stop Loss</label>
                                <Input
                                    value={tpSlModal.sl}
                                    onChange={(e) => setTpSlModal(prev => ({ ...prev, sl: e.target.value }))}
                                    placeholder="Price"
                                    className="h-8 text-xs text-right bg-input border-border focus-visible:ring-0 focus-visible:border-short"
                                />
                            </div>
                        </div>

                        {/* Quick Percentage Buttons */}
                        <div className="grid grid-cols-2 gap-3">
                            <div className="flex flex-col gap-1.5">
                                <span className="text-3xs text-muted-foreground">TP %</span>
                                <div className="flex gap-1">
                                    {[1, 2, 5, 10].map((pct) => (
                                        <Button
                                            key={`tp-${pct}`}
                                            onClick={() => {
                                                const entry = parseFloat(tpSlModal.position?.entryPrice.replace(/,/g, '') || '0');
                                                setTpSlModal(prev => ({ ...prev, tp: (entry * (1 + pct / 100)).toFixed(2) }));
                                            }}
                                            className="h-7 flex-1 px-1.5 py-1 bg-long/10 hover:bg-long/20 text-long rounded text-3xs font-medium transition-colors"
                                        >
                                            +{pct}%
                                        </Button>
                                    ))}
                                </div>
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <span className="text-3xs text-muted-foreground">SL %</span>
                                <div className="flex gap-1">
                                    {[1, 2, 5, 10].map((pct) => (
                                        <Button
                                            key={`sl-${pct}`}
                                            onClick={() => {
                                                const entry = parseFloat(tpSlModal.position?.entryPrice.replace(/,/g, '') || '0');
                                                setTpSlModal(prev => ({ ...prev, sl: (entry * (1 - pct / 100)).toFixed(2) }));
                                            }}
                                            className="h-7 flex-1 px-1.5 py-1 bg-short/10 hover:bg-short/20 text-short rounded text-3xs font-medium transition-colors"
                                        >
                                            -{pct}%
                                        </Button>
                                    ))}
                                </div>
                            </div>
                        </div>

                        {tpSlError && (
                            <div className="text-2xs text-short bg-short/10 border border-short/20 rounded-lg px-3 py-2">
                                {tpSlError}
                            </div>
                        )}

                        <div className="flex justify-end gap-2 pt-2">
                            <Button
                                variant="secondary"
                                className="h-8 text-xs bg-input text-muted-foreground hover:text-white hover:bg-accent"
                                onClick={closeTpSlModal}
                            >
                                Cancel
                            </Button>
                            <Button
                                className="h-8 text-xs bg-primary text-black hover:bg-primary/80"
                                onClick={handleTpSlSave}
                            >
                                Save
                            </Button>
                        </div>
                    </div>
                </DialogContent>
            </Dialog>

            {/* Close Position Confirmation */}
            <Dialog
                open={closeConfirm.open}
                onOpenChange={(open) => !open && setCloseConfirm(getInitialCloseConfirmState())}
            >
                <DialogContent className="max-w-sm bg-card border border-border rounded-xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">
                            Close position ({closeConfirm.mode === 'market' ? 'Market' : 'Limit'})
                        </DialogTitle>
                        {closeConfirm.row && (
                            <DialogDescription className="text-muted-foreground text-xs">
                                {closeConfirm.row.market}
                            </DialogDescription>
                        )}
                    </DialogHeader>
                    <div className="text-2xs text-muted-foreground">
                        This will submit a reduce-only {closeConfirm.mode} close for the full position size.
                    </div>
                    {closeConfirm.mode === 'limit' && (
                        <div className="space-y-1.5">
                            <label className="text-2xs text-muted-foreground">Limit Price</label>
                            <Input
                                value={closeConfirm.limitPrice}
                                onChange={(event) =>
                                    setCloseConfirm((prev) => ({
                                        ...prev,
                                        limitPrice: event.target.value,
                                    }))
                                }
                                placeholder="Enter limit price"
                                className="h-8 text-xs bg-input border-border text-foreground"
                                inputMode="decimal"
                            />
                        </div>
                    )}
                    <div className="flex justify-end gap-2 pt-3">
                        <Button
                            variant="secondary"
                            className="h-8 text-xs bg-input text-muted-foreground hover:text-white hover:bg-accent"
                            onClick={() => setCloseConfirm(getInitialCloseConfirmState())}
                        >
                            Cancel
                        </Button>
                        <Button
                            className="h-8 text-xs bg-short text-black hover:bg-short/80"
                            onClick={() => {
                                const row = closeConfirm.row;
                                const mode = closeConfirm.mode;
                                if (!row) return;
                                if (mode === 'market') {
                                    setCloseConfirm(getInitialCloseConfirmState());
                                    void handleCloseMarket(row);
                                } else {
                                    const price = Number(closeConfirm.limitPrice.trim().replace(/,/g, ''));
                                    if (!Number.isFinite(price) || price <= 0) {
                                        setCancelError('Enter a valid limit price');
                                        return;
                                    }
                                    setCloseConfirm(getInitialCloseConfirmState());
                                    void handleCloseLimit(row, price);
                                }
                            }}
                        >
                            Confirm Close
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>

            {/* Cancel All Confirmation */}
            <Dialog open={cancelAllConfirmOpen} onOpenChange={(open) => !open && setCancelAllConfirmOpen(false)}>
                <DialogContent className="max-w-sm bg-card border border-border rounded-xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">Cancel all open orders</DialogTitle>
                        <DialogDescription className="text-muted-foreground text-xs">
                            {marketParam ? `Market: ${marketParam}` : 'All markets'}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="text-2xs text-muted-foreground">
                        This will cancel all open orders{marketParam ? ` for ${marketParam}` : ''}.
                    </div>
                    <div className="flex justify-end gap-2 pt-3">
                        <Button
                            variant="secondary"
                            className="h-8 text-xs bg-input text-muted-foreground hover:text-white hover:bg-accent"
                            onClick={() => setCancelAllConfirmOpen(false)}
                        >
                            Keep Orders
                        </Button>
                        <Button
                            className="h-8 text-xs bg-short text-black hover:bg-short/80"
                            onClick={handleCancelAll}
                            disabled={cancelAllLoading}
                        >
                            {cancelAllLoading ? 'Canceling...' : 'Confirm Cancel'}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>

            {/* Reverse Confirmation */}
            <Dialog open={reverseConfirm.open} onOpenChange={(open) => !open && setReverseConfirm({ open: false, row: null })}>
                <DialogContent className="max-w-sm bg-card border border-border rounded-xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">Reverse position</DialogTitle>
                        {reverseConfirm.row && (
                            <DialogDescription className="text-muted-foreground text-xs">
                                {reverseConfirm.row.market}
                            </DialogDescription>
                        )}
                    </DialogHeader>
                    <div className="text-2xs text-muted-foreground">
                        This will close and reverse the position at market (2x size).
                    </div>
                    <div className="flex justify-end gap-2 pt-3">
                        <Button
                            variant="secondary"
                            className="h-8 text-xs bg-input text-muted-foreground hover:text-white hover:bg-accent"
                            onClick={() => setReverseConfirm({ open: false, row: null })}
                        >
                            Cancel
                        </Button>
                        <Button
                            className="h-8 text-xs bg-short text-black hover:bg-short/80"
                            onClick={() => {
                                const row = reverseConfirm.row;
                                setReverseConfirm({ open: false, row: null });
                                if (!row) return;
                                void handleReverse(row);
                            }}
                        >
                            Reverse
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
        </>
    );
};

export default TradeBottomPanel;
