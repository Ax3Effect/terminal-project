import { useState, useEffect, useCallback, useRef } from 'react';
import { Plus, X, Settings } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuCheckboxItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { ExchangeAccount } from '../../types/types';
import type { TerminalTab, ExchangeCredential } from '../../types/types';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);

interface TabSettings {
    showLabel: boolean;
    showTicker: boolean;
}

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

interface TabBarProps {
    tabs: TerminalTab[];
    activeTabId: string;
    switchTab: (tabId: string) => void;
    closeTab: (tabId: string) => void;
    addTab: (exchangeId: string, credentialId: string | null) => void;
    exchangeAccounts: ExchangeAccount[];
    allCredentials: ExchangeCredential[];
    credentialsLoading: boolean;
    // Right-side controls (same as ExchangeSelector)
    arbitrageMode?: boolean;
    onArbitrageModeChange?: (enabled: boolean, selectedExchanges: ExchangeAccount[]) => void;
    fundingMode?: boolean;
    onFundingModeChange?: (enabled: boolean) => void;
    // Tab mode toggle
    onTabModeChange: (enabled: boolean) => void;
    elevated?: boolean;
    reorderTabs?: (fromIndex: number, toIndex: number) => void;
    // New props
    getTabTicker?: (tabId: string) => string | null;
    tabSettings?: TabSettings;
    onTabSettingsChange?: (settings: TabSettings) => void;
    renameTab?: (tabId: string, newLabel: string) => void;
    arbColors?: { colorA: string; colorB: string };
    onArbColorsChange?: (colors: { colorA: string; colorB: string }) => void;
}

