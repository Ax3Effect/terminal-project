import { useMemo } from 'react';
import { Settings } from 'lucide-react';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuCheckboxItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { ExchangeInfo } from '../types';
import { EXCHANGE_ALIASES } from '../constants';
import { getExchangeLogo } from '../utils';

interface FundingExchangeSelectorProps {
    exchanges: ExchangeInfo[];
    connectedSlugs: Set<string>;
    enabledSlugs: string[];
    visibleColumns: string[];
    onEnabledChange: (slugs: string[]) => void;
    onVisibleColumnsChange: (slugs: string[]) => void;
}

const FundingExchangeSelector = ({
    exchanges,
    connectedSlugs,
    enabledSlugs,
    visibleColumns,
    onEnabledChange,
    onVisibleColumnsChange,
}: FundingExchangeSelectorProps) => {
    // Settings gear groups: Active / Disabled / Not Connected
    const { activeExchanges, disabledExchanges, notConnectedExchanges } = useMemo(() => {
        const active: ExchangeInfo[] = [];
        const disabled: ExchangeInfo[] = [];
        const notConnected: ExchangeInfo[] = [];

        for (const ex of exchanges) {
            const isEnabled = enabledSlugs.includes(ex.slug);
            const isConnected = connectedSlugs.has(ex.slug);

            if (isEnabled) {
                active.push(ex);
            } else if (isConnected) {
                disabled.push(ex);
            } else {
                notConnected.push(ex);
            }
        }

        return { activeExchanges: active, disabledExchanges: disabled, notConnectedExchanges: notConnected };
    }, [exchanges, enabledSlugs, connectedSlugs]);

    // Settings gear: toggle exchange in/out of enabledSlugs
    const toggleEnabled = (slug: string) => {
        if (enabledSlugs.includes(slug)) {
            onEnabledChange(enabledSlugs.filter(s => s !== slug));
            // Also remove from visible columns
            if (visibleColumns.includes(slug)) {
                onVisibleColumnsChange(visibleColumns.filter(s => s !== slug));
            }
        } else {
            onEnabledChange([...enabledSlugs, slug]);
            // Also add to visible columns by default
            onVisibleColumnsChange([...visibleColumns, slug]);
        }
    };

    // Bar click: toggle column visibility
    const toggleColumn = (slug: string) => {
        if (visibleColumns.includes(slug)) {
            onVisibleColumnsChange(visibleColumns.filter(s => s !== slug));
        } else {
            onVisibleColumnsChange([...visibleColumns, slug]);
        }
    };

    const getLogoSrc = (slug: string) =>
        getExchangeLogo(EXCHANGE_ALIASES[slug] || slug);

    return (
        <div className="w-full bg-card border border-none rounded-xl h-[40px] flex items-center justify-between overflow-hidden relative z-[30]">
            {/* Horizontal list of enabled exchanges */}
            <div className="flex items-center h-full overflow-x-auto no-scrollbar">
                {activeExchanges.map(ex => {
                    const isVisible = visibleColumns.includes(ex.slug);
                    return (
                        <button
                            key={ex.slug}
                            onClick={() => toggleColumn(ex.slug)}
                            className={`flex items-center gap-2.5 px-4 h-full transition-all duration-200 group/btn focus:ring-0 focus:outline-none focus-visible:ring-0 ${
                                isVisible
                                    ? 'bg-secondary text-foreground'
                                    : 'bg-transparent hover:bg-accent text-muted-foreground hover:text-foreground'
                            }`}
                        >
                            <img
                                src={getLogoSrc(ex.slug)}
                                alt={ex.display_name}
                                className={`w-4 h-4 object-contain transition-opacity ${
                                    isVisible ? 'opacity-100' : 'opacity-60 group-hover/btn:opacity-100'
                                }`}
                            />
                            <span className="text-2xs font-semibold tracking-wide whitespace-nowrap">
                                {ex.display_name}
                            </span>
                        </button>
                    );
                })}
            </div>

            {/* Settings gear */}
            <div className="flex items-center h-full border-l border-border px-2">
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button className="p-1.5 rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground data-[state=open]:text-foreground focus:ring-0 focus:outline-none focus-visible:ring-0">
                            <Settings className="w-4 h-4" />
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                        align="end"
                        className="w-[220px] border-none outline-none ring-0 focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0"
                    >
                        {/* Active */}
                        {activeExchanges.length > 0 && (
                            <DropdownMenuGroup>
                                <DropdownMenuLabel className="text-2xs text-primary uppercase">
                                    Active
                                </DropdownMenuLabel>
                                {activeExchanges.map(ex => (
                                    <DropdownMenuCheckboxItem
                                        key={ex.slug}
                                        checked={true}
                                        onCheckedChange={() => toggleEnabled(ex.slug)}
                                        onSelect={e => e.preventDefault()}
                                        className="text-xs hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                    >
                                        <div className="flex items-center gap-2 flex-1">
                                            <img src={getLogoSrc(ex.slug)} alt={ex.display_name} className="w-4 h-4 object-contain" />
                                            <span>{ex.display_name}</span>
                                            {connectedSlugs.has(ex.slug) && (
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
                                    <DropdownMenuLabel className="text-2xs text-muted-foreground uppercase">
                                        Disabled
                                    </DropdownMenuLabel>
                                    {disabledExchanges.map(ex => (
                                        <DropdownMenuCheckboxItem
                                            key={ex.slug}
                                            checked={false}
                                            onCheckedChange={() => toggleEnabled(ex.slug)}
                                            onSelect={e => e.preventDefault()}
                                            className="text-xs text-muted-foreground hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                        >
                                            <div className="flex items-center gap-2 flex-1">
                                                <img src={getLogoSrc(ex.slug)} alt={ex.display_name} className="w-4 h-4 object-contain opacity-50" />
                                                <span>{ex.display_name}</span>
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
                                    <DropdownMenuLabel className="text-2xs text-muted-foreground/60 uppercase">
                                        Not Connected
                                    </DropdownMenuLabel>
                                    {notConnectedExchanges.map(ex => (
                                        <DropdownMenuCheckboxItem
                                            key={ex.slug}
                                            checked={false}
                                            onCheckedChange={() => toggleEnabled(ex.slug)}
                                            onSelect={e => e.preventDefault()}
                                            className="text-xs text-muted-foreground/60 hover:bg-secondary data-[highlighted]:bg-secondary focus:bg-secondary focus:text-inherit focus-visible:ring-0 focus:ring-0 focus:outline-none"
                                        >
                                            <div className="flex items-center gap-2 flex-1">
                                                <img src={getLogoSrc(ex.slug)} alt={ex.display_name} className="w-4 h-4 object-contain opacity-30" />
                                                <span>{ex.display_name}</span>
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
    );
};

export default FundingExchangeSelector;
