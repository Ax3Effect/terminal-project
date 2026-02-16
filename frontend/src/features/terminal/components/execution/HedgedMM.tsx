import { useState, useMemo, useEffect } from 'react';
import {
    Play,
    Pause,
    Shield,
    ChevronDown,
    X,
    AlertTriangle,
    TrendingUp,
    Zap,
    ShieldAlert,
    Info
} from 'lucide-react';
import type { TickerRow } from '../../data/constants';
import { useExtendedTickers } from '../../hooks/useExtendedTickers';
import TablePanel, { TabConfig } from '../common/TablePanel';
import type { ExchangeAccount } from '../../types/types';
import { useExchangeConfigs } from '../../hooks/useExchangeConfigs';

// ==========================================
// Types
// ==========================================
interface StrategyConfig {
    asset: string;
    primaryExchange: string;
    hedgeExchange: string;
    targetLeverage: number;
    targetOI: number;
    portfolioStopLoss: number;
}

interface ActiveStrategy {
    id: string;
    config: StrategyConfig;
    status: 'running' | 'paused' | 'error';
    currentLeverage: number;
    positionSizePrimary: number;
    positionSizeHedge: number;
    dailyVolume: number;
    unrealizedPnl: number;
    pointsEstimate: number;
    uptime: string;
}

// Fee structure per exchange
const EXCHANGE_FEES: Record<string, { maker: number; taker: number; fundingInterval: string }> = {
    'extended': { maker: 0.0002, taker: 0.0005, fundingInterval: '8h' },
    'variational-omni': { maker: 0.0001, taker: 0.0004, fundingInterval: '1h' },
};

// ==========================================
// Strategy Configuration Panel (Expanded)
// ==========================================
interface ConfigPanelProps {
    onDeploy: (config: StrategyConfig) => void;
    exchangeAccounts: ExchangeAccount[];
}

