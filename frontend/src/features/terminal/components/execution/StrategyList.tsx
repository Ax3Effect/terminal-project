import React, { useEffect, useState } from 'react';
import { Play, Pause, RefreshCw, AlertTriangle, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useQueryClient } from '@tanstack/react-query';
import { fetchWithAuth } from '../../utils/requestWithAuth';
import {
    refreshStrategySummaryQueries,
    useStrategySummary,
    type StrategySummaryItem,
} from '../../hooks/useStrategySummary';
import {
    buildTerminalToastTitle,
    formatStrategyToastDescription,
    showTerminalError,
    showTerminalSuccess,
} from '../../utils/terminalToast';

type StrategySummary = StrategySummaryItem;

const getRuntimeState = (
    strategy: StrategySummary,
): Record<string, string | number | boolean> | null => {
    const runtime = strategy.runtimeState ?? strategy.runtime_state;
    if (!runtime || typeof runtime !== 'object') return null;
    return runtime as Record<string, string | number | boolean>;
};

// ---------------------------------------------------------------------------
// Runtime status helpers
// ---------------------------------------------------------------------------

const getRuntimeStatus = (strategy: StrategySummary) => {
    const rs = getRuntimeState(strategy);
    const status = String(strategy.status || '').toLowerCase();
    if (!rs || Object.keys(rs).length === 0) {
        if (status === 'running') return { label: 'Starting...', tone: 'text-muted-foreground', pulse: true };
        if (status === 'stopped') return { label: 'Stopped', tone: 'text-muted-foreground', pulse: false };
        return { label: strategy.status, tone: 'text-muted-foreground', pulse: false };
    }

    const st = String(rs.status || '');

    if (st === 'warming_up') {
        const samples = rs.samples ?? '?';
        const needed = rs.needed ?? '?';
        return { label: `Calibrating \u03C3 ${samples}/${needed}`, tone: 'text-accent-yellow', pulse: true };
    }
    if (st === 'quoting') {
        const spread = rs.spread_bps;
        const spreadStr = spread !== undefined ? `${Number(spread).toFixed(1)}bps` : '';
        return { label: `Quoting ${spreadStr}`, tone: 'text-primary', pulse: false };
    }
    if (st === 'risk_limit') {
        return { label: 'Risk limit hit', tone: 'text-red-400', pulse: false };
    }
    if (st === 'session_ended') {
        return { label: 'Session ended', tone: 'text-muted-foreground', pulse: false };
    }
    if (st === 'inventory_unknown') {
        return { label: 'Inventory stale', tone: 'text-accent-yellow', pulse: true };
    }
    if (st.includes('error')) {
        const err = rs.error ? String(rs.error).slice(0, 60) : 'Error';
        return { label: err, tone: 'text-red-400', pulse: false };
    }
    if (st === 'rejected') {
        return { label: 'Orders rejected', tone: 'text-red-400', pulse: false };
    }
    return { label: st || strategy.status, tone: 'text-muted-foreground', pulse: false };
};

const getHeartbeatDot = (strategy: StrategySummary) => {
    if (strategy.isStale || strategy.is_stale) return 'bg-accent-yellow animate-pulse';
    const rs = getRuntimeState(strategy);
    const st = rs ? String(rs.status || '') : '';
    const status = String(strategy.status || '').toLowerCase();
    if (st === 'quoting') return 'bg-primary';
    if (st === 'warming_up') return 'bg-accent-yellow animate-pulse';
    if (st === 'risk_limit' || st.includes('error') || st === 'rejected') return 'bg-red-400';
    if (status === 'running') return 'bg-primary';
    if (status === 'paused') return 'bg-accent-yellow';
    return 'bg-muted-foreground/40';
};

// ---------------------------------------------------------------------------
// Runtime metrics row
// ---------------------------------------------------------------------------

const MetricCell = ({ label, value }: { label: string; value: string | number | undefined }) => (
    <div className="flex flex-col">
        <span className="text-[10px] text-muted-foreground uppercase">{label}</span>
        <span className="text-xs font-medium tabular-nums text-foreground">{value ?? '—'}</span>
    </div>
);

