import { useState } from 'react';
import TablePanel, { TabConfig } from '../common/TablePanel';

const PortfolioTable = () => {
    const [activeTab, setActiveTab] = useState<'positions' | 'logs' | 'orders'>('positions');
    const [activeView, setActiveView] = useState<'grid' | 'list'>('list');

    const tabs: TabConfig[] = [
        { id: 'positions', label: 'Active Positions' },
        { id: 'logs', label: 'Strategy Logs' },
        { id: 'orders', label: 'Open Orders', count: 14 }
    ];

    return (
        <TablePanel
            tabs={tabs}
            activeTab={activeTab}
            onTabChange={(tabId) => setActiveTab(tabId as 'positions' | 'logs' | 'orders')}
            activeView={activeView}
            onViewChange={setActiveView}
            showViewToggle={true}
        >
            {activeTab === 'positions' && (
                <table className="w-full text-left">
                    <thead className="bg-input text-[10px] text-muted-foreground uppercase ">
                        <tr>
                            <th className="px-6 py-3 font-semibold">Strategy / Market</th>
                            <th className="px-6 py-3 font-semibold">Size</th>
                            <th className="px-6 py-3 font-semibold text-right">PnL</th>
                            <th className="px-6 py-3 font-semibold text-right">Uptime</th>
                            <th className="px-6 py-3 font-semibold text-right">Status</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                        {[1, 2, 3].map((i) => (
                            <tr key={i} className="hover:bg-accent transition-colors group text-sm font-mono">
                                <td className="px-6 py-4">
                                    <div className="flex flex-col">
                                        <span className="text-foreground font-sans font-medium">EXT_ETH_Basis_Arb</span>
                                        <span className="text-[10px] text-muted-foreground">Extended • ETH-PERP</span>
                                    </div>
                                </td>
                                <td className="px-6 py-4 text-muted-foreground">42.50 ETH</td>
                                <td className="px-6 py-4 text-right text-primary font-medium">+$142.20</td>
                                <td className="px-6 py-4 text-right text-muted-foreground">14d 2h 12m</td>
                                <td className="px-6 py-4 text-right">
                                    <span className="inline-block w-2 h-2 rounded-full bg-primary shadow-[0_0_8px_rgba(16,185,129,0.4)]" />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}

            {activeTab === 'logs' && (
                <div className="p-6 text-center text-muted-foreground text-sm">
                    No active logs available.
                </div>
            )}

            {activeTab === 'orders' && (
                <div className="p-6 text-center text-muted-foreground text-sm">
                    Fetching open orders...
                </div>
            )}
        </TablePanel>
    );
};

export default PortfolioTable;