const TabBar = ({
    tabs,
    activeTabId,
    switchTab,
    closeTab,
    addTab,
    exchangeAccounts,
    allCredentials,
    credentialsLoading,
    arbitrageMode: arbitrageModeProp,
    onArbitrageModeChange,
    fundingMode,
    onFundingModeChange,
    onTabModeChange,
    elevated,
    reorderTabs,
    getTabTicker,
    tabSettings,
    onTabSettingsChange,
    renameTab,
    arbColors,
    onArbColorsChange,
}: TabBarProps) => {
    const [popoverOpen, setPopoverOpen] = useState(false);
    const [popoverStep, setPopoverStep] = useState<'exchange' | 'credential'>('exchange');
    const [selectedExchangeId, setSelectedExchangeId] = useState<string | null>(null);

    // Drag-and-drop reordering
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    const [dropIndex, setDropIndex] = useState<number | null>(null);

    // Inline tab renaming
    const [editingTabId, setEditingTabId] = useState<string | null>(null);
    const [editValue, setEditValue] = useState('');
    const editInputRef = useRef<HTMLInputElement>(null);
    const scrollAreaRef = useRef<HTMLDivElement>(null);

    // Use prop directly — single source of truth from parent
    const arbitrageMode = arbitrageModeProp ?? false;
    const [arbTabIds, setArbTabIdsRaw] = useState<string[]>(() => {
        try {
            const saved = localStorage.getItem('cent_arb_tab_ids');
            if (saved) {
                const parsed = JSON.parse(saved) as string[];
                if (Array.isArray(parsed)) return parsed;
            }
        } catch {}
        return [];
    });
    const setArbTabIds = useCallback((next: string[]) => {
        setArbTabIdsRaw(next);
        try { localStorage.setItem('cent_arb_tab_ids', JSON.stringify(next)); } catch {}
    }, []);
    const prevArbModeRef = useRef(arbitrageMode);

    const getExchangeAccount = useCallback(
        (exchangeId: string) => exchangeAccounts.find((e) => e.id === exchangeId),
        [exchangeAccounts],
    );

    // Resolve tab ids → ExchangeAccount[]
    const resolveArbExchanges = useCallback(
        (tabIds: string[]): ExchangeAccount[] => {
            return tabIds
                .map((id) => {
                    const tab = tabs.find((t) => t.id === id);
                    return tab ? getExchangeAccount(tab.exchangeId) : undefined;
                })
                .filter((ex): ex is ExchangeAccount => ex !== undefined);
        },
        [tabs, getExchangeAccount],
    );

    // Seed on arbitrageMode transition (false→true or true→false)
    // Mount restore of arbTabIds is handled by localStorage init above;
    // TradeDashboard restores arbitrageExchanges separately.
    useEffect(() => {
        if (arbitrageMode === prevArbModeRef.current) return;
        prevArbModeRef.current = arbitrageMode;

        if (arbitrageMode) {
            setArbTabIds([activeTabId]);
        } else {
            setArbTabIds([]);
        }
    }, [arbitrageMode, activeTabId]);

    const toggleArbitrageMode = useCallback((checked: boolean) => {
        if (checked) {
            const activeTab = tabs.find((t) => t.id === activeTabId);
            const ex = activeTab ? getExchangeAccount(activeTab.exchangeId) : undefined;
            onArbitrageModeChange?.(true, ex ? [ex] : []);
        } else {
            onArbitrageModeChange?.(false, []);
        }
    }, [tabs, activeTabId, getExchangeAccount, onArbitrageModeChange]);

    // Handle tab click — normal switch or arbitrage selection
    const handleTabClick = (tabId: string) => {
        if (!arbitrageMode) {
            switchTab(tabId);
            return;
        }

        const clickedTab = tabs.find((t) => t.id === tabId);
        if (!clickedTab) return;
        const clickedExId = clickedTab.exchangeId;

        // Already selected — deselect (but keep at least one)
        if (arbTabIds.includes(tabId)) {
            if (arbTabIds.length > 1) {
                const next = arbTabIds.filter((id) => id !== tabId);
                setArbTabIds(next);
                const exchanges = resolveArbExchanges(next);
                onArbitrageModeChange?.(true, exchanges);
                switchTab(next[0]);
            }
            return;
        }

        // Check if clicked tab's exchange already occupies a slot → replace that slot (account switch)
        const slotIndex = arbTabIds.findIndex((id) => {
            const t = tabs.find((tab) => tab.id === id);
            return t && t.exchangeId === clickedExId;
        });

        let next: string[];
        if (slotIndex !== -1) {
            // Same exchange — replace slot (switch account, not add duplicate exchange)
            next = [...arbTabIds];
            next[slotIndex] = tabId;
        } else if (arbTabIds.length < 2) {
            // Different exchange, have room — add
            next = [...arbTabIds, tabId];
        } else {
            // Different exchange, both slots full — replace B
            next = [arbTabIds[0], tabId];
        }

        setArbTabIds(next);
        const exchanges = resolveArbExchanges(next);
        onArbitrageModeChange?.(true, exchanges);
        // Keep first selected tab as active for chart/orderbook
        switchTab(next[0]);
    };

    // Is this tab selected for arbitrage?
    const isTabArbSelected = (tabId: string) => arbTabIds.includes(tabId);
    const getArbIndex = (tabId: string) => arbTabIds.indexOf(tabId);

    // Keyboard shortcuts: Alt/Cmd + 1-9 switch tabs (or arb-select)
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const modifierPressed = isMac ? (e.metaKey && !e.altKey) : (e.altKey && !e.metaKey);
            if (modifierPressed && !e.ctrlKey && !e.shiftKey) {
                const key = parseInt(e.key);
                if (!isNaN(key) && key > 0 && key <= 9) {
                    const targetIndex = key - 1;
                    if (tabs[targetIndex]) {
                        e.preventDefault();
                        handleTabClick(tabs[targetIndex].id);
                    }
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [tabs, switchTab, arbitrageMode, arbTabIds]);

    const handlePopoverOpenChange = (open: boolean) => {
        setPopoverOpen(open);
        if (open) {
            setPopoverStep('exchange');
            setSelectedExchangeId(null);
        }
    };

    const startEditing = useCallback((tabId: string, currentLabel: string) => {
        setEditingTabId(tabId);
        setEditValue(currentLabel);
        setTimeout(() => editInputRef.current?.select(), 0);
    }, []);

    const commitEdit = useCallback(() => {
        if (editingTabId && editValue.trim() && renameTab) {
            renameTab(editingTabId, editValue.trim());
        }
        setEditingTabId(null);
    }, [editingTabId, editValue, renameTab]);

    const cancelEdit = useCallback(() => {
        setEditingTabId(null);
    }, []);

    const handleExchangeSelect = (exchangeId: string) => {
        const exchangeCreds = allCredentials.filter((c) => c.exchange_slug === exchangeId);
        if (exchangeCreds.length === 0) {
            addTab(exchangeId, null);
            setPopoverOpen(false);
            return;
        }
        setSelectedExchangeId(exchangeId);
        setPopoverStep('credential');
    };

    const handleCredentialSelect = (credentialId: string | null) => {
        if (selectedExchangeId) {
            addTab(selectedExchangeId, credentialId);
        }
        setPopoverOpen(false);
    };

    const exchangeCredsForSelected = selectedExchangeId
        ? allCredentials.filter((c) => c.exchange_slug === selectedExchangeId)
        : [];

    // Determine tab highlight: arb-selected or active
    const isTabHighlighted = (tabId: string) => {
        if (arbitrageMode) return isTabArbSelected(tabId);
        return tabId === activeTabId;
    };

    return (
        <>
        <div className={`w-full bg-card border border-none rounded-xl h-[40px] flex items-center justify-between overflow-hidden relative ${elevated ? 'z-[50]' : 'z-[30]'}`}>
            {/* Tabs + New Tab button */}
            <ScrollArea
                className="h-full min-w-0 flex-1"
                ref={scrollAreaRef}
                onWheel={(e) => {
                    const viewport = scrollAreaRef.current?.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement | null;
                    if (viewport && e.deltaY !== 0) {
                        e.preventDefault();
                        viewport.scrollLeft += e.deltaY;
                    }
                }}
            >
            <div className="flex items-center h-[40px]">
                {/* Keyboard Shortcut Prefix */}
                <div className="flex items-center h-full px-3 shrink-0">
                    <kbd
                        className="px-1.5 py-0.5 border border-border-subtle rounded text-2xs font-medium cursor-help"
                        style={{ backgroundColor: '#2e2e2e38', color: '#3d3d3d' }}
                        title={`Switch tabs\n${isMac ? '⌘' : 'Alt'} + number to switch`}
                    >
                        {isMac ? '⌘' : 'Alt+'}
                    </kbd>
                </div>

                {tabs.map((tab, index) => {
                    const highlighted = isTabHighlighted(tab.id);
                    const ex = getExchangeAccount(tab.exchangeId);
                    const arbIdx = arbitrageMode ? getArbIndex(tab.id) : -1;
                    const isDragging = dragIndex === index;
                    const isDropTarget = dropIndex === index && dragIndex !== index;
                    return (
                        <button
                            key={tab.id}
                            draggable={!arbitrageMode && !!reorderTabs}
                            onDragStart={(e) => {
                                setDragIndex(index);
                                e.dataTransfer.effectAllowed = 'move';
                                // Use a transparent drag image for cleaner look
                                const el = e.currentTarget;
                                e.dataTransfer.setDragImage(el, el.offsetWidth / 2, el.offsetHeight / 2);
                            }}
                            onDragOver={(e) => {
                                e.preventDefault();
                                e.dataTransfer.dropEffect = 'move';
                                setDropIndex(index);
                            }}
                            onDragLeave={() => {
                                setDropIndex((prev) => (prev === index ? null : prev));
                            }}
                            onDrop={(e) => {
                                e.preventDefault();
                                if (dragIndex !== null && dragIndex !== index && reorderTabs) {
                                    reorderTabs(dragIndex, index);
                                }
                                setDragIndex(null);
                                setDropIndex(null);
                            }}
                            onDragEnd={() => {
                                setDragIndex(null);
                                setDropIndex(null);
                            }}
                            onClick={() => handleTabClick(tab.id)}
                            className={`flex items-center gap-2 px-3 h-full transition-all duration-200 group/tab focus:ring-0 focus:outline-none focus-visible:ring-0 shrink-0 ${
                                highlighted
                                    ? 'bg-secondary text-foreground'
                                    : 'bg-transparent hover:bg-accent text-muted-foreground hover:text-foreground'
                            } ${isDragging ? 'opacity-40' : ''} ${isDropTarget ? 'border-l-2 border-l-primary' : ''}`}
                            style={isDragging ? { cursor: 'grabbing' } : reorderTabs && !arbitrageMode ? { cursor: 'grab' } : undefined}
                        >
                            {/* Arbitrage A/B badge */}
                            {arbitrageMode && arbIdx !== -1 && (
                                <span className={`text-3xs font-bold ${arbColors ? (arbIdx === 0 ? arbColors.colorA : arbColors.colorB) : 'text-accent-yellow'}`}>
                                    {arbIdx === 0 ? 'A' : 'B'}
                                </span>
                            )}
                            {ex?.logoFile ? (
                                <img
                                    src={ex.logoFile}
                                    alt={tab.label}
                                    className={`w-4 h-4 object-contain transition-opacity ${highlighted ? 'opacity-100' : 'opacity-60 group-hover/tab:opacity-100'}`}
                                />
                            ) : (
                                <div className={`w-4 h-4 rounded-sm bg-muted transition-opacity ${highlighted ? 'opacity-100' : 'opacity-60 group-hover/tab:opacity-100'}`} />
                            )}
                            {editingTabId === tab.id ? (
                                <input
                                    ref={editInputRef}
                                    value={editValue}
                                    onChange={(e) => setEditValue(e.target.value)}
                                    onBlur={commitEdit}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') commitEdit();
                                        if (e.key === 'Escape') cancelEdit();
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    className="text-2xs font-semibold tracking-wide bg-transparent border-b border-primary outline-none w-20 text-foreground"
                                    autoFocus
                                />
                            ) : (
                                <span
                                    className="text-2xs font-semibold tracking-wide whitespace-nowrap"
                                    onDoubleClick={(e) => {
                                        e.stopPropagation();
                                        if (renameTab) startEditing(tab.id, tab.label);
                                    }}
                                >
                                    {(tabSettings?.showLabel !== false) && tab.label}
                                    {tabSettings?.showTicker && getTabTicker && (() => {
                                        const ticker = getTabTicker(tab.id);
                                        if (!ticker) return null;
                                        const display = ticker.replace('-PERP', '');
                                        return (
                                            <span className="text-muted-foreground font-normal ml-1.5 opacity-70">
                                                {display}
                                            </span>
                                        );
                                    })()}
                                </span>
                            )}
                            {/* Keyboard number badge */}
                            {index < 9 && (
                                <kbd
                                    className={`min-w-[18px] h-[18px] flex items-center justify-center border rounded text-3xs font-medium tabular-nums transition-all ${
                                        highlighted
                                            ? 'bg-accent border-border-subtle text-[#9d9d9d]'
                                            : 'border-transparent text-[#3d3d3d] group-hover/tab:border-border-subtle group-hover/tab:text-muted-foreground'
                                    }`}
                                    style={highlighted ? undefined : { backgroundColor: '#2e2e2e38' }}
                                >
                                    {index + 1}
                                </kbd>
                            )}
                            {/* Close X — hidden when only 1 tab */}
                            {tabs.length > 1 && !arbitrageMode && (
                                <span
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        closeTab(tab.id);
                                    }}
                                    className={`ml-0.5 p-0.5 rounded transition-colors ${
                                        highlighted
                                            ? 'text-muted-foreground hover:text-foreground opacity-100'
                                            : 'text-muted-foreground hover:text-foreground opacity-0 group-hover/tab:opacity-100'
                                    }`}
                                >
                                    <X className="w-3 h-3" />
                                </span>
                            )}
                        </button>
                    );
                })}

                {/* + New Tab */}
                <Popover open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
                    <PopoverTrigger asChild>
                        <button className="flex items-center gap-1.5 px-3 h-full text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0 focus:ring-0 focus:outline-none focus-visible:ring-0">
                            <Plus className="w-3.5 h-3.5" />
                            <span className="text-2xs font-medium whitespace-nowrap">New Tab</span>
                        </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-[240px] p-0 border-border">
                        {popoverStep === 'exchange' ? (
                            <div className="py-2">
                                <div className="px-3 pb-2">
                                    <span className="text-2xs font-semibold text-muted-foreground uppercase">Select Exchange</span>
                                </div>
                                {exchangeAccounts.map((ex) => (
                                    <button
                                        key={ex.id}
                                        onClick={() => handleExchangeSelect(ex.id)}
                                        className="w-full flex items-center gap-2.5 px-3 py-2 text-xs hover:bg-accent transition-colors"
                                    >
                                        {ex.logoFile ? (
                                            <img
                                                src={ex.logoFile}
                                                alt={ex.name}
                                                className="w-4 h-4 object-contain"
                                            />
                                        ) : (
                                            <div className="w-4 h-4 rounded-sm bg-muted" />
                                        )}
                                        <span className="font-medium">{ex.name}</span>
                                        {ex.status === 'connected' && (
                                            <div className="w-1.5 h-1.5 rounded-full bg-green-500 shadow-[0_0_4px_rgba(34,197,94,0.5)] ml-auto" />
                                        )}
                                    </button>
                                ))}
                            </div>
                        ) : (
                            <div className="py-2">
                                <button
                                    onClick={() => setPopoverStep('exchange')}
                                    className="flex items-center gap-1.5 px-3 pb-2 text-2xs text-muted-foreground hover:text-foreground transition-colors"
                                >
                                    ← Back
                                </button>
                                <div className="px-3 pb-2">
                                    <span className="text-2xs font-semibold text-muted-foreground uppercase">Select Credential</span>
                                </div>
                                {credentialsLoading ? (
                                    <div className="px-3 py-2 text-2xs text-muted-foreground">Loading...</div>
                                ) : (
                                    <>
                                        {exchangeCredsForSelected.map((cred) => (
                                            <button
                                                key={cred.id}
                                                onClick={() => handleCredentialSelect(cred.id)}
                                                className="w-full flex items-center gap-2.5 px-3 py-2 text-xs hover:bg-accent transition-colors"
                                            >
                                                <span className="font-medium">{cred.label || cred.api_key_hint || 'API Key'}</span>
                                            </button>
                                        ))}
                                        <button
                                            onClick={() => handleCredentialSelect(null)}
                                            className="w-full flex items-center gap-2.5 px-3 py-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                                        >
                                            <span className="font-medium">View only (no key)</span>
                                        </button>
                                    </>
                                )}
                            </div>
                        )}
                    </PopoverContent>
                </Popover>
            </div>
            <ScrollBar orientation="horizontal" className="h-1.5" />
            </ScrollArea>

            {/* Right side: FUNDING + ARBITRAGE + Settings */}
            <div className="flex items-center h-full">
                {/* Funding toggle - only when arbitrage is on */}
                {arbitrageMode && (
                    <div className="flex items-center h-full border-l border-border px-3">
                        <label className="flex items-center gap-2 cursor-pointer group select-none">
                            <Checkbox
                                checked={fundingMode}
                                onCheckedChange={(checked) => onFundingModeChange?.(Boolean(checked))}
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
                            onCheckedChange={(checked) => toggleArbitrageMode(Boolean(checked))}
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
                            <DropdownMenuGroup>
                                <DropdownMenuLabel className="text-2xs text-primary uppercase">Mode</DropdownMenuLabel>
                                <DropdownMenuCheckboxItem
                                    checked={true}
                                    onCheckedChange={() => onTabModeChange(false)}
                                    onSelect={(e) => e.preventDefault()}
                                    className="text-xs hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                >
                                    <div className="flex flex-col gap-0.5">
                                        <span>Tab Mode</span>
                                        <span className="text-3xs text-muted-foreground">Multiple exchanges in tabs</span>
                                    </div>
                                </DropdownMenuCheckboxItem>
                            </DropdownMenuGroup>
                            {tabSettings && onTabSettingsChange && (
                                <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuGroup>
                                        <DropdownMenuLabel className="text-2xs text-primary uppercase">Display</DropdownMenuLabel>
                                        <DropdownMenuCheckboxItem
                                            checked={tabSettings.showLabel !== false}
                                            onCheckedChange={(checked) =>
                                                onTabSettingsChange({ ...tabSettings, showLabel: Boolean(checked) })
                                            }
                                            onSelect={(e) => e.preventDefault()}
                                            className="text-xs hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                        >
                                            <div className="flex flex-col gap-0.5">
                                                <span>Exchange Name</span>
                                                <span className="text-3xs text-muted-foreground">Show name next to logo</span>
                                            </div>
                                        </DropdownMenuCheckboxItem>
                                        <DropdownMenuCheckboxItem
                                            checked={tabSettings.showTicker}
                                            onCheckedChange={(checked) =>
                                                onTabSettingsChange({ ...tabSettings, showTicker: Boolean(checked) })
                                            }
                                            onSelect={(e) => e.preventDefault()}
                                            className="text-xs hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                        >
                                            <div className="flex flex-col gap-0.5">
                                                <span>Show Ticker</span>
                                                <span className="text-3xs text-muted-foreground">Current pair in tab label</span>
                                            </div>
                                        </DropdownMenuCheckboxItem>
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
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            </div>
        </div>

        </>
    );
};

export default TabBar;
