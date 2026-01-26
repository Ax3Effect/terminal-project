import { useState, useMemo } from 'react';
import {
    Play,
    Pause,
    Shield,
    ChevronDown,
    X,
    AlertTriangle,
    Calculator,
    Wallet,
    TrendingUp,
    Zap,
    ShieldAlert,
    Info,
    Clock,
    Activity
} from 'lucide-react';
import type { TickerRow } from '../../data/constants';
import TablePanel, { TabConfig } from '../common/TablePanel';
import type { ExchangeAccount } from '../../types/types';
import { useExtendedTickers } from '../../hooks/useExtendedTickers';

// ==========================================
// Types
// ==========================================
interface StrategyConfig {
    asset: string;
    longExchange: string;
    shortExchange: string;
    positionSize: number;
    targetLeverage: number;
    portfolioStopLoss: number;
}

interface ActiveStrategy {
    id: string;
    config: StrategyConfig;
    status: 'running' | 'paused' | 'waiting' | 'error';
    currentSpread: number;
    entrySpread: number;
    fundingEarned: number;
    positionSizeLong: number;
    positionSizeShort: number;
    unrealizedPnl: number;
    nextFunding: string;
    uptime: string;
}

// ==========================================
// Placeholder datasets (no mock runtime data)
// ==========================================
const EXCHANGE_RATES: Record<string, { fundingInterval: string; avgRate: number; maxLev: number }> = {};
const BACKTEST_DATA: Record<string, { r1d: number; r7d: number; r30d: number }> = {};

// ==========================================
// Strategy Configuration Panel
// ==========================================
interface ConfigPanelProps {
    onDeploy: (config: StrategyConfig) => void;
    exchangeAccounts: ExchangeAccount[];
}

