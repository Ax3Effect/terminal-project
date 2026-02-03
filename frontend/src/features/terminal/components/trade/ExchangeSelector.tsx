import { useState, useEffect } from 'react';
import { Check, Settings } from 'lucide-react';
import type { ExchangeAccount } from '../../types/types';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);

interface ExchangeSelectorProps {
    activeExchange: ExchangeAccount;
    setActiveExchange: (exchange: ExchangeAccount) => void;
    exchangeAccounts: ExchangeAccount[];
    arbitrageMode?: boolean;
    onArbitrageModeChange?: (enabled: boolean, selectedExchanges: ExchangeAccount[]) => void;
    fundingMode?: boolean;
    onFundingModeChange?: (enabled: boolean) => void;
}

const ExchangeSelector = ({
    activeExchange,
    setActiveExchange,
    exchangeAccounts,
    arbitrageMode: arbitrageModeProp,
    onArbitrageModeChange,
    fundingMode: fundingModeProp,
    onFundingModeChange,
}: ExchangeSelectorProps) => {
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [visibleExchangeIds, setVisibleExchangeIds] = useState<string[]>(
        exchangeAccounts.map(e => e.id)
    );
    const [arbitrageMode, setArbitrageMode] = useState(arbitrageModeProp ?? false);
    const [arbitrageExchanges, setArbitrageExchanges] = useState<ExchangeAccount[]>([]);

    // Sync controlled prop
    useEffect(() => {
        if (arbitrageModeProp !== undefined) {
            setArbitrageMode(arbitrageModeProp);
        }
    }, [arbitrageModeProp]);

    // When arbitrage mode turns on, seed with current active exchange
    useEffect(() => {
        if (arbitrageMode) {
            setArbitrageExchanges([activeExchange]);
            onArbitrageModeChange?.(true, [activeExchange]);
        } else {
            setArbitrageExchanges([]);
            onArbitrageModeChange?.(false, []);
        }
    }, [arbitrageMode]);

    const toggleExchangeVisibility = (id: string) => {
        if (visibleExchangeIds.includes(id)) {
            setVisibleExchangeIds(visibleExchangeIds.filter(e => e !== id));
        } else {
            setVisibleExchangeIds([...visibleExchangeIds, id]);
        }
    };

    const handleExchangeClick = (ex: ExchangeAccount) => {
        if (!arbitrageMode) {
            setActiveExchange(ex);
            return;
        }

        // Arbitrage mode: toggle in/out of the pair (max 2)
        const isSelected = arbitrageExchanges.some(e => e.id === ex.id);
        let next: ExchangeAccount[];
        if (isSelected) {
            next = arbitrageExchanges.filter(e => e.id !== ex.id);
        } else if (arbitrageExchanges.length < 2) {
            next = [...arbitrageExchanges, ex];
        } else {
            // Replace the second one
            next = [arbitrageExchanges[0], ex];
        }
        setArbitrageExchanges(next);
        onArbitrageModeChange?.(true, next);
        // Keep first selected as active for the rest of the app
        if (next.length > 0) {
            setActiveExchange(next[0]);
        }
    };

    const isExchangeActive = (ex: ExchangeAccount) => {
        if (arbitrageMode) {
            return arbitrageExchanges.some(e => e.id === ex.id);
        }
        return activeExchange.id === ex.id;
    };

    useEffect(() => {
        if (exchangeAccounts.length) {
            setVisibleExchangeIds(exchangeAccounts.map(e => e.id));
        }
    }, [exchangeAccounts]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const modifierPressed = isMac ? (e.metaKey && !e.altKey) : (e.altKey && !e.metaKey);

            if (modifierPressed && !e.ctrlKey && !e.shiftKey) {
                const key = parseInt(e.key);
                if (!isNaN(key) && key > 0 && key <= 9) {
                    const visibleExchanges = exchangeAccounts.filter(ex => visibleExchangeIds.includes(ex.id));
                    const targetIndex = key - 1;

                    if (visibleExchanges[targetIndex]) {
                        e.preventDefault();
                        handleExchangeClick(visibleExchanges[targetIndex]);
                    }
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [visibleExchangeIds, setActiveExchange, arbitrageMode, arbitrageExchanges]);

    return (
        <>
            {settingsOpen && (
                <div
                    className="fixed inset-0 z-[40]"
                    onClick={() => setSettingsOpen(false)}
                />
            )}
            <div className="w-full bg-card border border-none rounded-xl h-[40px] flex items-center justify-between overflow-hidden relative z-[30]">
                {/* Shortcut Prefix + Horizontal List of Visible Exchanges */}
                <div className="flex items-center h-full overflow-x-auto no-scrollbar">
                    {/* Keyboard Shortcut Prefix - simple title tooltip */}
                    <div className="flex items-center h-full px-3  shrink-0">
                        <kbd
                            className="px-1.5 py-0.5 border border-border-subtle rounded text-2xs font-medium cursor-help"
                            style={{ backgroundColor: '#2e2e2e38', color: '#3d3d3d' }}
                            title={`Fast Access to Active Exchanges\n${isMac ? '⌘' : 'Alt'} + number to switch`}
                        >
                            {isMac ? '⌘' : 'Alt+'}
                        </kbd>
                    </div>

                    {/* Exchange Buttons */}
                    {exchangeAccounts
                        .filter(ex => visibleExchangeIds.includes(ex.id))
                        .map((ex, index) => {
                            const active = isExchangeActive(ex);
                            const arbIndex = arbitrageMode ? arbitrageExchanges.findIndex(e => e.id === ex.id) : -1;
                            return (
                                <button
                                    key={ex.id}
                                    onClick={() => handleExchangeClick(ex)}
                                    className={`flex items-center gap-2.5 px-4 h-full transition-all duration-200 group/btn  ${active
                                        ? 'bg-secondary text-foreground'
                                        : 'bg-transparent hover:bg-accent text-muted-foreground hover:text-foreground'
                                        }`}
                                >
                                    {/* Arbitrage A/B badge */}
                                    {arbitrageMode && arbIndex !== -1 && (
                                        <span className="text-3xs font-bold text-accent-yellow">
                                            {arbIndex === 0 ? 'A' : 'B'}
                                        </span>
                                    )}
                                    <img
                                        src={ex.logoFile || "/exchanges/ExtendedTerminalLogoMini.png"}
                                        alt={ex.name}
                                        className={`w-4 h-4 object-contain transition-opacity ${active ? 'opacity-100' : 'opacity-60 group-hover/btn:opacity-100'}`}
                                    />
                                    <span className="text-2xs font-semibold tracking-wide whitespace-nowrap">{ex.name}</span>

                                    {/* Keyboard Number Badge - always visible, muted */}
                                    {index < 9 && (
                                        <kbd
                                            className={`min-w-[18px] h-[18px] flex items-center justify-center border rounded text-3xs font-medium tabular-nums transition-all ${active
                                                ? 'bg-accent border-border-subtle'
                                                : 'border-transparent group-hover/btn:border-border-subtle'
                                                }`}
                                            style={active
                                                ? { color: '#9d9d9d' }
                                                : { backgroundColor: '#2e2e2e38', color: '#3d3d3d' }
                                            }
                                        >
                                            {index + 1}
                                        </kbd>
                                    )}
                                </button>
                            );
                        })}
                </div>

                {/* Right side: Arbitrage toggle + Settings Gear */}
                <div className="flex items-center h-full">
                    {/* Arbitrage Mode Toggle */}
                    <div className="flex items-center h-full border-l border-border px-3 gap-2">
                        <button
                            onClick={() => setArbitrageMode(!arbitrageMode)}
                            className={`flex items-center gap-2 px-2 py-1 rounded-xl transition-colors ${arbitrageMode ? 'bg-accent-yellow/10 text-accent-yellow' : 'text-muted-foreground hover:text-foreground'}`}
                        >
                            <div className={`w-3.5 h-3.5 border rounded-sm flex items-center justify-center transition-colors ${arbitrageMode ? 'bg-accent-yellow border-accent-yellow' : 'border-text-muted'}`}>
                                {arbitrageMode && <Check className="w-2.5 h-2.5 text-black" />}
                            </div>
                            <span className="text-2xs font-semibold whitespace-nowrap">ARBITRAGE</span>
                        </button>

                        {/* Funding toggle - only when arbitrage is on */}
                        {arbitrageMode && (
                            <button
                                onClick={() => onFundingModeChange?.(!fundingModeProp)}
                                className={`flex items-center gap-2 px-2 py-1 rounded-xl transition-colors ${fundingModeProp ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                            >
                                <div className={`w-3.5 h-3.5 border rounded-sm flex items-center justify-center transition-colors ${fundingModeProp ? 'bg-primary border-primary' : 'border-text-muted'}`}>
                                    {fundingModeProp && <Check className="w-2.5 h-2.5 text-black" />}
                                </div>
                                <span className="text-2xs font-semibold whitespace-nowrap">FUNDING</span>
                            </button>
                        )}
                    </div>

                    {/* Settings Gear */}
                    <div className="flex items-center h-full border-l border-border px-2">
                        <button
                            onClick={() => setSettingsOpen(!settingsOpen)}
                            className={`p-1.5 rounded-lg hover:bg-accent transition-colors ${settingsOpen ? 'text-foreground' : 'text-muted-foreground'}`}
                        >
                            <Settings className="w-4 h-4" />
                        </button>

                        {/* Settings Dropdown */}
                        {settingsOpen && (
                            <div className="absolute top-[44px] right-0 w-[240px] bg-popover border border-border shadow-2xl z-[70] rounded-xl overflow-hidden animate-in fade-in zoom-in-95 duration-100">
                                <div className="px-3 py-2 border-b border-border flex justify-between items-center">
                                    <span className=" text-2xs font-bold text-muted-foreground uppercase ">Quick Access</span>
                                </div>
                                <div className="py-1 max-h-[300px] overflow-y-auto">
                                    {exchangeAccounts.map((ex) => (
                                        <button
                                            key={ex.id}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                toggleExchangeVisibility(ex.id);
                                            }}
                                            className="w-full px-4 py-2 flex items-center justify-between hover:bg-accentAlt transition-colors group"
                                        >
                                            <div className="flex items-center gap-3">
                                                <div className={`w-4 h-4 flex items-center justify-center border rounded border-text-muted transition-colors ${visibleExchangeIds.includes(ex.id) ? 'bg-primary border-primary' : 'group-hover:border-text-secondary'}`}>
                                                    {visibleExchangeIds.includes(ex.id) && <Check className="w-3 h-3 text-black" />}
                                                </div>
                                                <span className={`text-xs font-medium ${ex.status === 'connected' ? 'text-foreground' : 'text-muted-foreground'}`}>
                                                    {ex.name}
                                                </span>
                                            </div>
                                            {ex.status === 'connected' && (
                                                <div className="w-1.5 h-1.5 rounded-full bg-green-500 shadow-[0_0_4px_rgba(34,197,94,0.5)]" />
                                            )}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </>
    );
};

export default ExchangeSelector;
