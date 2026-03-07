import { useEffect, useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
    Bar, Line, ComposedChart, XAxis, YAxis, Tooltip, ResponsiveContainer,
    Cell,
} from 'recharts';
import { useQueries, useQuery } from '@tanstack/react-query';
import PortfolioTable from './PortfolioTable';
import type { ExchangeAccount, ExchangeCredential } from '../../types/types';
import { fetchWithAuth } from '../../utils/requestWithAuth';

interface PortfolioProps {
    totalEquity: number;
    totalUnrealized: number;
    totalRealized?: number;
    deltaMeter?: number;
    connectedExchangesCount?: number;
    setConnectModal?: Dispatch<SetStateAction<ExchangeAccount | null>>;
}

interface PerformancePoint {
    time: string;
    equity: number;
    pnl: number;
    volume?: number;
}

interface ChartPoint {
    time: string;
    pnl: number | null;
    volume: number | null;
    isEmpty?: boolean;
}

interface DashboardSummaryResponse {
    totalEquity: number;
    totalUnrealized: number;
    totalRealized: number;
    activeBots: number;
    volume24h: number;
}

const toSummaryNumber = (value: unknown): number => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (typeof value === 'string') {
        const parsed = Number(value.replace(/[$,]/g, ''));
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
};

interface SnapshotPosition {
    market: string;
    side?: string;
    size: number | string;
    entry_price?: number | string;
    mark_price?: number | string;
    unrealized_pnl?: number | string;
}

interface AccountSnapshot {
    ok: boolean;
    positions?: SnapshotPosition[];
}

// ==========================================
// Stat Card Component
// ==========================================
interface StatCardProps {
    label: string;
    value: string;
    change?: string;
    changeType?: 'positive' | 'negative' | 'neutral';
    icon?: React.ReactNode;
}

const StatCard = ({ label, value, change, changeType = 'neutral', icon }: StatCardProps) => (
    <div className="bg-card rounded-xl p-4 flex flex-col gap-2">
        <div className="flex items-center justify-between">
            <span className="text-2xs text-muted-foreground font-medium uppercase tracking-wide">{label}</span>
            {icon && <span className="text-muted-foreground">{icon}</span>}
        </div>
        <div className="flex items-baseline gap-2">
            <span className="text-xl font-semibold text-foreground tabular-nums">{value}</span>
            {change && (
                <span className={`text-2xs font-medium tabular-nums ${changeType === 'positive' ? 'text-long' :
                    changeType === 'negative' ? 'text-short' : 'text-muted-foreground'
                    }`}>
                    {change}
                </span>
            )}
        </div>
    </div>
);

// ==========================================
// Chart Component — Volume & PnL
// ==========================================
const RANGE_OPTIONS = ['24h', '7d', '30d', 'All'] as const;

const RANGE_INTERVALS: Record<string, { interval: number; span: number }> = {
    '24h': { interval: 60 * 60 * 1000, span: 24 * 60 * 60 * 1000 },
    '7d':  { interval: 6 * 60 * 60 * 1000, span: 7 * 24 * 60 * 60 * 1000 },
    '30d': { interval: 24 * 60 * 60 * 1000, span: 30 * 24 * 60 * 60 * 1000 },
    all:   { interval: 24 * 60 * 60 * 1000, span: 90 * 24 * 60 * 60 * 1000 },
};

function fillGaps(data: PerformancePoint[], range: string): ChartPoint[] {
    const cfg = RANGE_INTERVALS[range.toLowerCase()] ?? RANGE_INTERVALS['24h'];
    const { interval } = cfg;

    const now = Date.now();
    let start: number;
    let end: number;

    if (data.length > 0) {
        const sorted = [...data].sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
        start = Math.min(new Date(sorted[0].time).getTime(), now - cfg.span);
        end = Math.max(new Date(sorted[sorted.length - 1].time).getTime(), now);
    } else {
        end = now;
        start = now - cfg.span;
    }

    start = Math.round(start / interval) * interval;
    end = Math.round(end / interval) * interval;

    const map = new Map<number, PerformancePoint>();
    for (const p of data) {
        const t = Math.round(new Date(p.time).getTime() / interval) * interval;
        map.set(t, p);
    }

    const result: ChartPoint[] = [];
    for (let t = start; t <= end; t += interval) {
        const existing = map.get(t);
        if (existing) {
            result.push({
                time: existing.time,
                pnl: existing.pnl,
                volume: existing.volume ?? 0,
            });
        } else {
            result.push({
                time: new Date(t).toISOString(),
                pnl: 0,
                volume: 0,
                isEmpty: true,
            });
        }
    }
    return result;
}

