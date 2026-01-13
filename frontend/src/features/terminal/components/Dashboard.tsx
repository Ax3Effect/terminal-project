import { useState, useEffect } from 'react';
import {
    ChevronRight,
    Database,
    Cpu,
    TrendingUp,
    Zap,
    Plug,
    Key,
    Server
} from 'lucide-react';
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

interface DashboardProps {
    onLogout: () => void;
    userLabel?: string;
}

const Dashboard = ({ onLogout, userLabel }: DashboardProps) => {
    const [activeTab, setActiveTab] = useState('trade');
    const [showWizard, setShowWizard] = useState<Strategy | null>(null);
    const [connectModal, setConnectModal] = useState<ExchangeAccount | null>(null);
    const [deltaMeter, setDeltaMeter] = useState(0);
    const { exchangeAccounts, activePositions, strategies } = useTerminalData();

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

    const renderContent = () => {
        switch (activeTab) {
            case 'trade':
                return (
                    <TradeDashboard
                        exchangeAccounts={exchangeAccounts}
                        activePositions={activePositions}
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
        <div className="animate-in fade-in duration-500">
            <div className="mb-8">
                <h2 className="text-2xl font-bold text-white mb-2">Strategy Factory</h2>
                <p className="text-text-muted">Deploy institutional-grade algorithms to dedicated sub-accounts.</p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {strategies.map((strat) => (
                    <div key={strat.id} className="bg-bg-primary border border-border rounded-xl overflow-hidden hover:border-border-500/30 transition-all hover:-translate-y-1 group">
                        <div className="p-6">
                            <div className="flex justify-between items-start mb-4">
                                <div className="p-3 bg-bg-input   text-brand-500 group-hover:text-white group-hover:bg-brand-500 transition-colors">
                                    {strat.type === 'BASIS' ? <TrendingUp className="w-6 h-6" /> :
                                        strat.type === 'JIT' ? <Zap className="w-6 h-6" /> :
                                            <Cpu className="w-6 h-6" />}
                                </div>
                                <div className={`px-2 py-1 rounded-xl  text-2xs font-bold border ${strat.riskLevel === 'LOW' ? 'border-green-500/30 text-green-400 bg-green-900/20' :
                                    strat.riskLevel === 'HIGH' ? 'border-red-500/30 text-red-400 bg-red-900/20' :
                                        'border-yellow-500/30 text-yellow-400 bg-yellow-900/20'
                                    }`}>
                                    RISK: {strat.riskLevel}
                                </div>
                            </div>

                            <h3 className="text-xl font-bold text-white">{strat.title}</h3>
                            <div className="text-xs text-brand-400   mb-4">{strat.subtitle}</div>

                            <p className="text-sm text-text-muted mb-6 min-h-[60px]">{strat.description}</p>

                            <div className="space-y-3 mb-6">
                                <div className="flex justify-between text-xs border-b border-border pb-2">
                                    <span className="text-text-muted">Est. Yield</span>
                                    <span className="text-white font-bold">{strat.estYield}</span>
                                </div>
                                <div className="flex justify-between text-xs border-b border-border pb-2">
                                    <span className="text-text-muted">Min Capital</span>
                                    <span className="text-white  ">${strat.minCapital.toLocaleString()}</span>
                                </div>
                                <div className="flex justify-between text-xs pb-2">
                                    <span className="text-text-muted">Infrastructure</span>
                                    <span className="flex items-center gap-1 text-gray-300">
                                        <Database className="w-3 h-3" /> {strat.infraReq}
                                    </span>
                                </div>
                            </div>

                            <button
                                onClick={() => setShowWizard(strat)}
                                className="w-full py-3 bg-white text-black font-bold   hover:bg-brand-400 transition-colors flex items-center justify-center gap-2"
                            >
                                Configure <ChevronRight className="w-4 h-4" />
                            </button>
                        </div>
                        <div className="px-6 py-3 bg-bg-primary/40 border-t border-border flex gap-2">
                            {strat.venues.map(v => (
                                <span key={v} className=" text-2xs text-text-muted border border-border px-2 py-0.5 rounded">
                                    {v}
                                </span>
                            ))}
                        </div>
                    </div>
                ))}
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
                setActiveTab={setActiveTab}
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
                            <div className="flex gap-8 mb-8">
                                <div className="w-1/3">
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Primary Venue</label>
                                    <div className="p-3 bg-bg-primary border border-border rounded-xl text-white font-bold flex items-center gap-2">
                                        <Database className="w-4 h-4 text-brand-500" /> {showWizard.venues[0]}
                                    </div>
                                </div>
                                <div className="w-1/3">
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Hedge Venue</label>
                                    <div className="p-3 bg-bg-primary border border-border rounded-xl text-white font-bold flex items-center gap-2">
                                        <Server className="w-4 h-4 text-text-muted" /> {showWizard.venues[1] || 'Internal Pool'}
                                    </div>
                                </div>
                                <div className="w-1/3">
                                    <label className="text-xs text-text-muted uppercase mb-2 block">Execution</label>
                                    <div className="p-3 bg-bg-primary border border-border rounded-xl text-white font-bold flex items-center gap-2">
                                        <Cpu className="w-4 h-4 text-brand-500" /> {showWizard.infraReq}
                                    </div>
                                </div>
                            </div>

                            <div className="mb-6">
                                <label className="text-xs text-text-muted uppercase mb-2 block">Allocated Capital (USDC)</label>
                                <input
                                    type="number"
                                    className="w-full bg-bg-primary border border-border   px-4 py-4 text-2xl text-white   focus:border-border-500 focus:outline-none"
                                    placeholder={showWizard.minCapital.toString()}
                                />
                                <div className="flex justify-between text-xs text-text-muted mt-2">
                                    <span>Available: ${totalEquity.toLocaleString()}</span>
                                    <span>Min Req: ${showWizard.minCapital}</span>
                                </div>
                            </div>

                            <div className="p-4 bg-brand-900/10 border border-border-500/10   text-sm text-gray-300">
                                <p className="mb-2 font-bold text-white">Strategy Logic:</p>
                                <p className="leading-relaxed">{showWizard.description}</p>
                            </div>
                        </div>

                        <div className="p-6 border-t border-border bg-dark-800 flex gap-4">
                            <button
                                onClick={() => setShowWizard(null)}
                                className="px-6 py-3   border border-border text-text-secondary hover:text-white font-bold transition-colors"
                            >
                                Cancel
                            </button>
                            <button className="flex-1 py-3 bg-brand-600 text-black font-bold   hover:bg-brand-500 transition-colors shadow-[0_0_20px_rgba(22,163,74,0.3)]">
                                Deploy Capital via {showWizard.infraReq} Node
                            </button>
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
                                className="flex-1 py-2 bg-brand-600   text-black text-sm font-bold hover:bg-brand-500 transition-colors shadow-[0_0_15px_rgba(22,163,74,0.3)]"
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