const AvellanedaRuntimeRow = ({ state }: { state: Record<string, string | number | boolean> }) => {
    if (!state || Object.keys(state).length === 0) return null;
    const st = String(state.status || '');
    if (st === 'warming_up') return null; // nothing to show yet

    const fmt = (v: unknown, decimals = 4) => {
        if (v === undefined || v === null || v === '') return '—';
        const n = Number(v);
        return isNaN(n) ? String(v) : n.toFixed(decimals);
    };
    const fmtUsd = (v: unknown) => {
        if (v === undefined || v === null || v === '') return '—';
        const n = Number(v);
        if (isNaN(n)) return String(v);
        const sign = n >= 0 ? '+' : '-';
        return `${sign}$${Math.abs(n).toFixed(2)}`;
    };
    const fmtPct = (v: unknown) => {
        if (v === undefined || v === null || v === '') return '—';
        const n = Number(v);
        return isNaN(n) ? String(v) : `${n.toFixed(1)}%`;
    };

    const hasAutoRisk = state.session_pnl !== undefined;

    return (
        <tr>
            <td colSpan={6} className="px-5 py-2 bg-accent/10">
                <div className="flex flex-wrap gap-x-5 gap-y-1">
                    <MetricCell label="Mid" value={fmt(state.mid, 2)} />
                    <MetricCell label="Bid" value={fmt(state.bid, 2)} />
                    <MetricCell label="Ask" value={fmt(state.ask, 2)} />
                    <MetricCell label="Spread" value={`${fmt(state.spread_bps, 1)} bps`} />
                    <MetricCell label="Inventory" value={fmt(state.inventory)} />
                    <MetricCell label={'\u03C3'} value={fmt(state.sigma)} />
                    <MetricCell label={'\u03B3'} value={fmt(state.effective_gamma ?? state.gamma)} />
                    <MetricCell label={'\u03BA'} value={fmt(state.kappa)} />
                    {hasAutoRisk && (
                        <>
                            <div className="w-px h-6 bg-border self-center mx-1" />
                            <MetricCell label="Session PnL" value={fmtUsd(state.session_pnl)} />
                            <MetricCell label="Loss" value={fmtUsd(state.drawdown)} />
                            <MetricCell label="Burn%" value={fmtPct(state.burn_pct)} />
                            <MetricCell label="Elapsed" value={state.session_elapsed ? String(state.session_elapsed) : '—'} />
                        </>
                    )}
                </div>
            </td>
        </tr>
    );
};

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

