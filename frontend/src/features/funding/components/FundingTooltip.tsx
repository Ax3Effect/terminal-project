import type { ArbOpportunity } from '../types';
import { formatPercent, formatApr, formatLeverage, getExchangeLogo } from '../utils';

interface FundingTooltipProps {
    row: ArbOpportunity;
}

const FundingTooltip = ({ row }: FundingTooltipProps) => {
    const longFunding = row.longFunding ?? row.funding;
    const shortFunding = row.shortFunding ?? row.funding;
    const longLev = row.maxLevLong ?? 1;
    const shortLev = row.maxLevShort ?? 1;

    return (
        <div className="absolute right-0 top-full z-50 bg-popover border border-border rounded-xl p-3 shadow-2xl min-w-[260px] mt-1 pointer-events-none">
            <div className="text-2xs text-muted-foreground uppercase mb-2 font-medium">
                Leverage-Adjusted APR
            </div>
            <div className="space-y-3">
                {/* Long side */}
                <div className="pb-2 border-b border-border">
                    <div className="flex items-center gap-2 mb-2">
                        <img
                            src={getExchangeLogo(row.longLogoKey ?? row.longEx)}
                            alt={row.longEx}
                            className="w-4 h-4 rounded-full"
                        />
                        <span className="text-2xs text-foreground">{row.longEx}</span>
                        <span className="text-2xs ml-auto text-long bg-long/10 px-1.5 py-0.5 rounded">
                            Long {formatLeverage(row.maxLevLong)}
                        </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1 text-2xs">
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">1H:</span>
                            <span className="text-long">{formatPercent(longFunding.r1h * longLev)}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">8H:</span>
                            <span className="text-long">{formatPercent(longFunding.r8h * longLev)}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">1D:</span>
                            <span className="text-long">{formatPercent(longFunding.r1d * longLev)}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">APR:</span>
                            <span className="text-primary font-semibold">
                                {formatApr(longFunding.rYear * longLev)}
                            </span>
                        </div>
                    </div>
                </div>

                {/* Short side */}
                <div>
                    <div className="flex items-center gap-2 mb-2">
                        <img
                            src={getExchangeLogo(row.shortLogoKey ?? row.shortEx)}
                            alt={row.shortEx}
                            className="w-4 h-4 rounded-full"
                        />
                        <span className="text-2xs text-foreground">{row.shortEx}</span>
                        <span className="text-2xs ml-auto text-short bg-short/10 px-1.5 py-0.5 rounded">
                            Short {formatLeverage(row.maxLevShort)}
                        </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1 text-2xs">
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">1H:</span>
                            <span className="text-short">{formatPercent(shortFunding.r1h * shortLev)}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">8H:</span>
                            <span className="text-short">{formatPercent(shortFunding.r8h * shortLev)}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">1D:</span>
                            <span className="text-short">{formatPercent(shortFunding.r1d * shortLev)}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">APR:</span>
                            <span className="text-primary font-semibold">
                                {formatApr(shortFunding.rYear * shortLev)}
                            </span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default FundingTooltip;
