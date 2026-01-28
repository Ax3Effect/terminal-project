import type { ReactNode } from 'react';
import { LayoutGrid, List } from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

export interface TabConfig {
    id: string;
    label: string;
    count?: number;
}

interface TablePanelProps {
    tabs: TabConfig[];
    activeTab: string;
    onTabChange: (tabId: string) => void;
    activeView?: 'grid' | 'list';
    onViewChange?: (view: 'grid' | 'list') => void;
    showViewToggle?: boolean;
    children: ReactNode;
    className?: string;
}

const TablePanel = ({
    tabs,
    activeTab,
    onTabChange,
    activeView = 'list',
    onViewChange,
    showViewToggle = true,
    children,
    className = ''
}: TablePanelProps) => {
    return (
        <div className={`bg-bg-primary border border-none rounded-xl flex flex-col min-h-0 ${className}`}>
            <Tabs value={activeTab} onValueChange={onTabChange} className="flex-1 flex flex-col min-h-0">
                {/* Tabs & Controls */}
                {/* Контейнер с border-b, табы занимают полную высоту и используют ::after для подчёркивания */}
                <div className="px-6 h-10 border-b-[3px] border-[#0c0c0c] flex justify-between items-center">
                    <TabsList className="flex gap-4 overflow-x-auto no-scrollbar bg-transparent p-0 h-full items-center border-0">
                        {tabs.map((tab) => {
                            const displayLabel = tab.count !== undefined
                                ? `${tab.label} (${tab.count})`
                                : tab.label;

                            return (
                                <TabsTrigger
                                    key={tab.id}
                                    value={tab.id}
                                    className="relative h-full -mb-px text-xs font-normal bg-transparent transition-colors whitespace-nowrap text-text-muted hover:text-text-secondary data-[state=active]:text-white data-[state=active]:font-medium data-[state=active]:after:content-[''] data-[state=active]:after:absolute data-[state=active]:after:bottom-0 data-[state=active]:after:left-0 data-[state=active]:after:right-0 data-[state=active]:after:h-px data-[state=active]:after:bg-white"
                                >
                                    {displayLabel}
                                </TabsTrigger>
                            );
                        })}
                    </TabsList>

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

                {/* Content */}
                <ScrollArea className="flex-1 min-h-0 [&>[data-radix-scroll-area-viewport]>div]:!h-full">
                    {children}
                </ScrollArea>
            </Tabs>
        </div>
    );
};
export default TablePanel;