const StrategyConfigPanel = ({ onDeploy, exchangeAccounts }: ConfigPanelProps) => {
    const { tickers } = useExtendedTickers();
    const { configs } = useExchangeConfigs();
    const defaultExchangePair = useMemo(() => {
        const rankedConfigSlugs = [...configs]
            .sort((a, b) => a.routing.landing_priority - b.routing.landing_priority)
            .map((config) => config.slug);
        const connectedSlugs = exchangeAccounts.map((exchange) => exchange.id);
        const ordered = Array.from(
            new Set([...rankedConfigSlugs, ...connectedSlugs].filter(Boolean)),
        );
        return {
            first: ordered[0] ?? '',
            second: ordered[1] ?? ordered[0] ?? '',
        };
    }, [configs, exchangeAccounts]);
    const [config, setConfig] = useState<StrategyConfig>({
        asset: 'BTC',
        primaryExchange: '',
        hedgeExchange: '',
        targetLeverage: 3,
        targetOI: 25000,
        portfolioStopLoss: 5,
    });

    useEffect(() => {
        setConfig((prev) => {
            const nextPrimary = prev.primaryExchange || defaultExchangePair.first;
            const nextHedge = prev.hedgeExchange || defaultExchangePair.second;
            if (nextPrimary === prev.primaryExchange && nextHedge === prev.hedgeExchange) {
                return prev;
            }
            return {
                ...prev,
                primaryExchange: nextPrimary,
                hedgeExchange: nextHedge,
            };
        });
    }, [defaultExchangePair]);

    const [assetDropdownOpen, setAssetDropdownOpen] = useState(false);
    const [assetSearch, setAssetSearch] = useState('');
    const assetSource: TickerRow[] = tickers;
    const getBaseAsset = (ticker: TickerRow) => {
        const pair =
            typeof ticker.pair === 'string' && ticker.pair.trim()
                ? ticker.pair
                : 'BTC-USD';
        return pair.includes('/') ? pair.split('/')[0] : pair.split('-')[0];
    };
    const assetsByOi = useMemo(
        () => [...new Set(assetSource.map(t => getBaseAsset(t) || 'BTC'))],
        [assetSource]
    );
    const assetsSorted = useMemo(
        () => [...assetsByOi].sort((a, b) => a.localeCompare(b)),
        [assetsByOi]
    );
    const topAssets = useMemo(() => assetsByOi.slice(0, 8), [assetsByOi]);
    const assetSearchValue = assetSearch.trim().toLowerCase();
    const filteredAssets = useMemo(() => {
        if (!assetSearchValue) return assetsSorted;
        return assetsSorted.filter(asset => asset.toLowerCase().includes(assetSearchValue));
    }, [assetsSorted, assetSearchValue]);

    // Get selected exchanges
    const primaryEx = exchangeAccounts.find(e => e.id === config.primaryExchange);
    const hedgeEx = exchangeAccounts.find(e => e.id === config.hedgeExchange);
    const primaryFees = EXCHANGE_FEES[config.primaryExchange] || { maker: 0.0002, taker: 0.0005 };
    const hedgeFees = EXCHANGE_FEES[config.hedgeExchange] || { maker: 0.0002, taker: 0.0005 };

    // Calculate derived values
    const calculations = useMemo(() => {
        const totalEquity = (primaryEx?.equity || 0) + (hedgeEx?.equity || 0);
        const effectiveLeverage = totalEquity > 0 ? (config.targetOI * 2) / totalEquity : 0;

        // Estimated daily volume (OI * turnover rate)
        const dailyTurnover = 8; // 8x position turnover per day for MM
        const estimatedDailyVolume = config.targetOI * dailyTurnover;

        // Fee costs per day
        const makerVolume = estimatedDailyVolume * 0.7; // 70% maker
        const takerVolume = estimatedDailyVolume * 0.3; // 30% taker
        const dailyFeesPrimary = makerVolume * primaryFees.maker + takerVolume * primaryFees.taker;
        const dailyFeesHedge = takerVolume * hedgeFees.taker; // Hedge is always taker
        const totalDailyFees = dailyFeesPrimary + dailyFeesHedge;

        // Points estimation
        const estimatedDailyPoints = Math.round(estimatedDailyVolume / 100);
        const estimatedMonthlyPoints = estimatedDailyPoints * 30;

        // ROI estimation (funding + spread capture - fees)
        const avgFundingRate = 0.0001; // 0.01% per 8h average
        const fundingPeriodsPerDay = 3;
        const dailyFundingRevenue = config.targetOI * avgFundingRate * fundingPeriodsPerDay;
        const spreadCapture = estimatedDailyVolume * 0.00005; // 0.5bps spread capture
        const dailyGrossRevenue = dailyFundingRevenue + spreadCapture;
        const dailyNetRevenue = dailyGrossRevenue - totalDailyFees;
        const monthlyROI = dailyNetRevenue * 30;
        const annualizedROI = totalEquity > 0 ? (monthlyROI * 12 / totalEquity) * 100 : 0;

        // Stop loss value
        const stopLossValue = totalEquity * (config.portfolioStopLoss / 100);

        return {
            totalEquity,
            effectiveLeverage,
            estimatedDailyVolume,
            totalDailyFees,
            estimatedDailyPoints,
            estimatedMonthlyPoints,
            dailyNetRevenue,
            monthlyROI,
            annualizedROI,
            stopLossValue,
        };
    }, [config, primaryEx, hedgeEx, primaryFees, hedgeFees]);

    const handleDeploy = () => {
        if (config.primaryExchange !== config.hedgeExchange) {
            onDeploy(config);
        }
    };

    const isValid = config.primaryExchange !== config.hedgeExchange && calculations.effectiveLeverage <= 10;

    return (
        <div className="bg-card rounded-xl p-5">
            {/* Header */}
            <div className="flex items-center justify-between mb-5">
                <div>
                    <h2 className="text-sm font-medium text-foreground">Hedged Market Maker</h2>
                    <p className="text-2xs text-muted-foreground mt-0.5">Volume farming with instant delta hedge • OI rewards + Trading activity</p>
                </div>
                <div className="flex items-center gap-2">
                    <span className="text-2xs text-muted-foreground bg-secondary px-2 py-1 rounded-xl">Delta Neutral</span>
                </div>
            </div>

            <div className="grid grid-cols-12 gap-5">
                {/* Left Section: Configuration */}
                <div className="col-span-5 space-y-4">
                    {/* Asset & Exchanges Row */}
                    <div className="grid grid-cols-3 gap-3">
                        {/* Asset */}
                        <div className="space-y-1.5">
                            <label className="text-2xs text-muted-foreground uppercase">Asset</label>
                            <div className="relative">
                                <button
                                    onClick={() => setAssetDropdownOpen(!assetDropdownOpen)}
                                    className="w-full flex items-center justify-between px-3 py-2 bg-secondary border border-border rounded-lg text-sm font-medium"
                                >
                                    <span>{config.asset}</span>
                                    <ChevronDown className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${assetDropdownOpen ? 'rotate-180' : ''}`} />
                                </button>
                                {assetDropdownOpen && (
                                    <div className="absolute top-full left-0 right-0 mt-1 bg-popover border border-border rounded-lg shadow-xl z-30 max-h-64 overflow-y-auto">
                                        <div className="sticky top-0 bg-popover border-b border-border p-2">
                                            <input
                                                value={assetSearch}
                                                onChange={(event) => setAssetSearch(event.target.value)}
                                                placeholder="Search markets"
                                                className="w-full px-2.5 py-1.5 text-xs bg-secondary border border-border rounded-xl text-foreground placeholder:text-muted-foreground"
                                            />
                                        </div>
                                        <div className="py-1">
                                            {!assetSearchValue && topAssets.length > 0 && (
                                                <div className="px-3 py-1 text-2xs uppercase text-muted-foreground">Top Markets</div>
                                            )}
                                            {!assetSearchValue && topAssets.map(asset => (
                                                <button
                                                    key={`top-${asset}`}
                                                    onClick={() => {
                                                        setConfig({ ...config, asset });
                                                        setAssetDropdownOpen(false);
                                                        setAssetSearch('');
                                                    }}
                                                    className={`w-full px-3 py-2 text-left text-sm hover:bg-accent transition-colors ${config.asset === asset ? 'text-primary bg-accent' : 'text-foreground'
                                                        }`}
                                                >
                                                    {asset}/USD
                                                </button>
                                            ))}
                                            {!assetSearchValue && (
                                                <div className="px-3 py-1 text-2xs uppercase text-muted-foreground">All Markets</div>
                                            )}
                                            {filteredAssets.length === 0 && (
                                                <div className="px-3 py-2 text-xs text-muted-foreground">No matches</div>
                                            )}
                                            {filteredAssets.map(asset => (
                                                <button
                                                    key={asset}
                                                    onClick={() => {
                                                        setConfig({ ...config, asset });
                                                        setAssetDropdownOpen(false);
                                                        setAssetSearch('');
                                                    }}
                                                    className={`w-full px-3 py-2 text-left text-sm hover:bg-accent transition-colors ${config.asset === asset ? 'text-primary bg-accent' : 'text-foreground'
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

                        {/* Primary Exchange */}
                        <div className="space-y-1.5">
                            <label className="text-2xs text-muted-foreground uppercase">Primary (Limits)</label>
                            <select
                                value={config.primaryExchange}
                                onChange={(e) => setConfig({ ...config, primaryExchange: e.target.value })}
                                className="w-full px-3 py-2 bg-secondary border border-border rounded-lg text-sm"
                            >
                                {exchangeAccounts.map(ex => (
                                    <option key={ex.id} value={ex.id}>{ex.name}</option>
                                ))}
                            </select>
                        </div>

                        {/* Hedge Exchange */}
                        <div className="space-y-1.5">
                            <label className="text-2xs text-muted-foreground uppercase">Hedge (Market)</label>
                            <select
                                value={config.hedgeExchange}
                                onChange={(e) => setConfig({ ...config, hedgeExchange: e.target.value })}
                                className="w-full px-3 py-2 bg-secondary border border-border rounded-lg text-sm"
                            >
                                {exchangeAccounts.map(ex => (
                                    <option key={ex.id} value={ex.id}>{ex.name}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    {/* Target OI & Leverage */}
                    <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                            <label className="text-2xs text-muted-foreground uppercase">Target Open Interest</label>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                <input
                                    type="number"
                                    value={config.targetOI}
                                    onChange={(e) => setConfig({ ...config, targetOI: parseFloat(e.target.value) || 0 })}
                                    className="w-full px-3 py-2 bg-secondary border border-border rounded-lg text-sm text-right pl-6"
                                    min={1000}
                                    step={1000}
                                />
                            </div>
                            <p className="text-2xs text-muted-foreground flex items-center gap-1">
                                <Info className="w-3 h-3" />
                                Cross-Account Leverage: <span className={calculations.effectiveLeverage > 5 ? 'text-accent-yellow' : 'text-primary'}>{calculations.effectiveLeverage.toFixed(2)}x</span>
                            </p>
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-2xs text-muted-foreground uppercase">Portfolio Stop Loss</label>
                            <div className="relative">
                                <input
                                    type="number"
                                    value={config.portfolioStopLoss}
                                    onChange={(e) => setConfig({ ...config, portfolioStopLoss: parseFloat(e.target.value) || 0 })}
                                    className="w-full px-3 py-2 bg-secondary border border-border rounded-lg text-sm text-right pr-6"
                                    min={1}
                                    max={50}
                                    step={0.5}
                                />
                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">%</span>
                            </div>
                            <p className="text-2xs text-muted-foreground flex items-center gap-1">
                                <ShieldAlert className="w-3 h-3" />
                                Auto-close at: <span className="text-short">-${calculations.stopLossValue.toLocaleString()}</span>
                            </p>
                        </div>
                    </div>

                    {/* Warning */}
                    {config.primaryExchange === config.hedgeExchange && (
                        <div className="flex items-center gap-2 p-2.5 bg-accent-yellow/10 rounded-lg text-2xs text-accent-yellow">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>Primary and hedge exchanges must be different</span>
                        </div>
                    )}

                    {calculations.effectiveLeverage > 10 && (
                        <div className="flex items-center gap-2 p-2.5 bg-short/10 rounded-lg text-2xs text-short">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>Leverage exceeds safe limit (10x max)</span>
                        </div>
                    )}
                </div>

                {/* Middle Section: Account Balances */}
                <div className="col-span-3 space-y-3">
                    <div className="flex items-center gap-2 mb-2">

                        <span className="text-2xs text-muted-foreground uppercase">Account Balances</span>
                    </div>

                    {/* Primary Account */}
                    <div className="p-3 bg-secondary rounded-lg">
                        <div className="flex items-center gap-2 mb-2">
                            <img src={primaryEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                            <span className="text-xs font-medium">{primaryEx?.name}</span>
                            <span className="text-2xs text-long bg-long/10 px-1.5 py-0.5 rounded">Primary</span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-2xs">
                            <div>
                                <p className="text-muted-foreground">Equity</p>
                                <p className="font-medium tabular-nums">${(primaryEx?.equity ?? 0).toLocaleString()}</p>
                            </div>
                            <div>
                                <p className="text-muted-foreground">uPnL</p>
                                <p className={`font-medium tabular-nums ${(primaryEx?.uPnl || 0) >= 0 ? 'text-long' : 'text-short'}`}>
                                    {(primaryEx?.uPnl || 0) >= 0 ? '+' : ''}${(primaryEx?.uPnl ?? 0).toLocaleString()}
                                </p>
                            </div>
                        </div>
                    </div>

                    {/* Hedge Account */}
                    <div className="p-3 bg-secondary rounded-lg">
                        <div className="flex items-center gap-2 mb-2">
                            <img src={hedgeEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                            <span className="text-xs font-medium">{hedgeEx?.name}</span>
                            <span className="text-2xs text-short bg-short/10 px-1.5 py-0.5 rounded">Hedge</span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-2xs">
                            <div>
                                <p className="text-muted-foreground">Equity</p>
                                <p className="font-medium tabular-nums">${(hedgeEx?.equity ?? 0).toLocaleString()}</p>
                            </div>
                            <div>
                                <p className="text-muted-foreground">uPnL</p>
                                <p className={`font-medium tabular-nums ${(hedgeEx?.uPnl || 0) >= 0 ? 'text-long' : 'text-short'}`}>
                                    {(hedgeEx?.uPnl || 0) >= 0 ? '+' : ''}${(hedgeEx?.uPnl ?? 0).toLocaleString()}
                                </p>
                            </div>
                        </div>
                    </div>

                    {/* Combined */}
                    <div className="p-3 bg-secondary rounded-lg">
                        <p className="text-2xs text-muted-foreground mb-1">Combined Equity</p>
                        <p className="text-lg font-semibold text-primary">${calculations.totalEquity.toLocaleString()}</p>
                    </div>
                </div>

                {/* Right Section: Yield Calculator */}
                <div className="col-span-4 space-y-3">
                    <div className="flex items-center gap-2 mb-2">
                        <span className="text-2xs text-muted-foreground uppercase">Yield Calculator</span>
                    </div>

                    {/* Fee Structure */}
                    <div className="p-3 bg-secondary rounded-lg">
                        <p className="text-2xs text-muted-foreground mb-2">Fee Structure</p>
                        <div className="grid grid-cols-2 gap-3 text-2xs">
                            <div>
                                <p className="text-muted-foreground">{primaryEx?.name}</p>
                                <p className="tabular-nums">Maker: {(primaryFees.maker * 100).toFixed(3)}%</p>
                                <p className="tabular-nums">Taker: {(primaryFees.taker * 100).toFixed(3)}%</p>
                            </div>
                            <div>
                                <p className="text-muted-foreground">{hedgeEx?.name}</p>
                                <p className="tabular-nums">Maker: {(hedgeFees.maker * 100).toFixed(3)}%</p>
                                <p className="tabular-nums">Taker: {(hedgeFees.taker * 100).toFixed(3)}%</p>
                            </div>
                        </div>
                        <div className="mt-2 pt-2 border-t border-border">
                            <div className="flex justify-between">
                                <span className="text-muted-foreground">Est. Daily Fees:</span>
                                <span className="text-short font-medium tabular-nums">-${calculations.totalDailyFees.toFixed(2)}</span>
                            </div>
                        </div>
                    </div>

                    {/* Points & ROI Estimation */}
                    <div className="grid grid-cols-2 gap-3">
                        <div className="p-3 bg-secondary rounded-lg">
                            <div className="flex items-center gap-1.5 mb-2">
                                <Zap className="w-3.5 h-3.5 text-primary" />
                                <p className="text-2xs text-muted-foreground">Est. Points</p>
                            </div>
                            <p className="text-sm font-semibold text-primary tabular-nums">+{calculations.estimatedDailyPoints.toLocaleString()}/day</p>
                            <p className="text-2xs text-muted-foreground tabular-nums">~{calculations.estimatedMonthlyPoints.toLocaleString()}/month</p>
                        </div>
                        <div className="p-3 bg-secondary rounded-lg">
                            <div className="flex items-center gap-1.5 mb-2">
                                <TrendingUp className="w-3.5 h-3.5 text-long" />
                                <p className="text-2xs text-muted-foreground">Est. ROI</p>
                            </div>
                            <p className={`text-sm font-semibold tabular-nums ${calculations.monthlyROI >= 0 ? 'text-long' : 'text-short'}`}>
                                ${calculations.monthlyROI.toFixed(0)}/mo
                            </p>
                            <p className="text-2xs text-muted-foreground tabular-nums">~{calculations.annualizedROI.toFixed(1)}% APR</p>
                        </div>
                    </div>

                    {/* Deploy Button */}
                    <button
                        onClick={handleDeploy}
                        disabled={!isValid}
                        className="w-full py-3 bg-primary hover:bg-primary disabled:bg-secondary disabled:text-muted-foreground text-black text-sm font-medium rounded-lg transition-colors flex items-center justify-center gap-2"
                    >

                        Deploy Strategy
                    </button>
                </div>
            </div>
        </div>
    );
};

// ==========================================
// Main HedgedMM Component
// ==========================================
interface HedgedMMProps {
    exchangeAccounts: ExchangeAccount[];
}

const HedgedMM = ({ exchangeAccounts }: HedgedMMProps) => {
    const [strategies, setStrategies] = useState<ActiveStrategy[]>([]);
    const [activeTab, setActiveTab] = useState<'active' | 'history' | 'logs'>('active');

    if (exchangeAccounts.length === 0) {
        return (
            <div className="page-container">
                <div className="bg-card border border-border rounded-xl p-6 text-center text-sm text-muted-foreground">
                    Connect an exchange to configure this strategy.
                </div>
            </div>
        );
    }

    const handleDeploy = (config: StrategyConfig) => {
        const newStrategy: ActiveStrategy = {
            id: `hmm-${Date.now()}`,
            config,
            status: 'running',
            currentLeverage: 0,
            positionSizePrimary: 0,
            positionSizeHedge: 0,
            dailyVolume: 0,
            unrealizedPnl: 0,
            pointsEstimate: 0,
            uptime: '0m',
        };
        setStrategies([newStrategy, ...strategies]);
    };

    const handleToggle = (id: string) => {
        setStrategies(strategies.map(s =>
            s.id === id
                ? { ...s, status: s.status === 'running' ? 'paused' : 'running' }
                : s
        ));
    };

    const handleRemove = (id: string) => {
        setStrategies(strategies.filter(s => s.id !== id));
    };

    const tabs: TabConfig[] = [
        { id: 'active', label: 'Active Strategies', count: strategies.length },
        { id: 'history', label: 'History' },
        { id: 'logs', label: 'Execution Logs' },
    ];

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
                                    <tr className="bg-secondary text-2xs uppercase text-muted-foreground font-medium">
                                        <th className="px-6 py-3">Asset</th>
                                        <th className="px-6 py-3">Exchanges</th>
                                        <th className="px-6 py-3 text-right">Positions</th>
                                        <th className="px-6 py-3 text-right">Delta</th>
                                        <th className="px-6 py-3 text-right">Leverage</th>
                                        <th className="px-6 py-3 text-right">24h Volume</th>
                                        <th className="px-6 py-3 text-right">uPnL</th>
                                        <th className="px-6 py-3 text-right">Points</th>
                                        <th className="px-6 py-3 text-right">Uptime</th>
                                        <th className="px-6 py-3 text-center">Actions</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-border">
                                    {strategies.map((strategy) => {
                                        const primaryEx = exchangeAccounts.find(e => e.id === strategy.config.primaryExchange);
                                        const hedgeEx = exchangeAccounts.find(e => e.id === strategy.config.hedgeExchange);
                                        const netDelta = strategy.positionSizePrimary + strategy.positionSizeHedge;

                                        return (
                                            <tr key={strategy.id} className="hover:bg-accent/50 transition-colors">
                                                <td className="px-6 py-4">
                                                    <div className="flex items-center gap-2">
                                                        <div className={`w-2 h-2 rounded-full ${strategy.status === 'running' ? 'bg-long ' :
                                                            strategy.status === 'paused' ? 'bg-accent-yellow' : 'bg-short'
                                                            }`} />
                                                        <span className="font-semibold text-sm">{strategy.config.asset}/USD</span>
                                                    </div>
                                                </td>
                                                <td className="px-6 py-4">
                                                    <div className="flex items-center gap-1.5">
                                                        <img src={primaryEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                                                        <span className="text-2xs text-muted-foreground">→</span>
                                                        <img src={hedgeEx?.logoFile} alt="" className="w-4 h-4 rounded-full" />
                                                    </div>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <div className="flex flex-col text-2xs tabular-nums">
                                                        <span className="text-long">+${Math.abs(strategy.positionSizePrimary).toLocaleString()}</span>
                                                        <span className="text-short">-${Math.abs(strategy.positionSizeHedge).toLocaleString()}</span>
                                                    </div>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className={`text-xs font-medium tabular-nums ${Math.abs(netDelta) < 500 ? 'text-long' : 'text-accent-yellow'}`}>
                                                        ${Math.abs(netDelta).toLocaleString()}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs tabular-nums">
                                                        {strategy.currentLeverage.toFixed(1)}x
                                                        <span className="text-muted-foreground"> / {strategy.config.targetLeverage}x</span>
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs font-medium tabular-nums">${(strategy.dailyVolume / 1000).toFixed(0)}K</span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className={`text-xs font-medium tabular-nums ${strategy.unrealizedPnl >= 0 ? 'text-long' : 'text-short'}`}>
                                                        {strategy.unrealizedPnl >= 0 ? '+' : ''}${strategy.unrealizedPnl.toFixed(2)}
                                                    </span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs font-medium text-primary tabular-nums">+{strategy.pointsEstimate.toLocaleString()}</span>
                                                </td>
                                                <td className="px-6 py-4 text-right">
                                                    <span className="text-xs text-muted-foreground tabular-nums">{strategy.uptime}</span>
                                                </td>
                                                <td className="px-6 py-4">
                                                    <div className="flex items-center justify-center gap-1">
                                                        <button
                                                            onClick={() => handleToggle(strategy.id)}
                                                            className={`p-1.5 rounded-lg transition-colors ${strategy.status === 'running'
                                                                ? 'hover:bg-accent-yellow/10 text-muted-foreground hover:text-accent-yellow'
                                                                : 'hover:bg-long/10 text-muted-foreground hover:text-long'
                                                                }`}
                                                        >
                                                            {strategy.status === 'running' ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                                                        </button>
                                                        <button
                                                            onClick={() => handleRemove(strategy.id)}
                                                            className="p-1.5 hover:bg-short/10 rounded-lg transition-colors text-muted-foreground hover:text-short"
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
                                        <Shield className="w-12 h-12 text-muted-foreground mx-auto mb-3" />
                                        <p className="text-sm text-foreground">No active strategies</p>
                                        <p className="text-2xs text-muted-foreground">Deploy a strategy above to start farming</p>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {activeTab === 'history' && (
                        <div className="p-6 text-center text-muted-foreground text-sm">No historical data available.</div>
                    )}

                    {activeTab === 'logs' && (
                        <div className="p-6 text-center text-muted-foreground text-sm">Execution logs will appear here.</div>
                    )}
                </TablePanel>
            </div>
        </div>
    );
};

export default HedgedMM;
