import { useQuery, type QueryClient } from '@tanstack/react-query';
import { fetchWithAuth } from '../utils/requestWithAuth';

export interface StrategySummaryItem {
    id: string;
    name: string;
    market: string;
    status: string;
    inventory?: { token?: string; symbol?: string; usd?: string };
    lifecycleStatus?: string;
    lifecycle_status?: string;
    exchangeSlug?: string;
    exchange_slug?: string;
    exchangeName?: string;
    exchange_name?: string;
    pnl?: { value?: string; percent?: string; isPositive?: boolean };
    uptime?: string;
    lastHeartbeatAt?: string | null;
    last_heartbeat_at?: string | null;
    isStale?: boolean;
    is_stale?: boolean;
    errorMessage?: string | null;
    error_message?: string | null;
    strategyType?: string;
    strategy_type?: string;
    runtimeState?: Record<string, unknown>;
    runtime_state?: Record<string, unknown>;
    config?: Record<string, unknown>;
}

const STRATEGY_SUMMARY_POLL_FAST_MS = 5_000;
const STRATEGY_SUMMARY_POLL_SLOW_MS = 30_000;
const STRATEGY_REFRESH_BURST_MS = [0, 1_500, 5_000] as const;

export const STRATEGY_SUMMARY_QUERY_KEY = ['terminal', 'strategy-summary'] as const;

export const strategySummaryQueryKey = (credentialId?: string | null) =>
    [...STRATEGY_SUMMARY_QUERY_KEY, credentialId ?? 'all'] as const;

const getRuntimeState = (
    item: StrategySummaryItem,
): Record<string, unknown> | null => {
    const runtime = item.runtimeState ?? item.runtime_state;
    if (!runtime || typeof runtime !== 'object') return null;
    return runtime;
};

const hasLiveStrategy = (
    items: StrategySummaryItem[] | undefined,
): boolean => {
    if (!items || items.length === 0) return false;
    return items.some((item) => {
        const status = String(item.status || '').toLowerCase();
        if (status === 'running' || status === 'starting' || status === 'stopping') {
            return true;
        }

        if (Boolean(item.isStale ?? item.is_stale)) {
            return true;
        }

        const runtime = getRuntimeState(item);
        const runtimeStatus = String(
            runtime?.status ?? runtime?.state ?? '',
        ).toLowerCase();
        return (
            runtimeStatus === 'initializing' ||
            runtimeStatus === 'starting' ||
            runtimeStatus === 'running' ||
            runtimeStatus === 'warming_up' ||
            runtimeStatus === 'quoting'
        );
    });
};

export const refreshStrategySummaryQueries = (
    queryClient: QueryClient,
): void => {
    const runRefresh = () => {
        void queryClient.invalidateQueries({
            queryKey: STRATEGY_SUMMARY_QUERY_KEY,
        });
        void queryClient.refetchQueries({
            queryKey: STRATEGY_SUMMARY_QUERY_KEY,
            type: 'active',
        });
    };

    STRATEGY_REFRESH_BURST_MS.forEach((delayMs) => {
        if (delayMs <= 0) {
            runRefresh();
            return;
        }
        globalThis.setTimeout(runRefresh, delayMs);
    });
};

export const useStrategySummary = ({
    credentialId,
    enabled = true,
}: {
    credentialId?: string | null;
    enabled?: boolean;
}) =>
    useQuery<StrategySummaryItem[], Error>({
        queryKey: strategySummaryQueryKey(credentialId),
        queryFn: () =>
            fetchWithAuth(
                `/api/v1/strategies/summary${credentialId ? `?credential_id=${encodeURIComponent(credentialId)}` : ''}`,
            ),
        enabled,
        staleTime: STRATEGY_SUMMARY_POLL_FAST_MS,
        refetchInterval: (query) =>
            hasLiveStrategy(query.state.data)
                ? STRATEGY_SUMMARY_POLL_FAST_MS
                : STRATEGY_SUMMARY_POLL_SLOW_MS,
        refetchOnWindowFocus: true,
        refetchOnMount: 'always',
    });
