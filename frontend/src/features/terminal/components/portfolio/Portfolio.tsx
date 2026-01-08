import { useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
    Info,
    Power,
    RotateCcw
} from 'lucide-react';
import {
    AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer
} from 'recharts';
import PortfolioTable from './PortfolioTable';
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

// --- Mock Data ---
const PERFORMANCE_DATA = [
    { time: '00:00', volume: 120000, pnl: 400 },
    { time: '04:00', volume: 450000, pnl: 1200 },
    { time: '08:00', volume: 300000, pnl: 800 },
    { time: '12:00', volume: 900000, pnl: 2100 },
    { time: '16:00', volume: 600000, pnl: 1900 },
    { time: '20:00', volume: 850000, pnl: 2400 },
];

// ==========================================
// Chart Component (Volume + PnL)
// ==========================================
const PortfolioChart = () => {
    const [range, setRange] = useState('24h');

    return (
        <div className="bg-bg-primary border border-border rounded-xl p-5 h-[350px] flex flex-col">
            <div className="flex justify-between items-center mb-6">
                <div>
                    <h3 className="text-[11px] text-text-muted uppercase tracking-widest font-bold">Performance Analytics</h3>
                    <div className="flex items-center gap-4 mt-1">
                        <span className="text-xs text-brand-500 font-mono">● PnL</span>
                        <span className="text-xs text-blue-500 font-mono">● Volume</span>
                    </div>
                </div>
                <div className="flex bg-bg-input rounded-xl p-0.5">
                    {['24h', '30d', 'All'].map(t => (
                        <button
                            key={t}
                            onClick={() => setRange(t)}
                            className={`px-3 py-1 text-[10px] font-bold rounded-xl ${range === t ? 'bg-bg-tertiary text-text-primary' : 'text-text-muted hover:text-text-secondary'}`}
                        >
                            {t}
                        </button>
                    ))}
                </div>
            </div>

            <div className="flex-1">
                <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={PERFORMANCE_DATA}>
                        <defs>
                            <linearGradient id="colorVol" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.1} />
                                <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                            </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="#252525" vertical={false} />
                        <XAxis dataKey="time" stroke="#525252" fontSize={10} tickLine={false} axisLine={false} />
                        <YAxis yAxisId="left" stroke="#525252" fontSize={10} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v / 1000}k`} />
                        <YAxis yAxisId="right" orientation="right" stroke="#525252" fontSize={10} tickLine={false} axisLine={false} />
                        <Tooltip
                            contentStyle={{ backgroundColor: '#18181b', border: '1px solid #333', fontSize: '12px', fontFamily: 'monospace' }}
                            itemStyle={{ padding: '0px', color: '#fff' }}
                            labelStyle={{ color: '#a1a1aa' }}
                        />
                        <Area yAxisId="left" type="monotone" dataKey="volume" stroke="#3b82f6" fillOpacity={1} fill="url(#colorVol)" strokeWidth={2} />
                        <Area yAxisId="right" type="monotone" dataKey="pnl" stroke="#22c55e" fill="transparent" strokeWidth={2} />
                    </AreaChart>
                </ResponsiveContainer>
            </div>
        </div>
    );
};

// ==========================================
// Delta Neutrality & Exposure
// ==========================================
const ExposureMonitor = ({ delta }: { delta: number }) => {
    return (
        <div className="bg-bg-primary border border-border rounded-xl p-5">
            <div className="flex justify-between items-start mb-6">
                <h3 className="text-[11px] text-text-muted uppercase tracking-widest font-bold">Market Exposure</h3>
                <Info className="w-3.5 h-3.5 text-text-muted" />
            </div>

            <div className="space-y-6">
                <div>
                    <div className="flex justify-between text-[10px] mb-2 font-mono">
                        <span className="text-text-muted">NET DELTA</span>
                        <span className={Math.abs(delta) < 0.1 ? 'text-brand-500' : 'text-accent-yellow'}>
                            {delta > 0 ? '+' : ''}{delta.toFixed(4)} BTC
                        </span>
                    </div>
                    <div className="h-1.5 bg-bg-input rounded-full relative">
                        <div className="absolute left-1/2 -translate-x-1/2 top-0 bottom-0 w-0.5 bg-white/20" />
                        <div
                            className={`absolute top-0 bottom-0 w-2 rounded-full transition-all ${Math.abs(delta) < 0.1 ? 'bg-brand-500' : 'bg-accent-yellow'}`}
                            style={{ left: `${50 + (delta * 50)}%` }}
                        />
                    </div>
                </div>

                <div className="grid grid-cols-2 gap-4 border-t border-border pt-4">
                    <div>
                        <p className="text-[10px] text-text-muted uppercase mb-1">Long Value</p>
                        <p className="font-mono text-sm text-text-secondary">$1,420,500</p>
                    </div>
                    <div className="text-right">
                        <p className="text-[10px] text-text-muted uppercase mb-1">Short Value</p>
                        <p className="font-mono text-sm text-text-secondary">$1,418,200</p>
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
    activeBotsCount,
    deltaMeter,
}: PortfolioProps) => {
    return (
        <div className="max-w-[1600px] mx-auto p-6 space-y-6 bg-bg-primary text-text-muted font-sans">

            {/* HEADER STATS */}
            <header className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-bg-primary border border-border p-5 rounded-xl">
                    <p className="text-[10px] text-text-muted uppercase tracking-widest mb-1 font-bold">Net Liquidation Value</p>
                    <div className="flex items-baseline gap-2">
                        <span className="text-2xl font-mono text-text-primary font-medium">${totalEquity.toLocaleString()}</span>
                        <span className="text-[10px] text-brand-500 font-mono">+0.12%</span>
                    </div>
                </div>
                <div className="bg-bg-primary border border-border p-5 rounded-xl">
                    <p className="text-[10px] text-text-muted uppercase tracking-widest mb-1 font-bold">Unrealized PnL</p>
                    <p className={`text-2xl font-mono font-medium ${totalUnrealized >= 0 ? 'text-brand-500' : 'text-short'}`}>
                        ${totalUnrealized.toLocaleString()}
                    </p>
                </div>
                <div className="bg-bg-primary border border-border p-5 rounded-xl">
                    <p className="text-[10px] text-text-muted uppercase tracking-widest mb-1 font-bold">Total Volume (24h)</p>
                    <p className="text-2xl font-mono text-text-primary font-medium">$12.4M</p>
                </div>
                <div className="bg-bg-primary border border-border p-5 rounded-xl">
                    <p className="text-[10px] text-text-muted uppercase tracking-widest mb-1 font-bold">Active Strategies</p>
                    <p className="text-2xl font-mono text-text-primary font-medium">
                        {activeBotsCount ?? 0} <span className="text-xs text-text-muted font-normal">/ 12</span>
                    </p>
                </div>
            </header>

            {/* MIDDLE SECTION: CHART & CONTROLS */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="lg:col-span-2">
                    <PortfolioChart />
                </div>

                <div className="space-y-6">
                    <ExposureMonitor delta={deltaMeter ?? -0.042} />

                    <div className="bg-bg-primary border border-border rounded-xl p-5">
                        <p className="text-[11px] text-text-muted uppercase tracking-widest font-bold mb-4">Emergency Actions</p>
                        <div className="grid grid-cols-3 gap-3">
                            <button className="flex flex-col items-center justify-center p-3 bg-bg-input border border-border rounded-xl hover:bg-bg-tertiary transition-colors group">
                                <RotateCcw className="w-4 h-4 mb-2 text-text-muted group-hover:text-text-primary" />
                                <span className="text-[10px] uppercase font-bold text-text-secondary">Grace Close</span>
                                <span className="text-[8px] text-text-muted mt-1 uppercase">Limit Orders</span>
                            </button>
                            <button className="flex flex-col items-center justify-center p-3 bg-yellow-950/20 border border-yellow-500/20 rounded-xl hover:bg-yellow-950/40 transition-colors group">
                                <Power className="w-4 h-4 mb-2 text-yellow-700 group-hover:scale-110 transition-transform" />
                                <span className="text-[10px] uppercase font-bold text-yellow-700">TWAP Close</span>
                                <span className="text-[8px] text-yellow-700 mt-1 uppercase font-bold">Market Price</span>
                            </button>
                            <button className="flex flex-col items-center justify-center p-3 bg-red-950/20 border border-red-500/20 rounded-xl hover:bg-red-950/40 transition-colors group">
                                <Power className="w-4 h-4 mb-2 text-short group-hover:scale-110 transition-transform" />
                                <span className="text-[10px] uppercase font-bold text-short">Panic Close</span>
                                <span className="text-[8px] text-red-700 mt-1 uppercase font-bold">Market Price</span>
                            </button>

                        </div>
                    </div>
                </div>
            </div>

            {/* FOOTER: STRATEGIES & POSITIONS */}
            <PortfolioTable />
        </div>
    );
};

export default Portfolio;
