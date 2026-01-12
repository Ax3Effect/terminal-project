import { useState, useEffect } from 'react';
import {
    RefreshCw,
    Info,
    ChevronDown,
    TrendingUp,
    Zap,
    Target
} from 'lucide-react';

// --- Types ---
interface FundingRate {
    r1h: number;
    r8h: number;
    r1d: number;
    rYear: number;
}

type TimePeriod = '1h' | '1d' | '8h' | '1y';

interface ArbOpportunity {
    id: string;
    asset: string;
    longEx: string;
    shortEx: string;
    funding: FundingRate;
    maxLevLong: number;
    maxLevShort: number;
    spread: number;
    oiLong: number;
    oiShort: number;
    volume: number;
}

// --- Constants ---
const EXCHANGE_LOGOS: Record<string, string> = {
    'Extended Exchange': '/exchanges/ExtendedTerminalLogoMini.png',
    'Variational Omni Exchange': '/exchanges/VariationalTerminalLogoMini.png',
};

const EXCHANGE_MAX_LEVERAGE: Record<string, number> = {
    'Extended Exchange': 10,
    'Variational Omni Exchange': 25,
};

// --- Mock Data Generator ---
const generateOpportunities = (): ArbOpportunity[] => {
    const assets = ['BTC', 'ETH', 'SOL', 'AVAX', 'SUI', 'ARB', 'OP', 'LINK', 'DOGE', 'PEPE'];
    const exchanges = ['Extended Exchange', 'Variational Omni Exchange'];

    return assets.map((asset, i) => {
        const longEx = exchanges[Math.floor(Math.random() * exchanges.length)];
        let shortEx = exchanges[Math.floor(Math.random() * exchanges.length)];
        while (shortEx === longEx) shortEx = exchanges[Math.floor(Math.random() * exchanges.length)];

        return {
            id: `arb-${i}`,
            asset,
            longEx,
            shortEx,
            funding: {
                r1h: (Math.random() * 0.005),
                r1d: (Math.random() * 0.03),
                r8h: (Math.random() * 0.04),
                rYear: (Math.random() * 40 + 5),
            },
            maxLevLong: EXCHANGE_MAX_LEVERAGE[longEx] || 10,
            maxLevShort: EXCHANGE_MAX_LEVERAGE[shortEx] || 10,
            spread: Math.random() * 0.15 + 0.01,
            oiLong: Math.random() * 100 + 5,
            oiShort: Math.random() * 80 + 5,
            volume: Math.random() * 500 + 20
        };
    }).sort((a, b) => b.funding.rYear - a.funding.rYear);
};

// ==========================================
// Stat Card Component
// ==========================================
interface StatCardProps {
    label: string;
    value: string;
    subValue?: string;
    icon?: React.ReactNode;
    highlight?: boolean;
}

const StatCard = ({ label, value, subValue, icon, highlight }: StatCardProps) => (
    <div className={`bg-bg-primary rounded-xl p-4 ${highlight ? 'ring-1 ring-brand-500/30' : ''}`}>
        <div className="flex items-center justify-between mb-2">
            <span className="text-2xs text-text-muted font-medium uppercase tracking-wide">{label}</span>
            {icon && <span className="text-text-muted">{icon}</span>}
        </div>
        <div className="flex items-baseline gap-2">
            <span className={`text-xl font-semibold tabular-nums ${highlight ? 'text-brand-400' : 'text-text-primary'}`}>
                {value}
            </span>
            {subValue && (
                <span className="text-2xs font-medium text-text-muted">{subValue}</span>
            )}
        </div>
    </div>
);

