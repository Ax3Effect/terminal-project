import type { ReactNode } from 'react';
import { LayoutGrid, List } from 'lucide-react';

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
            {/* Tabs & Controls */}
            {/* Убрали py-4, заменили на pt-4, чтобы снизу кнопки прижимались к границе */}
            <div className="px-6 pt-4 border-b border-border flex justify-between items-end">
                <div className="flex gap-6 overflow-x-auto no-scrollbar">
                    {tabs.map((tab) => {
                        const displayLabel = tab.count !== undefined
                            ? `${tab.label} (${tab.count})`
                            : tab.label;

                        return (
                            <button
                                key={tab.id}
                                onClick={() => onTabChange(tab.id)}
                                // pb-4 задает высоту, -mb-[1px] идеально накладывает границу на бордер родителя
                                className={`text-xs font-medium pb-2 mb-[5px] border-b-2 transition-colors whitespace-nowrap  ${activeTab === tab.id
                                    ? 'text-text-primary border-text-muted'
                                    : 'text-text-muted border-transparent hover:text-text-secondary'
                                    }`}
                            >
                                {displayLabel}
                            </button>
                        );
                    })}
                </div>

                {/* Иконки чуть приподнимаем, так как у хедера теперь нет нижнего паддинга */}
                {showViewToggle && onViewChange && (
                    <div className="flex gap-2 ml-4 mb-4">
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
            <div className="bg-bg-primary min-h-[300px] flex-1 min-h-0 overflow-hidden">
                {children}
            </div>
        </div>
    );
};
export default TablePanel;
