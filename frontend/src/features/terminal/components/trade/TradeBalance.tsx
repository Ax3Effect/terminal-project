import { useState } from 'react';
import { ChevronsUpDown, Check } from 'lucide-react';
import type { ActivePosition, ExchangeAccount } from '../../types/types';

interface TradeBalanceProps {
    activeExchange: ExchangeAccount;
    activePositions: ActivePosition[];
}

// Account options (mock - in real app would come from backend)
const ACCOUNTS = [
    { id: 'main', label: 'Main', type: 'trading' },
    { id: 'sub1', label: 'Sub Account 1', type: 'trading' },
    { id: 'sub2', label: 'Sub Account 2', type: 'funding' },
];

const TradeBalance = ({ activeExchange, activePositions }: TradeBalanceProps) => {
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    const [selectedAccount, setSelectedAccount] = useState(ACCOUNTS[0]);

    // Calculate stats based on active exchange
    const exchangeKey = activeExchange.id.replace(/-/g, ' ').toLowerCase();
    const exchangePositions = activePositions.filter(p => {
        const venue = p.venue.toLowerCase();
        return venue.includes(exchangeKey) || venue === activeExchange.name.toLowerCase();
    });

    // Parse size strings like "$8,450" to numbers
    const totalPositionValue = exchangePositions.reduce((acc, pos) => {
        const val = parseFloat(pos.size.replace(/[$,]/g, ''));
        return acc + (isNaN(val) ? 0 : val);
    }, 0);

    const equity = activeExchange.equity;
    const uPnl = activeExchange.uPnl;

    // Maintenance Margin (Simulator: 5% of position value)
    const maintenanceMargin = totalPositionValue > 0 ? totalPositionValue * 0.05 : 0;

    // Margin Usage = Maintenance Margin / Equity
    const marginUsage = equity > 0 ? (maintenanceMargin / equity) * 100 : 0;

    // Account Leverage = Total Position Value / Equity
    const leverage = equity > 0 ? totalPositionValue / equity : 0;

    // Margin risk color
    const getMarginColor = (usage: number) => {
        if (usage < 50) return 'text-long';
        if (usage < 80) return 'text-accent-yellow';
        return 'text-short';
    };

    const accountPrefix = activeExchange.id === 'variational-omni' ? 'VOX' : 'EXT';

    // Format helpers
    const formatMoney = (val: number) => `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const formatPct = (val: number) => `${val.toFixed(2)}%`;
    const formatLev = (val: number) => `${val.toFixed(1)}`;

    return (
        <div className="h-full bg-bg-primary border border-none rounded-xl flex flex-col p-3 relative">
            {/* Header Row with Selector */}
            <div className="flex justify-between items-center mb-4">
                <span className="text-2xs uppercase font-medium text-text-muted">Account</span>
                <div className="relative">
                    <button
                        onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                        className="flex items-center gap-1.5 bg-bg-hover hover:bg-bg-hoverAlt border border-border rounded-lg px-2 py-1 transition-colors group"
                    >
                        <span className="text-2xs font-medium text-long group-hover:text-brand-400 transition-colors">
                            {accountPrefix}:{selectedAccount.label}
                        </span>
                        <ChevronsUpDown className="w-2.5 h-2.5 text-text-muted group-hover:text-text-primary" />
                    </button>

                    {/* Dropdown */}
                    {isDropdownOpen && (
                        <>
                            <div
                                className="fixed inset-0 z-40"
                                onClick={() => setIsDropdownOpen(false)}
                            />
                            <div className="absolute right-0 top-full mt-1 w-48 bg-bg-dropdown border border-border rounded-lg shadow-xl z-50 py-1 animate-in fade-in slide-in-from-top-2 duration-150">
                                {ACCOUNTS.map(account => (
                                    <button
                                        key={account.id}
                                        onClick={() => {
                                            setSelectedAccount(account);
                                            setIsDropdownOpen(false);
                                        }}
                                        className={`w-full flex items-center justify-between px-3 py-2 text-2xs hover:bg-bg-hover transition-colors ${selectedAccount.id === account.id ? 'text-brand-400' : 'text-text-secondary'
                                            }`}
                                    >
                                        <div className="flex flex-col items-start">
                                            <span className="font-medium">{accountPrefix}:{account.label}</span>
                                            <span className="text-3xs text-text-muted capitalize">{account.type}</span>
                                        </div>
                                        {selectedAccount.id === account.id && (
                                            <Check className="w-3.5 h-3.5 text-brand-400" />
                                        )}
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                </div>
            </div>

            {/* Data Rows */}
            <div className="flex flex-col gap-3">
                {/* Unrealized PnL */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Unrealized PnL</span>
                    <span className={`text-2xs font-medium text-right ${uPnl >= 0 ? 'text-long' : 'text-short'}`}>
                        {formatMoney(uPnl)}
                    </span>
                </div>

                {/* Equity */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Equity</span>
                    <span className="text-2xs font-medium text-text-primary text-right">
                        {formatMoney(equity)}
                    </span>
                </div>

                {/* Margin Ratio with color indication */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Margin Ratio</span>
                    <span className={`text-2xs font-medium text-right ${getMarginColor(marginUsage)}`}>
                        {formatPct(marginUsage)}
                    </span>
                </div>

                {/* Exposure */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Exposure</span>
                    <span className="text-2xs font-medium text-text-primary text-right">
                        {formatMoney(totalPositionValue)}
                    </span>
                </div>

                {/* Account Leverage */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Account Leverage</span>
                    <span className="text-2xs font-medium text-text-primary text-right">
                        {formatLev(leverage)}x
                    </span>
                </div>
            </div>
        </div>
    );
};

export default TradeBalance;
