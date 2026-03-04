import { useState, useEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
    Check,
    ChevronRight,
    ChevronsUpDown,
    Cpu,
    Plug,
    Key,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
import { Funding } from '@/features/funding';
import HedgedMM from './execution/HedgedMM';
import FundingArbitrage from './execution/FundingArbitrage';
import StrategyList from './execution/StrategyList';
import Keys from './Keys';
import { Strategy, ExchangeAccount } from '../types/types';
import { useExchangeConfigs } from '../hooks/useExchangeConfigs';
import { refreshStrategySummaryQueries } from '../hooks/useStrategySummary';
import { fetchWithAuth } from '../utils/requestWithAuth';
import { isGuestMode } from '@/hooks/useAuth';
import {
    buildTerminalToastTitle,
    formatStrategyToastDescription,
    showTerminalError,
    showTerminalSuccess,
} from '../utils/terminalToast';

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

const toNumber = (value: string | number | null | undefined): number => {
    if (value === undefined || value === null) return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
};

const normalizeMarket = (market: string) =>
    market.replace(/\//g, '-').replace(/_+/g, '-').replace(/-?PERP/gi, '').trim();

const GUEST_ALLOWED_TABS = new Set(['trade', 'funding']);

interface DashboardProps {
    onLogout: () => void;
    userLabel?: string;
    activeTab?: string;
    routeExchangeId?: string;
    routePair?: string;
}

const Dashboard = ({ onLogout, userLabel, activeTab = 'trade', routeExchangeId, routePair }: DashboardProps) => {
    const isGuest = isGuestMode();
    const queryClient = useQueryClient();
    const effectiveActiveTab = isGuest && !GUEST_ALLOWED_TABS.has(activeTab) ? 'trade' : activeTab;
    const { configs: exchangeConfigs, resolveExchangeSlug } = useExchangeConfigs();
    const { exchangeAccounts, activePositions, strategies } = useTerminalData({ enabled: !isGuest });
    const preferredExchangeSlug = useMemo(() => {
        const byPriority = [...exchangeConfigs].sort(
            (a, b) => a.routing.landing_priority - b.routing.landing_priority,
        );
        return byPriority[0]?.slug || exchangeAccounts[0]?.id || '';
    }, [exchangeAccounts, exchangeConfigs]);
    const [showWizard, setShowWizard] = useState<Strategy | null>(null);
    const [connectModal, setConnectModal] = useState<ExchangeAccount | null>(null);
    const [deltaMeter, setDeltaMeter] = useState(0);
    const [wizardExchange, setWizardExchange] = useState(preferredExchangeSlug);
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
        const resolved = resolveExchangeSlug(venue);
        if (resolved) return resolved;
        return venue.toLowerCase().replace(/\s+/g, '-');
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
        if (isGuest) return;
        void queryClient.invalidateQueries({ queryKey: ['terminal', 'credentials'] });
        void queryClient.invalidateQueries({ queryKey: ['terminal', 'exchange-accounts'] });
    }, [isGuest, queryClient]);

    useEffect(() => {
        if (!showWizard) return;
        const preferredExchange = showWizard.venues.length > 0
            ? venueToSlug(showWizard.venues[0])
            : preferredExchangeSlug;
        setWizardExchange(preferredExchange);
        setWizardCredentialId('');
        setWizardMarket('');
        setWizardBudget('');
        setWizardLevels('6');
        setWizardSpacing('25');
        setWizardError(null);
        setWizardSuccess(null);
    }, [preferredExchangeSlug, showWizard]);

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
                const wizardConfig = exchangeConfigs.find((config) => config.slug === wizardExchange);
                if (wizardConfig?.data_profile?.market_stats_provider === 'extended_proxy') {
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
    }, [exchangeConfigs, showWizard, wizardExchange]);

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
            const exchangeName =
                exchangeConfigs.find((config) => config.slug === wizardExchange)?.name ?? wizardExchange;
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
            showTerminalSuccess(
                buildTerminalToastTitle('Strategy deployed', exchangeName),
                formatStrategyToastDescription({
                    name: `${showWizard.title} ${wizardMarket}`,
                    market: wizardMarket,
                    exchangeName,
                    strategyType: showWizard.id,
                }),
            );
            refreshStrategySummaryQueries(queryClient);
            setTimeout(() => {
                setShowWizard(null);
                setWizardSuccess(null);
            }, 1200);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Deployment failed';
            setWizardError(message);
            showTerminalError('Strategy deployment failed', message);
        } finally {
            setWizardSubmitting(false);
        }
    };

    const renderContent = () => {
        switch (effectiveActiveTab) {
            case 'trade':
                return (
                    <TradeDashboard
                        exchangeAccounts={exchangeAccounts}
                        routeExchangeId={routeExchangeId}
                        routePair={routePair}
                        isGuest={isGuest}
                    />
                );
            case 'funding':
                return <Funding isGuest={isGuest} />;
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
                    <div className="bg-card border border-border rounded-xl p-12 text-center">
                        <div className="w-20 h-20 mx-auto mb-6 rounded-xl bg-input flex items-center justify-center border border-border">
                            <Cpu className="w-10 h-10 text-muted-foreground" />
                        </div>
                        <h3 className="text-xl font-bold text-white mb-2">No Strategy Templates</h3>
                        <p className="text-muted-foreground text-sm mb-8 max-w-md mx-auto">
                            Strategy templates will appear here when available. Check back later.
                        </p>
                    </div>
                ) : (
                    <>
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                            {strategies.map((strat) => (
                                <div
                                    key={strat.id}
                                    className="bg-card border border-border rounded-xl overflow-hidden hover:border-border-subtle transition-colors group flex flex-col"
                                >
                                    <div className="p-6 flex flex-col flex-1">
                                        {/* Title & Subtitle */}
                                        <h3 className="text-lg font-bold text-white mb-1">{strat.title}</h3>
                                        <div className="text-xs text-primary mb-4">{strat.subtitle}</div>

                                        {/* Description */}
                                        <p className="text-sm text-muted-foreground mb-6 flex-1">{strat.description}</p>

                                        {/* CTA Button */}
                                        <button
                                            onClick={() => setShowWizard(strat)}
                                            className="w-full py-3 bg-primary hover:bg-primary/80 text-black font-bold rounded-xl transition-colors flex items-center justify-center gap-2"
                                        >
                                            Configure <ChevronRight className="w-4 h-4" />
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>

                        <div className="mt-8">
                            <StrategyList />
                        </div>
                    </>
                )}
            </div>
        </div>
    );

    // Determine container classes based on active tab
    const getContainerClasses = () => {
        switch (effectiveActiveTab) {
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
        <div className="h-screen bg-card text-white   flex flex-col overflow-hidden">
            {/* Header with Nav and Logo */}
            <Header
                activeTab={effectiveActiveTab}
                onLogout={onLogout}
                userLabel={userLabel}
                isGuest={isGuest}
            />

            {/* Main Content Area */}
            <main className="flex-1 bg-card relative z-0 overflow-hidden flex flex-col">
                <div className={getContainerClasses()}>
                    {renderContent()}
                </div>
            </main>

            {/* Strategy Wizard Modal */}
            {showWizard && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-card/90 backdrop-blur-md p-4 animate-in fade-in duration-200">
                    <div className="bg-card border border-border rounded-xl w-full max-w-2xl overflow-hidden shadow-2xl relative">
                        <div className="p-6 border-b border-border flex justify-between items-center">
                            <div>
                                <h3 className="text-xl font-bold text-white">{showWizard.title}</h3>
                                <p className="text-xs text-muted-foreground">{showWizard.subtitle}</p>
                            </div>

                        </div>

                        <div className="p-8">


                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                                <div>
                                    <label className="text-xs text-muted-foreground uppercase mb-2 block">Exchange</label>
                                    <Select
                                        value={wizardExchange}
                                        onValueChange={(value) => {
                                            setWizardExchange(value);
                                            setWizardCredentialId('');
                                            setWizardMarket('');
                                        }}
                                    >
                                        <SelectTrigger>
                                            <SelectValue placeholder="Select exchange" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {exchangeOptions.map((option) => (
                                                <SelectItem key={option.slug} value={option.slug}>
                                                    {option.name}{option.status !== 'connected' ? ' (disconnected)' : ''}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div>
                                    <label className="text-xs text-muted-foreground uppercase mb-2 block">API Credential</label>
                                    <Select
                                        value={wizardCredentialId || undefined}
                                        onValueChange={(value) => setWizardCredentialId(value)}
                                    >
                                        <SelectTrigger>
                                            <SelectValue placeholder="Select credential" />
                                        </SelectTrigger>
                                        <SelectContent>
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
                                    <label className="text-xs text-muted-foreground uppercase mb-2 block">Market</label>
                                    <Popover open={wizardMarketOpen} onOpenChange={setWizardMarketOpen}>
                                        <PopoverTrigger asChild>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                role="combobox"
                                                aria-expanded={wizardMarketOpen}
                                                className="w-full h-10 justify-between bg-input border-border text-white rounded-xl px-3 text-sm font-normal hover:bg-input hover:text-white"
                                            >
                                                <span className={`truncate ${wizardMarket ? 'text-white' : 'text-muted-foreground'}`}>
                                                    {wizardMarket || (wizardLoading ? 'Loading markets...' : 'Select market')}
                                                </span>
                                                <ChevronsUpDown className="h-4 w-4 shrink-0 text-muted-foreground opacity-100" />
                                            </Button>
                                        </PopoverTrigger>
                                        <PopoverContent className="w-[--radix-popover-trigger-width] p-0 bg-popover border-border">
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
                                                                    onSelect={(value: string) => {
                                                                        setWizardMarket(value);
                                                                        setWizardMarketOpen(false);
                                                                    }}
                                                                    className="text-foreground data-[selected=true]:bg-accent data-[selected=true]:text-primary"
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
                                                                    onSelect={(value: string) => {
                                                                        setWizardMarket(value);
                                                                        setWizardMarketOpen(false);
                                                                    }}
                                                                    className="text-foreground data-[selected=true]:bg-accent data-[selected=true]:text-primary"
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
                                    <label className="text-xs text-muted-foreground uppercase mb-2 block">Budget (USDC)</label>
                                    <Input
                                        type="number"
                                        min="0"
                                        step="any"
                                        value={wizardBudget}
                                        onChange={(event) => setWizardBudget(event.target.value)}
                                        className="h-10 bg-input border-border text-white rounded-xl focus:border-primary placeholder:text-muted-foreground"
                                        placeholder={showWizard.minCapital.toString()}
                                    />
                                </div>
                                <div>
                                    <label className="text-xs text-muted-foreground uppercase mb-2 block">Grid Levels</label>
                                    <Input
                                        type="number"
                                        min="2"
                                        max="12"
                                        value={wizardLevels}
                                        onChange={(event) => setWizardLevels(event.target.value)}
                                        className="h-10 bg-input border-border text-white rounded-xl focus:border-primary"
                                    />
                                </div>
                                <div>
                                    <label className="text-xs text-muted-foreground uppercase mb-2 block">Spacing (bps)</label>
                                    <Input
                                        type="number"
                                        min="1"
                                        step="1"
                                        value={wizardSpacing}
                                        onChange={(event) => setWizardSpacing(event.target.value)}
                                        className="h-10 bg-input border-border text-white rounded-xl focus:border-primary"
                                    />
                                </div>
                            </div>

                            <div className="flex justify-between text-xs text-muted-foreground mb-6">
                                <span>Available: ${totalEquity.toLocaleString()}</span>
                                <span>Min Req: ${showWizard.minCapital}</span>
                            </div>

                            <div className="p-4 bg-input rounded-xl">
                                <p className="text-2xs text-muted-foreground uppercase mb-2">Strategy Logic</p>
                                <p className="text-sm text-foreground leading-relaxed">{showWizard.description}</p>
                            </div>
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

                        <div className="p-6 border-t border-border flex gap-4">
                            <Button
                                type="button"
                                onClick={() => setShowWizard(null)}
                                variant="outline"
                                className="px-6 border-border text-foreground hover:text-white"
                            >
                                Cancel
                            </Button>
                            <Button
                                type="button"
                                onClick={handleWizardDeploy}
                                disabled={wizardSubmitting}
                                className="flex-1 bg-primary text-black font-medium hover:bg-primary/80 disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                                {wizardSubmitting ? 'Deploying...' : 'Deploy Strategy'}
                            </Button>
                        </div>
                    </div>
                </div>
            )}

            {/* Connect API Modal */}
            {connectModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-card/90 backdrop-blur-md p-4 animate-in fade-in duration-200">
                    <div className="bg-card border border-border rounded-xl w-full max-w-md overflow-hidden shadow-2xl relative">
                        <div className="p-6 border-b border-border bg-dark-800 flex justify-between items-center">
                            <div>
                                <h3 className="text-lg font-bold text-white">Connect {connectModal.name}</h3>
                                <p className="text-xs text-muted-foreground  ">Secure API Handshake</p>
                            </div>
                            <div className="h-8 w-8 rounded-full bg-input flex items-center justify-center">
                                <Plug className="w-4 h-4 text-primary" />
                            </div>
                        </div>

                        <div className="p-6 space-y-4">
                            <div className="p-3 bg-yellow-900/10 border border-yellow-500/10 rounded-xl  text-2xs text-yellow-200/80 flex gap-2">
                                <Key className="w-3 h-3 shrink-0" />
                                Permissions required: Read, Trade. Do NOT enable Withdraw.
                            </div>

                            <div>
                                <label className="text-xs text-muted-foreground uppercase mb-2 block">API Key</label>
                                <input
                                    type="text"
                                    className="w-full bg-card border border-border   px-4 py-2 text-white   text-sm focus:border-primary focus:outline-none"
                                    placeholder="Enter public key"
                                />
                            </div>
                            <div>
                                <label className="text-xs text-muted-foreground uppercase mb-2 block">API Secret</label>
                                <input
                                    type="password"
                                    className="w-full bg-card border border-border   px-4 py-2 text-white   text-sm focus:border-primary focus:outline-none"
                                    placeholder="Enter private secret"
                                />
                            </div>
                        </div>

                        <div className="p-6 border-t border-border bg-dark-800 flex gap-3">
                            <button
                                onClick={() => setConnectModal(null)}
                                className="flex-1 py-2 bg-transparent border border-border   text-foreground hover:text-white transition-colors text-sm font-bold"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={() => setConnectModal(null)}
                                className="flex-1 py-2 bg-primary text-black text-sm font-bold hover:bg-primary/80 transition-colors"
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
