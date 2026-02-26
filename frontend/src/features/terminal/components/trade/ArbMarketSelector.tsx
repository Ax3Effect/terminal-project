import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Link, Unlink } from 'lucide-react';
import MarketSelector from './MarketSelector';
import type { TickerRow } from '../../data/constants';
import type { ExchangeAccount } from '../../types/types';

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

interface ArbMarketSelectorProps {
    tickerA: TickerRow;
    tickerB: TickerRow;
    onSelectA: (ticker: TickerRow) => void;
    onSelectB: (ticker: TickerRow) => void;
    tickersA: TickerRow[];
    tickersB: TickerRow[];
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
    arbColors: { colorA: string; colorB: string };
    linked: boolean;
    onLinkedChange: (linked: boolean) => void;
}

const getHex = (twClass: string): string =>
    ARB_COLOR_PRESETS.find((p) => p.tw === twClass)?.hex ?? '#888';

const displayPair = (pair: string) => pair.replace('-PERP', '');

const ArbMarketSelector = ({
    tickerA,
    tickerB,
    onSelectA,
    onSelectB,
    tickersA,
    tickersB,
    exchangeA,
    exchangeB,
    arbColors,
    linked,
    onLinkedChange,
}: ArbMarketSelectorProps) => {
    const [openSide, setOpenSide] = useState<'A' | 'B' | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    // Close dropdown on outside click
    useEffect(() => {
        if (!openSide) return;
        const handler = (e: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
                setOpenSide(null);
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, [openSide]);

    const priceA = parseFloat((tickerA.price || '0').replace(/,/g, ''));
    const priceB = parseFloat((tickerB.price || '0').replace(/,/g, ''));
    const spreadPct = priceA > 0 && priceB > 0
        ? (((priceB - priceA) / priceA) * 100).toFixed(2)
        : null;

    const hexA = getHex(arbColors.colorA);
    const hexB = getHex(arbColors.colorB);

    const sameExchange = exchangeA.id === exchangeB.id;

    return (
        <div ref={containerRef} className="relative flex items-center h-full">
            <div className="flex items-center h-full">
                {/* Side A */}
                <button
                    onClick={() => setOpenSide(openSide === 'A' ? null : 'A')}
                    className="flex items-center gap-2 h-full px-3 transition-colors hover:bg-accent group/a"
                >
                    <div className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: hexA }} />
                    <div className="flex flex-col items-start">
                        <div className="flex items-center gap-1.5">
                            <span className="text-sm font-bold text-foreground tracking-tight group-hover/a:text-primary transition-colors">
                                {displayPair(tickerA.pair)}
                            </span>
                            <ChevronDown className={`w-2.5 h-2.5 text-muted-foreground transition-transform ${openSide === 'A' ? 'rotate-180' : ''}`} />
                        </div>
                        <span className="text-3xs text-muted-foreground font-medium">
                            {exchangeA.name}
                        </span>
                    </div>
                    {priceA > 0 && (
                        <span className="text-xs font-medium text-muted-foreground tabular-nums ml-1">
                            ${priceA.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                    )}
                </button>

                {/* Link/Unlink + Spread */}
                <div className="flex flex-col items-center px-2 gap-0.5">
                    <button
                        onClick={() => onLinkedChange(!linked)}
                        className={`p-1 rounded transition-colors ${
                            sameExchange
                                ? 'text-muted-foreground/40 cursor-not-allowed'
                                : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                        }`}
                        disabled={sameExchange}
                        title={sameExchange ? 'Same exchange — independent tickers' : linked ? 'Unlink tickers' : 'Link tickers'}
                    >
                        {linked && !sameExchange ? (
                            <Link className="w-3 h-3" />
                        ) : (
                            <Unlink className="w-3 h-3" />
                        )}
                    </button>
                    {spreadPct !== null && (
                        <span className={`text-3xs font-medium tabular-nums ${
                            parseFloat(spreadPct) > 0 ? 'text-long' : parseFloat(spreadPct) < 0 ? 'text-short' : 'text-muted-foreground'
                        }`}>
                            {parseFloat(spreadPct) > 0 ? '+' : ''}{spreadPct}%
                        </span>
                    )}
                </div>

                {/* Side B */}
                <button
                    onClick={() => setOpenSide(openSide === 'B' ? null : 'B')}
                    className="flex items-center gap-2 h-full px-3 transition-colors hover:bg-accent group/b"
                >
                    <div className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: hexB }} />
                    <div className="flex flex-col items-start">
                        <div className="flex items-center gap-1.5">
                            <span className="text-sm font-bold text-foreground tracking-tight group-hover/b:text-primary transition-colors">
                                {displayPair(tickerB.pair)}
                            </span>
                            <ChevronDown className={`w-2.5 h-2.5 text-muted-foreground transition-transform ${openSide === 'B' ? 'rotate-180' : ''}`} />
                        </div>
                        <span className="text-3xs text-muted-foreground font-medium">
                            {exchangeB.name}
                        </span>
                    </div>
                    {priceB > 0 && (
                        <span className="text-xs font-medium text-muted-foreground tabular-nums ml-1">
                            ${priceB.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                    )}
                </button>
            </div>

            {/* MarketSelector dropdown */}
            {openSide === 'A' && (
                <MarketSelector
                    tickers={tickersA}
                    activeTicker={tickerA}
                    exchangeId={exchangeA.id}
                    onSelect={(t) => {
                        onSelectA(t);
                        if (linked) onSelectB(t);
                        setOpenSide(null);
                    }}
                    onClose={() => setOpenSide(null)}
                />
            )}
            {openSide === 'B' && (
                <MarketSelector
                    tickers={tickersB}
                    activeTicker={tickerB}
                    exchangeId={exchangeB.id}
                    onSelect={(t) => {
                        onSelectB(t);
                        if (linked) onSelectA(t);
                        setOpenSide(null);
                    }}
                    onClose={() => setOpenSide(null)}
                />
            )}
        </div>
    );
};

export default ArbMarketSelector;
