import { useMemo, useState, useEffect } from 'react';
import { Inbox, Trash2 } from 'lucide-react';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import type { Orderbook } from '../../datafeed/types';
import TablePanel, { TabConfig } from '../common/TablePanel';
import Modal, { ModalDualInput, ModalButton } from '../common/Modal';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { ExchangeAccount } from '../../types/types';

// Inline Type Definitions
interface Position {
    id: string;
    market: string;
    side?: 'long' | 'short';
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
    hedgeTolerance: string;
    currentDeviation: string;
    pnl: { value: string; percent: string; isPositive: boolean };
    uptime: string;
}

interface BackendStrategySummary {
    id: string;
    name: string;
    market: string;
    status: string;
    inventory?: { token?: string; symbol?: string; usd?: string };
    errorMessage?: string | null;
    hedgeTolerance?: string;
    currentDeviation?: string;
    pnl?: { value?: string; percent?: string; isPositive?: boolean };
    uptime?: string;
}

interface TradeBottomPanelProps {
    activeExchange: ExchangeAccount;
    credentialId?: string | null;
    activeTicker?: { pair: string };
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
    unrealized_pnl?: number | string;
}

interface AccountSnapshot {
    ok: boolean;
    balances?: SnapshotBalance[];
    positions?: SnapshotPosition[];
    reason?: string;
}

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
}

const MOCK_DATA_EXTENDED = {
    strategies: [] as Strategy[],
    positions: [
        {
            id: 'pos-1',
            market: 'ETH-USD',
            size: { token: '3.6030', symbol: 'ETH', usd: '10,509.04' },
            entryPrice: '2,837.8',
            oraclePrice: '2,916.7',
            pnl: { value: '+284.37', percent: '+2.78%', isPositive: true },
            liqPrice: '1,962.8',
            funding: '-16.28',
            mm: '265.88',
            tpSl: null,
        },
        {
            id: 'pos-2',
            market: 'BTC-USD',
            size: { token: '0.17893', symbol: 'BTC', usd: '15,623.38' },
            entryPrice: '86,269',
            oraclePrice: '87,316',
            pnl: { value: '-187.27', percent: '-1.21%', isPositive: false },
            liqPrice: '104,871',
            funding: '29.71',
            mm: '395.27',
            tpSl: null,
        },
    ] as Position[],
    openOrders: [
        {
            id: 'ord-1',
            market: 'BTC-USD',
            type: 'Limit',
            direction: 'Open Long',
            directionType: 'long',
            filled: { token: '0.00000', symbol: 'BTC', usd: '0.00' },
            total: { token: '0.00012', symbol: 'BTC', usd: '10.47' },
            price: '87,267',
            reduceOnly: 'No',
            trigger: '-',
            time: '2025-12-25 13:16:20',
            expires: 'Expires in 30 days',
        },
    ] as OpenOrder[],
    orderHistory: [
        {
            id: 'hist-1',
            market: 'BTC-USD',
            type: 'Limit',
            direction: 'Open Long',
            filled: { token: '0.00000', symbol: 'BTC', usd: '0.00' },
            total: { token: '0.00012', symbol: 'BTC', usd: '10.47' },
            price: '87,267',
            reduceOnly: 'No',
            status: 'Open',
            time: '2025-12-25 13:16:20',
        },
        {
            id: 'hist-2',
            market: 'ETH-USD',
            type: 'Market',
            direction: 'Close Long',
            filled: { token: '1.9800', symbol: 'ETH', usd: null },
            total: { token: '1.9800', symbol: 'ETH', usd: null },
            price: 'Market',
            reduceOnly: 'Yes',
            status: 'Filled',
            time: '2025-12-19 07:58:53',
        },
    ] as OrderHistory[],
    tradeHistory: [
        {
            id: 'trade-1',
            market: 'ETH-USD',
            type: 'Market',
            direction: 'Close Long',
            filledSize: { token: '1.9800', symbol: 'ETH', usd: '5,780.02' },
            filledPrice: '2,919.2',
            fees: '$1.73',
            time: '2025-12-19 07:58:53',
        },
    ] as TradeHistory[],
    pnl: [
        {
            id: 'pnl-1',
            market: 'SOL-USD',
            direction: 'Long',
            size: { token: '152.500', symbol: 'SOL', usd: '19,619.39' },
            avgEntry: '127.68',
            avgExit: '128.65',
            closedPnl: { value: '+$143.53', percent: '+0.74%', isPositive: true },
            fees: '$6.79',
            funding: '$2.25',
            duration: '17h 54m',
            openTime: '2025-12-16 22:58:37',
            closeTime: '2025-12-17 16:53:08',
        },
    ] as PnL[],
};