function formatTime(iso: string, range: string): string {
    const d = new Date(iso);
    if (range === '24h') return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (range === '7d') return d.toLocaleDateString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatCompact(v: number): string {
    const abs = Math.abs(v);
    if (abs >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
    if (abs >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
    return `$${v.toFixed(0)}`;
}

function formatSummaryCurrency(v: number): string {
    const abs = Math.abs(v);
    if (abs >= 1_000_000_000) return `$${(v / 1_000_000_000).toFixed(1)}B`;
    if (abs >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
    if (abs >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
    return `$${v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

const ChartTooltip = ({ active, payload, label }: any) => {
    if (!active || !payload?.length) return null;
    const point = payload[0]?.payload as ChartPoint | undefined;
    if (!point || point.isEmpty) return null;

    return (
        <div className="bg-popover/95 backdrop-blur-sm border border-border rounded-lg px-3 py-2.5 shadow-xl">
            <p className="text-2xs text-muted-foreground mb-1.5 font-medium">{label}</p>
            <div className="space-y-1">
                {point.volume != null && (
                    <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-[2px] bg-accent-blue/70" />
                        <span className="text-2xs text-muted-foreground">Volume</span>
                        <span className="text-2xs font-medium text-foreground ml-auto tabular-nums">
                            {formatCompact(point.volume)}
                        </span>
                    </div>
                )}
                {point.pnl != null && (
                    <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-primary" />
                        <span className="text-2xs text-muted-foreground">PnL</span>
                        <span className={`text-2xs font-medium ml-auto tabular-nums ${point.pnl >= 0 ? 'text-long' : 'text-short'}`}>
                            {point.pnl >= 0 ? '+' : ''}{formatCompact(point.pnl)}
                        </span>
                    </div>
                )}
            </div>
        </div>
    );
};

const PortfolioChart = () => {
    const [range, setRange] = useState('24h');
    const [rawData, setRawData] = useState<PerformancePoint[]>([]);
    const [isLoading, setIsLoading] = useState(false);

    useEffect(() => {
        let active = true;
        const rangeKey = range.toLowerCase() === 'all' ? 'all' : range.toLowerCase();
        setIsLoading(true);
        fetchWithAuth<PerformancePoint[]>(`/api/v1/dashboard/performance?range=${rangeKey}`)
            .then((data) => {
                if (!active) return;
                setRawData(data);
            })
            .catch(() => {
                if (!active) return;
                setRawData([]);
            })
            .finally(() => {
                if (!active) return;
                setIsLoading(false);
            });
        return () => { active = false; };
    }, [range]);

    const chartData = useMemo(() => {
        const filled = fillGaps(rawData, range);
        return filled.map(p => ({
            ...p,
            time: formatTime(p.time, range),
        }));
    }, [rawData, range]);

    return (
        <div className="bg-card border border-border rounded-xl p-5 h-full flex flex-col">
            {/* Header */}
            <div className="flex justify-between items-center mb-1">
                <div className="flex items-center gap-3">
                    <h3 className="text-sm font-semibold text-foreground tracking-tight">Performance</h3>
                    <div className="flex items-center gap-3 ml-2">
                        <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                            <span className="w-2 h-2 rounded-[2px] bg-accent-blue/70" />
                            Volume
                        </span>
                        <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                            <span className="w-2 h-2 rounded-full bg-primary" />
                            PnL
                        </span>
                    </div>
                </div>
                <div className="flex bg-muted/50 rounded-lg p-0.5 border border-border">
                    {RANGE_OPTIONS.map(t => (
                        <button
                            key={t}
                            onClick={() => setRange(t)}
                            className={`px-3 py-1 text-2xs font-medium rounded-md transition-all ${
                                range === t
                                    ? 'bg-primary text-primary-foreground shadow-sm'
                                    : 'text-muted-foreground hover:text-foreground'
                            }`}
                        >
                            {t}
                        </button>
                    ))}
                </div>
            </div>

            {/* Chart */}
            <div className="flex-1 min-h-0 relative mt-2">
                {isLoading && (
                    <div className="absolute inset-0 flex items-center justify-center z-10">
                        <span className="text-2xs text-muted-foreground">Loading...</span>
                    </div>
                )}
                <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart data={chartData} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
                        <defs>
                            <linearGradient id="volGrad" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="#3b82f6" stopOpacity={0.5} />
                                <stop offset="100%" stopColor="#3b82f6" stopOpacity={0.08} />
                            </linearGradient>
                        </defs>
                        <XAxis
                            dataKey="time"
                            stroke="transparent"
                            fontSize={10}
                            tickLine={false}
                            axisLine={false}
                            tick={{ fill: '#525252' }}
                            dy={6}
                            interval="preserveStartEnd"
                        />
                        <YAxis
                            yAxisId="vol"
                            stroke="transparent"
                            fontSize={10}
                            tickLine={false}
                            axisLine={false}
                            tick={{ fill: '#525252' }}
                            tickFormatter={(v) => formatCompact(v)}
                            width={52}
                        />
                        <YAxis
                            yAxisId="pnl"
                            orientation="right"
                            stroke="transparent"
                            fontSize={10}
                            tickLine={false}
                            axisLine={false}
                            tick={{ fill: '#525252' }}
                            tickFormatter={(v) => `${v >= 0 ? '+' : ''}${formatCompact(v)}`}
                            width={56}
                        />
                        <Tooltip
                            content={<ChartTooltip />}
                            cursor={{ stroke: '#ffffff10', strokeWidth: 1 }}
                        />
                        <Bar
                            yAxisId="vol"
                            dataKey="volume"
                            fill="url(#volGrad)"
                            radius={[3, 3, 0, 0]}
                            maxBarSize={24}
                            isAnimationActive={false}
                        >
                            {chartData.map((entry, i) => (
                                <Cell
                                    key={i}
                                    fill={entry.isEmpty ? 'transparent' : 'url(#volGrad)'}
                                />
                            ))}
                        </Bar>
                        <Line
                            yAxisId="pnl"
                            type="monotone"
                            dataKey="pnl"
                            stroke="#31f794"
                            strokeWidth={2}
                            dot={false}
                            activeDot={{
                                r: 4,
                                fill: '#31f794',
                                stroke: '#0a0a0a',
                                strokeWidth: 2,
                            }}
                            connectNulls={false}
                            isAnimationActive={false}
                        />
                    </ComposedChart>
                </ResponsiveContainer>
            </div>
        </div>
    );
};

// ==========================================
// Exposure Monitor
// ==========================================
const toNum = (v: number | string | null | undefined): number => {
    if (v === undefined || v === null) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const parsed = Number(String(v).replace(/[$,]/g, ''));
    return Number.isFinite(parsed) ? parsed : 0;
};

const normalizeDashboardSummary = (payload: Record<string, unknown>): DashboardSummaryResponse => ({
    totalEquity: toSummaryNumber(payload.totalEquity ?? payload.total_equity),
    totalUnrealized: toSummaryNumber(payload.totalUnrealized ?? payload.total_unrealized),
    totalRealized: toSummaryNumber(payload.totalRealized ?? payload.total_realized),
    activeBots: toSummaryNumber(payload.activeBots ?? payload.active_bots),
    volume24h: toSummaryNumber(payload.volume24h ?? payload.volume_24h),
});

const fmtUsd = (v: number) =>
    `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

const ExposureMonitor = () => {
    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
    });

    const credentials = credentialsQuery.data ?? [];

    const snapshotQueries = useQueries({
        queries: credentials.map((cred) => ({
            queryKey: ['terminal', 'account-snapshot', cred.id],
            queryFn: () => fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${cred.id}/snapshot`),
            enabled: true,
            staleTime: 10_000,
            refetchInterval: 15_000,
        })),
    });

    const { longExposure, shortExposure, netDelta } = useMemo(() => {
        let long = 0;
        let short = 0;

        credentials.forEach((_, idx) => {
            const snap = snapshotQueries[idx]?.data;
            if (!snap?.ok || !snap.positions) return;

            snap.positions.forEach((pos) => {
                const size = toNum(pos.size);
                const mark = toNum(pos.mark_price ?? pos.entry_price);
                const notional = Math.abs(size) * mark;

                const sideStr = typeof pos.side === 'string' ? pos.side.toLowerCase() : '';
                const isShort = sideStr.includes('short') || sideStr.includes('sell') || size < 0;

                if (isShort) {
                    short += notional;
                } else {
                    long += notional;
                }
            });
        });

        const total = long + short;
        const net = total > 0 ? (long - short) / total : 0;
        return { longExposure: long, shortExposure: short, netDelta: net };
    }, [credentials, snapshotQueries.map(q => q.data)]);

    const isNeutral = Math.abs(netDelta) < 0.05;

    return (
        <div className="bg-card rounded-xl p-4">
            <div className="flex justify-between items-center mb-4">
                <h3 className="text-xs font-medium text-foreground">Market Exposure</h3>
                <span className={`text-2xs font-medium px-2 py-0.5 rounded-xl ${isNeutral ? 'bg-long/10 text-long' : 'bg-accent-yellow/10 text-accent-yellow'
                    }`}>
                    {isNeutral ? 'NEUTRAL' : 'EXPOSED'}
                </span>
            </div>

            <div className="space-y-4">
                {/* Delta Bar */}
                <div>
                    <div className="flex justify-between text-2xs mb-2">
                        <span className="text-muted-foreground">Net Delta</span>
                        <span className={isNeutral ? 'text-long' : 'text-accent-yellow'}>
                            {netDelta > 0 ? '+' : ''}{(netDelta * 100).toFixed(1)}%
                        </span>
                    </div>
                    <div className="h-2 bg-input rounded-full relative overflow-hidden">
                        <div className="absolute left-1/2 top-0 bottom-0 w-px bg-text-muted/30" />
                        <div
                            className={`absolute top-0 bottom-0 w-3 rounded-full transition-all ${isNeutral ? 'bg-long' : 'bg-accent-yellow'
                                }`}
                            style={{ left: `calc(${50 + (netDelta * 50)}% - 6px)` }}
                        />
                    </div>
                </div>

                {/* Long/Short Values */}
                <div className="grid grid-cols-2 gap-4 pt-3 border-t border-border">
                    <div>
                        <p className="text-2xs text-muted-foreground mb-1">Long Exposure</p>
                        <p className="text-sm font-medium text-long tabular-nums">{fmtUsd(longExposure)}</p>
                    </div>
                    <div className="text-right">
                        <p className="text-2xs text-muted-foreground mb-1">Short Exposure</p>
                        <p className="text-sm font-medium text-short tabular-nums">{fmtUsd(shortExposure)}</p>
                    </div>
                </div>
            </div>
        </div>
    );
};

// ==========================================
// Main Portfolio Component
// ==========================================
const Portfolio = ({
    totalEquity,
    totalUnrealized,
}: PortfolioProps) => {
    const summaryQuery = useQuery<DashboardSummaryResponse, Error>({
        queryKey: ['terminal', 'dashboard-summary'],
        queryFn: async () => {
            const payload = await fetchWithAuth<Record<string, unknown>>('/api/v1/dashboard/summary');
            return normalizeDashboardSummary(payload);
        },
        staleTime: 30_000,
    });
    const volume24h = summaryQuery.data?.volume24h ?? 0;
    const activeStrategies = summaryQuery.data?.activeBots ?? 0;

    return (
        <div className="page-container-padded custom-scrollbar">
            <div className="max-w-5xl mx-auto">
                {/* Header */}
                <div className="mb-6">
                    <h1 className="page-title">Portfolio Overview</h1>
                    <p className="page-subtitle">Track your positions and performance across all exchanges</p>
                </div>

                {/* Stats Row */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                    <StatCard
                        label="Total Balance"
                        value={`$${totalEquity.toLocaleString()}`}
                        change="+0.42%"
                        changeType="positive"

                    />
                    <StatCard
                        label="Unrealized PnL"
                        value={`${totalUnrealized >= 0 ? '+' : ''}$${totalUnrealized.toLocaleString()}`}
                        changeType={totalUnrealized >= 0 ? 'positive' : 'negative'}

                    />
                    <StatCard
                        label="24h Volume"
                        value={formatSummaryCurrency(volume24h)}
                    />
                    <StatCard
                        label="Active Strategies"
                        value={String(activeStrategies)}
                    />
                </div>

                {/* Main Content Grid */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
                    {/* Chart - spans 2 columns */}
                    <div className="lg:col-span-2" style={{ height: '320px' }}>
                        <PortfolioChart />
                    </div>

                    {/* Sidebar */}
                    <div className="space-y-4">
                        <ExposureMonitor />
                    </div>
                </div>

                {/* Positions Table */}
                <div className="bg-card border border-border rounded-xl overflow-hidden">
                    <PortfolioTable />
                </div>
            </div>
        </div>
    );
};

export default Portfolio;
