import { useState, useEffect, useMemo } from 'react';
import { Check, Settings } from 'lucide-react';
import type { ExchangeAccount } from '../../types/types';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuCheckboxItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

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
    const [visibleExchangeIds, setVisibleExchangeIds] = useState<string[]>(
        exchangeAccounts.filter(e => e.status === 'connected').map(e => e.id)
    );
    const [arbitrageMode, setArbitrageMode] = useState(arbitrageModeProp ?? false);
    const [arbitrageExchanges, setArbitrageExchanges] = useState<ExchangeAccount[]>([]);

    // Group exchanges into Active, Disabled, Not Connected
    const { activeExchanges, disabledExchanges, notConnectedExchanges } = useMemo(() => {
        const active: ExchangeAccount[] = [];
        const disabled: ExchangeAccount[] = [];
        const notConnected: ExchangeAccount[] = [];

        for (const ex of exchangeAccounts) {
            const isVisible = visibleExchangeIds.includes(ex.id);
            const isConnected = ex.status === 'connected';

            if (isVisible) {
                // All visible exchanges go to Active
                active.push(ex);
            } else if (isConnected) {
                // Connected but not visible = Disabled
                disabled.push(ex);
            } else {
                // Not connected and not visible = Not Connected
                notConnected.push(ex);
            }
        }

        return { activeExchanges: active, disabledExchanges: disabled, notConnectedExchanges: notConnected };
    }, [exchangeAccounts, visibleExchangeIds]);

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

    // Only add newly connected exchanges, don't reset user choices
    useEffect(() => {
        if (!exchangeAccounts.length) return;
        setVisibleExchangeIds(prev => {
            const newConnected = exchangeAccounts
                .filter(e => e.status === 'connected' && !prev.includes(e.id))
                .map(e => e.id);
            if (newConnected.length === 0) return prev;
            return [...prev, ...newConnected];
        });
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
                                                ? 'bg-accent border-border-subtle text-[#9d9d9d]'
                                                : 'border-transparent text-[#3d3d3d] group-hover/btn:border-border-subtle group-hover/btn:text-muted-foreground'
                                                }`}
                                            style={active
                                                ? undefined
                                                : { backgroundColor: '#2e2e2e38' }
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
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button className="p-1.5 rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground data-[state=open]:text-foreground">
                                    <Settings className="w-4 h-4" />
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-[220px]">
                                {/* Active */}
                                {activeExchanges.length > 0 && (
                                    <DropdownMenuGroup>
                                        <DropdownMenuLabel className="text-2xs text-primary uppercase">Active</DropdownMenuLabel>
                                        {activeExchanges.map((ex) => (
                                            <DropdownMenuCheckboxItem
                                                key={ex.id}
                                                checked={true}
                                                onCheckedChange={() => toggleExchangeVisibility(ex.id)}
                                                onSelect={(e) => e.preventDefault()}
                                                className="text-xs"
                                            >
                                                <div className="flex items-center gap-2 flex-1">
                                                    <img src={ex.logoFile || "/exchanges/ExtendedTerminalLogoMini.png"} alt={ex.name} className="w-4 h-4 object-contain" />
                                                    <span>{ex.name}</span>
                                                    {ex.status === 'connected' && (
                                                        <div className="w-1.5 h-1.5 rounded-full bg-green-500 shadow-[0_0_4px_rgba(34,197,94,0.5)] ml-auto" />
                                                    )}
                                                </div>
                                            </DropdownMenuCheckboxItem>
                                        ))}
                                    </DropdownMenuGroup>
                                )}

                                {/* Disabled */}
                                {disabledExchanges.length > 0 && (
                                    <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuGroup>
                                            <DropdownMenuLabel className="text-2xs text-muted-foreground uppercase">Disabled</DropdownMenuLabel>
                                            {disabledExchanges.map((ex) => (
                                                <DropdownMenuCheckboxItem
                                                    key={ex.id}
                                                    checked={false}
                                                    onCheckedChange={() => toggleExchangeVisibility(ex.id)}
                                                    onSelect={(e) => e.preventDefault()}
                                                    className="text-xs text-muted-foreground"
                                                >
                                                    <div className="flex items-center gap-2 flex-1">
                                                        <img src={ex.logoFile || "/exchanges/ExtendedTerminalLogoMini.png"} alt={ex.name} className="w-4 h-4 object-contain opacity-50" />
                                                        <span>{ex.name}</span>
                                                        <div className="w-1.5 h-1.5 rounded-full bg-green-500/50 ml-auto" />
                                                    </div>
                                                </DropdownMenuCheckboxItem>
                                            ))}
                                        </DropdownMenuGroup>
                                    </>
                                )}

                                {/* Not Connected */}
                                {notConnectedExchanges.length > 0 && (
                                    <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuGroup>
                                            <DropdownMenuLabel className="text-2xs text-muted-foreground/60 uppercase">Not Connected</DropdownMenuLabel>
                                            {notConnectedExchanges.map((ex) => (
                                                <DropdownMenuCheckboxItem
                                                    key={ex.id}
                                                    checked={visibleExchangeIds.includes(ex.id)}
                                                    onCheckedChange={() => toggleExchangeVisibility(ex.id)}
                                                    onSelect={(e) => e.preventDefault()}
                                                    className="text-xs text-muted-foreground/60"
                                                >
                                                    <div className="flex items-center gap-2 flex-1">
                                                        <img src={ex.logoFile || "/exchanges/ExtendedTerminalLogoMini.png"} alt={ex.name} className="w-4 h-4 object-contain opacity-30" />
                                                        <span>{ex.name}</span>
                                                    </div>
                                                </DropdownMenuCheckboxItem>
                                            ))}
                                        </DropdownMenuGroup>
                                    </>
                                )}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </div>
                </div>
            </div>
    );
};

export default ExchangeSelector;
