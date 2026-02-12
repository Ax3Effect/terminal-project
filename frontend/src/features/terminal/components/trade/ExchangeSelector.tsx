import { useState, useEffect, useCallback, useMemo } from 'react';
import { Settings } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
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

const ARB_COLOR_PRESETS: { tw: string; hex: string }[] = [
    { tw: 'text-emerald-400', hex: '#34d399' },
    { tw: 'text-sky-400', hex: '#38bdf8' },
    { tw: 'text-purple-400', hex: '#a78bfa' },
    { tw: 'text-amber-400', hex: '#fbbf24' },
    { tw: 'text-rose-400', hex: '#fb7185' },
    { tw: 'text-cyan-400', hex: '#22d3ee' },
    { tw: 'text-orange-400', hex: '#fb923c' },
    { tw: 'text-teal-400', hex: '#2dd4bf' },
];

interface ExchangeSelectorProps {
    activeExchange: ExchangeAccount;
    setActiveExchange: (exchange: ExchangeAccount) => void;
    exchangeAccounts: ExchangeAccount[];
    arbitrageMode?: boolean;
    onArbitrageModeChange?: (enabled: boolean, selectedExchanges: ExchangeAccount[]) => void;
    fundingMode?: boolean;
    onFundingModeChange?: (enabled: boolean) => void;
    elevated?: boolean;
    onTabModeChange?: (enabled: boolean) => void;
    arbColors?: { colorA: string; colorB: string };
    onArbColorsChange?: (colors: { colorA: string; colorB: string }) => void;
}

const STORAGE_KEY = 'terminal:visibleExchangeIds';