const StrategyList = () => {
    const queryClient = useQueryClient();
    const strategiesQuery = useStrategySummary({ enabled: true });
    const strategies = strategiesQuery.data ?? [];
    const isLoading = strategiesQuery.isLoading;
    const [actionId, setActionId] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const refreshing = strategiesQuery.isFetching;
    const queryError =
        strategiesQuery.error instanceof Error ? strategiesQuery.error.message : null;
    const error = actionError || queryError;

    useEffect(() => {
        const onDeploy = () => refreshStrategySummaryQueries(queryClient);
        window.addEventListener('strategy-deployed', onDeploy);
        return () => {
            window.removeEventListener('strategy-deployed', onDeploy);
        };
    }, [queryClient]);

    const handleStart = async (strategyId: string) => {
        setActionId(strategyId);
        setActionError(null);
        try {
            await fetchWithAuth(`/api/v1/strategies/${strategyId}/start`, { method: 'POST' });
            refreshStrategySummaryQueries(queryClient);
            const strategy = strategies.find((item) => item.id === strategyId);
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy started', strategy?.exchangeName ?? strategy?.exchange_name),
                formatStrategyToastDescription({
                    name: strategy?.name,
                    market: strategy?.market,
                    exchangeName: strategy?.exchangeName ?? strategy?.exchange_name,
                    strategyType: strategy?.strategyType ?? strategy?.strategy_type,
                }),
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to start strategy';
            setActionError(message);
            showTerminalError('Failed to start strategy', message);
        } finally {
            setActionId(null);
        }
    };

    const handleStop = async (strategyId: string) => {
        setActionId(strategyId);
        setActionError(null);
        try {
            await fetchWithAuth(`/api/v1/strategies/${strategyId}/stop`, { method: 'POST' });
            refreshStrategySummaryQueries(queryClient);
            const strategy = strategies.find((item) => item.id === strategyId);
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy stopped', strategy?.exchangeName ?? strategy?.exchange_name),
                formatStrategyToastDescription({
                    name: strategy?.name,
                    market: strategy?.market,
                    exchangeName: strategy?.exchangeName ?? strategy?.exchange_name,
                    strategyType: strategy?.strategyType ?? strategy?.strategy_type,
                }),
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to stop strategy';
            setActionError(message);
            showTerminalError('Failed to stop strategy', message);
        } finally {
            setActionId(null);
        }
    };

    const handleDelete = async (strategyId: string, strategyName: string) => {
        const confirmed = window.confirm(`Delete strategy "${strategyName}"? This cannot be undone.`);
        if (!confirmed) {
            return;
        }
        setActionId(strategyId);
        setActionError(null);
        try {
            await fetchWithAuth(`/api/v1/strategies/${strategyId}`, { method: 'DELETE' });
            refreshStrategySummaryQueries(queryClient);
            const strategy = strategies.find((item) => item.id === strategyId);
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy deleted', strategy?.exchangeName ?? strategy?.exchange_name),
                formatStrategyToastDescription({
                    name: strategyName,
                    market: strategy?.market,
                    exchangeName: strategy?.exchangeName ?? strategy?.exchange_name,
                    strategyType: strategy?.strategyType ?? strategy?.strategy_type,
                }),
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete strategy';
            setActionError(message);
            showTerminalError('Failed to delete strategy', message);
        } finally {
            setActionId(null);
        }
    };

    return (
        <div className="bg-card border border-border rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-center justify-between">
                <div>
                    <h3 className="text-sm font-bold text-white">Strategy List</h3>
                    <p className="text-2xs text-muted-foreground">Monitor and control running strategies.</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>{strategies.length} total</span>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => refreshStrategySummaryQueries(queryClient)}
                        className="p-1.5 text-muted-foreground hover:text-primary"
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
                        <div key={idx} className="h-10 bg-input rounded-lg animate-pulse" />
                    ))}
                </div>
            ) : strategies.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground text-sm">
                    No strategies deployed yet.
                </div>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full table-fixed">
                        <thead>
                            <tr className="text-xs text-muted-foreground uppercase tracking-wide border-b border-border">
                                <th className="text-left px-5 py-2 w-[22%]">Strategy</th>
                                <th className="text-left px-4 py-2 w-[12%]">Market</th>
                                <th className="text-left px-4 py-2 w-[28%]">Status</th>
                                <th className="text-right px-4 py-2 w-[14%]">PnL</th>
                                <th className="text-right px-4 py-2 w-[10%]">Uptime</th>
                                <th className="text-right px-4 py-2 w-[14%]">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                            {strategies.map((strategy) => {
                                const isRunning = String(strategy.status || '').toLowerCase() === 'running';
                                const rtStatus = getRuntimeStatus(strategy);
                                const dotColor = getHeartbeatDot(strategy);
                                const pnl = strategy.pnl?.value ?? '—';
                                const pnlPercent = strategy.pnl?.percent ?? '';
                                const pnlPositive = strategy.pnl?.isPositive ?? false;
                                const runtimeState = getRuntimeState(strategy);
                                const strategyType = strategy.strategyType ?? strategy.strategy_type;
                                const showRuntime =
                                    strategyType === 'avellaneda' &&
                                    runtimeState &&
                                    Object.keys(runtimeState).length > 0;
                                return (
                                    <React.Fragment key={strategy.id}>
                                    <tr className="hover:bg-accent/30 transition-colors">
                                        <td className="px-5 py-3">
                                            <div className="text-sm font-semibold text-white truncate" title={strategy.name}>{strategy.name}</div>
                                            <div className="text-2xs text-muted-foreground">
                                                {strategy.exchangeName ?? strategy.exchange_name ?? strategy.exchangeSlug ?? strategy.exchange_slug ?? ''}
                                            </div>
                                        </td>
                                        <td className="px-4 py-3 text-sm text-foreground">{strategy.market}</td>
                                        <td className="px-4 py-3">
                                            <div className="flex items-center gap-2">
                                                <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
                                                <span className={`text-xs font-medium truncate ${rtStatus.tone} ${rtStatus.pulse ? 'animate-pulse' : ''}`}>
                                                    {rtStatus.label}
                                                </span>
                                            </div>
                                            {(strategy.errorMessage ?? strategy.error_message) && (
                                                <div
                                                    className="text-2xs text-red-400/80 mt-0.5 truncate pl-4"
                                                    title={strategy.errorMessage ?? strategy.error_message ?? ''}
                                                >
                                                    {strategy.errorMessage ?? strategy.error_message}
                                                </div>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <div className={`text-sm font-semibold ${pnlPositive ? 'text-long' : 'text-short'}`}>
                                                {pnl}
                                            </div>
                                            <div className="text-2xs text-muted-foreground">{pnlPercent}</div>
                                        </td>
                                        <td className="px-4 py-3 text-right text-sm text-foreground">
                                            {strategy.uptime || '—'}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <div className="flex items-center justify-end gap-1">
                                                {isRunning ? (
                                                    <Button
                                                        onClick={() => handleStop(strategy.id)}
                                                        disabled={actionId === strategy.id}
                                                        className="px-3 py-1.5 text-xs bg-input hover:bg-accent text-foreground"
                                                    >
                                                        <Pause className="w-3.5 h-3.5 mr-1" />
                                                        Stop
                                                    </Button>
                                                ) : (
                                                    <>
                                                        <Button
                                                            onClick={() => handleStart(strategy.id)}
                                                            disabled={
                                                                actionId === strategy.id ||
                                                                (strategy.lifecycleStatus ?? strategy.lifecycle_status) === 'archived'
                                                            }
                                                            className="px-3 py-1.5 text-xs bg-primary text-black hover:bg-primary/80"
                                                        >
                                                            <Play className="w-3.5 h-3.5 mr-1" />
                                                            Start
                                                        </Button>
                                                        <Button
                                                            onClick={() => handleDelete(strategy.id, strategy.name)}
                                                            disabled={actionId === strategy.id}
                                                            variant="ghost"
                                                            className="p-1.5 text-muted-foreground hover:text-red-400"
                                                            title="Delete"
                                                        >
                                                            <Trash2 className="w-3.5 h-3.5" />
                                                        </Button>
                                                    </>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                    {showRuntime && runtimeState && <AvellanedaRuntimeRow state={runtimeState} />}
                                    </React.Fragment>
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
