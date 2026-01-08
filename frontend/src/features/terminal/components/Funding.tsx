import { useState, useEffect } from 'react';
import {
    RefreshCw,
    Info,
    ChevronDown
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
    spread: number; // Price difference %
    oiLong: number; // in millions
    oiShort: number; // in millions
    volume: number; // in millions
}

// --- Constants & Assets ---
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

    return (
        <div className="w-full h-full bg-bg-primary text-text-primary font-sans overflow-auto [&::-webkit-scrollbar]:hidden [-ms-overflow-style:'none'] [scrollbar-width:'none']">
            <div className="w-[100%] mx-auto py-6">
                {/* HEADER */}
                <header className="flex justify-between items-center mb-6">
                    <div>
                        <h1 className="text-2xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-brand-400 to-brand-600">
                            Funding Arbitrage
                        </h1>
                        <p className="text-sm text-text-muted mt-1">
                            Delta Neutral Strategy • Spot/Perp & Perp/Perp Scanner
                        </p>
                    </div>
                    <button
                        onClick={handleRefresh}
                        className="p-2 bg-bg-secondary hover:bg-bg-tertiary rounded-xl border border-border transition-all active:scale-95"
                    >
                        <RefreshCw className="w-5 h-5 text-text-secondary" />
                    </button>
                </header>

                {/* TABLE */}
                <div className="bg-bg-secondary/30 border border-border rounded-xl overflow-hidden backdrop-blur-sm">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="bg-bg-secondary border-b border-border text-[10px] uppercase  text-text-muted font-bold">
                                <th className="p-3 pl-4">Asset</th>
                                <th className="p-3">Long</th>
                                <th className="p-3">Short</th>
                                <th className="p-3 text-right">Spread</th>
                                <th className="p-3 text-right">
                                    <div className="flex items-center justify-end gap-1 relative">
                                        <span>Funding</span>
                                        <button
                                            onClick={() => setShowPeriodDropdown(!showPeriodDropdown)}
                                            className="flex items-center gap-1 px-2 py-0.5 bg-bg-tertiary hover:bg-bg-primary rounded border border-border transition-colors"
                                        >
                                            <span className="text-brand-400 font-mono">{selectedPeriod.toUpperCase()}</span>
                                            <ChevronDown className="w-3 h-3" />
                                        </button>
                                        {showPeriodDropdown && (
                                            <div className="absolute top-full right-0 mt-1 bg-bg-secondary border border-border rounded-lg shadow-xl z-50 overflow-hidden">
                                                {(['1h', '1d', '8h', '1y'] as TimePeriod[]).map((period) => (
                                                    <button
                                                        key={period}
                                                        onClick={() => {
                                                            setSelectedPeriod(period);
                                                            setShowPeriodDropdown(false);
                                                        }}
                                                        className={`w-full px-4 py-2 text-left text-xs font-mono hover:bg-bg-tertiary transition-colors ${selectedPeriod === period ? 'bg-bg-tertiary text-brand-400' : 'text-text-secondary'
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
                                <th className="p-3 text-right">Vol (24h)</th>
                                <th className="p-3 text-center min-w-[280px]">Execution</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border/50">
                            {data.map((row) => (
                                <tr key={row.id} className="hover:bg-bg-tertiary/50 transition-colors group">
                                    {/* ASSET */}
                                    <td className="p-3 pl-4">
                                        <div className="flex items-center gap-2">

                                            <div className="font-bold text-sm tracking-tight">{row.asset}</div>
                                        </div>
                                    </td>

                                    {/* LONG EXCHANGE */}
                                    <td className="p-3">
                                        <div className="flex items-center gap-2">
                                            <img
                                                src={EXCHANGE_LOGOS[row.longEx] || EXCHANGE_LOGOS['Extended Exchange']}
                                                alt={row.longEx}
                                                className="w-6 h-6 rounded-full object-cover"
                                            />

                                        </div>
                                    </td>

                                    {/* SHORT EXCHANGE */}
                                    <td className="p-3">
                                        <div className="flex items-center gap-2">
                                            <img
                                                src={EXCHANGE_LOGOS[row.shortEx] || EXCHANGE_LOGOS['Extended Exchange']}
                                                alt={row.shortEx}
                                                className="w-6 h-6 rounded-full object-cover"
                                            />

                                        </div>
                                    </td>

                                    {/* SPREAD */}
                                    <td className="p-3 text-right">
                                        <div className="font-mono text-sm text-brand-400">
                                            {formatPercent(row.spread)}
                                        </div>
                                    </td>

                                    {/* FUNDING RATES */}
                                    <td
                                        className="p-3 text-right relative"
                                        onMouseEnter={() => setHoveredRow(row.id)}
                                        onMouseLeave={() => setHoveredRow(null)}
                                    >
                                        <div className="flex justify-end">
                                            <span className="font-mono text-sm font-bold text-brand-400">
                                                {formatFundingRate(getFundingRate(row.funding, selectedPeriod), selectedPeriod)}
                                            </span>
                                        </div>

                                        {/* TOOLTIP */}
                                        {hoveredRow === row.id && (
                                            <div className="absolute right-0 top-0 z-50 bg-bg-secondary border border-border rounded-xl p-3 shadow-xl min-w-[280px] transform translate-x-[calc(100%+8px)]">
                                                <div className="text-[10px] text-text-muted uppercase mb-2 font-bold">Leverage-Adjusted APR</div>
                                                <div className="space-y-2">
                                                    <div className="border-b border-border pb-2">
                                                        <div className="flex items-center gap-2 mb-1.5">
                                                            <img src={EXCHANGE_LOGOS[row.longEx]} alt={row.longEx} className="w-4 h-4 rounded-full" />
                                                            <span className="text-[10px] text-text-secondary">{row.longEx} (Long)</span>
                                                            <span className="text-[9px] ml-auto text-text-muted bg-bg-tertiary px-1.5 py-0.5 rounded">{row.maxLevLong}x</span>
                                                        </div>
                                                        <div className="flex flex-col gap-1 text-xs font-mono">
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">1H:</span>
                                                                <span className="text-green-300">{formatPercent(row.funding.r1h * row.maxLevLong)}</span>
                                                            </div>
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">1D:</span>
                                                                <span className="text-green-300">{formatPercent(row.funding.r1d * row.maxLevLong)}</span>
                                                            </div>
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">8H:</span>
                                                                <span className="text-green-300">{formatPercent(row.funding.r8h * row.maxLevLong)}</span>
                                                            </div>
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">Yearly:</span>
                                                                <span className="text-brand-300 font-bold">{formatApr(row.funding.rYear * row.maxLevLong)}</span>
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <div>
                                                        <div className="flex items-center gap-2 mb-1.5">
                                                            <img src={EXCHANGE_LOGOS[row.shortEx]} alt={row.shortEx} className="w-4 h-4 rounded-full" />
                                                            <span className="text-[10px] text-text-secondary">{row.shortEx} (Short)</span>
                                                            <span className="text-[9px] ml-auto text-text-muted bg-bg-tertiary px-1.5 py-0.5 rounded">{row.maxLevShort}x</span>
                                                        </div>
                                                        <div className="flex flex-col gap-1 text-xs font-mono">
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">1H:</span>
                                                                <span className="text-green-300">{formatPercent(row.funding.r1h * row.maxLevShort)}</span>
                                                            </div>
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">1D:</span>
                                                                <span className="text-green-300">{formatPercent(row.funding.r1d * row.maxLevShort)}</span>
                                                            </div>
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">8H:</span>
                                                                <span className="text-green-300">{formatPercent(row.funding.r8h * row.maxLevShort)}</span>
                                                            </div>
                                                            <div className="flex justify-between">
                                                                <span className="text-text-muted">Yearly:</span>
                                                                <span className="text-brand-300 font-bold">{formatApr(row.funding.rYear * row.maxLevShort)}</span>
                                                            </div>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                    </td>



                                    {/* OPEN INTEREST */}
                                    <td className="p-3 text-right">
                                        <div className="flex flex-col text-xs font-mono text-text-secondary">
                                            <div className="flex justify-end items-center gap-1">
                                                <span className="w-1.5 h-1.5 rounded-full bg-long"></span>
                                                <span>${row.oiLong.toFixed(1)}M</span>
                                            </div>
                                            <div className="flex justify-end items-center gap-1">
                                                <span className="w-1.5 h-1.5 rounded-full bg-short"></span>
                                                <span>${row.oiShort.toFixed(1)}M</span>
                                            </div>
                                        </div>
                                    </td>

                                    {/* VOLUME */}
                                    <td className="p-3 text-right">
                                        <span className="font-mono text-xs font-semibold text-text-primary">
                                            ${row.volume.toFixed(1)}M
                                        </span>
                                    </td>

                                    {/* ACTION */}
                                    <td className="p-3">
                                        <div className="flex flex-col gap-2">
                                            <div className="relative">
                                                <input
                                                    type="text"
                                                    placeholder="Amount..."
                                                    value={amounts[row.id] || ''}
                                                    onChange={(e) => handleAmountChange(row.id, e.target.value)}
                                                    className="w-full bg-bg-primary border border-border rounded-xl px-2 py-1.5 text-xs text-right focus:border-brand-500 outline-none font-mono"
                                                />
                                                <span className="absolute left-2 top-1.5 text-xs text-text-muted">$</span>
                                            </div>
                                            <div className="grid grid-cols-2 gap-1.5">
                                                <button className="px-2 py-1 bg-bg-tertiary hover:bg-brand-500/20 hover:text-brand-400 text-[10px] font-bold rounded-xl border border-border transition-colors">
                                                    LIMIT
                                                </button>
                                                <button className="px-2 py-1 bg-bg-tertiary hover:bg-brand-500/20 hover:text-brand-400 text-[10px] font-bold rounded-xl border border-border transition-colors">
                                                    L+MKT
                                                </button>
                                                <button className="px-2 py-1 bg-bg-tertiary hover:bg-purple-500/20 hover:text-purple-400 text-[10px] font-bold rounded-xl border border-border transition-colors">
                                                    TWAP
                                                </button>
                                                <button className="px-2 py-1 bg-brand-500 hover:bg-brand-600 text-white text-[10px] font-bold rounded-xl border border-transparent shadow-lg shadow-brand-500/20 transition-all">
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

                <div className="mt-4 flex items-center gap-2 text-xs text-text-muted">
                    <Info className="w-4 h-4" />
                    <span>Values are real-time estimates. Max Leverage APR assumes optimal margin efficiency on both legs.</span>
                </div>
            </div>
        </div>
    );
};

export default Funding;