const StrategyConfigPanel = ({ onDeploy, exchangeAccounts }: ConfigPanelProps) => {
    const { tickers } = useExtendedTickers();
    const [config, setConfig] = useState<StrategyConfig>({
        asset: 'BTC',
        longExchange: 'extended',
        shortExchange: 'variational-omni',
        positionSize: 25000,
        targetLeverage: 3,
        portfolioStopLoss: 5,
    });

    const [assetDropdownOpen, setAssetDropdownOpen] = useState(false);
    const [assetSearch, setAssetSearch] = useState('');
    const assetsByOi = useMemo(
        () => [...new Set((tickers as TickerRow[]).map(t => t.pair.split('/')[0]))],
        [tickers],
    );
    const assetsSorted = useMemo(
        () => [...assetsByOi].sort((a, b) => a.localeCompare(b)),
        [assetsByOi],
    );
    const topAssets = useMemo(() => assetsByOi.slice(0, 8), [assetsByOi]);
    const assetSearchValue = assetSearch.trim().toLowerCase();
    const filteredAssets = useMemo(() => {
        if (!assetSearchValue) return assetsSorted;
        return assetsSorted.filter(asset => asset.toLowerCase().includes(assetSearchValue));
    }, [assetsSorted, assetSearchValue]);

    // Get selected exchanges
    const longEx = exchangeAccounts.find(e => e.id === config.longExchange);
    const shortEx = exchangeAccounts.find(e => e.id === config.shortExchange);
    const longRates = EXCHANGE_RATES[config.longExchange] || { fundingInterval: '8h', avgRate: 0, maxLev: 0 };
    const shortRates = EXCHANGE_RATES[config.shortExchange] || { fundingInterval: '8h', avgRate: 0, maxLev: 0 };

    // Calculate derived values
    const calculations = useMemo(() => {
        const totalEquity = (longEx?.equity || 0) + (shortEx?.equity || 0);
        const effectiveLeverage = totalEquity > 0 ? (config.positionSize * 2) / totalEquity : 0;

        // Estimated funding income per day (combined rate from both sides)
        const avgCombinedRate = (longRates.avgRate + shortRates.avgRate) / 2;
        const periodsPerDay = 24 / 8; // Using 8h as baseline
        const dailyFundingIncome = config.positionSize * (avgCombinedRate / 100) * periodsPerDay;
        const monthlyFundingIncome = dailyFundingIncome * 30;
        const annualizedAPR = totalEquity > 0 ? (monthlyFundingIncome * 12 / totalEquity) * 100 : 0;

        // Spread analysis (placeholder until backend provides data)
        const currentSpread = 0;
        const optimalEntry = 0;
        const spreadDelta = currentSpread - optimalEntry;

        // Stop loss value
        const stopLossValue = totalEquity * (config.portfolioStopLoss / 100);

        return {
            totalEquity,
            effectiveLeverage,
            dailyFundingIncome,
            monthlyFundingIncome,
            annualizedAPR,
            currentSpread,
            optimalEntry,
            spreadDelta,
            stopLossValue,
        };
    }, [config, longEx, shortEx, longRates, shortRates]);

    const handleDeploy = () => {
        if (config.longExchange !== config.shortExchange) {
            onDeploy(config);
        }
    };

    const isValid = config.longExchange !== config.shortExchange && calculations.effectiveLeverage <= 10;

    return (
        <div className="bg-bg-primary rounded-xl p-5">
            {/* Header */}
            <div className="flex items-center justify-between mb-5">
                <div>
                    <h2 className="text-sm font-medium text-text-primary">Funding Arbitrage</h2>
                    <p className="text-2xs text-text-muted mt-0.5">Auto-enter at optimal spread • Delta neutral funding capture</p>
                </div>
                <div className="flex items-center gap-2">
                    <span className="text-2xs text-long bg-long/10 px-2 py-1 rounded-md flex items-center gap-1.5">
                        <Activity className="w-3 h-3" />
                        Spread: {calculations.currentSpread.toFixed(2)}%
                    </span>
                </div>
            </div>

            <div className="grid grid-cols-12 gap-5">
                {/* Left Section: Configuration */}
                <div className="col-span-5 space-y-4">
                    {/* Asset & Exchanges Row */}
                    <div className="grid grid-cols-3 gap-3">
                        {/* Asset */}
                        <div className="space-y-1.5">
                            <label className="text-2xs text-text-muted uppercase">Asset</label>
                            <div className="relative">
                                <button
                                    onClick={() => setAssetDropdownOpen(!assetDropdownOpen)}
                                    className="w-full flex items-center justify-between px-3 py-2 bg-bg-input border border-border rounded-lg text-sm font-medium"
                                >
                                    <span>{config.asset}</span>
                                    <ChevronDown className={`w-3.5 h-3.5 text-text-muted transition-transform ${assetDropdownOpen ? 'rotate-180' : ''}`} />
                                </button>
                                {assetDropdownOpen && (
                                    <div className="absolute top-full left-0 right-0 mt-1 bg-bg-dropdown border border-border rounded-lg shadow-xl z-30 max-h-64 overflow-y-auto">
                                        <div className="sticky top-0 bg-bg-dropdown border-b border-border p-2">
                                            <input
                                                value={assetSearch}
                                                onChange={(event) => setAssetSearch(event.target.value)}
                                                placeholder="Search markets"
                                                className="w-full px-2.5 py-1.5 text-xs bg-bg-input border border-border rounded-md text-text-primary placeholder:text-text-muted"
                                            />
                                        </div>
                                        <div className="py-1">
                                            {!assetSearchValue && topAssets.length > 0 && (
                                                <div className="px-3 py-1 text-2xs uppercase text-text-muted">Top Markets</div>
                                            )}
                                            {!assetSearchValue && topAssets.map(asset => (
                                                <button
                                                    key={`top-${asset}`}
                                                    onClick={() => {
                                                        setConfig({ ...config, asset });
                                                        setAssetDropdownOpen(false);
                                                        setAssetSearch('');
                                                    }}
                                                    className={`w-full px-3 py-2 text-left text-sm hover:bg-bg-hover transition-colors ${config.asset === asset ? 'text-brand-400 bg-bg-hover' : 'text-text-secondary'
                                                        }`}
                                                >
                                                    {asset}/USD
                                                </button>
                                            ))}
                                            {!assetSearchValue && (
                                                <div className="px-3 py-1 text-2xs uppercase text-text-muted">All Markets</div>
                                            )}
                                            {filteredAssets.length === 0 && (
                                                <div className="px-3 py-2 text-xs text-text-muted">No matches</div>
                                            )}
                                            {filteredAssets.map(asset => (
                                                <button
                                                    key={asset}
                                                    onClick={() => {
                                                        setConfig({ ...config, asset });
                                                        setAssetDropdownOpen(false);
                                                        setAssetSearch('');
                                                    }}
                                                    className={`w-full px-3 py-2 text-left text-sm hover:bg-bg-hover transition-colors ${config.asset === asset ? 'text-brand-400 bg-bg-hover' : 'text-text-secondary'
                                                        }`}
                                                >
                                                    {asset}/USD
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Long Exchange */}
                        <div className="space-y-1.5">
                            <label className="text-2xs text-text-muted uppercase">Long Exchange</label>
                            <select
                                value={config.longExchange}
                                onChange={(e) => setConfig({ ...config, longExchange: e.target.value })}
                                className="w-full px-3 py-2 bg-bg-input border border-border rounded-lg text-sm"
                            >
                                {exchangeAccounts.map(ex => (
                                    <option key={ex.id} value={ex.id}>{ex.name}</option>
                                ))}
                            </select>
                        </div>

                        {/* Short Exchange */}
                        <div className="space-y-1.5">
                            <label className="text-2xs text-text-muted uppercase">Short Exchange</label>
                            <select
                                value={config.shortExchange}
                                onChange={(e) => setConfig({ ...config, shortExchange: e.target.value })}
                                className="w-full px-3 py-2 bg-bg-input border border-border rounded-lg text-sm"
                            >
                                {exchangeAccounts.map(ex => (
                                    <option key={ex.id} value={ex.id}>{ex.name}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    {/* Backtest Info */}
                    {(() => {
                        const backtest = BACKTEST_DATA[config.asset] || { r1d: 0, r7d: 0, r30d: 0 };
                        const r1dUsd = config.positionSize * (backtest.r1d / 100);
                        const r7dUsd = config.positionSize * (backtest.r7d / 100);
                        const r30dUsd = config.positionSize * (backtest.r30d / 100);

                        return (
                            <div className="p-3 bg-bg-input rounded-lg">
                                <div className="flex items-center justify-between mb-2">
                                    <span className="text-2xs text-text-muted uppercase">Backtest </span>
                                    <span className="text-2xs text-text-muted">from ${config.positionSize.toLocaleString()}</span>
                                </div>
                                <div className="flex items-baseline gap-4">
                                    <div>
                                        <span className="text-2xs text-text-muted mr-1">1D</span>
                                        <span className="text-sm font-semibold text-long tabular-nums">+${r1dUsd.toFixed(0)}</span>
                                        <span className="text-2xs text-text-muted ml-1">({backtest.r1d}%)</span>
                                    </div>
                                    <div>
                                        <span className="text-2xs text-text-muted mr-1">7D</span>
                                        <span className="text-sm font-semibold text-long tabular-nums">+${r7dUsd.toFixed(0)}</span>
                                        <span className="text-2xs text-text-muted ml-1">({backtest.r7d}%)</span>
                                    </div>
                                    <div>
                                        <span className="text-2xs text-text-muted mr-1">30D</span>
                                        <span className="text-base font-bold text-long tabular-nums">+${r30dUsd.toFixed(0)}</span>
                                        <span className="text-2xs text-long ml-1">({backtest.r30d}%)</span>
                                    </div>
                                </div>
                            </div>
                        );
                    })()}

                    {/* Position Size & Parameters */}
                    <div className="grid grid-cols-3 gap-3">
                        <div className="space-y-1.5">
                            <label className="text-2xs text-text-muted uppercase">Position Size</label>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-text-muted">$</span>
                                <input
                                    type="number"
                                    value={config.positionSize}
                                    onChange={(e) => setConfig({ ...config, positionSize: parseFloat(e.target.value) || 0 })}
                                    className="w-full px-3 py-2 bg-bg-input border border-border rounded-lg text-sm text-right pl-6"
                                    min={1000}
                                    step={1000}
                                />
                            </div>
                            <p className="text-2xs text-text-muted flex items-center gap-1">
                                <Info className="w-3 h-3" />
                                Cross-Lev: <span className={calculations.effectiveLeverage > 5 ? 'text-accent-yellow' : 'text-brand-400'}>{calculations.effectiveLeverage.toFixed(2)}x</span>
                            </p>
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-2xs text-text-muted uppercase">Target Leverage</label>
                            <div className="relative">
                                <input
                                    type="number"
                                    value={config.targetLeverage}
                                    onChange={(e) => setConfig({ ...config, targetLeverage: parseFloat(e.target.value) || 0 })}
                                    className="w-full px-3 py-2 bg-bg-input border border-border rounded-lg text-sm text-right pr-6"
                                    min={1}
                                    max={10}
                                    step={0.5}
                                />
                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-text-muted">x</span>
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-2xs text-text-muted uppercase">Stop Loss</label>
                            <div className="relative">
                                <input
                                    type="number"
                                    value={config.portfolioStopLoss}
                                    onChange={(e) => setConfig({ ...config, portfolioStopLoss: parseFloat(e.target.value) || 0 })}
                                    className="w-full px-3 py-2 bg-bg-input border border-border rounded-lg text-sm text-right pr-6"
                                    min={1}
                                    max={50}
                                    step={0.5}
                                />
                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-text-muted">%</span>
                            </div>
                            <p className="text-2xs text-text-muted flex items-center gap-1">
                                <ShieldAlert className="w-3 h-3" />
                                Max loss: <span className="text-short">-${calculations.stopLossValue.toLocaleString()}</span>
                            </p>
                        </div>
                    </div>

                    {/* Warnings */}
                    {config.longExchange === config.shortExchange && (
                        <div className="flex items-center gap-2 p-2.5 bg-accent-yellow/10 rounded-lg text-2xs text-accent-yellow">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>Long and short exchanges must be different</span>
                        </div>
                    )}
                </div>

                {/* Middle Section: Account Balances */}
                <div className="col-span-3 space-y-3">
                    <div className="flex items-center gap-2 mb-2">
                        <Wallet className="w-3.5 h-3.5 text-text-muted" />
                        <span className="text-2xs text-text-muted uppercase">Account Balances</span>
                    </div>

                    {/* Long Account */}
                    <div className="p-3 bg-bg-input rounded-lg">
                        <div className="flex items-center gap-2 mb-2">
                            <img src={longEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                            <span className="text-xs font-medium">{longEx?.name}</span>
                            <span className="text-2xs text-long bg-long/10 px-1.5 py-0.5 rounded">Long</span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-2xs">
                            <div>
                                <p className="text-text-muted">Equity</p>
                                <p className="font-medium tabular-nums">${(longEx?.equity ?? 0).toLocaleString()}</p>
                            </div>
                            <div>
                                <p className="text-text-muted">Funding</p>
                                <p className="tabular-nums">{longRates.fundingInterval} @ {longRates.avgRate}%</p>
                            </div>
                        </div>
                    </div>

                    {/* Short Account */}
                    <div className="p-3 bg-bg-input rounded-lg">
                        <div className="flex items-center gap-2 mb-2">
                            <img src={shortEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                            <span className="text-xs font-medium">{shortEx?.name}</span>
                            <span className="text-2xs text-short bg-short/10 px-1.5 py-0.5 rounded">Short</span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-2xs">
                            <div>
                                <p className="text-text-muted">Equity</p>
                                <p className="font-medium tabular-nums">${(shortEx?.equity ?? 0).toLocaleString()}</p>
                            </div>
                            <div>
                                <p className="text-text-muted">Funding</p>
                                <p className="tabular-nums">{shortRates.fundingInterval} @ {shortRates.avgRate}%</p>
                            </div>
                        </div>
                    </div>

                    {/* Combined */}
                    <div className="p-3 bg-brand-500/10 rounded-lg border border-brand-500/20">
                        <p className="text-2xs text-text-muted mb-1">Combined Equity</p>
                        <p className="text-lg font-semibold text-brand-400 tabular-nums">${calculations.totalEquity.toLocaleString()}</p>
                    </div>
                </div>

                {/* Right Section: Yield Calculator */}
                <div className="col-span-4 space-y-3">
                    <div className="flex items-center gap-2 mb-2">
                        <Calculator className="w-3.5 h-3.5 text-text-muted" />
                        <span className="text-2xs text-text-muted uppercase">Funding Projections</span>
                    </div>

                    {/* Spread Analysis */}
                    <div className="p-3 bg-bg-input rounded-lg">
                        <p className="text-2xs text-text-muted mb-2">Spread Analysis</p>
                        <div className="space-y-2 text-2xs">
                            <div className="flex justify-between">
                                <span className="text-text-muted">Current Spread:</span>
                                <span className={`font-medium ${calculations.currentSpread < 0.15 ? 'text-long' : 'text-accent-yellow'}`}>
                                    {calculations.currentSpread.toFixed(2)}%
                                </span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-text-muted">Optimal Entry:</span>
                                <span className="text-long font-medium">&lt; {calculations.optimalEntry.toFixed(2)}%</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-text-muted">Entry Range:</span>
                                <span className="text-text-secondary">0.10% - 0.30%</span>
                            </div>
                        </div>
                        <div className="mt-2 pt-2 border-t border-border">
                            <div className="flex items-center gap-2">
                                <Clock className="w-3 h-3 text-text-muted" />
                                <span className="text-2xs text-text-muted">Strategy waits for &lt;0.12% spread</span>
                            </div>
                        </div>
                    </div>

                    {/* Funding Income */}
                    <div className="grid grid-cols-2 gap-3">
                        <div className="p-3 bg-bg-input rounded-lg">
                            <div className="flex items-center gap-1.5 mb-2">
                                <Zap className="w-3.5 h-3.5 text-brand-500" />
                                <p className="text-2xs text-text-muted">Daily Funding</p>
                            </div>
                            <p className="text-sm font-semibold text-long tabular-nums">+${calculations.dailyFundingIncome.toFixed(2)}</p>
                            <p className="text-2xs text-text-muted tabular-nums">~${(calculations.monthlyFundingIncome).toFixed(0)}/mo</p>
                        </div>
                        <div className="p-3 bg-bg-input rounded-lg">
                            <div className="flex items-center gap-1.5 mb-2">
                                <TrendingUp className="w-3.5 h-3.5 text-long" />
                                <p className="text-2xs text-text-muted">Est. APR</p>
                            </div>
                            <p className="text-sm font-semibold text-brand-400 tabular-nums">{calculations.annualizedAPR.toFixed(1)}%</p>
                            <p className="text-2xs text-text-muted">annualized</p>
                        </div>
                    </div>

                    {/* Deploy Button */}
                    <button
                        onClick={handleDeploy}
                        disabled={!isValid}
                        className="w-full py-3 bg-brand-500 hover:bg-brand-600 disabled:bg-bg-input disabled:text-text-muted text-white text-sm font-medium rounded-lg transition-colors flex items-center justify-center gap-2"
                    >
                        <Play className="w-4 h-4" />
                        Deploy Strategy
                    </button>
                </div>
            </div>
        </div>
    );
};

// ==========================================
// Main FundingArbitrage Component
// ==========================================
interface FundingArbitrageProps {
    exchangeAccounts: ExchangeAccount[];
}

const FundingArbitrage = ({ exchangeAccounts }: FundingArbitrageProps) => {
    const [strategies, setStrategies] = useState<ActiveStrategy[]>([]);
    const [activeTab, setActiveTab] = useState<'active' | 'history' | 'logs'>('active');

    if (exchangeAccounts.length === 0) {
        return (
            <div className="page-container">
                <div className="bg-bg-primary border border-border rounded-xl p-6 text-center text-sm text-text-muted">
                    Connect an exchange to configure this strategy.
                </div>
            </div>
        );
    }

    const handleDeploy = (config: StrategyConfig) => {
        const newStrategy: ActiveStrategy = {
            id: `fa-${Date.now()}`,
            config,
            status: 'waiting',
            currentSpread: 0.2,
            entrySpread: 0,
            fundingEarned: 0,
            positionSizeLong: 0,
            positionSizeShort: 0,
            unrealizedPnl: 0,
            nextFunding: '7h 45m',
            uptime: '0m',
        };
        setStrategies([newStrategy, ...strategies]);
    };

    const handleToggle = (id: string) => {
        setStrategies(strategies.map(s =>
            s.id === id
                ? { ...s, status: s.status === 'running' ? 'paused' : s.status === 'paused' ? 'running' : s.status }
                : s
        ));
    };

    const handleRemove = (id: string) => {
        setStrategies(strategies.filter(s => s.id !== id));
    };

    const tabs: TabConfig[] = [
        { id: 'active', label: 'Active Strategies', count: strategies.length },
        { id: 'history', label: 'History' },
        { id: 'logs', label: 'Funding Events' },
    ];

    // Summary stats
    return (
        <div className="page-container">
            {/* Top: Strategy Configuration */}
            <div className="shrink-0">
                <StrategyConfigPanel
                    onDeploy={handleDeploy}
                    exchangeAccounts={exchangeAccounts}
                />
            </div>

            {/* Bottom: Active Strategies Table */}
            <div className="flex-1 min-h-0">
                <TablePanel
                    tabs={tabs}
                    activeTab={activeTab}
                    onTabChange={(id) => setActiveTab(id as 'active' | 'history' | 'logs')}
                    showViewToggle={false}
                    className="h-full flex flex-col"
                >
                    {activeTab === 'active' && (
                        <div className="overflow-auto flex-1">
                            <table className="w-full text-left">
                                <thead className="sticky top-0 z-10">
                                    <tr className="bg-bg-input text-2xs uppercase text-text-muted font-medium">
                                        <th className="px-6 py-3">Asset</th>
                                        <th className="px-6 py-3">Exchanges</th>
                                        <th className="px-6 py-3 text-right">Position</th>
                                        <th className="px-6 py-3 text-right">Entry Spread</th>
                                        <th className="px-6 py-3 text-right">Current Spread</th>
                                        <th className="px-6 py-3 text-right">Funding Earned</th>
                                        <th className="px-6 py-3 text-right">uPnL</th>
                                        <th className="px-6 py-3 text-right">Next Funding</th>
                                        <th className="px-6 py-3 text-right">Uptime</th>
                                        <th className="px-6 py-3 text-center">Actions</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-border">
                                    {strategies.map((strategy) => {
                                        const longEx = exchangeAccounts.find(e => e.id === strategy.config.longExchange);
                                        const shortEx = exchangeAccounts.find(e => e.id === strategy.config.shortExchange);

                                        return (
                                            <tr key={strategy.id} className="hover:bg-bg-hover/50 transition-colors">
                                                <td className="px-6 py-4">
                                                    <div className="flex items-center gap-2">
                                                        <div className={`w-2 h-2 rounded-full ${strategy.status === 'running' ? 'bg-long' :
                                                            strategy.status === 'waiting' ? 'bg-brand-500 animate-pulse' :
                                                                strategy.status === 'paused' ? 'bg-accent-yellow' : 'bg-short'
                                                            }`} />
                                                        <span className="font-semibold text-sm">{strategy.config.asset}/USD</span>
                                                        {strategy.status === 'waiting' && (
                                                            <span className="text-2xs text-brand-400 bg-brand-500/10 px-1.5 py-0.5 rounded">Waiting</span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-6 py-4">
                                                    <div className="flex items-center gap-1.5">
                                                        <img src={longEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                                                        <span className="text-2xs text-text-muted">⇄</span>
                                                        <img src={shortEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                                                    </div>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs font-medium tabular-nums">
                                                        ${strategy.positionSizeLong > 0 ? strategy.positionSizeLong.toLocaleString() : '-'}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs tabular-nums text-long">
                                                        {strategy.entrySpread > 0 ? `${strategy.entrySpread.toFixed(2)}%` : '-'}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className={`text-xs font-medium tabular-nums ${strategy.currentSpread < 0.15 ? 'text-long' : 'text-accent-yellow'
                                                        }`}>
                                                        {strategy.currentSpread.toFixed(2)}%
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs font-semibold text-long tabular-nums">
                                                        +${strategy.fundingEarned.toFixed(2)}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className={`text-xs font-medium tabular-nums ${strategy.unrealizedPnl >= 0 ? 'text-long' : 'text-short'}`}>
                                                        {strategy.unrealizedPnl >= 0 ? '+' : ''}${strategy.unrealizedPnl.toFixed(2)}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs text-brand-400 tabular-nums">{strategy.nextFunding}</span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs text-text-muted tabular-nums">{strategy.uptime}</span>
                                                </td>
                                                <td className="px-6 py-4">
                                                    <div className="flex items-center justify-center gap-1">
                                                        <button
                                                            onClick={() => handleToggle(strategy.id)}
                                                            className={`p-1.5 rounded-lg transition-colors ${strategy.status === 'running'
                                                                ? 'hover:bg-accent-yellow/10 text-text-muted hover:text-accent-yellow'
                                                                : 'hover:bg-long/10 text-text-muted hover:text-long'
                                                                }`}
                                                            disabled={strategy.status === 'waiting'}
                                                        >
                                                            {strategy.status === 'running' ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                                                        </button>
                                                        <button
                                                            onClick={() => handleRemove(strategy.id)}
                                                            className="p-1.5 hover:bg-short/10 rounded-lg transition-colors text-text-muted hover:text-short"
                                                        >
                                                            <X className="w-4 h-4" />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>

                            {strategies.length === 0 && (
                                <div className="flex items-center justify-center py-16">
                                    <div className="text-center">
                                        <Shield className="w-12 h-12 text-text-muted mx-auto mb-3" />
                                        <p className="text-sm text-text-secondary">No active strategies</p>
                                        <p className="text-2xs text-text-muted">Deploy a strategy to start funding arbitrage</p>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {activeTab === 'history' && (
                        <div className="p-6 text-center text-text-muted text-sm">No historical data available.</div>
                    )}

                    {activeTab === 'logs' && (
                        <div className="p-6 text-center text-text-muted text-sm">Funding events will appear here.</div>
                    )}
                </TablePanel>
            </div>
        </div>
    );
};

export default FundingArbitrage;
