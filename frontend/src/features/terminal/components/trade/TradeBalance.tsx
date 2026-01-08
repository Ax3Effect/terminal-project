import { ChevronsUpDown } from 'lucide-react';
import { EXCHANGE_ACCOUNTS, ACTIVE_POSITIONS } from '../../data/constants';

interface TradeBalanceProps {
    activeExchange: typeof EXCHANGE_ACCOUNTS[0];
}

const TradeBalance = ({ activeExchange }: TradeBalanceProps) => {
    // Calculate stats based on active exchange
    const exchangePositions = ACTIVE_POSITIONS.filter(p => p.venue.toLowerCase() === activeExchange.name.toLowerCase());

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

    const accountLabel =
        activeExchange.id === 'variational-omni' ? 'VOX:Main' : 'EXT:Main';

    // Format helpers
    const formatMoney = (val: number) => `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const formatPct = (val: number) => `${val.toFixed(2)}%`;
    const formatLev = (val: number) => `${val.toFixed(1)}`;


    return (<div className="h-full  bg-bg-primary border border-border rounded-xl flex flex-col   p-3">
        {/* Header Row with Selector */}
        <div className="flex justify-between items-center mb-4">
                <span className=" text-2xs uppercase font-bold text-text-muted ">Account</span>
            <button className="flex items-center gap-1.5 bg-bg-hover hover:bg-bg-hoverAlt border border-border rounded-xl px-2 py-1 transition-colors group">
                <span className=" text-2xs font-medium text-long group-hover:text-brand-400 transition-colors">
                    {accountLabel}
                </span>
                <ChevronsUpDown className="w-2.5 h-2.5 text-text-muted group-hover:text-text-primary" />
            </button>
        </div>

        {/* Data Rows */}
        <div className="flex flex-col gap-3">
            {/* Unrealized PnL */}
            <div className="flex justify-between items-center">
                <span className=" text-2xs text-text-muted font-medium">Unrealized PnL</span>
                <span className={`  text-xs font-bold text-right ${uPnl >= 0 ? 'text-long' : 'text-short'}`}>
                    {formatMoney(uPnl)}
                </span>
            </div>

            {/* Equity */}
            <div className="flex justify-between items-center">
                <span className=" text-2xs text-text-muted font-medium">Equity</span>
                <span className="  text-xs font-bold text-text-primary text-right">
                    {formatMoney(equity)}
                </span>
            </div>

            {/* Margin Ratio */}
            <div className="flex justify-between items-center">
                <span className=" text-2xs text-text-muted font-medium">Margin Ratio</span>
                <span className="  text-xs font-bold text-long text-right">
                    {formatPct(marginUsage)}
                </span>
            </div>

            {/* Exposure */}
            <div className="flex justify-between items-center">
                <span className=" text-2xs text-text-muted font-medium">Exposure</span>
                <span className="  text-xs font-bold text-text-primary text-right">
                    {formatMoney(totalPositionValue)}
                </span>
            </div>

            {/* Account Leverage */}
            <div className="flex justify-between items-center">
                <span className=" text-2xs text-text-muted font-medium">Account Leverage</span>
                <span className="  text-xs font-bold text-text-primary text-right">
                    {formatLev(leverage)}x
                </span>
            </div>
        </div>
    </div>
    );
};

export default TradeBalance;
