import { useState, useEffect, useMemo } from 'react';
import {
    Check,
    ChevronRight,
    ChevronsUpDown,
    Database,
    Cpu,
    TrendingUp,
    Zap,
    Plug,
    Key,
    Server
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue
} from '@/components/ui/select';
import Portfolio from './portfolio/Portfolio';
import Header from './Header';
import { StatusBar } from './StatusBar';
import { useTerminalData } from '../hooks/useTerminalData';
import ReferralDashboard from './ReferralDashboard';
import TradeDashboard from './TradeDashboard';
import Funding from './Funding';
import HedgedMM from './execution/HedgedMM';
import FundingArbitrage from './execution/FundingArbitrage';
import Keys from './Keys';
import { Strategy, ExchangeAccount } from '../types/types';
import { OpenAPI } from '@/client';

interface ExchangeCredential {
    id: string;
    exchange_slug: string;
    label: string | null;
    api_key_hint: string | null;
}

interface MarketInfo {
    symbol: string;
    openInterest?: number;
}

interface ExtendedMarketInfo {
    name: string;
    marketStats?: {
        openInterest?: string | number;
    };
}

const toNumber = (value: string | number | undefined): number => {
    if (value === undefined) return 0;
    if (typeof value === 'number') return value;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
};

const fetchWithAuth = async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
    const method = (options.method ?? 'GET') as 'DELETE' | 'GET' | 'HEAD' | 'OPTIONS' | 'PATCH' | 'POST' | 'PUT';
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method, url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (options.body && !(options.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${OpenAPI.BASE}${path}`, {
        ...options,
        headers,
    });
    if (!response.ok) {
        let message = `Request failed with ${response.status}`;
        try {
            const data = await response.json();
            if (data?.detail) message = data.detail;
        } catch {
            // ignore parse errors
        }
        throw new Error(message);
    }
    return response.json() as Promise<T>;
};

const normalizeMarket = (market: string) =>
    market.replace(/\//g, '-').replace(/_+/g, '-').replace(/-?PERP/gi, '').trim();

interface DashboardProps {
    onLogout: () => void;
    userLabel?: string;
    activeTab?: string;
}

const Dashboard = ({ onLogout, userLabel, activeTab = 'trade' }: DashboardProps) => {
    const [showWizard, setShowWizard] = useState<Strategy | null>(null);
    const [connectModal, setConnectModal] = useState<ExchangeAccount | null>(null);
    const [deltaMeter, setDeltaMeter] = useState(0);
    const { exchangeAccounts, activePositions, strategies } = useTerminalData();
    const [wizardExchange, setWizardExchange] = useState('extended');
    const [wizardCredentialId, setWizardCredentialId] = useState('');
    const [wizardMarket, setWizardMarket] = useState('');
    const [wizardBudget, setWizardBudget] = useState('');
    const [wizardLevels, setWizardLevels] = useState('6');
    const [wizardSpacing, setWizardSpacing] = useState('25');
    const [wizardError, setWizardError] = useState<string | null>(null);
    const [wizardSubmitting, setWizardSubmitting] = useState(false);
    const [wizardSuccess, setWizardSuccess] = useState<string | null>(null);
    const [wizardCredentials, setWizardCredentials] = useState<ExchangeCredential[]>([]);
    const [wizardMarkets, setWizardMarkets] = useState<MarketInfo[]>([]);
    const [wizardLoading, setWizardLoading] = useState(false);
    const [wizardMarketOpen, setWizardMarketOpen] = useState(false);
    const wizardMarketsSorted = useMemo(
        () => [...wizardMarkets].sort((a, b) => a.symbol.localeCompare(b.symbol)),
        [wizardMarkets],
    );
    const wizardTopMarkets = useMemo(() => {
        const sortedByOi = [...wizardMarkets].sort(
            (a, b) => (b.openInterest ?? 0) - (a.openInterest ?? 0),
        );
        const hasOi = sortedByOi.some((market) => (market.openInterest ?? 0) > 0);
        if (hasOi) return sortedByOi.slice(0, 8);
        return wizardMarketsSorted.slice(0, 8);
    }, [wizardMarkets, wizardMarketsSorted]);

    const venueToSlug = (venue: string) => {
        const normalized = venue.toLowerCase();
        if (normalized.includes('extended')) return 'extended';
        if (normalized.includes('variational')) return 'variational-omni';
        return normalized.replace(/\s+/g, '-');
    };

    const exchangeOptions = exchangeAccounts.map((exchange) => ({
        slug: exchange.id,
        name: exchange.name,
        status: exchange.status,
    }));

    // Aggregated Stats Calculations
    const connectedExchanges = exchangeAccounts.filter(ex => ex.status === 'connected');
    const totalEquity = connectedExchanges.reduce((acc, ex) => acc + ex.equity, 0);
    const totalUnrealized = connectedExchanges.reduce((acc, ex) => acc + ex.uPnl, 0);
    const totalRealized = connectedExchanges.reduce((acc, ex) => acc + ex.rPnl, 0);
    const activeBotsCount = activePositions.filter(p => p.status === 'Running').length;

    // Simulate live delta fluctuation
    useEffect(() => {
        const interval = setInterval(() => {
            setDeltaMeter(() => Math.sin(Date.now() / 1000) * 0.5);
        }, 1000);
        return () => clearInterval(interval);
    }, []);

    useEffect(() => {
        if (!showWizard) return;
        const preferredExchange = showWizard.venues.length > 0
            ? venueToSlug(showWizard.venues[0])
            : 'extended';
        setWizardExchange(preferredExchange);
        setWizardCredentialId('');
        setWizardMarket('');
        setWizardBudget('');
        setWizardLevels('6');
        setWizardSpacing('25');
        setWizardError(null);
        setWizardSuccess(null);
    }, [showWizard]);

    useEffect(() => {
        if (!showWizard) return;
        let active = true;
        setWizardLoading(true);
        const load = async () => {
            try {
                const creds = await fetchWithAuth<ExchangeCredential[]>('/api/v1/keys');
                if (!active) return;
                setWizardCredentials(creds);
            } catch (err) {
                if (!active) return;
                const message = err instanceof Error ? err.message : 'Failed to load credentials';
                setWizardError(message);
            }
            try {
                const marketResponse = await fetchWithAuth<{ items: MarketInfo[] }>(
                    `/api/v1/exchanges/${wizardExchange}/markets`,
                );
                if (!active) return;
                let markets = marketResponse.items ?? [];
                if (wizardExchange === 'extended') {
                    try {
                        const extendedResponse = await fetchWithAuth<{ data?: ExtendedMarketInfo[] }>(
                            '/api/v1/extended/info/markets',
                        );
                        const oiMap = new Map(
                            (extendedResponse.data ?? []).map((market) => [
                                market.name,
                                toNumber(market.marketStats?.openInterest),
                            ]),
                        );
                        markets = markets.map((market) => ({
                            ...market,
                            openInterest: oiMap.get(market.symbol),
                        }));
                    } catch {
                        // Ignore OI enrich failures, keep base list.
                    }
                }
                setWizardMarkets(markets);
            } catch (err) {
                if (!active) return;
                const message = err instanceof Error ? err.message : 'Failed to load markets';
                setWizardError(message);
                setWizardMarkets([]);
            } finally {
                if (active) setWizardLoading(false);
            }
        };
        load();
        return () => {
            active = false;
        };
    }, [showWizard, wizardExchange]);

    const handleWizardDeploy = async () => {
        if (!showWizard) return;
        setWizardError(null);
        setWizardSuccess(null);
        if (!wizardCredentialId) {
            setWizardError('Select an API credential before deploying.');
            return;
        }
        if (!wizardMarket) {
            setWizardError('Select a market to deploy on.');
            return;
        }
        const normalizedMarket = normalizeMarket(wizardMarket);
        const budget = Number(wizardBudget);
        if (!Number.isFinite(budget) || budget <= 0) {
            setWizardError('Budget must be greater than 0.');
            return;
        }
        const levels = Number(wizardLevels);
        const spacing = Number(wizardSpacing);
        if (!Number.isFinite(levels) || levels < 2 || levels > 12) {
            setWizardError('Levels must be between 2 and 12.');
            return;
        }
        if (!Number.isFinite(spacing) || spacing <= 0) {
            setWizardError('Spacing must be greater than 0.');
            return;
        }

        setWizardSubmitting(true);
        try {
            await fetchWithAuth('/api/v1/strategies/quick-start', {
                method: 'POST',
                body: JSON.stringify({
                    exchange_slug: wizardExchange,
                    market: normalizedMarket,
                    budget,
                    name: `${showWizard.title} ${wizardMarket}`,
                    template_key: showWizard.id,
                    levels,
                    spacing_bps: spacing,
                    post_only: true,
                    reduce_only: false,
                    credential_id: wizardCredentialId,
                    auto_start: true,
                }),
            });
            setWizardSuccess('Strategy deployed and running.');
            setTimeout(() => {
                setShowWizard(null);
                setWizardSuccess(null);
            }, 1200);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Deployment failed';
            setWizardError(message);
        } finally {
            setWizardSubmitting(false);
        }
    };

    const renderContent = () => {
        switch (activeTab) {
            case 'trade':
                return (
                    <TradeDashboard
                        exchangeAccounts={exchangeAccounts}
                    />
                );
            case 'funding':
                return <Funding />;
            case 'hedged-mm':
                return <HedgedMM exchangeAccounts={exchangeAccounts} />;
            case 'funding-arb':
                return <FundingArbitrage exchangeAccounts={exchangeAccounts} />;
            case 'keys':
                return <Keys />;
            case 'agency':
                return <ReferralDashboard />;
            case 'factory':
                return renderFactory();
            case 'portfolio':
            default:
                return (
                    <Portfolio
                        totalEquity={totalEquity}
                        totalRealized={totalRealized}
                        totalUnrealized={totalUnrealized}
                        activeBotsCount={activeBotsCount}
                        deltaMeter={deltaMeter}
                        connectedExchangesCount={connectedExchanges.length}
                        setConnectModal={setConnectModal}
                    />
                );
        }
    };



    const renderFactory = () => (
        <div className="page-container-padded custom-scrollbar">
            <div className="max-w-5xl mx-auto">
                {/* Header */}
                <div className="mb-8">
                    <h2 className="page-title">Strategy Factory</h2>
                    <p className="page-subtitle">Deploy automated trading strategies on supported exchanges.</p>
                </div>

                {strategies.length === 0 ? (
                    <div className="bg-bg-primary border border-border rounded-2xl p-12 text-center">
                        <div className="w-20 h-20 mx-auto mb-6 rounded-2xl bg-bg-input flex items-center justify-center border border-border">
                            <Cpu className="w-10 h-10 text-text-muted" />
                        </div>
                        <h3 className="text-xl font-bold text-white mb-2">No Strategy Templates</h3>
                        <p className="text-text-muted text-sm mb-8 max-w-md mx-auto">
                            Strategy templates will appear here when available. Check back later.
                        </p>
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                        {strategies.map((strat) => (
                            <div
                                key={strat.id}
                                className="bg-bg-primary border border-border rounded-xl overflow-hidden hover:border-border-subtle transition-colors group"
                            >
                                <div className="p-6">
                                    {/* Icon + Risk Badge */}
                                    <div className="flex justify-between items-start mb-4">
                                        <div className="w-12 h-12 rounded-xl bg-bg-input flex items-center justify-center text-brand-500 group-hover:bg-brand-500 group-hover:text-black transition-colors">
                                            {strat.type === 'BASIS' ? <TrendingUp className="w-6 h-6" /> :
                                                strat.type === 'JIT' ? <Zap className="w-6 h-6" /> :
                                                    <Cpu className="w-6 h-6" />}
                                        </div>
                                        <span className={`px-2 py-1 rounded-xl text-2xs font-bold border ${strat.riskLevel === 'LOW'
                                            ? 'border-green-500/30 text-green-400 bg-green-900/20'
                                            : strat.riskLevel === 'HIGH'
                                                ? 'border-red-500/30 text-red-400 bg-red-900/20'
                                                : 'border-yellow-500/30 text-yellow-400 bg-yellow-900/20'
                                            }`}>
                                            RISK: {strat.riskLevel}
                                        </span>
                                    </div>

                                    {/* Title & Subtitle */}
                                    <h3 className="text-lg font-bold text-white mb-1">{strat.title}</h3>
                                    <div className="text-xs text-brand-400 mb-4">{strat.subtitle}</div>

                                    {/* Description */}
                                    <p className="text-sm text-text-muted mb-6 min-h-[60px]">{strat.description}</p>

                                    {/* Stats */}
                                    <div className="space-y-3 mb-6">
                                        <div className="flex justify-between text-xs border-b border-border pb-2">
                                            <span className="text-text-muted">Est. Yield</span>
                                            <span className="text-white font-bold">{strat.estYield}</span>
                                        </div>
                                        <div className="flex justify-between text-xs border-b border-border pb-2">
                                            <span className="text-text-muted">Min Capital</span>
                                            <span className="text-white">${strat.minCapital.toLocaleString()}</span>
                                        </div>
                                        <div className="flex justify-between text-xs pb-2">
                                            <span className="text-text-muted">Infrastructure</span>
                                            <span className="flex items-center gap-1 text-text-secondary">
                                                <Database className="w-3 h-3" /> {strat.infraReq}
                                            </span>
                                        </div>
                                    </div>

                                    {/* CTA Button */}
                                    <button
                                        onClick={() => setShowWizard(strat)}
                                        className="w-full py-3 bg-brand-500 hover:bg-brand-400 text-black font-bold rounded-xl transition-colors flex items-center justify-center gap-2"
                                    >
                                        Configure <ChevronRight className="w-4 h-4" />
                                    </button>
                                </div>

                                {/* Footer: Venues */}
                                <div className="px-6 py-3 bg-bg-input/50 border-t border-border flex gap-2">
                                    {strat.venues.map(v => (
                                        <span key={v} className="text-2xs text-text-muted border border-border px-2 py-0.5 rounded">
                                            {v}
                                        </span>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );

    // Determine container classes based on active tab
    const getContainerClasses = () => {
        switch (activeTab) {
            case 'trade':
            case 'portfolio':
            case 'funding':
            case 'hedged-mm':
            case 'funding-arb':
            case 'keys':
            case 'agency':
            case 'factory':
                return 'w-full h-full p-0 overflow-hidden';
            default:
                return 'p-6 lg:p-10 max-w-7xl mx-auto w-full h-full overflow-y-auto no-scrollbar';
        }
    };

    return (
        <div className="h-screen bg-bg-primary text-white   flex flex-col overflow-hidden">
            {/* Header with Nav and Logo */}
            <Header
                activeTab={activeTab}
                onLogout={onLogout}
                userLabel={userLabel}
            />

            {/* Main Content Area */}
            <main className="flex-1 bg-bg-primary relative overflow-hidden flex flex-col">
                <div className={getContainerClasses()}>
                    {renderContent()}
                </div>
            </main>

            {/* Strategy Wizard Modal */}
            {showWizard && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-bg-primary/90 backdrop-blur-md p-4 animate-in fade-in duration-200">
                    <div className="bg-bg-primary border border-border rounded-2xl w-full max-w-2xl overflow-hidden shadow-2xl relative">
                        <div className="p-6 border-b border-border bg-dark-800 flex justify-between items-center">
                            <div>
                                <h3 className="text-xl font-bold text-white">{showWizard.title}</h3>
                                <p className="text-xs text-text-muted  ">Deployment Wizard // Step 1 of 2</p>
                            </div>
                            <div className="text-brand-400 font-bold  ">{showWizard.estYield}</div>
                        </div>

                        <div className="p-8">
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <Card className="bg-bg-primary border-border rounded-xl shadow-none">
                                    <CardHeader className="pb-2">
                                        <CardTitle className="text-xs text-text-muted uppercase">Primary Venue</CardTitle>
                                    </CardHeader>
                                    <CardContent className="pt-0">
                                        <div className="text-white font-semibold flex items-center gap-2 text-sm">
                                            <Database className="w-4 h-4 text-brand-500" /> {showWizard.venues[0]}
                                        </div>
                                    </CardContent>
                                </Card>
                                <Card className="bg-bg-primary border-border rounded-xl shadow-none">
                                    <CardHeader className="pb-2">
                                        <CardTitle className="text-xs text-text-muted uppercase">Hedge Venue</CardTitle>
                                    </CardHeader>
                                    <CardContent className="pt-0">
                                        <div className="text-white font-semibold flex items-center gap-2 text-sm">
                                            <Server className="w-4 h-4 text-text-muted" /> {showWizard.venues[1] || 'Internal Pool'}
                                        </div>
                                    </CardContent>
                                </Card>
                                <Card className="bg-bg-primary border-border rounded-xl shadow-none">
                                    <CardHeader className="pb-2">
                                        <CardTitle className="text-xs text-text-muted uppercase">Execution</CardTitle>
                                    </CardHeader>
                                    <CardContent className="pt-0">
                                        <div className="text-white font-semibold flex items-center gap-2 text-sm">
                                            <Cpu className="w-4 h-4 text-brand-500" /> {showWizard.infraReq}
                                        </div>
                                    </CardContent>
                                </Card>
                            </div>

                            <Separator className="my-6 bg-border" />

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                                <div>
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Exchange</label>
                                    <Select
                                        value={wizardExchange}
                                        onValueChange={(value) => {
                                            setWizardExchange(value);
                                            setWizardCredentialId('');
                                            setWizardMarket('');
                                        }}
                                    >
                                        <SelectTrigger className="w-full h-11 bg-bg-primary border-border text-white">
                                            <SelectValue placeholder="Select exchange" />
                                        </SelectTrigger>
                                        <SelectContent className="bg-bg-dropdown border-border text-white">
                                            {exchangeOptions.map((option) => (
                                                <SelectItem key={option.slug} value={option.slug}>
                                                    {option.name}{option.status !== 'connected' ? ' (disconnected)' : ''}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div>
                                    <label className="text-xs text-text-muted uppercase mb-2 block">API Credential</label>
                                    <Select
                                        value={wizardCredentialId || undefined}
                                        onValueChange={(value) => setWizardCredentialId(value)}
                                    >
                                        <SelectTrigger className="w-full h-11 bg-bg-primary border-border text-white">
                                            <SelectValue placeholder="Select credential" />
                                        </SelectTrigger>
                                        <SelectContent className="bg-bg-dropdown border-border text-white">
                                            {wizardCredentials
                                                .filter((credential) => credential.exchange_slug === wizardExchange)
                                                .map((credential) => (
                                                    <SelectItem key={credential.id} value={credential.id}>
                                                        {credential.label || credential.api_key_hint || credential.id.slice(0, 6)}
                                                    </SelectItem>
                                                ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div>
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Market</label>
                                    <Popover open={wizardMarketOpen} onOpenChange={setWizardMarketOpen}>
                                        <PopoverTrigger asChild>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                role="combobox"
                                                aria-expanded={wizardMarketOpen}
                                                className="w-full h-11 justify-between bg-bg-primary border-border text-white"
                                            >
                                                <span className={wizardMarket ? 'text-white' : 'text-text-muted'}>
                                                    {wizardMarket || (wizardLoading ? 'Loading markets...' : 'Select market')}
                                                </span>
                                                <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
                                            </Button>
                                        </PopoverTrigger>
                                        <PopoverContent className="w-[--radix-popover-trigger-width] p-0 bg-bg-dropdown border-border">
                                            <Command className="bg-transparent text-white">
                                                <CommandInput placeholder="Search markets" />
                                                <CommandList>
                                                    <CommandEmpty>
                                                        {wizardLoading ? 'Loading markets…' : 'No matches'}
                                                    </CommandEmpty>
                                                    {!wizardLoading && wizardTopMarkets.length > 0 && (
                                                        <CommandGroup heading="Top Markets">
                                                            {wizardTopMarkets.map((market) => (
                                                                <CommandItem
                                                                    key={`top-${market.symbol}`}
                                                                    value={market.symbol}
                                                                    onSelect={(value) => {
                                                                        setWizardMarket(value);
                                                                        setWizardMarketOpen(false);
                                                                    }}
                                                                    className="text-text-secondary data-[selected=true]:bg-bg-hover data-[selected=true]:text-brand-400"
                                                                >
                                                                    <Check
                                                                        className={`h-4 w-4 ${wizardMarket === market.symbol ? 'opacity-100' : 'opacity-0'
                                                                            }`}
                                                                    />
                                                                    {market.symbol}
                                                                </CommandItem>
                                                            ))}
                                                        </CommandGroup>
                                                    )}
                                                    {!wizardLoading && (
                                                        <CommandGroup heading="All Markets">
                                                            {wizardMarketsSorted.map((market) => (
                                                                <CommandItem
                                                                    key={market.symbol}
                                                                    value={market.symbol}
                                                                    onSelect={(value) => {
                                                                        setWizardMarket(value);
                                                                        setWizardMarketOpen(false);
                                                                    }}
                                                                    className="text-text-secondary data-[selected=true]:bg-bg-hover data-[selected=true]:text-brand-400"
                                                                >
                                                                    <Check
                                                                        className={`h-4 w-4 ${wizardMarket === market.symbol ? 'opacity-100' : 'opacity-0'
                                                                            }`}
                                                                    />
                                                                    {market.symbol}
                                                                </CommandItem>
                                                            ))}
                                                        </CommandGroup>
                                                    )}
                                                </CommandList>
                                            </Command>
                                        </PopoverContent>
                                    </Popover>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                                <div>
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Budget (USDC)</label>
                                    <Input
                                        type="number"
                                        min="0"
                                        step="any"
                                        value={wizardBudget}
                                        onChange={(event) => setWizardBudget(event.target.value)}
                                        className="h-11 bg-bg-primary border-border text-white"
                                        placeholder={showWizard.minCapital.toString()}
                                    />
                                </div>
                                <div>
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Grid Levels</label>
                                    <Input
                                        type="number"
                                        min="2"
                                        max="12"
                                        value={wizardLevels}
                                        onChange={(event) => setWizardLevels(event.target.value)}
                                        className="h-11 bg-bg-primary border-border text-white"
                                    />
                                </div>
                                <div>
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Spacing (bps)</label>
                                    <Input
                                        type="number"
                                        min="1"
                                        step="1"
                                        value={wizardSpacing}
                                        onChange={(event) => setWizardSpacing(event.target.value)}
                                        className="h-11 bg-bg-primary border-border text-white"
                                    />
                                </div>
                            </div>

                            <div className="flex justify-between text-xs text-text-muted mb-6">
                                <span>Available: ${totalEquity.toLocaleString()}</span>
                                <span>Min Req: ${showWizard.minCapital}</span>
                            </div>

                            <Separator className="my-6 bg-border" />

                            <Alert className="bg-brand-900/10 border-border-500/10 text-gray-300">
                                <AlertDescription>
                                    <p className="mb-2 font-semibold text-white">Strategy Logic</p>
                                    <p className="leading-relaxed">{showWizard.description}</p>
                                </AlertDescription>
                            </Alert>
                            {wizardError && (
                                <Alert variant="destructive" className="mt-4 border-red-500/30 bg-red-500/10 text-red-200">
                                    <AlertDescription>{wizardError}</AlertDescription>
                                </Alert>
                            )}
                            {wizardSuccess && (
                                <Alert className="mt-4 border-green-500/30 bg-green-500/10 text-green-200">
                                    <AlertDescription>{wizardSuccess}</AlertDescription>
                                </Alert>
                            )}
                        </div>

                        <div className="p-6 border-t border-border bg-dark-800 flex gap-4">
                            <Button
                                type="button"
                                onClick={() => setShowWizard(null)}
                                variant="outline"
                                className="px-6 py-3 border-border text-text-secondary hover:text-white"
                            >
                                Cancel
                            </Button>
                            <Button
                                type="button"
                                onClick={handleWizardDeploy}
                                disabled={wizardSubmitting}
                                className="flex-1 py-3 bg-brand-500 text-black font-semibold hover:bg-brand-400 disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                                {wizardSubmitting ? 'Deploying...' : `Deploy via ${showWizard.infraReq} Node`}
                            </Button>
                        </div>
                    </div>
                </div>
            )}

            {/* Connect API Modal */}
            {connectModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-bg-primary/90 backdrop-blur-md p-4 animate-in fade-in duration-200">
                    <div className="bg-bg-primary border border-border rounded-2xl w-full max-w-md overflow-hidden shadow-2xl relative">
                        <div className="p-6 border-b border-border bg-dark-800 flex justify-between items-center">
                            <div>
                                <h3 className="text-lg font-bold text-white">Connect {connectModal.name}</h3>
                                <p className="text-xs text-text-muted  ">Secure API Handshake</p>
                            </div>
                            <div className="h-8 w-8 rounded-full bg-bg-input flex items-center justify-center">
                                <Plug className="w-4 h-4 text-brand-500" />
                            </div>
                        </div>

                        <div className="p-6 space-y-4">
                            <div className="p-3 bg-yellow-900/10 border border-yellow-500/10 rounded-xl  text-2xs text-yellow-200/80 flex gap-2">
                                <Key className="w-3 h-3 shrink-0" />
                                Permissions required: Read, Trade. Do NOT enable Withdraw.
                            </div>

                            <div>
                                <label className="text-xs text-text-muted uppercase mb-2 block">API Key</label>
                                <input
                                    type="text"
                                    className="w-full bg-bg-primary border border-border   px-4 py-2 text-white   text-sm focus:border-border-500 focus:outline-none"
                                    placeholder="Enter public key"
                                />
                            </div>
                            <div>
                                <label className="text-xs text-text-muted uppercase mb-2 block">API Secret</label>
                                <input
                                    type="password"
                                    className="w-full bg-bg-primary border border-border   px-4 py-2 text-white   text-sm focus:border-border-500 focus:outline-none"
                                    placeholder="Enter private secret"
                                />
                            </div>
                        </div>

                        <div className="p-6 border-t border-border bg-dark-800 flex gap-3">
                            <button
                                onClick={() => setConnectModal(null)}
                                className="flex-1 py-2 bg-transparent border border-border   text-text-secondary hover:text-white transition-colors text-sm font-bold"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={() => setConnectModal(null)}
                                className="flex-1 py-2 bg-brand-500 text-black text-sm font-bold hover:bg-brand-400 transition-colors"
                            >
                                Establish Link
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Status Bar */}
            <StatusBar />
        </div>
    );
};

export default Dashboard;
