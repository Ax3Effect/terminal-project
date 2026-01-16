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
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [amounts, setAmounts] = useState<Record<string, string>>({});
    const [sliderVal, setSliderVal] = useState<Record<string, number>>({});
    const [orderType, setOrderType] = useState<Record<string, 'LIMIT' | 'MARKET'>>({});
    const [hoveredRow, setHoveredRow] = useState<string | null>(null);
    const [selectedPeriod, setSelectedPeriod] = useState<TimePeriod>('1y');
    const [showPeriodDropdown, setShowPeriodDropdown] = useState(false);

    useEffect(() => {
        setData(generateOpportunities());
    }, []);

    const handleRefresh = () => setData(generateOpportunities());

    const handleAmountChange = (id: string, value: string) => {
        setAmounts(prev => ({ ...prev, [id]: value }));
        setSliderVal(prev => ({ ...prev, [id]: 0 })); // Reset slider on manual input
    };

    const handleSliderChange = (id: string, val: number) => {
        setSliderVal(prev => ({ ...prev, [id]: val }));
        // Mock calculation: assume $10,000 max for demo
        const maxAmt = 10000;
        setAmounts(prev => ({ ...prev, [id]: (maxAmt * (val / 100)).toFixed(2) }));
    };

    const handleOrderTypeChange = (id: string, type: 'LIMIT' | 'MARKET') => {
        setOrderType(prev => ({ ...prev, [id]: type }));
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

    const selectedOpp = data.find(d => d.id === selectedId);

    return (
        <div className="page-container-padded">
            <div className="mx-[5%] xl:mx-[10%] min-w-0 flex gap-6 h-full">

                {/* Left: Main Table */}
                <div className="flex-1 bg-bg-primary rounded-xl overflow-hidden flex flex-col min-h-0 border border-border">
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
                    <div className="flex-1 overflow-auto custom-scrollbar">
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
                                                onClick={(e) => { e.stopPropagation(); setShowPeriodDropdown(!showPeriodDropdown); }}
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
                                                            onClick={(e) => {
                                                                e.stopPropagation();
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
                                    <th className="p-3 text-right pr-4">Vol</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                                {data.map((row) => (
                                    <tr
                                        key={row.id}
                                        onClick={() => setSelectedId(row.id)}
                                        className={`cursor-pointer transition-colors ${selectedId === row.id
                                            ? 'bg-brand-900/20 border-l-2 border-l-brand-500'
                                            : 'hover:bg-bg-hover/50 border-l-2 border-l-transparent'
                                            }`}
                                    >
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
                                                <div className="absolute right-0 top-full z-50 bg-bg-dropdown border border-border rounded-xl p-3 shadow-2xl min-w-[260px] mt-1 pointer-events-none">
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
                                        <td className="p-3 text-right pr-4">
                                            <span className="text-xs font-medium text-text-secondary tabular-nums">
                                                ${row.volume.toFixed(0)}M
                                            </span>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {/* Footer */}
                    <div className="px-4 py-2 border-t border-border flex items-center gap-2 text-2xs text-text-muted shrink-0 bg-bg-primary">
                        <Info className="w-3.5 h-3.5" />
                        <span>Real-time estimates. Max Leverage APR assumes optimal margin efficiency.</span>
                    </div>
                </div>

                {/* Right: Execution Panel */}
                <div className="w-[320px] shrink-0 h-full bg-bg-primary border border-none rounded-xl flex flex-col overflow-hidden">
                    {/* SCROLLABLE CONTENT */}
                    <div className="flex-1 overflow-auto p-3">
                        {selectedOpp ? (
                            <div className="flex flex-col gap-3">
                                {/* Asset Info Header */}
                                <div className="flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                        <span className="text-lg font-bold text-white">{selectedOpp.asset}</span>
                                        <span className="text-2xs font-bold text-brand-400 bg-brand-500/10 px-1.5 py-0.5 rounded border border-brand-500/20">
                                            {formatApr(selectedOpp.funding.rYear)} APR
                                        </span>
                                    </div>
                                    <span className="text-2xs text-text-muted">Delta Neutral</span>
                                </div>

                                {/* 1. Order Type Selector */}
                                <div className="flex bg-bg-primary border border-border rounded-xl p-1">
                                    {['LIMIT', 'MARKET'].map(type => (
                                        <button
                                            key={type}
                                            onClick={() => handleOrderTypeChange(selectedOpp.id, type as 'LIMIT' | 'MARKET')}
                                            className={`flex-1 py-1.5 text-2xs font-bold rounded-xl transition-colors ${(orderType[selectedOpp.id] || 'MARKET') === type ? 'bg-bg-input text-brand-400 shadow-sm' : 'text-text-muted hover:text-text-secondary'
                                                }`}
                                        >
                                            {type}
                                        </button>
                                    ))}
                                </div>

                                {/* 2. Leverage Info */}
                                <div className="flex justify-between items-center text-2xs text-text-secondary px-1">
                                    <div className="flex items-center gap-1">
                                        <span>Leverage</span>
                                        <Info className="w-2.5 h-2.5 text-text-tertiary" />
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-long font-medium">Long {selectedOpp.maxLevLong}x</span>
                                        <span className="text-text-muted">/</span>
                                        <span className="text-short font-medium">Short {selectedOpp.maxLevShort}x</span>
                                    </div>
                                </div>

                                {/* 3. Inputs */}
                                <div className="space-y-3">
                                    {/* Price Input (Only for Limit) */}
                                    {orderType[selectedOpp.id] === 'LIMIT' && (
                                        <div className="space-y-1">
                                            <div className="flex justify-between text-2xs text-text-muted px-1">
                                                <span>Price</span>
                                                <span className="cursor-pointer hover:text-brand-400 decoration-dotted underline">Last</span>
                                            </div>
                                            <div className="relative group">
                                                <input
                                                    type="text"
                                                    className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus:outline-none focus:border-border-500 transition-colors"
                                                    placeholder="0.00"
                                                />
                                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-text-tertiary font-bold">USD</span>
                                            </div>
                                        </div>
                                    )}

                                    {/* Amount Input */}
                                    <div className="space-y-1">
                                        <div className="flex justify-between text-2xs text-text-muted px-1">
                                            <span>Amount</span>
                                            <span className="cursor-pointer hover:text-white text-brand-400 font-bold">USDC</span>
                                        </div>
                                        <div className="relative group">
                                            <input
                                                type="text"
                                                value={amounts[selectedOpp.id] || ''}
                                                onChange={(e) => handleAmountChange(selectedOpp.id, e.target.value)}
                                                className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus:outline-none focus:border-border-500 transition-colors"
                                                placeholder="0.00"
                                            />
                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-text-tertiary font-bold">USDC</span>
                                        </div>
                                    </div>
                                </div>

                                {/* 4. Slider */}
                                <div className="mb-4 mt-2">
                                    <div className="relative h-6 flex items-center">
                                        {/* Track */}
                                        <div className="absolute w-full h-1.5 bg-bg-border rounded-full overflow-hidden">
                                            <div
                                                className="h-full transition-all duration-75 bg-brand-500/50"
                                                style={{ width: `${sliderVal[selectedOpp.id] || 0}%` }}
                                            />
                                        </div>

                                        {/* Ticks */}
                                        <div className="absolute w-full h-1.5 flex justify-between px-0.5 pointer-events-none">
                                            {[0, 25, 50, 75, 100].map(tick => (
                                                <div key={tick} className={`w-[2px] h-full ${(sliderVal[selectedOpp.id] || 0) >= tick ? 'bg-brand-500' : 'bg-black/50'}`} />
                                            ))}
                                        </div>

                                        {/* Input Range */}
                                        <input
                                            type="range"
                                            min="0"
                                            max="100"
                                            step="1"
                                            value={sliderVal[selectedOpp.id] || 0}
                                            onChange={(e) => handleSliderChange(selectedOpp.id, Number(e.target.value))}
                                            className="absolute w-full h-full opacity-0 cursor-pointer z-20"
                                        />

                                        {/* Custom Thumb */}
                                        <div
                                            className="absolute h-4 w-4 rounded-full flex items-center justify-center shadow-lg pointer-events-none transition-all duration-75 z-10 bg-brand-500"
                                            style={{ left: `calc(${sliderVal[selectedOpp.id] || 0}% - 8px)` }}
                                        >
                                            <div className="w-1.5 h-1.5 bg-bg-primary rounded-full" />
                                        </div>
                                    </div>

                                    {/* Percentage Labels */}
                                    <div className="flex justify-between mt-1 px-0.5">
                                        {[0, 25, 50, 75, 100].map(tick => (
                                            <button
                                                key={tick}
                                                onClick={() => handleSliderChange(selectedOpp.id, tick)}
                                                className={`text-3xs font-medium transition-colors ${(sliderVal[selectedOpp.id] || 0) === tick ? 'text-brand-400' : 'text-text-muted hover:text-text-secondary'}`}
                                            >
                                                {tick}%
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                {/* BOTTOM SECTION */}
                                <div className="flex flex-col gap-3 mt-4">
                                    {/* Summary Stats */}
                                    <div className="bg-bg-input rounded-xl p-3 space-y-2 border border-border">
                                        <div className="flex justify-between text-2xs">
                                            <span className="text-text-muted">Est. Monthly Yield</span>
                                            <span className="text-brand-400 font-bold">+${((Number(amounts[selectedOpp.id] || 0) * (selectedOpp.funding.rYear / 100)) / 12).toFixed(2)}</span>
                                        </div>
                                        <div className="flex justify-between text-2xs">
                                            <span className="text-text-muted">Margin Required</span>
                                            <span className="text-white font-bold">${Number(amounts[selectedOpp.id] || 0).toFixed(2)}</span>
                                        </div>
                                        <div className="flex justify-between text-2xs">
                                            <span className="text-text-muted">Est. Fees (0.05%)</span>
                                            <span className="text-text-secondary font-medium">${(Number(amounts[selectedOpp.id] || 0) * 0.0005).toFixed(2)}</span>
                                        </div>
                                        <div className="flex justify-between text-2xs pt-2 border-t border-border mt-2">
                                            <span className="text-text-muted">Exchanges</span>
                                            <div className="flex gap-2">
                                                <span className="text-long font-medium">{selectedOpp.longEx.split(' ')[0]}</span>
                                                <span className="text-text-muted">/</span>
                                                <span className="text-short font-medium">{selectedOpp.shortEx.split(' ')[0]}</span>
                                            </div>
                                        </div>
                                    </div>

                                    {/* Execute Button */}
                                    <button className="py-3.5 rounded-xl font-bold text-sm text-black transition-all active:scale-[0.98] shadow-lg flex items-center justify-center gap-2 bg-brand-500 hover:bg-brand-400 disabled:bg-brand-500/50 disabled:cursor-not-allowed disabled:shadow-none">

                                        DEPLOY STRATEGY
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <div className="h-full flex flex-col items-center justify-center text-center text-text-muted py-12">
                                <div className="w-12 h-12 rounded-full bg-bg-input flex items-center justify-center mb-4">
                                    <Target className="w-6 h-6 opacity-50" />
                                </div>
                                <h4 className="font-medium text-text-secondary mb-1">No Opportunity Selected</h4>
                                <p className="text-xs">Select an arbitrage pair from the table.</p>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default Funding;