const MOCK_DATA_VARIATIONAL = {
    strategies: [],
    positions: [
        {
            id: 'pos-variational-1',
            market: 'Variational Omni Exchange:BTC-USD',
            size: { token: '0.5000', symbol: 'BTC', usd: '43,500.00' },
            entryPrice: '87,000',
            oraclePrice: '87,000',
            pnl: { value: '0.00', percent: '0.00%', isPositive: true },
            liqPrice: '75,000',
            funding: '12.50',
            mm: '1000.00',
            tpSl: { tp: '90,000', sl: '85,000' },
        }
    ] as Position[],
    openOrders: [],
    orderHistory: [],
    tradeHistory: [],
    pnl: []
};

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = {
        Accept: 'application/json',
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
    if (!response.ok) {
        throw new Error(`Request failed with ${response.status}`);
    }
    return response.json() as Promise<T>;
};

const requestWithAuth = async <T,>(
    path: string,
    options: { method?: 'DELETE' | 'GET' | 'HEAD' | 'OPTIONS' | 'PATCH' | 'POST' | 'PUT'; body?: unknown } = {},
): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: options.method ?? 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = {
        Accept: 'application/json',
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (options.body) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${OpenAPI.BASE}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (!response.ok) {
        throw new Error(`Request failed with ${response.status}`);
    }
    return response.json() as Promise<T>;
};

