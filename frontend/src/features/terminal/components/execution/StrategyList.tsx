import { useEffect, useState } from 'react';
import { Play, Pause, RefreshCw, AlertTriangle } from 'lucide-react';
import { OpenAPI } from '@/client';
import { Button } from '@/components/ui/button';

interface StrategySummary {
    id: string;
    name: string;
    exchangeSlug?: string;
    exchangeName?: string;
    market: string;
    status: string;
    lifecycleStatus?: string;
    pnl?: { value?: string; percent?: string; isPositive?: boolean };
    uptime?: string;
    lastHeartbeatAt?: string | null;
    isStale?: boolean;
    errorMessage?: string | null;
}

const fetchWithAuth = async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
    const method = (options.method ?? 'GET') as 'DELETE' | 'GET' | 'HEAD' | 'OPTIONS' | 'PATCH' | 'POST' | 'PUT';
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method, url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (options.body && !(options.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${OpenAPI.BASE}${path}`, {
        ...options,
        headers,
    });
    if (!response.ok) {
        let message = `Request failed with ${response.status}`;
        try {
            const data = await response.json();
            if (data?.detail) message = data.detail;
        } catch {
            // ignore parse errors
        }
        throw new Error(message);
    }
    return response.json() as Promise<T>;
};

const getLifecycleBadge = (status?: string) => {
    const normalized = (status || 'draft').toLowerCase();
    switch (normalized) {
        case 'active':
            return { label: 'Active', className: 'bg-green-900/30 text-green-400' };
        case 'paused':
            return { label: 'Paused', className: 'bg-accent-yellow/10 text-accent-yellow' };
        case 'archived':
            return { label: 'Archived', className: 'bg-bg-input text-text-muted' };
        case 'error':
            return { label: 'Error', className: 'bg-red-900/30 text-red-400' };
        default:
            return { label: 'Draft', className: 'bg-bg-input text-text-secondary' };
    }
};

const getHeartbeatTone = (status: string, isStale?: boolean) => {
    if (isStale) return 'bg-accent-yellow animate-pulse';
    if (status === 'Running') return 'bg-green-400';
    if (status === 'Paused') return 'bg-accent-yellow';
    return 'bg-text-muted';
};

const StrategyList = () => {
    const [strategies, setStrategies] = useState<StrategySummary[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [actionId, setActionId] = useState<string | null>(null);
    const [refreshing, setRefreshing] = useState(false);

    const loadStrategies = async () => {
        setRefreshing(true);
        try {
            const data = await fetchWithAuth<StrategySummary[]>('/api/v1/strategies/summary');
            setStrategies(data);
            setError(null);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to load strategies';
            setError(message);
        } finally {
            setRefreshing(false);
            setIsLoading(false);
        }
    };

    useEffect(() => {
        loadStrategies();
        const interval = setInterval(loadStrategies, 15000);
        return () => clearInterval(interval);
    }, []);

    const handleStart = async (strategyId: string) => {
        setActionId(strategyId);
        setError(null);
        try {
            await fetchWithAuth(`/api/v1/strategies/${strategyId}/start`, { method: 'POST' });
            await loadStrategies();
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to start strategy';
            setError(message);
        } finally {
            setActionId(null);
        }
    };

    const handleStop = async (strategyId: string) => {
        setActionId(strategyId);
        setError(null);
        try {
            await fetchWithAuth(`/api/v1/strategies/${strategyId}/stop`, { method: 'POST' });
            await loadStrategies();
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to stop strategy';
            setError(message);
        } finally {
            setActionId(null);
        }
    };

    return (
        <div className="bg-bg-primary border border-border rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-center justify-between">
                <div>
                    <h3 className="text-sm font-bold text-white">Strategy List</h3>
                    <p className="text-2xs text-text-muted">Monitor and control running strategies.</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-text-muted">
                    <span>{strategies.length} total</span>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={loadStrategies}
                        className="p-1.5 text-text-muted hover:text-brand-400"
                        disabled={refreshing}
                        title="Refresh"
                    >
                        <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
                    </Button>
                </div>
            </div>

            {error && (
                <div className="px-5 py-3 border-b border-border bg-red-900/10 text-red-300 text-xs flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4" />
                    {error}
                </div>
            )}

            {isLoading ? (
                <div className="p-6 space-y-3">
                    {[1, 2, 3].map((idx) => (
                        <div key={idx} className="h-10 bg-bg-input rounded-lg animate-pulse" />
                    ))}
                </div>
            ) : strategies.length === 0 ? (
                <div className="p-8 text-center text-text-muted text-sm">
                    No strategies deployed yet.
                </div>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full table-fixed">
                        <thead>
                            <tr className="text-xs text-text-muted uppercase tracking-wide border-b border-border">
                                <th className="text-left px-5 py-2 w-[24%]">Strategy</th>
                                <th className="text-left px-4 py-2 w-[16%]">Exchange</th>
                                <th className="text-left px-4 py-2 w-[16%]">Market</th>
                                <th className="text-left px-4 py-2 w-[16%]">Status</th>
                                <th className="text-right px-4 py-2 w-[14%]">PnL</th>
                                <th className="text-right px-4 py-2 w-[8%]">Uptime</th>
                                <th className="text-right px-4 py-2 w-[10%]">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                            {strategies.map((strategy) => {
                                const badge = getLifecycleBadge(strategy.lifecycleStatus);
                                const isRunning = strategy.status === 'Running';
                                const heartbeatTone = getHeartbeatTone(strategy.status, strategy.isStale);
                                const pnl = strategy.pnl?.value ?? '—';
                                const pnlPercent = strategy.pnl?.percent ?? '';
                                const pnlPositive = strategy.pnl?.isPositive ?? false;
                                return (
                                    <tr key={strategy.id} className="hover:bg-bg-hover/30 transition-colors">
                                        <td className="px-5 py-3">
                                            <div className="text-sm font-semibold text-white">{strategy.name}</div>
                                            {strategy.errorMessage && (
                                                <div className="text-2xs text-red-400/80 mt-1 truncate" title={strategy.errorMessage}>
                                                    {strategy.errorMessage}
                                                </div>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-sm text-text-secondary">
                                            {strategy.exchangeName ?? strategy.exchangeSlug ?? '—'}
                                        </td>
                                        <td className="px-4 py-3 text-sm text-text-secondary">{strategy.market}</td>
                                        <td className="px-4 py-3">
                                            <div className="flex items-center gap-2">
                                                <span className={`w-2 h-2 rounded-full ${heartbeatTone}`} />
                                                <span className={`text-2xs font-semibold px-2 py-0.5 rounded-full ${badge.className}`}>
                                                    {badge.label}
                                                </span>
                                            </div>
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <div className={`text-sm font-semibold ${pnlPositive ? 'text-long' : 'text-short'}`}>
                                                {pnl}
                                            </div>
                                            <div className="text-2xs text-text-muted">{pnlPercent}</div>
                                        </td>
                                        <td className="px-4 py-3 text-right text-sm text-text-secondary">
                                            {strategy.uptime || '—'}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            {isRunning ? (
                                                <Button
                                                    onClick={() => handleStop(strategy.id)}
                                                    disabled={actionId === strategy.id}
                                                    className="px-3 py-1.5 text-xs bg-bg-input hover:bg-bg-hover text-text-secondary"
                                                >
                                                    <Pause className="w-3.5 h-3.5 mr-1" />
                                                    Stop
                                                </Button>
                                            ) : (
                                                <Button
                                                    onClick={() => handleStart(strategy.id)}
                                                    disabled={actionId === strategy.id || strategy.lifecycleStatus === 'archived'}
                                                    className="px-3 py-1.5 text-xs bg-brand-500 text-black hover:bg-brand-400"
                                                >
                                                    <Play className="w-3.5 h-3.5 mr-1" />
                                                    Start
                                                </Button>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
};

export default StrategyList;