const ExchangeSelector = ({
    activeExchange,
    setActiveExchange,
    exchangeAccounts,
    arbitrageMode: arbitrageModeProp,
    onArbitrageModeChange,
    fundingMode: fundingModeProp,
    onFundingModeChange,
    elevated,
    onTabModeChange,
    arbColors,
    onArbColorsChange,
}: ExchangeSelectorProps) => {
    const [visibleExchangeIds, setVisibleExchangeIds] = useState<string[]>(() => {
        try {
            const stored = localStorage.getItem(STORAGE_KEY);
            if (stored) {
                const parsed = JSON.parse(stored);
                if (Array.isArray(parsed)) return parsed;
            }
        } catch {}
        return exchangeAccounts.filter(e => e.status === 'connected').map(e => e.id);
    });
    // Use prop directly — single source of truth from parent
    const arbitrageMode = arbitrageModeProp ?? false;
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
                active.push(ex);
            } else if (isConnected) {
                disabled.push(ex);
            } else {
                notConnected.push(ex);
            }
        }

        return { activeExchanges: active, disabledExchanges: disabled, notConnectedExchanges: notConnected };
    }, [exchangeAccounts, visibleExchangeIds]);

    // When arbitrage mode turns on, seed local state only (parent is notified via toggleArbitrageMode)
    useEffect(() => {
        if (arbitrageMode) {
            setArbitrageExchanges([activeExchange]);
        } else {
            setArbitrageExchanges([]);
        }
    }, [arbitrageMode, activeExchange]);

    const toggleArbitrageMode = useCallback((checked: boolean) => {
        if (checked) {
            onArbitrageModeChange?.(true, [activeExchange]);
        } else {
            onArbitrageModeChange?.(false, []);
        }
    }, [activeExchange, onArbitrageModeChange]);

    // Save to localStorage when visibleExchangeIds changes
    useEffect(() => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(visibleExchangeIds));
        } catch {}
    }, [visibleExchangeIds]);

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
        <div className={`w-full bg-card border border-none rounded-xl h-[40px] flex items-center justify-between overflow-hidden relative ${elevated ? 'z-[50]' : 'z-[30]'}`}>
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
                                    className={`flex items-center gap-2.5 px-4 h-full transition-all duration-200 group/btn focus:ring-0 focus:outline-none focus-visible:ring-0 ${active
                                        ? 'bg-secondary text-foreground'
                                        : 'bg-transparent hover:bg-accent text-muted-foreground hover:text-foreground'
                                        }`}
                                >
                                    {/* Arbitrage A/B badge */}
                                    {arbitrageMode && arbIndex !== -1 && (
                                        <span className={`text-3xs font-bold ${arbColors ? (arbIndex === 0 ? arbColors.colorA : arbColors.colorB) : 'text-accent-yellow'}`}>
                                            {arbIndex === 0 ? 'A' : 'B'}
                                        </span>
                                    )}
                                    <img
                                        src={ex.logoFile || "/exchanges/extended_mini.svg"}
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
                    {/* Funding toggle - only when arbitrage is on */}
                    {arbitrageMode && (
                        <div className="flex items-center h-full border-l border-border px-3">
                            <label className="flex items-center gap-2 cursor-pointer group select-none">
                                <Checkbox
                                    checked={fundingModeProp}
                                    onCheckedChange={checked => onFundingModeChange?.(Boolean(checked))}
                                    className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                />
                                <span className="text-2xs font-semibold whitespace-nowrap text-muted-foreground group-hover:text-foreground">FUNDING</span>
                            </label>
                        </div>
                    )}

                    {/* Arbitrage Mode Toggle */}
                    <div className="flex items-center h-full border-l border-border px-3">
                        <label className="flex items-center gap-2 cursor-pointer group select-none">
                            <Checkbox
                                checked={arbitrageMode}
                                onCheckedChange={checked => toggleArbitrageMode(Boolean(checked))}
                                className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-accent-yellow data-[state=checked]:border-transparent text-black"
                            />
                            <span className="text-2xs font-semibold whitespace-nowrap text-muted-foreground group-hover:text-foreground">ARBITRAGE</span>
                        </label>
                    </div>

                    {/* Settings Gear */}
                    <div className="flex items-center h-full border-l border-border px-2">
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button className="p-1.5 rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground data-[state=open]:text-foreground focus:ring-0 focus:outline-none focus-visible:ring-0">
                                    <Settings className="w-4 h-4" />
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-[220px] border-none outline-none ring-0 focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0">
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
                                                className="text-xs hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                            >
                                                <div className="flex items-center gap-2 flex-1">
                                                    <img src={ex.logoFile || "/exchanges/extended_mini.svg"} alt={ex.name} className="w-4 h-4 object-contain" />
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
                                                    className="text-xs text-muted-foreground hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                                >
                                                    <div className="flex items-center gap-2 flex-1">
                                                        <img src={ex.logoFile || "/exchanges/extended_mini.svg"} alt={ex.name} className="w-4 h-4 object-contain opacity-50" />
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
                                                    className="text-xs text-muted-foreground/60 hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                                >
                                                    <div className="flex items-center gap-2 flex-1">
                                                        <img src={ex.logoFile || "/exchanges/extended_mini.svg"} alt={ex.name} className="w-4 h-4 object-contain opacity-30" />
                                                        <span>{ex.name}</span>
                                                    </div>
                                                </DropdownMenuCheckboxItem>
                                            ))}
                                        </DropdownMenuGroup>
                                    </>
                                )}

                                {/* Arb A/B Colors */}
                                {arbitrageMode && arbColors && onArbColorsChange && (
                                    <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuGroup>
                                            <DropdownMenuLabel className="text-2xs text-accent-yellow uppercase">Arb Colors</DropdownMenuLabel>
                                            {(['A', 'B'] as const).map((label) => {
                                                const currentColor = label === 'A' ? arbColors.colorA : arbColors.colorB;
                                                const currentHex = ARB_COLOR_PRESETS.find(p => p.tw === currentColor)?.hex ?? '#888';
                                                return (
                                                    <div key={label} className="px-2 py-1.5">
                                                        <div className="flex items-center gap-2 mb-1.5">
                                                            <div className="w-3 h-3 rounded-full border border-border shrink-0" style={{ backgroundColor: currentHex }} />
                                                            <span className="text-2xs font-bold text-foreground">{label}</span>
                                                        </div>
                                                        <div className="flex gap-1 flex-wrap">
                                                            {ARB_COLOR_PRESETS.map((preset) => (
                                                                <button
                                                                    key={preset.tw}
                                                                    onClick={() => {
                                                                        onArbColorsChange(
                                                                            label === 'A'
                                                                                ? { ...arbColors, colorA: preset.tw }
                                                                                : { ...arbColors, colorB: preset.tw },
                                                                        );
                                                                    }}
                                                                    className={`w-5 h-5 rounded-full border-2 transition-all hover:scale-110 ${currentColor === preset.tw ? 'border-white scale-110' : 'border-transparent hover:border-white/40'}`}
                                                                    style={{ backgroundColor: preset.hex }}
                                                                    title={preset.tw.replace('text-', '').replace('-400', '')}
                                                                />
                                                            ))}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </DropdownMenuGroup>
                                    </>
                                )}

                                {/* Tab Mode */}
                                {onTabModeChange && (
                                    <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuGroup>
                                            <DropdownMenuLabel className="text-2xs text-muted-foreground uppercase">Mode</DropdownMenuLabel>
                                            <DropdownMenuCheckboxItem
                                                checked={false}
                                                onCheckedChange={() => onTabModeChange(true)}
                                                onSelect={(e) => e.preventDefault()}
                                                className="text-xs hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                            >
                                                <div className="flex flex-col gap-0.5">
                                                    <span>Tab Mode</span>
                                                    <span className="text-3xs text-muted-foreground">Multiple exchanges in tabs</span>
                                                </div>
                                            </DropdownMenuCheckboxItem>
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