// ==========================================
// Main Funding Component
// ==========================================
const Funding = () => {
    const [data, setData] = useState<ArbOpportunity[]>([]);
    const [amounts, setAmounts] = useState<Record<string, string>>({});
    const [hoveredRow, setHoveredRow] = useState<string | null>(null);
    const [selectedPeriod, setSelectedPeriod] = useState<TimePeriod>('1y');
    const [showPeriodDropdown, setShowPeriodDropdown] = useState(false);

    useEffect(() => {
        setData(generateOpportunities());
    }, []);

    const handleRefresh = () => setData(generateOpportunities());

    const handleAmountChange = (id: string, value: string) => {
        setAmounts(prev => ({ ...prev, [id]: value }));
    };

    const formatPercent = (val: number) => `${val.toFixed(4)}%`;
    const formatApr = (val: number) => `${val.toFixed(2)}%`;

    const getFundingRate = (funding: FundingRate, period: TimePeriod): number => {
        switch (period) {
            case '1h': return funding.r1h;
            case '1d': return funding.r1d;
            case '8h': return funding.r8h;
            case '1y': return funding.rYear;
        }
    };

    const formatFundingRate = (val: number, period: TimePeriod): string => {
        return period === '1y' ? formatApr(val) : formatPercent(val);
    };

    // Calculate summary stats
    const avgApr = data.length > 0 ? data.reduce((sum, d) => sum + d.funding.rYear, 0) / data.length : 0;
    const bestApr = data.length > 0 ? Math.max(...data.map(d => d.funding.rYear)) : 0;
    const totalVolume = data.reduce((sum, d) => sum + d.volume, 0);

    return (
        <div className="h-full flex flex-col gap-1 p-1 bg-bg-secondary overflow-hidden">
            {/* Header Stats Row */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-1 shrink-0">
                <StatCard
                    label="Best APR"
                    value={`${bestApr.toFixed(1)}%`}
                    subValue="annualized"
                    icon={<TrendingUp className="w-3.5 h-3.5 text-brand-500" />}
                    highlight
                />
                <StatCard
                    label="Avg APR"
                    value={`${avgApr.toFixed(1)}%`}
                    icon={<Target className="w-3.5 h-3.5" />}
                />
                <StatCard
                    label="Active Opportunities"
                    value={`${data.length}`}
                    subValue="pairs"
                    icon={<Zap className="w-3.5 h-3.5" />}
                />
                <StatCard
                    label="Total Volume (24h)"
                    value={`$${(totalVolume / 1000).toFixed(1)}B`}
                    icon={<Info className="w-3.5 h-3.5" />}
                />
            </div>

            {/* Main Table */}
            <div className="flex-1 bg-bg-primary rounded-xl overflow-hidden flex flex-col min-h-0">
                {/* Table Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
                    <div className="flex items-center gap-3">
                        <h2 className="text-xs font-medium text-text-secondary">Funding Arbitrage Scanner</h2>
                        <span className="text-2xs text-text-muted px-2 py-0.5 bg-bg-input rounded-md">
                            Delta Neutral
                        </span>
                    </div>
                    <button
                        onClick={handleRefresh}
                        className="p-1.5 hover:bg-bg-hover rounded-lg transition-colors"
                    >
                        <RefreshCw className="w-4 h-4 text-text-muted hover:text-text-primary" />
                    </button>
                </div>

                {/* Table */}
                <div className="flex-1 overflow-auto">
                    <table className="w-full text-left">
                        <thead className="sticky top-0 z-10">
                            <tr className="bg-bg-input text-2xs uppercase text-text-muted font-medium">
                                <th className="p-3 pl-4">Asset</th>
                                <th className="p-3">Long</th>
                                <th className="p-3">Short</th>
                                <th className="p-3 text-right">Spread</th>
                                <th className="p-3 text-right">
                                    <div className="flex items-center justify-end gap-1.5 relative">
                                        <span>Funding</span>
                                        <button
                                            onClick={() => setShowPeriodDropdown(!showPeriodDropdown)}
                                            className="flex items-center gap-1 px-1.5 py-0.5 bg-bg-tertiary hover:bg-bg-hover rounded transition-colors"
                                        >
                                            <span className="text-brand-400 font-medium">{selectedPeriod.toUpperCase()}</span>
                                            <ChevronDown className="w-3 h-3" />
                                        </button>
                                        {showPeriodDropdown && (
                                            <div className="absolute top-full right-0 mt-1 bg-bg-dropdown border border-border rounded-lg shadow-xl z-50 overflow-hidden">
                                                {(['1h', '1d', '8h', '1y'] as TimePeriod[]).map((period) => (
                                                    <button
                                                        key={period}
                                                        onClick={() => {
                                                            setSelectedPeriod(period);
                                                            setShowPeriodDropdown(false);
                                                        }}
                                                        className={`w-full px-4 py-2 text-left text-2xs hover:bg-bg-hover transition-colors ${selectedPeriod === period ? 'bg-bg-hover text-brand-400' : 'text-text-secondary'
                                                            }`}
                                                    >
                                                        {period.toUpperCase()}
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                </th>
                                <th className="p-3 text-right">OI (L/S)</th>
                                <th className="p-3 text-right">Vol</th>
                                <th className="p-3 text-center min-w-[260px]">Execute</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                            {data.map((row) => (
                                <tr key={row.id} className="hover:bg-bg-hover/50 transition-colors">
                                    {/* Asset */}
                                    <td className="p-3 pl-4">
                                        <span className="font-semibold text-sm text-text-primary">{row.asset}</span>
                                    </td>

                                    {/* Long Exchange */}
                                    <td className="p-3">
                                        <div className="flex items-center gap-2">
                                            <img
                                                src={EXCHANGE_LOGOS[row.longEx] || EXCHANGE_LOGOS['Extended Exchange']}
                                                alt={row.longEx}
                                                className="w-5 h-5 rounded-full object-cover"
                                            />
                                            <span className="text-2xs text-long font-medium">{row.maxLevLong}x</span>
                                        </div>
                                    </td>

                                    {/* Short Exchange */}
                                    <td className="p-3">
                                        <div className="flex items-center gap-2">
                                            <img
                                                src={EXCHANGE_LOGOS[row.shortEx] || EXCHANGE_LOGOS['Extended Exchange']}
                                                alt={row.shortEx}
                                                className="w-5 h-5 rounded-full object-cover"
                                            />
                                            <span className="text-2xs text-short font-medium">{row.maxLevShort}x</span>
                                        </div>
                                    </td>

                                    {/* Spread */}
                                    <td className="p-3 text-right">
                                        <span className="text-xs font-medium text-accent-yellow tabular-nums">
                                            {formatPercent(row.spread)}
                                        </span>
                                    </td>

                                    {/* Funding */}
                                    <td
                                        className="p-3 text-right relative"
                                        onMouseEnter={() => setHoveredRow(row.id)}
                                        onMouseLeave={() => setHoveredRow(null)}
                                    >
                                        <span className="text-sm font-semibold text-brand-400 tabular-nums cursor-help">
                                            {formatFundingRate(getFundingRate(row.funding, selectedPeriod), selectedPeriod)}
                                        </span>

                                        {/* Tooltip */}
                                        {hoveredRow === row.id && (
                                            <div className="absolute right-0 top-full z-50 bg-bg-dropdown border border-border rounded-xl p-3 shadow-2xl min-w-[260px] mt-1">
                                                <div className="text-2xs text-text-muted uppercase mb-2 font-medium">Leverage-Adjusted APR</div>
                                                <div className="space-y-3">
                                                    <div className="pb-2 border-b border-border">
                                                        <div className="flex items-center gap-2 mb-2">
                                                            <img src={EXCHANGE_LOGOS[row.longEx]} alt={row.longEx} className="w-4 h-4 rounded-full" />
                                                            <span className="text-2xs text-text-secondary">{row.longEx}</span>
                                                            <span className="text-2xs ml-auto text-long bg-long/10 px-1.5 py-0.5 rounded">Long {row.maxLevLong}x</span>
                                                        </div>
                                                        <div className="grid grid-cols-2 gap-1 text-2xs">
                                                            <div className="flex justify-between"><span className="text-text-muted">1H:</span><span className="text-long">{formatPercent(row.funding.r1h * row.maxLevLong)}</span></div>
                                                            <div className="flex justify-between"><span className="text-text-muted">8H:</span><span className="text-long">{formatPercent(row.funding.r8h * row.maxLevLong)}</span></div>
                                                            <div className="flex justify-between"><span className="text-text-muted">1D:</span><span className="text-long">{formatPercent(row.funding.r1d * row.maxLevLong)}</span></div>
                                                            <div className="flex justify-between"><span className="text-text-muted">APR:</span><span className="text-brand-400 font-semibold">{formatApr(row.funding.rYear * row.maxLevLong)}</span></div>
                                                        </div>
                                                    </div>
                                                    <div>
                                                        <div className="flex items-center gap-2 mb-2">
                                                            <img src={EXCHANGE_LOGOS[row.shortEx]} alt={row.shortEx} className="w-4 h-4 rounded-full" />
                                                            <span className="text-2xs text-text-secondary">{row.shortEx}</span>
                                                            <span className="text-2xs ml-auto text-short bg-short/10 px-1.5 py-0.5 rounded">Short {row.maxLevShort}x</span>
                                                        </div>
                                                        <div className="grid grid-cols-2 gap-1 text-2xs">
                                                            <div className="flex justify-between"><span className="text-text-muted">1H:</span><span className="text-short">{formatPercent(row.funding.r1h * row.maxLevShort)}</span></div>
                                                            <div className="flex justify-between"><span className="text-text-muted">8H:</span><span className="text-short">{formatPercent(row.funding.r8h * row.maxLevShort)}</span></div>
                                                            <div className="flex justify-between"><span className="text-text-muted">1D:</span><span className="text-short">{formatPercent(row.funding.r1d * row.maxLevShort)}</span></div>
                                                            <div className="flex justify-between"><span className="text-text-muted">APR:</span><span className="text-brand-400 font-semibold">{formatApr(row.funding.rYear * row.maxLevShort)}</span></div>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                    </td>

                                    {/* OI */}
                                    <td className="p-3 text-right">
                                        <div className="flex flex-col text-2xs tabular-nums">
                                            <span className="text-long">${row.oiLong.toFixed(0)}M</span>
                                            <span className="text-short">${row.oiShort.toFixed(0)}M</span>
                                        </div>
                                    </td>

                                    {/* Volume */}
                                    <td className="p-3 text-right">
                                        <span className="text-xs font-medium text-text-secondary tabular-nums">
                                            ${row.volume.toFixed(0)}M
                                        </span>
                                    </td>

                                    {/* Execute */}
                                    <td className="p-3">
                                        <div className="flex items-center gap-2">
                                            <div className="relative flex-1">
                                                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-2xs text-text-muted">$</span>
                                                <input
                                                    type="text"
                                                    placeholder="Amount"
                                                    value={amounts[row.id] || ''}
                                                    onChange={(e) => handleAmountChange(row.id, e.target.value)}
                                                    className="w-full bg-bg-input border border-border rounded-lg pl-5 pr-2 py-1.5 text-2xs text-right focus:border-brand-500 outline-none tabular-nums"
                                                />
                                            </div>
                                            <div className="flex gap-1">
                                                <button className="px-2 py-1.5 bg-bg-input hover:bg-bg-hover text-2xs font-medium rounded-lg transition-colors">
                                                    LIMIT
                                                </button>
                                                <button className="px-2 py-1.5 bg-brand-500 hover:bg-brand-600 text-white text-2xs font-medium rounded-lg transition-colors">
                                                    TAKER
                                                </button>
                                            </div>
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>

                {/* Footer */}
                <div className="px-4 py-2 border-t border-border flex items-center gap-2 text-2xs text-text-muted shrink-0">
                    <Info className="w-3.5 h-3.5" />
                    <span>Real-time estimates. Max Leverage APR assumes optimal margin efficiency.</span>
                </div>
            </div>
        </div>
    );
};

export default Funding;
