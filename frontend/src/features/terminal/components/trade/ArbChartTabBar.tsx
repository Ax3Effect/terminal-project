import type { ExchangeAccount } from '../../types/types';

export type ArbChartTab = 'combined' | 'chartA' | 'chartB' | 'tick' | 'funding';

interface ArbChartTabBarProps {
    activeTab: ArbChartTab;
    onTabChange: (tab: ArbChartTab) => void;
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
}

const tabs: { id: ArbChartTab; label: string; exchangeSlot?: 'A' | 'B' }[] = [
    { id: 'combined', label: 'Combined' },
    { id: 'chartA', label: 'Chart A', exchangeSlot: 'A' },
    { id: 'chartB', label: 'Chart B', exchangeSlot: 'B' },
    { id: 'tick', label: 'Tick' },
    { id: 'funding', label: 'Funding' },
];

const ArbChartTabBar = ({ activeTab, onTabChange, exchangeA, exchangeB }: ArbChartTabBarProps) => {
    return (
        <div className="shrink-0 bg-card rounded-t-xl rounded-b-none pt-2 pl-1.5 pr-2 flex items-center relative z-[1]">
            <div className="relative flex ml-1">
                {tabs.map((tab) => {
                    const isActive = activeTab === tab.id;
                    const exchange = tab.exchangeSlot === 'A' ? exchangeA : tab.exchangeSlot === 'B' ? exchangeB : null;

                    return (
                        <button
                            key={tab.id}
                            onClick={() => onTabChange(tab.id)}
                            className={`flex items-center gap-1 py-1.5 px-2 text-2xs whitespace-nowrap transition-colors duration-200 relative ${
                                isActive
                                    ? 'text-white font-medium after:content-[""] after:absolute after:inset-x-0 after:-bottom-px after:h-px after:bg-white'
                                    : 'text-muted-foreground hover:text-foreground font-normal'
                            }`}
                        >
                            {exchange && (
                                exchange.logoFile ? (
                                    <img
                                        src={exchange.logoFile}
                                        alt={exchange.name}
                                        className="w-3 h-3 object-contain"
                                    />
                                ) : (
                                    <div className="w-3 h-3 rounded-sm bg-muted" />
                                )
                            )}
                            {tab.label}
                        </button>
                    );
                })}
            </div>
        </div>
    );
};

export default ArbChartTabBar;
