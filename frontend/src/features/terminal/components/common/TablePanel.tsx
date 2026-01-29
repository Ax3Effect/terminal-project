import type { ReactNode } from 'react';
import { LayoutGrid, List } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

export interface TabConfig {
    id: string;
    label: string;
    count?: number;
}

export interface StrategyButtonConfig {
    id: string;
    label: string;
}

interface TablePanelProps {
    tabs: TabConfig[];
    activeTab: string;
    onTabChange: (tabId: string) => void;
    activeView?: 'grid' | 'list';
    onViewChange?: (view: 'grid' | 'list') => void;
    showViewToggle?: boolean;
    tableHeader?: ReactNode;
    children: ReactNode;
    className?: string;
    strategyButtons?: StrategyButtonConfig[];
    activeConfigurator?: string | null;
    onConfiguratorChange?: (id: string | null) => void;
}

const TablePanel = ({
    tabs,
    activeTab,
    onTabChange,
    activeView = 'list',
    onViewChange,
    showViewToggle = true,
    tableHeader,
    children,
    className = '',
    strategyButtons,
    activeConfigurator,
    onConfiguratorChange
}: TablePanelProps) => {
    const handleTabClick = () => {
        if (activeConfigurator && onConfiguratorChange) {
            onConfiguratorChange(null);
        }
    };

    const handleStrategyButtonClick = (id: string) => {
        if (onConfiguratorChange) {
            onConfiguratorChange(activeConfigurator === id ? null : id);
        }
    };
    return (
        <div className={`bg-bg-primary border border-none rounded-xl flex flex-col min-h-0 ${className}`}>
            <Tabs value={activeTab} onValueChange={onTabChange} className="flex-1 flex flex-col min-h-0">
                {/* Tabs & Controls */}
                {/* Контейнер с border-b, табы занимают полную высоту и используют ::after для подчёркивания */}
                <div className="px-6 h-10 border-b-[3px] border-[#0c0c0c] flex justify-between items-center flex-shrink-0">
                    <div className="flex items-center h-full">
                        <TabsList className="flex gap-4 overflow-x-auto no-scrollbar bg-transparent p-0 h-full items-center border-0">
                            {tabs.map((tab) => {
                                const displayLabel = tab.count !== undefined
                                    ? `${tab.label} (${tab.count})`
                                    : tab.label;
                                const isActive = activeTab === tab.id && !activeConfigurator;

                                return (
                                    <TabsTrigger
                                        key={tab.id}
                                        value={tab.id}
                                        onClick={handleTabClick}
                                        className={`relative h-full -mb-px text-xs bg-transparent transition-colors whitespace-nowrap text-text-muted hover:text-text-secondary ${
                                            isActive
                                                ? 'text-white font-medium after:content-[""] after:absolute after:bottom-0 after:left-0 after:right-0 after:h-px after:bg-white'
                                                : 'font-normal'
                                        }`}
                                    >
                                        {displayLabel}
                                    </TabsTrigger>
                                );
                            })}
                        </TabsList>

                        {strategyButtons && strategyButtons.length > 0 && (
                            <>
                                <div className="h-4 w-px bg-text-muted/30 mx-4" />
                                <div className="flex gap-4 h-full items-center">
                                    {strategyButtons.map((btn) => (
                                        <button
                                            key={btn.id}
                                            onClick={() => handleStrategyButtonClick(btn.id)}
                                            className={`relative h-full -mb-px text-xs transition-colors ${
                                                activeConfigurator === btn.id
                                                    ? 'text-white font-medium after:content-[""] after:absolute after:bottom-0 after:left-0 after:right-0 after:h-px after:bg-white'
                                                    : 'text-text-muted hover:text-text-secondary font-normal'
                                            }`}
                                        >
                                            {btn.label}
                                        </button>
                                    ))}
                                </div>
                            </>
                        )}
                    </div>

                    {/* Иконки чуть приподнимаем, так как у хедера теперь нет нижнего паддинга */}
                    {showViewToggle && onViewChange && (
                        <div className="flex gap-2 ml-4">
                            <LayoutGrid
                                onClick={() => onViewChange('grid')}
                                className={`w-4 h-4 cursor-pointer transition-colors ${activeView === 'grid'
                                    ? 'text-text-primary'
                                    : 'text-text-muted hover:text-text-secondary'
                                    }`}
                            />
                            <List
                                onClick={() => onViewChange('list')}
                                className={`w-4 h-4 cursor-pointer transition-colors ${activeView === 'list'
                                    ? 'text-text-primary'
                                    : 'text-text-muted hover:text-text-secondary'
                                    }`}
                            />
                        </div>
                    )}
                </div>

                {/* Table Header - Fixed */}
                {tableHeader && (
                    <div className="flex-shrink-0">
                        {tableHeader}
                    </div>
                )}

                {/* Content - Scrollable (hidden scrollbar) */}
                <div className="flex-1 min-h-0 overflow-auto no-scrollbar">
                    {children}
                </div>
            </Tabs>
        </div>
    );
};
export default TablePanel;
