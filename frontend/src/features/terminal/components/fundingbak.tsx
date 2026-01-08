import { useState } from 'react';
import { RefreshCw } from 'lucide-react';

// --- Types ---
interface FundingOpportunity {
    asset: string;
    longEx: string;
    shortEx: string;
    maxLeverage: number; // Max leverage for this asset
    funding1h: number; // Funding rate per hour (in %)
    funding8h: number; // Funding rate per 8 hours (in %)
    fundingYear: number; // Annualized funding rate (in %)
    spread: number; // Price spread between exchanges (in %)
    oiLong: number; // Open Interest on Long exchange (in millions)
    oiShort: number; // Open Interest on Short exchange (in millions)
    volume24h: number; // 24h volume (in millions)
}

// Exchange logo mapping
const exchangeLogos: Record<string, string> = {
    'Extended Exchange': '/exchanges/ExtendedTerminalLogoMini.png',
    'Variational Omni Exchange': '/exchanges/VariationalTerminalLogoMini.png',
};

// --- Mock Data Generator ---
const generateOpportunities = (): FundingOpportunity[] => {
    const assets = ['BTC', 'ETH', 'SOL', 'MEGA', 'OG', 'LINK', 'AVAX'];
    const exchanges = ['Extended Exchange', 'Variational Omni Exchange'];

    return assets.map(asset => {
        const funding1h = (Math.random() * 0.05 - 0.01); // -0.01% to 0.04% per hour
        const maxLev = Math.floor(Math.random() * 15) + 5; // 5x to 20x

        return {
            asset,
            longEx: exchanges[Math.floor(Math.random() * exchanges.length)],
            shortEx: exchanges[Math.floor(Math.random() * exchanges.length)],
            maxLeverage: maxLev,
            funding1h: funding1h,
            funding8h: funding1h * 8,
            fundingYear: funding1h * 8760, // 8760 hours in a year
            spread: Math.random() * 0.3 + 0.05, // 0.05% to 0.35%
            oiLong: Math.random() * 100 + 10,
            oiShort: Math.random() * 100 + 10,
            volume24h: Math.random() * 500 + 50
        };
    }).sort((a, b) => b.fundingYear - a.fundingYear);
};

