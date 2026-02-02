import { useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
    AlertTriangle,
    RotateCcw,
    Power,
} from 'lucide-react';
import {
    AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer
} from 'recharts';
import PortfolioTable from './PortfolioTable';
import { OpenAPI } from '@/client';
import type { ExchangeAccount } from '../../types/types';

interface PortfolioProps {
    totalEquity: number;
    totalUnrealized: number;
    totalRealized?: number;
    activeBotsCount?: number;
    deltaMeter?: number;
    connectedExchangesCount?: number;
    setConnectModal?: Dispatch<SetStateAction<ExchangeAccount | null>>;
}

interface PerformancePoint {
    time: string;
    equity: number;
    pnl: number;
}

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const method = 'GET' as const;
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method, url: path })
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
// Chart Component
// ==========================================
const PortfolioChart = () => {
    const [range, setRange] = useState('24h');
    const [performanceData, setPerformanceData] = useState<PerformancePoint[]>([]);
    const [isLoading, setIsLoading] = useState(false);

    useEffect(() => {
        let active = true;
        const rangeKey = range.toLowerCase() === 'all' ? 'all' : range.toLowerCase();
        setIsLoading(true);
        fetchWithAuth<PerformancePoint[]>(`/api/v1/dashboard/performance?range=${rangeKey}`)
            .then((data) => {
                if (!active) return;
                setPerformanceData(data);
            })
            .catch(() => {
                if (!active) return;
                setPerformanceData([]);
            })
            .finally(() => {
                if (!active) return;
                setIsLoading(false);
            });
        return () => {
            active = false;
        };
    }, [range]);

    return (
        <div className="bg-card rounded-xl p-4 h-full flex flex-col">
            <div className="flex justify-between items-center mb-4">
                <div className="flex items-center gap-4">
                    <h3 className="text-xs font-medium text-foreground">Equity Curve</h3>
                    <div className="flex items-center gap-3">
                        <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                            <span className="w-2 h-2 rounded-full bg-primary"></span>
                            PnL
                        </span>
                        <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                            <span className="w-2 h-2 rounded-full bg-accent-blue"></span>
                            Equity
                        </span>
                    </div>
                </div>
                <div className="flex bg-input rounded-lg p-0.5">
                    {['24h', '7d', '30d', 'All'].map(t => (
                        <button
                            key={t}
                            onClick={() => setRange(t)}
                            className={`px-2.5 py-1 text-2xs font-medium rounded-md transition-colors ${range === t
                                ? 'bg-accent text-foreground'
                                : 'text-muted-foreground hover:text-foreground'
                                }`}
                        >
                            {t}
                        </button>
                    ))}
                </div>
            </div>

            <div className="flex-1 min-h-0 relative">
                {performanceData.length === 0 ? (
                    <div className="absolute inset-0 flex items-center justify-center text-2xs text-muted-foreground">
                        {isLoading ? 'Loading performance data...' : 'No portfolio performance data yet.'}
                    </div>
                ) : (
                    <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={performanceData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                            <defs>
                                <linearGradient id="colorEquity" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.15} />
                                    <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                                </linearGradient>
                                <linearGradient id="colorPnl" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="5%" stopColor="oklch(0.65 0.18 132)" stopOpacity={0.15} />
                                    <stop offset="95%" stopColor="oklch(0.65 0.18 132)" stopOpacity={0} />
                                </linearGradient>
                            </defs>
                            <XAxis
                                dataKey="time"
                                stroke="#525252"
                                fontSize={10}
                                tickLine={false}
                                axisLine={false}
                                dy={10}
                            />
                            <YAxis
                                yAxisId="left"
                                stroke="#525252"
                                fontSize={10}
                                tickLine={false}
                                axisLine={false}
                                tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`}
                                width={50}
                            />
                            <YAxis
                                yAxisId="right"
                                orientation="right"
                                stroke="#525252"
                                fontSize={10}
                                tickLine={false}
                                axisLine={false}
                                tickFormatter={(v) => `$${v}`}
                                width={50}
                            />
                            <Tooltip
                                contentStyle={{
                                    backgroundColor: '#1a1a1a',
                                    border: '1px solid #333',
                                    borderRadius: '8px',
                                    fontSize: '11px',
                                    fontFamily: 'Inter, sans-serif'
                                }}
                                itemStyle={{ padding: '2px 0', color: '#fff' }}
                                labelStyle={{ color: '#888', marginBottom: '4px' }}
                            />
                            <Area
                                yAxisId="left"
                                type="monotone"
                                dataKey="equity"
                                stroke="#3b82f6"
                                fillOpacity={1}
                                fill="url(#colorEquity)"
                                strokeWidth={1.5}
                            />
                            <Area
                                yAxisId="right"
                                type="monotone"
                                dataKey="pnl"
                                stroke="oklch(0.65 0.18 132)"
                                fillOpacity={1}
                                fill="url(#colorPnl)"
                                strokeWidth={1.5}
                            />
                        </AreaChart>
                    </ResponsiveContainer>
                )}
            </div>
        </div>
    );
};

// ==========================================
// Exposure Monitor
// ==========================================
const ExposureMonitor = ({ delta }: { delta: number }) => {
    const isNeutral = Math.abs(delta) < 0.1;

    return (
        <div className="bg-card rounded-xl p-4">
            <div className="flex justify-between items-center mb-4">
                <h3 className="text-xs font-medium text-foreground">Market Exposure</h3>
                <span className={`text-2xs font-medium px-2 py-0.5 rounded-md ${isNeutral ? 'bg-long/10 text-long' : 'bg-accent-yellow/10 text-accent-yellow'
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
                            {delta > 0 ? '+' : ''}{delta.toFixed(4)} BTC
                        </span>
                    </div>
                    <div className="h-2 bg-input rounded-full relative overflow-hidden">
                        <div className="absolute left-1/2 top-0 bottom-0 w-px bg-text-muted/30" />
                        <div
                            className={`absolute top-0 bottom-0 w-3 rounded-full transition-all ${isNeutral ? 'bg-long' : 'bg-accent-yellow'
                                }`}
                            style={{ left: `calc(${50 + (delta * 50)}% - 6px)` }}
                        />
                    </div>
                </div>

                {/* Long/Short Values */}
                <div className="grid grid-cols-2 gap-4 pt-3 border-t border-border">
                    <div>
                        <p className="text-2xs text-muted-foreground mb-1">Long Exposure</p>
                        <p className="text-sm font-medium text-long tabular-nums">$1,420,500</p>
                    </div>
                    <div className="text-right">
                        <p className="text-2xs text-muted-foreground mb-1">Short Exposure</p>
                        <p className="text-sm font-medium text-short tabular-nums">$1,418,200</p>
                    </div>
                </div>
            </div>
        </div>
    );
};

// ==========================================
// Quick Actions
// ==========================================
const QuickActions = () => (
    <div className="bg-card rounded-xl p-4">
        <h3 className="text-xs font-medium text-foreground mb-4">Emergency Controls</h3>
        <div className="grid grid-cols-3 gap-2">
            <button className="flex flex-col items-center justify-center p-3 bg-input rounded-lg hover:bg-accent transition-colors group">
                <RotateCcw className="w-4 h-4 mb-1.5 text-muted-foreground group-hover:text-foreground transition-colors" />
                <span className="text-2xs font-medium text-foreground">Grace Close</span>
            </button>
            <button className="flex flex-col items-center justify-center p-3 bg-accent-yellow/10 rounded-lg hover:bg-accent-yellow/20 transition-colors group">
                <Power className="w-4 h-4 mb-1.5 text-accent-yellow" />
                <span className="text-2xs font-medium text-accent-yellow">TWAP Exit</span>
            </button>
            <button className="flex flex-col items-center justify-center p-3 bg-short/10 rounded-lg hover:bg-short/20 transition-colors group">
                <AlertTriangle className="w-4 h-4 mb-1.5 text-short" />
                <span className="text-2xs font-medium text-short">Panic Close</span>
            </button>
        </div>
    </div>
);

// ==========================================
// Main Portfolio Component
// ==========================================
const Portfolio = ({
    totalEquity,
    totalUnrealized,
    activeBotsCount,
    deltaMeter,
}: PortfolioProps) => {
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
                        label="Net Liquidation"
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
                        value="$12.4M"
                        change="+18.2%"
                        changeType="positive"

                    />
                    <StatCard
                        label="Active Strategies"
                        value={`${activeBotsCount ?? 0}/12`}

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
                        <ExposureMonitor delta={deltaMeter ?? -0.042} />
                        <QuickActions />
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