const TradeBottomPanel = ({ activeExchange, credentialId, activeTicker }: TradeBottomPanelProps) => {
    const queryClient = useQueryClient();
    const [activePanel, setActivePanel] = useState('positions');
    const [activeView, setActiveView] = useState<'grid' | 'list'>('list');
    const [prices, setPrices] = useState<{ [key: string]: number }>({});
    const [cancelingOrderId, setCancelingOrderId] = useState<string | null>(null);
    const [cancelAllLoading, setCancelAllLoading] = useState(false);
    const [cancelAllConfirmOpen, setCancelAllConfirmOpen] = useState(false);
    const [cancelError, setCancelError] = useState<string | null>(null);
    const [strategyError, setStrategyError] = useState<string | null>(null);
    const [closeLoadingId, setCloseLoadingId] = useState<string | null>(null);
    const [strategyActionId, setStrategyActionId] = useState<string | null>(null);
    const [reverseConfirm, setReverseConfirm] = useState<{ open: boolean; row: Position | null }>({
        open: false,
        row: null,
    });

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

    const openTpSlModal = (position: Position) => {
        setTpSlModal({
            isOpen: true,
            position,
            tp: position.tpSl?.tp || '',
            sl: position.tpSl?.sl || ''
        });
    };

    const closeTpSlModal = () => {
        setTpSlModal(prev => ({ ...prev, isOpen: false }));
    };

    const handleTpSlSave = () => {
        // TODO: Implement actual save logic
        console.log('Saving TP/SL:', tpSlModal.tp, tpSlModal.sl, 'for position:', tpSlModal.position?.id);
        closeTpSlModal();
    };

    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialId],
        queryFn: () => fetchWithAuth(`/api/v1/accounts/${credentialId}/snapshot`),
        enabled: Boolean(credentialId),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    const marketParam = activeTicker?.pair
        ? activeTicker.pair.replace('/', '-').replace('-PERP', '')
        : undefined;

    const openOrdersQuery = useQuery<OrdersResponse, Error>({
        queryKey: ['terminal', 'open-orders', credentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${credentialId}/orders/open${marketParam ? `?market=${marketParam}` : ''}`,
            ),
        enabled: Boolean(credentialId),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    const tradesQuery = useQuery<TradesResponse, Error>({
        queryKey: ['terminal', 'trade-history', credentialId, marketParam],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/accounts/${credentialId}/trades${marketParam ? `?market=${marketParam}` : ''}`,
            ),
        enabled: Boolean(credentialId),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    const strategiesQuery = useQuery<BackendStrategySummary[], Error>({
        queryKey: ['terminal', 'strategy-summary', credentialId],
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/strategies/summary${credentialId ? `?credential_id=${credentialId}` : ''}`,
            ),
        enabled: true,
        staleTime: 15_000,
        refetchInterval: 30_000,
    });

    const toNumber = (value: number | string | undefined): number => {
        if (value === undefined) return 0;
        if (typeof value === 'number') return value;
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
        return formatAmount(parsed, 2);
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

    const handleCloseMarket = async (row: Position) => {
        if (!credentialId) return;
        const size = Math.abs(row.sizeValue ?? 0);
        if (!size) return;
        setCloseLoadingId(row.id);
        setCancelError(null);
        try {
            await requestWithAuth(`/api/v1/accounts/${credentialId}/orders`, {
                method: 'POST',
                body: {
                    market: row.market,
                    side: getCloseSide(row),
                    order_type: 'market',
                    size,
                    reduce_only: true,
                },
            });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'account-snapshot', credentialId] });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'open-orders', credentialId] });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to close position';
            setCancelError(message);
        } finally {
            setCloseLoadingId(null);
        }
    };

    const handleCloseLimit = async (row: Position) => {
        if (!credentialId) return;
        const size = Math.abs(row.sizeValue ?? 0);
        if (!size) return;
        const price = row.markPriceValue ?? toNumber(row.oraclePrice);
        if (!price) return;
        setCloseLoadingId(row.id);
        setCancelError(null);
        try {
            await requestWithAuth(`/api/v1/accounts/${credentialId}/orders`, {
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
            queryClient.invalidateQueries({ queryKey: ['terminal', 'open-orders', credentialId] });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to place close limit';
            setCancelError(message);
        } finally {
            setCloseLoadingId(null);
        }
    };

    const handleReverse = async (row: Position) => {
        if (!credentialId) return;
        const size = Math.abs(row.sizeValue ?? 0);
        if (!size) return;
        setCloseLoadingId(row.id);
        setCancelError(null);
        try {
            await requestWithAuth(`/api/v1/accounts/${credentialId}/orders`, {
                method: 'POST',
                body: {
                    market: row.market,
                    side: getCloseSide(row),
                    order_type: 'market',
                    size: size * 2,
                    reduce_only: false,
                },
            });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'account-snapshot', credentialId] });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'open-orders', credentialId] });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to reverse position';
            setCancelError(message);
        } finally {
            setCloseLoadingId(null);
        }
    };

    const handleStrategyStop = async (row: Strategy) => {
        setStrategyActionId(row.id);
        setStrategyError(null);
        try {
            await requestWithAuth(`/api/v1/strategies/${row.id}/stop`, { method: 'POST' });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'strategy-summary'] });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to stop strategy';
            setStrategyError(message);
        } finally {
            setStrategyActionId(null);
        }
    };

    const handleStrategyResume = async (row: Strategy) => {
        setStrategyActionId(row.id);
        setStrategyError(null);
        try {
            await requestWithAuth(`/api/v1/strategies/${row.id}/start`, { method: 'POST' });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'strategy-summary'] });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to start strategy';
            setStrategyError(message);
        } finally {
            setStrategyActionId(null);
        }
    };

    const handleStrategyDelete = async (row: Strategy) => {
        const confirmed = window.confirm(`Delete strategy "${row.name}"? This cannot be undone.`);
        if (!confirmed) return;
        setStrategyActionId(row.id);
        setStrategyError(null);
        try {
            await requestWithAuth(`/api/v1/strategies/${row.id}`, { method: 'DELETE' });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'strategy-summary'] });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete strategy';
            setStrategyError(message);
        } finally {
            setStrategyActionId(null);
        }
    };

    const normalizedStrategies = useMemo<Strategy[]>(() => {
        const items = strategiesQuery.data ?? [];
        return items.map((item, index) => ({
            id: item.id ?? `strategy-${index}`,
            name: item.name ?? 'Strategy',
            market: item.market ?? '-',
            status: (item.status as Strategy['status']) ?? 'Paused',
            inventory: {
                token: item.inventory?.token ?? '0.0000',
                symbol: item.inventory?.symbol ?? parseSymbol(item.market ?? ''),
                usd: item.inventory?.usd ?? '$0.00',
            },
            errorMessage: item.errorMessage ?? null,
            hedgeTolerance: item.hedgeTolerance ?? '1.00%',
            currentDeviation: item.currentDeviation ?? '0.00%',
            pnl: {
                value: item.pnl?.value ?? '$0.00',
                percent: item.pnl?.percent ?? '0.00%',
                isPositive: item.pnl?.isPositive ?? true,
            },
            uptime: item.uptime ?? '—',
        }));
    }, [strategiesQuery.data]);

    const formatTimestamp = (value: string | null | undefined) => {
        if (!value) return '-';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return date.toLocaleString('en-US', { hour12: false });
    };

    const snapshotPositions: Position[] = useMemo(() => {
        if (!snapshotQuery.data?.ok) return [];
        return (snapshotQuery.data.positions || []).map((pos, idx) => {
            const markPrice = toNumber(pos.mark_price ?? pos.entry_price);
            const size = toNumber(pos.size);
            const notional = size * markPrice;
            const symbol = parseSymbol(pos.market);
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
            return {
                id: `${pos.market}-${idx}`,
                market: pos.market,
                side,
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
                liqPrice: formatPrice(pos.liquidation_price),
                funding: '-',
                mm: '-',
                tpSl: null,
            };
        });
    }, [snapshotQuery.data]);

    const openOrdersFromApi: OpenOrder[] = useMemo(() => {
        if (!openOrdersQuery.data?.ok) return [];
        return (openOrdersQuery.data.items || []).map((order, idx) => {
            const price = toNumber(order.price ?? 0);
            const totalSize = toNumber(order.size ?? 0);
            const filledSize = toNumber(order.filled_size ?? order.filledSize ?? 0);
            const symbol = parseSymbol(order.market);
            const notionalTotal = price * totalSize;
            const notionalFilled = price * filledSize;
            const side = String(order.side || '').toLowerCase();
            const isLong = side === 'buy';
            const orderType = String(order.order_type ?? order.orderType ?? '').toUpperCase();
            const reduceOnly = Boolean(order.reduce_only ?? order.reduceOnly);
            const createdAt = formatTimestamp(order.created_at);

            return {
                id: order.id || `${order.market}-${idx}`,
                market: order.market,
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
            };
        });
    }, [openOrdersQuery.data]);

    const handleCancelOrder = async (orderId: string) => {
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
                setCancelError(response.reason || 'Failed to cancel order.');
            } else {
                queryClient.invalidateQueries({
                    queryKey: ['terminal', 'open-orders', credentialId],
                });
            }
        } catch (error) {
            setCancelError(error instanceof Error ? error.message : 'Failed to cancel order.');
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
                setCancelError(response.reason || 'Failed to cancel orders.');
            } else {
                queryClient.invalidateQueries({
                    queryKey: ['terminal', 'open-orders', credentialId],
                });
            }
        } catch (error) {
            setCancelError(error instanceof Error ? error.message : 'Failed to cancel orders.');
        } finally {
            setCancelAllLoading(false);
        }
    };

    const tradeHistoryFromApi: TradeHistory[] = useMemo(() => {
        if (!tradesQuery.data?.ok) return [];
        return (tradesQuery.data.items || []).map((fill, idx) => {
            const price = toNumber(fill.price ?? 0);
            const size = toNumber(fill.size ?? 0);
            const symbol = parseSymbol(fill.market);
            const notional = price * size;
            const side = String(fill.side || '').toLowerCase();
            const isLong = side === 'buy';
            const feePaid = toNumber(fill.fee_paid ?? fill.feePaid ?? 0);
            const timestamp = formatTimestamp(fill.timestamp);

            return {
                id: fill.id || `${fill.market}-${idx}`,
                market: fill.market,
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
            };
        });
    }, [tradesQuery.data]);

    const snapshotData = useMemo(() => ({
        strategies: normalizedStrategies,
        positions: snapshotPositions,
        openOrders: openOrdersFromApi,
        orderHistory: [] as OrderHistory[],
        tradeHistory: tradeHistoryFromApi,
        pnl: [] as PnL[],
    }), [normalizedStrategies, snapshotPositions, openOrdersFromApi, tradeHistoryFromApi]);

    // 1. Select Data Source
    const isVariational = activeExchange?.id === 'variational-omni';
    const currentMockData = useMemo(
        () => (isVariational ? MOCK_DATA_VARIATIONAL : MOCK_DATA_EXTENDED),
        [isVariational],
    );
    const currentData = useMemo(
        () => ({
            ...currentMockData,
            ...(credentialId ? snapshotData : {}),
            strategies: normalizedStrategies,
        }),
        [credentialId, snapshotData, currentMockData, normalizedStrategies],
    );

    // 2. Real-time Price Subscription for Positions - USE ORDERBOOK LIKE TradeOrderbook.tsx
    useEffect(() => {
        const subs: { exchange: string; uid: string }[] = [];
        const positions = currentData.positions;

        console.log(`[TradeBottomPanel] Subscribing to ORDERBOOK for ${activeExchange.name} with ${positions.length} positions`);

        positions.forEach(pos => {
            // Parse symbol (e.g., "Extended Exchange:BTC-USD" -> "BTC-USD")
            let symbol = pos.market;
            if (symbol.includes(':')) symbol = symbol.split(':')[1];

            console.log(`[TradeBottomPanel] Subscribing to orderbook ${symbol} on ${activeExchange.name}`);

            // SUBSCRIBE TO ORDERBOOK INSTEAD OF TICKER - SAME AS TradeOrderbook.tsx
            const uid = ExtendedDatafeed.subscribeOrderbook(activeExchange.id, symbol, (orderbook: Orderbook) => {
                // Calculate mid price from best bid and ask
                const bestBid = orderbook.bids?.[0]?.price || 0;
                const bestAsk = orderbook.asks?.[0]?.price || 0;
                const midPrice = (bestBid && bestAsk) ? (bestBid + bestAsk) / 2 : (bestBid || bestAsk || 0);


                setPrices(prev => ({ ...prev, [pos.market]: midPrice }));
            });
            subs.push({ exchange: activeExchange.id, uid });
        });

        return () => {
            subs.forEach(s => ExtendedDatafeed.unsubscribe(s.exchange, s.uid));
        };
    }, [activeExchange.id, activeExchange.name, currentData.positions]); // re-sub if exchange changes

    // Helper to render dual-row cells (Value + SubValue)
    const renderDualRow = (top: string, bottom: string, bottomClass: string = "text-text-muted") => (
        <div className="flex flex-col">
            <span className="text-text-primary font-medium">{top}</span>
            <span className={`text-2xs ${bottomClass}`}>{bottom}</span>
        </div>
    );

    // Direction Badge
    const renderDirection = (direction: string, type: 'long' | 'short' | string) => {
        const isLong = type.toLowerCase().includes('long') || direction.toLowerCase().includes('buy');
        const isShort = type.toLowerCase().includes('short') || direction.toLowerCase().includes('sell');

        let colorClass = "text-text-muted bg-bg-primary";
        if (isLong) colorClass = "text-long bg-long/20";
        if (isShort) colorClass = "text-short bg-short/20";

        return (
            <span className={`${colorClass} px-1.5 py-0.5 rounded-lg text-2xs font-medium`}>
                {direction}
            </span>
        );
    };

    // Columns Configuration
    const columns = {
        strategies: [
            { header: 'Strategy Name', accessor: 'name', className: 'text-text-primary font-medium' },
            {
                header: 'Status',
                accessor: 'status',
                render: (row: Strategy) => (
                    <div className="flex flex-col">
                        <span className={`${row.errorMessage ? 'text-short bg-short/20' : 'text-long bg-long/20'} px-1.5 py-0.5 rounded-xl text-2xs font-medium flex items-center gap-1 w-fit`}>
                            <div className={`w-1.5 h-1.5 rounded-full ${row.errorMessage ? 'bg-short' : 'bg-long'}`}></div>
                            {row.status}
                        </span>
                        {row.errorMessage && (
                            <span className="text-2xs text-short mt-1 max-w-[220px] truncate" title={row.errorMessage}>
                                {row.errorMessage}
                            </span>
                        )}
                    </div>
                )
            },
            { header: 'Market', accessor: 'market', className: 'text-text-secondary' },
            {
                header: 'Inventory (OI)',
                accessor: 'inventory',
                render: (row: Strategy) => renderDualRow(`${row.inventory.token} ${row.inventory.symbol}`, `$${row.inventory.usd}`)
            },
            { header: 'Hedge Tolerance', accessor: 'hedgeTolerance', className: 'text-text-primary font-medium' },
            {
                header: 'Current Deviation',
                accessor: 'currentDeviation',
                render: (row: Strategy) => {
                    const deviation = parseFloat(row.currentDeviation);
                    const tolerance = parseFloat(row.hedgeTolerance);
                    const isDanger = deviation >= tolerance;
                    return (
                        <div className="flex items-center gap-2 font-medium">
                            <div className="w-16 h-1.5 bg-bg-primary rounded-full overflow-hidden">
                                <div
                                    className={`h-full rounded-full ${isDanger ? 'bg-short' : 'bg-brand-500'}`}
                                    style={{ width: `${(deviation / tolerance) * 100}%` }}
                                ></div>
                            </div>
                            <span className={`${isDanger ? 'text-short' : 'text-text-secondary'}`}>{row.currentDeviation}</span>
                        </div>
                    );
                }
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
            { header: 'Uptime', accessor: 'uptime', className: 'text-text-muted ' },
            {
                header: 'Actions',
                accessor: 'actions',
                render: (row: Strategy) => (
                    <div className="flex space-x-2">
                        <button className="px-2 py-1 bg-bg-hover hover:bg-bg-hoverAlt rounded-xl text-2xs text-text-secondary transition-colors">
                            Config
                        </button>
                        {row.status === 'Running' ? (
                            <button
                                onClick={() => handleStrategyStop(row)}
                                disabled={strategyActionId === row.id}
                                className="px-2 py-1 bg-short/10 hover:bg-short/20 text-short rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {strategyActionId === row.id ? 'Stopping...' : 'Stop'}
                            </button>
                        ) : (
                            <button
                                onClick={() => handleStrategyResume(row)}
                                disabled={strategyActionId === row.id}
                                className="px-2 py-1 bg-long/10 hover:bg-long/20 text-long rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {strategyActionId === row.id ? 'Starting...' : 'Resume'}
                            </button>
                        )}
                        <button
                            onClick={() => handleStrategyDelete(row)}
                            disabled={strategyActionId === row.id}
                            className="px-2 py-1 bg-bg-hover hover:bg-bg-hoverAlt rounded-xl text-2xs text-text-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            aria-label="Delete strategy"
                        >
                            <Trash2 className="w-3 h-3" />
                        </button>
                    </div>
                )
            }
        ],
        positions: [
            {
                header: 'Market',
                accessor: 'market',
                className: 'text-text-primary font-medium',
                render: (row: Position) => {
                    // Strip exchange prefix like "Variational Omni Exchange:" or "Extended Exchange:"
                    const market = row.market.includes(':') ? row.market.split(':')[1] : row.market;
                    return market;
                }
            },
            {
                header: 'Size',
                accessor: 'size',
                render: (row: Position) => renderDualRow(`${row.size.token} ${row.size.symbol}`, `$${row.size.usd}`)
            },
            { header: 'Entry Price', accessor: 'entryPrice', className: 'text-text-secondary ' },
            {
                header: 'Mid Price',
                accessor: 'midPrice',
                className: 'text-text-primary font-medium',
                render: (row: Position) => {
                    const price = prices[row.market];
                    return price ? price.toFixed(2) : <span className="animate-pulse">Loading...</span>;
                }
            },
            {
                header: 'P&L',
                accessor: 'pnl',
                render: (row: Position) => {
                    // DYNAMIC PNL CALCULATION
                    const currentPrice = prices[row.market];
                    const entryPrice = parseFloat(row.entryPrice.replace(/,/g, ''));
                    const size = parseFloat(row.size.token.replace(/,/g, ''));

                    if (!currentPrice || isNaN(entryPrice) || isNaN(size)) {
                        return <span className="text-text-muted text-xs">...</span>;
                    }

                    // Simple Long Logic for now (assuming all are longs for demo or check side)
                    // For short we'd invert. Let's assume Long.
                    const pnlValue = (currentPrice - entryPrice) * size;
                    const invested = entryPrice * size;
                    const pnlPercent = (pnlValue / invested) * 100;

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
            { header: 'Funding', accessor: 'funding', className: 'text-text-muted ' },
            { header: 'MM', accessor: 'mm', className: 'text-text-muted ' },
            {
                header: 'TP/SL',
                accessor: 'tpSl',
                render: (row: Position) => row.tpSl ? (
                    <button
                        onClick={() => openTpSlModal(row)}
                        className="flex flex-col text-2xs font-medium hover:opacity-80 transition-opacity"
                    >
                        <span className="text-long">TP: {row.tpSl.tp}</span>
                        <span className="text-short">SL: {row.tpSl.sl}</span>
                    </button>
                ) : (
                    <button
                        onClick={() => openTpSlModal(row)}
                        className="px-2 py-1 bg-brand-500/10 hover:bg-brand-500/20 text-brand-400 hover:text-brand-300 rounded-lg text-2xs font-medium transition-colors"
                    >
                        Add+
                    </button>
                )
            },
            {
                header: 'Close By',
                accessor: 'actions',
                render: (row: Position) => (
                    <div className="flex space-x-1.5">
                        <button
                            onClick={() => handleCloseLimit(row)}
                            disabled={closeLoadingId === row.id}
                            className="px-2 py-1 bg-bg-hover hover:bg-bg-hover-alt rounded-lg text-2xs text-text-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            Limit
                        </button>
                        <button
                            onClick={() => handleCloseMarket(row)}
                            disabled={closeLoadingId === row.id}
                            className="px-2 py-1 bg-bg-hover hover:bg-bg-hover-alt rounded-lg text-2xs text-text-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            Market
                        </button>
                        <button
                            onClick={() => setReverseConfirm({ open: true, row })}
                            disabled={closeLoadingId === row.id}
                            className="px-2 py-1 bg-bg-hover hover:bg-bg-hover-alt rounded-lg text-2xs text-text-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            Reverse
                        </button>
                    </div>
                )
            }
        ],
        'open-orders': [
            { header: 'Market', accessor: 'market', className: 'text-text-primary font-medium' },
            { header: 'Type', accessor: 'type', className: 'text-text-muted' },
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
            { header: 'Order Price', accessor: 'price', className: 'text-text-primary font-medium' },
            { header: 'Reduce Only', accessor: 'reduceOnly', className: 'text-text-muted text-center' },
            { header: 'Trigger Condition', accessor: 'trigger', className: 'text-text-muted text-center' },
            {
                header: 'Time',
                accessor: 'time',
                render: (row: OpenOrder) => renderDualRow(row.time.split(' ')[0], row.time.split(' ')[1] || '')
            },
            {
                header: 'Action',
                accessor: 'action',
                render: (row: OpenOrder) => (
                    <button
                        onClick={() => handleCancelOrder(row.id)}
                        disabled={cancelingOrderId === row.id}
                        className="px-2 py-1 text-short hover:text-red-300 hover:bg-short/10 rounded-xl text-2xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        {cancelingOrderId === row.id ? 'Canceling...' : 'Cancel'}
                    </button>
                )
            }
        ],
        'order-history': [
            { header: 'Market', accessor: 'market', className: 'text-text-primary font-medium' },
            { header: 'Type', accessor: 'type', className: 'text-text-muted' },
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
            { header: 'Order Price', accessor: 'price', className: 'text-text-primary font-medium' },
            { header: 'Reduce Only', accessor: 'reduceOnly', className: 'text-text-muted text-center' },
            {
                header: 'Status',
                accessor: 'status',
                render: (row: OrderHistory) => {
                    let color = "text-text-muted";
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
            { header: 'Market', accessor: 'market', className: 'text-text-primary font-medium' },
            { header: 'Type', accessor: 'type', className: 'text-text-muted' },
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
            { header: 'Filled Price', accessor: 'filledPrice', className: 'text-text-primary font-medium' },
            { header: 'Fees', accessor: 'fees', className: 'text-short ' },
            {
                header: 'Time',
                accessor: 'time',
                render: (row: TradeHistory) => renderDualRow(row.time.split(' ')[0], row.time.split(' ')[1] || '')
            },
        ],
        'pnl': [
            { header: 'Market', accessor: 'market', className: 'text-text-primary font-medium' },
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
            { header: 'Avg. Entry', accessor: 'avgEntry', className: 'text-text-secondary ' },
            { header: 'Avg. Exit', accessor: 'avgExit', className: 'text-text-secondary ' },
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
            { header: 'Duration', accessor: 'duration', className: 'text-text-muted ' },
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
                    <button className="text-brand-400 hover:text-brand-300 text-2xs underline">Details</button>
                )
            }
        ]
    };

    const getActiveData = () => {
        switch (activePanel) {
            case 'strategies': return currentData.strategies;
            case 'positions': return currentData.positions;
            case 'open-orders': return currentData.openOrders;
            // For now share history or split it too if needed
            case 'order-history': return currentData.orderHistory;
            case 'trade-history': return currentData.tradeHistory;
            case 'pnl': return currentData.pnl;
            default: return [];
        }
    };

    const activeColumns = columns[activePanel as keyof typeof columns] || [];
    const activeData = getActiveData();

    // Tab configuration for TablePanel
    const tabs: TabConfig[] = [
        { id: 'strategies', label: 'Strategies', count: currentData.strategies.length },
        { id: 'positions', label: 'Positions', count: currentData.positions.length },
        { id: 'open-orders', label: 'Open Orders', count: currentData.openOrders.length },
        { id: 'order-history', label: 'Order History' },
        { id: 'trade-history', label: 'Trade History' },
        { id: 'pnl', label: 'PnL' }
    ];

    return (
        <>
            <TablePanel
                tabs={tabs}
                activeTab={activePanel}
                onTabChange={setActivePanel}
                activeView={activeView}
                onViewChange={setActiveView}
                showViewToggle={true}
                className="h-full"
            >
                <div className="h-full p-0">
                    {activePanel === 'open-orders' && (
                        <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-bg-primary">
                            <span className="text-2xs text-text-muted">
                                {marketParam ? `Cancel all for ${marketParam}` : 'Cancel all open orders'}
                            </span>
                            <button
                                onClick={() => {
                                    setCancelError(null);
                                    setCancelAllConfirmOpen(true);
                                }}
                                disabled={cancelAllLoading || currentData.openOrders.length === 0}
                                className="px-3 py-1 rounded-lg text-2xs font-medium text-short bg-short/10 hover:bg-short/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {cancelAllLoading ? 'Canceling...' : 'Cancel All'}
                            </button>
                        </div>
                    )}
                    {cancelError && (
                        <div className="px-4 py-2 text-2xs text-short bg-short/10 border-b border-short/30">
                            {cancelError}
                        </div>
                    )}
                    {activePanel === 'strategies' && strategyError && (
                        <div className="px-4 py-2 text-2xs text-short bg-short/10 border-b border-short/30">
                            {strategyError}
                        </div>
                    )}
                    <table className="w-full text-left text-xs ">
                        <thead className=" bg-bg-primary sticky top-0 z-10 text-text-muted text-2xs font-medium ">
                            <tr>
                                {activeColumns.map((col: any, index: number) => (
                                    <th key={index} className={`px-4 py-2 font-normal border-b border-border whitespace-nowrap ${col.className?.includes('text-right') ? 'text-right' : 'text-left'}`}>
                                        {col.header}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-bg-border">
                            {activeData.map((row: any) => (
                                <tr key={row.id} className="hover:bg-bg-hover transition-colors">
                                    {activeColumns.map((col: any, index: number) => (
                                        <td key={index} className={`px-4 py-2 whitespace-nowrap ${col.className || ''}`}>
                                            {col.render ? col.render(row) : row[col.accessor]}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {activeData.length === 0 && (
                        <div className="flex flex-col items-center justify-center h-32 text-text-muted">
                            <Inbox className="w-10 h-10 mb-2 opacity-30" />
                            <span className="text-2xs font-medium">No data available</span>
                            <span className="text-3xs text-text-muted/70 mt-0.5">Your {activePanel.replace('-', ' ')} will appear here</span>
                        </div>
                    )}
                </div>
            </TablePanel>

            {/* TP/SL Modal */}
            <Modal
                isOpen={tpSlModal.isOpen}
                onClose={closeTpSlModal}
                title="Set TP/SL"
                subtitle={tpSlModal.position ? `${tpSlModal.position.market} • ${tpSlModal.position.size.token} ${tpSlModal.position.size.symbol}` : ''}
                size="sm"
                footer={
                    <>
                        <ModalButton variant="secondary" onClick={closeTpSlModal}>
                            Cancel
                        </ModalButton>
                        <ModalButton variant="primary" onClick={handleTpSlSave}>
                            Save
                        </ModalButton>
                    </>
                }
            >
                <div className="flex flex-col gap-4">
                    {/* Current Price Reference */}
                    {tpSlModal.position && (
                        <div className="flex justify-between items-center text-2xs bg-bg-hover rounded-lg px-3 py-2">
                            <span className="text-text-muted">Entry Price</span>
                            <span className="text-text-primary font-medium">{tpSlModal.position.entryPrice}</span>
                        </div>
                    )}

                    {/* TP/SL Inputs */}
                    <ModalDualInput
                        label1="Take Profit"
                        label2="Stop Loss"
                        value1={tpSlModal.tp}
                        value2={tpSlModal.sl}
                        onChange1={(val) => setTpSlModal(prev => ({ ...prev, tp: val }))}
                        onChange2={(val) => setTpSlModal(prev => ({ ...prev, sl: val }))}
                        placeholder1="Price"
                        placeholder2="Price"
                        color1="long"
                        color2="short"
                    />

                    {/* Quick Percentage Buttons */}
                    <div className="grid grid-cols-2 gap-3">
                        <div className="flex flex-col gap-1.5">
                            <span className="text-3xs text-text-muted">TP %</span>
                            <div className="flex gap-1">
                                {[1, 2, 5, 10].map((pct) => (
                                    <button
                                        key={`tp-${pct}`}
                                        onClick={() => {
                                            const entry = parseFloat(tpSlModal.position?.entryPrice.replace(/,/g, '') || '0');
                                            setTpSlModal(prev => ({ ...prev, tp: (entry * (1 + pct / 100)).toFixed(2) }));
                                        }}
                                        className="flex-1 px-1.5 py-1 bg-long/10 hover:bg-long/20 text-long rounded text-3xs font-medium transition-colors"
                                    >
                                        +{pct}%
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className="flex flex-col gap-1.5">
                            <span className="text-3xs text-text-muted">SL %</span>
                            <div className="flex gap-1">
                                {[1, 2, 5, 10].map((pct) => (
                                    <button
                                        key={`sl-${pct}`}
                                        onClick={() => {
                                            const entry = parseFloat(tpSlModal.position?.entryPrice.replace(/,/g, '') || '0');
                                            setTpSlModal(prev => ({ ...prev, sl: (entry * (1 - pct / 100)).toFixed(2) }));
                                        }}
                                        className="flex-1 px-1.5 py-1 bg-short/10 hover:bg-short/20 text-short rounded text-3xs font-medium transition-colors"
                                    >
                                        -{pct}%
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            </Modal>

            {/* Cancel All Confirmation */}
            <Modal
                isOpen={cancelAllConfirmOpen}
                onClose={() => setCancelAllConfirmOpen(false)}
                title="Cancel all open orders"
                subtitle={marketParam ? `Market: ${marketParam}` : 'All markets'}
                size="sm"
                footer={
                    <>
                        <ModalButton variant="secondary" onClick={() => setCancelAllConfirmOpen(false)}>
                            Keep Orders
                        </ModalButton>
                        <ModalButton variant="primary" onClick={handleCancelAll} disabled={cancelAllLoading}>
                            {cancelAllLoading ? 'Canceling...' : 'Confirm Cancel'}
                        </ModalButton>
                    </>
                }
            >
                <div className="text-2xs text-text-muted">
                    This will cancel all open orders{marketParam ? ` for ${marketParam}` : ''}.
                </div>
            </Modal>

            {/* Reverse Confirmation */}
            <Modal
                isOpen={reverseConfirm.open}
                onClose={() => setReverseConfirm({ open: false, row: null })}
                title="Reverse position"
                subtitle={reverseConfirm.row ? reverseConfirm.row.market : undefined}
                size="sm"
                footer={
                    <>
                        <ModalButton
                            variant="secondary"
                            onClick={() => setReverseConfirm({ open: false, row: null })}
                        >
                            Cancel
                        </ModalButton>
                        <ModalButton
                            variant="primary"
                            onClick={async () => {
                                if (reverseConfirm.row) {
                                    await handleReverse(reverseConfirm.row);
                                }
                                setReverseConfirm({ open: false, row: null });
                            }}
                        >
                            Reverse
                        </ModalButton>
                    </>
                }
            >
                <div className="text-2xs text-text-muted">
                    This will close and reverse the position at market (2x size).
                </div>
            </Modal>
        </>
    );
};

export default TradeBottomPanel;