const FundingDashboard = () => {
    const [data, setData] = useState<FundingOpportunity[]>(generateOpportunities());
    const [positionAmounts, setPositionAmounts] = useState<Record<number, string>>({});

    const handleRefresh = () => setData(generateOpportunities());

    const handlePositionAmountChange = (index: number, value: string) => {
        setPositionAmounts(prev => ({ ...prev, [index]: value }));
    };

    return (
        <div className="max-w-[1800px] mx-auto p-6 space-y-6 bg-bg-primary text-text-primary font-sans">
            {/* TOP CONTROLS */}
            <header className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4">
                <div>
                    <h1 className="text-2xl font-bold mb-1">Funding Rate Dashboard</h1>
                    <p className="text-sm text-text-muted">Delta Neutral Strategy Opportunities</p>
                </div>

                <button
                    onClick={handleRefresh}
                    className="flex items-center gap-2 px-4 py-2 bg-bg-secondary hover:bg-bg-tertiary rounded-xl border border-border transition-colors"
                >
                    <RefreshCw className="w-4 h-4 text-text-secondary" />
                    <span className="text-sm">Refresh</span>
                </button>
            </header>

            {/* MAIN TABLE */}
            <div className="bg-bg-secondary border border-border rounded-xl overflow-x-auto shadow-sm">
                <table className="w-full text-left border-collapse min-w-[1400px]">
                    <thead>
                        <tr className="bg-bg-tertiary border-b border-border">
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted">Asset</th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">Long</th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">Short</th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">
                                <div>Funding</div>
                                <div className="text-[9px] font-normal text-text-muted/70">1h / 8h / Year</div>
                            </th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">
                                <div>Max Lev APR</div>
                                <div className="text-[9px] font-normal text-text-muted/70">1h / 8h / Year</div>
                            </th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">Spread</th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">
                                <div>Open Interest</div>
                                <div className="text-[9px] font-normal text-text-muted/70">Long / Short</div>
                            </th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">Volume 24h</th>
                            <th className="p-3 text-[10px] uppercase tracking-widest font-bold text-text-muted text-center">Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {data.map((opp, i) => {
                            const posAmount = positionAmounts[i] || '';

                            return (
                                <tr key={i} className="border-b border-border/50 hover:bg-bg-hover transition-colors">
                                    {/* ASSET */}
                                    <td className="p-3">
                                        <div className="font-bold text-base">{opp.asset}</div>
                                        <div className="text-[10px] text-text-muted">PERP</div>
                                    </td>

                                    {/* LONG EXCHANGE */}
                                    <td className="p-3">
                                        <div className="flex items-center justify-center gap-2">
                                            <img
                                                src={exchangeLogos[opp.longEx]}
                                                alt={opp.longEx}
                                                className="w-5 h-5 rounded"
                                            />
                                            <span className="text-sm font-medium">{opp.longEx}</span>
                                        </div>
                                    </td>

                                    {/* SHORT EXCHANGE */}
                                    <td className="p-3">
                                        <div className="flex items-center justify-center gap-2">
                                            <img
                                                src={exchangeLogos[opp.shortEx]}
                                                alt={opp.shortEx}
                                                className="w-5 h-5 rounded"
                                            />
                                            <span className="text-sm font-medium">{opp.shortEx}</span>
                                        </div>
                                    </td>

                                    {/* FUNDING RATES */}
                                    <td className="p-3">
                                        <div className="text-center font-mono">
                                            <div className="text-xs text-text-secondary">
                                                {opp.funding1h.toFixed(4)}% / {opp.funding8h.toFixed(3)}% / {opp.fundingYear.toFixed(1)}%
                                            </div>
                                        </div>
                                    </td>

                                    {/* MAX LEVERAGE APR */}
                                    <td className="p-3">
                                        <div className="text-center">
                                            <div className="text-[10px] text-text-muted mb-1">Max Lev: {opp.maxLeverage}x</div>
                                            <div className="font-mono text-xs text-brand-500">
                                                {(opp.funding1h * opp.maxLeverage).toFixed(4)}% / {(opp.funding8h * opp.maxLeverage).toFixed(2)}% / {(opp.fundingYear * opp.maxLeverage).toFixed(1)}%
                                            </div>
                                        </div>
                                    </td>

                                    {/* SPREAD */}
                                    <td className="p-3">
                                        <div className="text-center font-mono text-sm font-medium text-warning">
                                            {opp.spread.toFixed(2)}%
                                        </div>
                                    </td>

                                    {/* OPEN INTEREST */}
                                    <td className="p-3">
                                        <div className="text-center font-mono text-xs">
                                            <div className="text-long">${opp.oiLong.toFixed(1)}M</div>
                                            <div className="text-short">${opp.oiShort.toFixed(1)}M</div>
                                        </div>
                                    </td>

                                    {/* VOLUME */}
                                    <td className="p-3">
                                        <div className="text-center font-mono text-sm">
                                            ${opp.volume24h.toFixed(1)}M
                                        </div>
                                    </td>

                                    {/* ACTIONS */}
                                    <td className="p-3">
                                        <div className="flex flex-col gap-2 min-w-[180px]">
                                            {/* Position Amount Input */}
                                            <input
                                                type="text"
                                                placeholder="Position $"
                                                value={posAmount}
                                                onChange={(e) => handlePositionAmountChange(i, e.target.value)}
                                                className="w-full px-2 py-1 text-xs bg-bg-primary border border-border rounded-xl focus:outline-none focus:border-brand-500 text-center font-mono"
                                            />

                                            {/* Action Buttons */}
                                            <div className="grid grid-cols-2 gap-1">
                                                <button className="px-2 py-1 text-[10px] font-bold uppercase bg-bg-primary hover:bg-brand-500/20 border border-border hover:border-brand-500 rounded-xl transition-all">
                                                    Limit
                                                </button>
                                                <button className="px-2 py-1 text-[10px] font-bold uppercase bg-bg-primary hover:bg-brand-500/20 border border-border hover:border-brand-500 rounded-xl transition-all">
                                                    L+M
                                                </button>
                                                <button className="px-2 py-1 text-[10px] font-bold uppercase bg-bg-primary hover:bg-brand-500/20 border border-border hover:border-brand-500 rounded-xl transition-all">
                                                    TWAP
                                                </button>
                                                <button className="px-2 py-1 text-[10px] font-bold uppercase bg-bg-primary hover:bg-brand-500/20 border border-border hover:border-brand-500 rounded-xl transition-all">
                                                    TAKER
                                                </button>
                                            </div>
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    );
};

export default FundingDashboard;
