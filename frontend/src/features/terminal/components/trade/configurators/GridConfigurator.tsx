import { useState, useMemo, useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { ExtendedDatafeed } from '../../../datafeed/Datafeed';
import type { Orderbook } from '../../../datafeed/types';
import type { ExchangeAccount } from '../../../types/types';
import { resolveQuoteBalanceFromSnapshot } from '../../../utils/balanceGroups';
import { fetchWithAuth } from '../../../utils/requestWithAuth';

export interface GridPreviewLine {
    id: string;
    price: number;
    label: string;
    color: 'long' | 'short' | 'sl' | 'tp';
}

interface GridConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair?: string | null; lastPrice?: number };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
    onPreviewLines?: (lines: GridPreviewLine[]) => void;
    gridLineMoveRef?: React.MutableRefObject<((id: string, price: number) => void) | null>;
    initialConfig?: Record<string, unknown> | null;
    streamConnected?: boolean;
}

type GridMode = 'bps' | 'range';
type GridDirection = 'long' | 'short' | 'chop';

interface SnapshotBalance {
    asset: string;
    total: number | string;
    available?: number | string;
}

interface AccountSnapshot {
    ok: boolean;
    balances?: SnapshotBalance[];
    reason?: string;
    is_temporary?: boolean;
}

const inputClass =
    'h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none';

const pctButtons = [1, 3, 5, 10] as const;

const GridConfigurator = ({ credentialId, activeTicker, activeExchange, onClose, onPreviewLines, gridLineMoveRef, initialConfig, streamConnected: _streamConnected = false }: GridConfiguratorProps) => {
    const activePair =
        typeof activeTicker?.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const asset = (activePair.includes('/') ? activePair.split('/')[0] : activePair.split('-')[0]) || 'BTC';
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const quoteAsset = ((pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase()) || 'USD';
    const fallbackPrice = activeTicker?.lastPrice ?? 0;

    // Real-time orderbook mid price
    const [orderbookData, setOrderbookData] = useState<Orderbook | null>(null);

    useEffect(() => {
        if (!activeExchange?.id) return;
        const symbol = activePair.replace('/', '-').replace('-PERP', '');
        const exchange = activeExchange.id;
        setOrderbookData(null);

        const subUid = ExtendedDatafeed.subscribeOrderbook(exchange, symbol, (data: Orderbook) => {
            setOrderbookData(data);
        });

        return () => {
            if (subUid) ExtendedDatafeed.unsubscribe(exchange, subUid);
        };
    }, [activeExchange?.id, activePair]);

    const midPrice = useMemo(() => {
        if (!orderbookData) return 0;
        const lowestAsk = orderbookData.asks.length > 0 ? orderbookData.asks[0].price : 0;
        const highestBid = orderbookData.bids.length > 0 ? orderbookData.bids[0].price : 0;
        if (lowestAsk > 0 && highestBid > 0) return (lowestAsk + highestBid) / 2;
        return 0;
    }, [orderbookData]);

    const currentPrice = midPrice || fallbackPrice;

    const [mode, setMode] = useState<GridMode>('bps');
    const [gridDirection, setGridDirection] = useState<GridDirection>('chop');
    const [totalAmount, setTotalAmount] = useState('');
    const [leverage, setLeverage] = useState('1');
    const [isDeploying, setIsDeploying] = useState(false);

    // BPS mode
    const [bpsStep, setBpsStep] = useState('5');
    const [slLong, setSlLong] = useState('');
    const [slShort, setSlShort] = useState('');
    const [tpLong, setTpLong] = useState('');
    const [tpShort, setTpShort] = useState('');

    // Range mode
    const [priceLow, setPriceLow] = useState('');
    const [priceHigh, setPriceHigh] = useState('');
    const [gridCount, setGridCount] = useState('10');

    // ── Apply repeat config ──────────────────────────────────────────
    const repeatAppliedRef = useRef(false);
    useEffect(() => {
        if (repeatAppliedRef.current || !initialConfig) return;
        repeatAppliedRef.current = true;
        const cfg = initialConfig;
        if (cfg.mode) setMode(String(cfg.mode) as GridMode);
        if (cfg.direction) setGridDirection(String(cfg.direction).toLowerCase() as GridDirection);
        if (cfg.margin != null) setTotalAmount(String(cfg.margin));
        if (cfg.leverage != null) setLeverage(String(cfg.leverage));
        if (cfg.spacing_bps != null) setBpsStep(String(cfg.spacing_bps));
        if (cfg.levels_per_side != null) setBpsStep(String(Number(cfg.spacing_bps ?? 5)));
        if (cfg.lower_price != null) setPriceLow(String(cfg.lower_price));
        if (cfg.upper_price != null) setPriceHigh(String(cfg.upper_price));
        if (cfg.num_levels != null) setGridCount(String(cfg.num_levels));
        if (cfg.stop_loss_lower != null) setSlLong(String(cfg.stop_loss_lower));
        if (cfg.stop_loss_upper != null) setSlShort(String(cfg.stop_loss_upper));
    }, [initialConfig]);

    // Re-initialize when ticker changes
    const initializedRef = useRef(!!initialConfig);
    const lastPairRef = useRef(activePair);
    useEffect(() => {
        if (lastPairRef.current !== activePair) {
            lastPairRef.current = activePair;
            initializedRef.current = false;
        }
    }, [activePair]);

    // Default prices to +/-5%
    useEffect(() => {
        if (initializedRef.current || currentPrice <= 0) return;
        initializedRef.current = true;
        setPriceLow((currentPrice * 0.95).toFixed(2));
        setPriceHigh((currentPrice * 1.05).toFixed(2));
        setSlLong((currentPrice * 0.95).toFixed(2));
        setSlShort((currentPrice * 1.05).toFixed(2));
        setTpLong((currentPrice * 1.05).toFixed(2));
        setTpShort((currentPrice * 0.95).toFixed(2));
    }, [currentPrice]);

    // Handle line drag from chart
    useEffect(() => {
        if (!gridLineMoveRef) return;
        const handler = (id: string, price: number) => {
            const val = price.toFixed(2);
            switch (id) {
                case 'sl-long': setSlLong(val); break;
                case 'sl-short': setSlShort(val); break;
                case 'tp-long': setTpLong(val); break;
                case 'tp-short': setTpShort(val); break;
                case 'range-low': setPriceLow(val); break;
                case 'range-high': setPriceHigh(val); break;
                case 'range-mid': {
                    // Dragging mid shifts both low and high symmetrically
                    const lo = parseFloat(priceLow) || 0;
                    const hi = parseFloat(priceHigh) || 0;
                    const halfSpan = (hi - lo) / 2;
                    setPriceLow((price - halfSpan).toFixed(2));
                    setPriceHigh((price + halfSpan).toFixed(2));
                    break;
                }
            }
        };
        gridLineMoveRef.current = handler;
        return () => {
            if (gridLineMoveRef.current === handler) gridLineMoveRef.current = null;
        };
    }, [gridLineMoveRef, priceLow, priceHigh]);

    // Balance query
    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(
                `/api/v1/accounts/${credentialId}/snapshot`,
            );
            if (!data.ok && data.is_temporary) {
                throw new Error(data.reason || 'snapshot_unavailable');
            }
            return data;
        },
        enabled: Boolean(credentialId),
        staleTime: 10_000,
        // TradeBottomPanel owns periodic snapshot polling to avoid duplicate timers per observer.
        refetchInterval: false,
    });

    const availableBalance = useMemo(() => {
        const resolved = resolveQuoteBalanceFromSnapshot(snapshotQuery.data, quoteAsset);
        return resolved.balance > 0 ? resolved.balance : null;
    }, [snapshotQuery.data, quoteAsset]);

    // Margin / notional
    const margin = parseFloat(totalAmount) || 0;
    const lev = parseFloat(leverage) || 1;
    const notional = margin * lev;

    // % from current price helper
    const pctFromPrice = (val: string) => {
        const v = parseFloat(val);
        if (!v || !currentPrice) return null;
        return ((v - currentPrice) / currentPrice) * 100;
    };

    const fmtPct = (pct: number | null) => {
        if (pct == null) return '';
        return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    };

    const bpsInfo = useMemo(() => {
        if (!currentPrice || !bpsStep) return null;
        const step = currentPrice * (parseFloat(bpsStep) / 10000);
        if (step <= 0) return null;

        const MAX_GRID_LINES = 200;
        let longsDown = 0;
        let shortsUp = 0;

        if (gridDirection === 'long') {
            if (slLong) longsDown = Math.min(Math.floor((currentPrice - parseFloat(slLong)) / step), MAX_GRID_LINES);
        } else if (gridDirection === 'short') {
            if (slShort) shortsUp = Math.min(Math.floor((parseFloat(slShort) - currentPrice) / step), MAX_GRID_LINES);
        } else {
            if (slLong) longsDown = Math.min(Math.floor((currentPrice - parseFloat(slLong)) / step), MAX_GRID_LINES);
            if (slShort) shortsUp = Math.min(Math.floor((parseFloat(slShort) - currentPrice) / step), MAX_GRID_LINES);
        }

        // Clamp negatives (stale SL values from different ticker)
        longsDown = Math.max(0, longsDown);
        shortsUp = Math.max(0, shortsUp);

        const total = longsDown + shortsUp;
        return { longsDown, shortsUp, total, step };
    }, [currentPrice, bpsStep, slLong, slShort, gridDirection]);

    const rangeInfo = useMemo(() => {
        const lo = parseFloat(priceLow);
        const hi = parseFloat(priceHigh);
        const count = parseInt(gridCount);
        if (!lo || !hi || !count || hi <= lo || count < 2) return null;
        const mid = (lo + hi) / 2;
        const step = (hi - lo) / count;

        // Build all grid levels, skip zone between currentPrice and mid
        const levels: { price: number; side: 'buy' | 'sell' }[] = [];
        for (let i = 0; i <= count; i++) {
            const p = lo + i * step;
            if (p < mid) {
                // Buy zone: only if price is below currentPrice (not between currentPrice and mid)
                if (p < currentPrice) levels.push({ price: p, side: 'buy' });
            } else {
                // Sell zone: only if price is above currentPrice (not between mid and currentPrice)
                if (p > currentPrice) levels.push({ price: p, side: 'sell' });
            }
        }

        return { mid, step, count, levels, lo, hi };
    }, [priceLow, priceHigh, gridCount, currentPrice]);

    // Emit preview lines to chart
    useEffect(() => {
        if (!onPreviewLines || !currentPrice) {
            onPreviewLines?.([]);
            return;
        }

        const lines: GridPreviewLine[] = [];

        if (mode === 'bps' && bpsInfo && bpsInfo.step > 0) {
            // Grid lines
            for (let i = 1; i <= bpsInfo.longsDown; i++) {
                lines.push({ id: `grid-long-${i}`, price: currentPrice - i * bpsInfo.step, label: `L${i}`, color: 'long' });
            }
            for (let i = 1; i <= bpsInfo.shortsUp; i++) {
                lines.push({ id: `grid-short-${i}`, price: currentPrice + i * bpsInfo.step, label: `S${i}`, color: 'short' });
            }
            // SL lines
            if (gridDirection !== 'short' && slLong) {
                lines.push({ id: 'sl-long', price: parseFloat(slLong), label: 'SL LONG', color: 'sl' });
            }
            if (gridDirection !== 'long' && slShort) {
                lines.push({ id: 'sl-short', price: parseFloat(slShort), label: 'SL SHORT', color: 'sl' });
            }
            // TP lines
            if (gridDirection === 'long' && tpLong) {
                lines.push({ id: 'tp-long', price: parseFloat(tpLong), label: 'TP LONG', color: 'tp' });
            }
            if (gridDirection === 'short' && tpShort) {
                lines.push({ id: 'tp-short', price: parseFloat(tpShort), label: 'TP SHORT', color: 'tp' });
            }
        } else if (mode === 'range' && rangeInfo && rangeInfo.levels.length > 0) {
            // Grid levels (skip dead zone between currentPrice and mid)
            rangeInfo.levels.forEach((lvl, i) => {
                lines.push({
                    id: `grid-${lvl.side}-${i}`,
                    price: lvl.price,
                    label: lvl.side === 'buy' ? `B${i + 1}` : `S${i + 1}`,
                    color: lvl.side === 'buy' ? 'long' : 'short',
                });
            });
            // Mid line
            lines.push({ id: 'range-mid', price: rangeInfo.mid, label: 'MID', color: 'tp' });
            // Range bounds
            lines.push({ id: 'range-low', price: rangeInfo.lo, label: 'RANGE LOW', color: 'sl' });
            lines.push({ id: 'range-high', price: rangeInfo.hi, label: 'RANGE HIGH', color: 'sl' });
        }

        onPreviewLines(lines.filter(l => l.price > 0 && isFinite(l.price)));

        return () => { onPreviewLines([]); };
    }, [mode, bpsInfo, rangeInfo, gridDirection, slLong, slShort, tpLong, tpShort, priceLow, priceHigh, currentPrice]);

    const isValid =
        totalAmount &&
        parseFloat(totalAmount) > 0 &&
        (mode === 'bps'
            ? bpsInfo && bpsInfo.total > 0
            : rangeInfo && rangeInfo.levels.length > 0);

    const handleDeploy = async () => {
        setIsDeploying(true);
        const payload =
            mode === 'bps'
                ? {
                    mode, asset, currentPrice, bpsStep, slLong, slShort,
                    tpLong: gridDirection === 'long' ? tpLong : undefined,
                    tpShort: gridDirection === 'short' ? tpShort : undefined,
                    totalAmount, leverage, notional, gridDirection, grids: bpsInfo,
                }
                : { mode, asset, priceLow, priceHigh, gridCount, totalAmount, leverage, notional, gridDirection, grids: rangeInfo };
        console.log('Deploying Grid strategy:', payload);
        setTimeout(() => {
            setIsDeploying(false);
            onClose();
        }, 1000);
    };

    const fmt = (n: number) =>
        n.toLocaleString('en-US', { maximumFractionDigits: 2 });

    const setPctLow = (pct: number) => {
        if (currentPrice > 0) {
            const val = (currentPrice * (1 - pct / 100)).toFixed(2);
            if (mode === 'bps') setSlLong(val);
            else setPriceLow(val);
        }
    };

    const setPctHigh = (pct: number) => {
        if (currentPrice > 0) {
            const val = (currentPrice * (1 + pct / 100)).toFixed(2);
            if (mode === 'bps') setSlShort(val);
            else setPriceHigh(val);
        }
    };

    const setPctTp = (pct: number, dir: 'long' | 'short') => {
        if (currentPrice > 0) {
            if (dir === 'long') setTpLong((currentPrice * (1 + pct / 100)).toFixed(2));
            else setTpShort((currentPrice * (1 - pct / 100)).toFixed(2));
        }
    };

    const renderPctButtons = (side: 'low' | 'high') => (
        <div className="flex gap-1 mt-1">
            {pctButtons.map((p) => (
                <button
                    key={p}
                    onClick={() => (side === 'low' ? setPctLow(p) : setPctHigh(p))}
                    className="text-2xs text-muted-foreground hover:text-foreground px-1.5 py-0.5 rounded hover:bg-accent transition-colors"
                >
                    {p}%
                </button>
            ))}
        </div>
    );

    const renderTpPctButtons = (dir: 'long' | 'short') => (
        <div className="flex gap-1 mt-1">
            {pctButtons.map((p) => (
                <button
                    key={p}
                    onClick={() => setPctTp(p, dir)}
                    className="text-2xs text-muted-foreground hover:text-foreground px-1.5 py-0.5 rounded hover:bg-accent transition-colors"
                >
                    {p}%
                </button>
            ))}
        </div>
    );

    // Determine BPS columns count based on direction
    // chop: Asset, BPS Step, SL Long, SL Short, Total Amount, Deploy = 6
    // long: Asset, BPS Step, SL Long, TP Long, Total Amount, Deploy = 6
    // short: Asset, BPS Step, SL Short, TP Short, Total Amount, Deploy = 6

    // Shared cell heights for grid alignment
    // Row 1: label  = h-4 (text-2xs uppercase)
    // Row 2: input  = h-9 + mt-1.5
    // Row 3: pct buttons = h-6 + mt-1
    // Row 4: slider = h-4 + mt-1
    const cellLabel = 'h-4 flex items-center';
    const cellInput = 'mt-1.5';
    const cellPct = 'h-6 mt-1 flex items-center';
    const cellSlider = 'h-4 mt-1 flex items-center';

    const renderTotalAmountCol = () => (
        <div>
            <div className={cellLabel}>
                <label className="text-2xs text-muted-foreground uppercase flex items-center gap-1">
                    Margin
                    {availableBalance != null && (
                        <span className="text-muted-foreground font-normal normal-case">
                            · Max: ${fmt(availableBalance)}
                        </span>
                    )}
                </label>
            </div>
            <div className={cellInput}>
                <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                    <Input
                        type="number"
                        value={totalAmount}
                        onChange={(e) => setTotalAmount(e.target.value)}
                        placeholder="0.00"
                        className={`${inputClass} pl-6 ${availableBalance != null ? 'pr-14' : ''}`}
                    />
                    {availableBalance != null && (
                        <button
                            onClick={() => setTotalAmount(String(availableBalance))}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-2xs font-medium text-primary hover:text-primary transition-colors"
                        >
                            MAX
                        </button>
                    )}
                </div>
            </div>
            <div className={cellPct}>
                <span className="text-2xs text-muted-foreground">
                    {lev}x · Notional: ${fmt(notional)}
                </span>
            </div>
            <div className={cellSlider}>
                {availableBalance != null && availableBalance > 0 && (
                    <Slider
                        min={0}
                        max={availableBalance}
                        step={availableBalance * 0.01}
                        value={[margin]}
                        onValueChange={([v]) => setTotalAmount(v.toFixed(2))}
                        className="w-full"
                    />
                )}
            </div>
        </div>
    );

    return (
        <div className="p-4">
            {/* Header */}
            <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-3">
                    <div>
                        <h3 className="text-sm font-medium text-foreground">Grid Strategy</h3>
                        <p className="text-2xs text-muted-foreground">Automated grid of limit orders</p>
                    </div>
                    {/* Mode toggle */}
                    <div className="flex items-center bg-input rounded-lg p-0.5 ml-2">
                        {(['bps', 'range'] as const).map((m) => (
                            <button
                                key={m}
                                onClick={() => setMode(m)}
                                className={`px-3 py-1 text-2xs font-medium rounded-xl transition-colors ${mode === m
                                    ? 'bg-accent text-foreground'
                                    : 'text-muted-foreground hover:text-foreground'
                                    }`}
                            >
                                {m === 'bps' ? 'BPS' : 'Range'}
                            </button>
                        ))}
                    </div>
                    {/* Direction toggle */}
                    <div className="flex items-center bg-input rounded-lg p-0.5">
                        {(['long', 'chop', 'short'] as const).map((d) => (
                            <button
                                key={d}
                                onClick={() => setGridDirection(d)}
                                className={`px-3 py-1 text-2xs font-medium rounded-xl transition-colors ${gridDirection === d
                                    ? 'bg-accent text-foreground'
                                    : 'text-muted-foreground hover:text-foreground'
                                    }`}
                            >
                                {d === 'long' ? 'Long' : d === 'short' ? 'Short' : 'Chop'}
                            </button>
                        ))}
                    </div>
                    {/* Leverage */}
                    <div className="flex items-center gap-1.5 ml-1">
                        <span className="text-2xs text-muted-foreground">Lev</span>
                        <Input
                            type="number"
                            value={leverage}
                            onChange={(e) => setLeverage(e.target.value)}
                            min={1}
                            max={100}
                            className="h-7 w-14 text-xs text-center bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                        <span className="text-2xs text-muted-foreground">x</span>
                    </div>
                </div>
                <button
                    onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground"
                >
                    <X className="w-4 h-4" />
                </button>
            </div>

            {/* Inputs — all columns share fixed row heights for alignment */}
            {mode === 'bps' ? (
                <div className="grid grid-cols-6 gap-3">
                    {/* Asset */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Asset</label>
                        </div>
                        <div className={cellInput}>
                            <div className="flex items-center gap-2 px-3 h-9 bg-input border border-border rounded-lg">
                                {activeExchange?.logoFile && (
                                    <img src={activeExchange.logoFile} alt="" className="w-4 h-4 rounded-full" />
                                )}
                                <span className="text-sm font-medium">{asset}/USD</span>
                            </div>
                        </div>
                        <div className={cellPct} />
                        <div className={cellSlider} />
                    </div>

                    {/* BPS Step */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">BPS Step</label>
                        </div>
                        <div className={cellInput}>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">bps</span>
                                <Input
                                    type="number"
                                    value={bpsStep}
                                    onChange={(e) => setBpsStep(e.target.value)}
                                    placeholder="5"
                                    min={1}
                                    className={`${inputClass} pl-9`}
                                />
                            </div>
                        </div>
                        <div className={cellPct} />
                        <div className={cellSlider}>
                            <Slider
                                min={1}
                                max={50}
                                step={1}
                                value={[parseInt(bpsStep) || 5]}
                                onValueChange={([v]) => setBpsStep(String(v))}
                                className="w-full"
                            />
                        </div>
                    </div>

                    {/* SL & TP depend on direction */}
                    {gridDirection === 'chop' ? (
                        <>
                            {/* SL Long */}
                            <div>
                                <div className={cellLabel}>
                                    <label className="text-2xs text-muted-foreground uppercase">
                                        SL Long{' '}
                                        <span className="text-short">{fmtPct(pctFromPrice(slLong))}</span>
                                    </label>
                                </div>
                                <div className={cellInput}>
                                    <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                        <Input type="number" value={slLong} onChange={(e) => setSlLong(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                                    </div>
                                </div>
                                <div className={cellPct}>{renderPctButtons('low')}</div>
                                <div className={cellSlider}>
                                    {currentPrice > 0 && (
                                        <Slider min={currentPrice * 0.85} max={currentPrice} step={currentPrice * 0.001} value={[parseFloat(slLong) || currentPrice * 0.95]} onValueChange={([v]) => setSlLong(v.toFixed(2))} className="w-full" />
                                    )}
                                </div>
                            </div>

                            {/* SL Short */}
                            <div>
                                <div className={cellLabel}>
                                    <label className="text-2xs text-muted-foreground uppercase">
                                        SL Short{' '}
                                        <span className="text-short">{fmtPct(pctFromPrice(slShort))}</span>
                                    </label>
                                </div>
                                <div className={cellInput}>
                                    <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                        <Input type="number" value={slShort} onChange={(e) => setSlShort(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                                    </div>
                                </div>
                                <div className={cellPct}>{renderPctButtons('high')}</div>
                                <div className={cellSlider}>
                                    {currentPrice > 0 && (
                                        <Slider min={currentPrice} max={currentPrice * 1.15} step={currentPrice * 0.001} value={[parseFloat(slShort) || currentPrice * 1.05]} onValueChange={([v]) => setSlShort(v.toFixed(2))} className="w-full" />
                                    )}
                                </div>
                            </div>
                        </>
                    ) : gridDirection === 'long' ? (
                        <>
                            {/* SL Long */}
                            <div>
                                <div className={cellLabel}>
                                    <label className="text-2xs text-muted-foreground uppercase">
                                        SL Long{' '}
                                        <span className="text-short">{fmtPct(pctFromPrice(slLong))}</span>
                                    </label>
                                </div>
                                <div className={cellInput}>
                                    <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                        <Input type="number" value={slLong} onChange={(e) => setSlLong(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                                    </div>
                                </div>
                                <div className={cellPct}>{renderPctButtons('low')}</div>
                                <div className={cellSlider}>
                                    {currentPrice > 0 && (
                                        <Slider min={currentPrice * 0.85} max={currentPrice} step={currentPrice * 0.001} value={[parseFloat(slLong) || currentPrice * 0.95]} onValueChange={([v]) => setSlLong(v.toFixed(2))} className="w-full" />
                                    )}
                                </div>
                            </div>

                            {/* TP Long */}
                            <div>
                                <div className={cellLabel}>
                                    <label className="text-2xs text-muted-foreground uppercase">
                                        TP Long{' '}
                                        <span className="text-long">{fmtPct(pctFromPrice(tpLong))}</span>
                                    </label>
                                </div>
                                <div className={cellInput}>
                                    <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                        <Input type="number" value={tpLong} onChange={(e) => setTpLong(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                                    </div>
                                </div>
                                <div className={cellPct}>{renderTpPctButtons('long')}</div>
                                <div className={cellSlider}>
                                    {currentPrice > 0 && (
                                        <Slider min={currentPrice} max={currentPrice * 1.15} step={currentPrice * 0.001} value={[parseFloat(tpLong) || currentPrice * 1.05]} onValueChange={([v]) => setTpLong(v.toFixed(2))} className="w-full" />
                                    )}
                                </div>
                            </div>
                        </>
                    ) : (
                        <>
                            {/* SL Short */}
                            <div>
                                <div className={cellLabel}>
                                    <label className="text-2xs text-muted-foreground uppercase">
                                        SL Short{' '}
                                        <span className="text-short">{fmtPct(pctFromPrice(slShort))}</span>
                                    </label>
                                </div>
                                <div className={cellInput}>
                                    <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                        <Input type="number" value={slShort} onChange={(e) => setSlShort(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                                    </div>
                                </div>
                                <div className={cellPct}>{renderPctButtons('high')}</div>
                                <div className={cellSlider}>
                                    {currentPrice > 0 && (
                                        <Slider min={currentPrice} max={currentPrice * 1.15} step={currentPrice * 0.001} value={[parseFloat(slShort) || currentPrice * 1.05]} onValueChange={([v]) => setSlShort(v.toFixed(2))} className="w-full" />
                                    )}
                                </div>
                            </div>

                            {/* TP Short */}
                            <div>
                                <div className={cellLabel}>
                                    <label className="text-2xs text-muted-foreground uppercase">
                                        TP Short{' '}
                                        <span className="text-long">{fmtPct(pctFromPrice(tpShort))}</span>
                                    </label>
                                </div>
                                <div className={cellInput}>
                                    <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                        <Input type="number" value={tpShort} onChange={(e) => setTpShort(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                                    </div>
                                </div>
                                <div className={cellPct}>{renderTpPctButtons('short')}</div>
                                <div className={cellSlider}>
                                    {currentPrice > 0 && (
                                        <Slider min={currentPrice * 0.85} max={currentPrice} step={currentPrice * 0.001} value={[parseFloat(tpShort) || currentPrice * 0.95]} onValueChange={([v]) => setTpShort(v.toFixed(2))} className="w-full" />
                                    )}
                                </div>
                            </div>
                        </>
                    )}

                    {/* Margin */}
                    {renderTotalAmountCol()}

                    {/* Deploy */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                        </div>
                        <div className={cellInput}>
                            <Button
                                onClick={handleDeploy}
                                disabled={!isValid || isDeploying}
                                className="w-full h-9 bg-primary hover:bg-primary text-black text-sm font-medium disabled:bg-input disabled:text-muted-foreground"
                            >
                                {isDeploying ? 'Deploying...' : 'Deploy'}
                            </Button>
                        </div>
                        <div className={cellPct} />
                        <div className={cellSlider} />
                    </div>
                </div>
            ) : (
                <div className="grid grid-cols-6 gap-3">
                    {/* Asset */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Asset</label>
                        </div>
                        <div className={cellInput}>
                            <div className="flex items-center gap-2 px-3 h-9 bg-input border border-border rounded-lg">
                                {activeExchange?.logoFile && (
                                    <img src={activeExchange.logoFile} alt="" className="w-4 h-4 rounded-full" />
                                )}
                                <span className="text-sm font-medium">{asset}/USD</span>
                            </div>
                        </div>
                        <div className={cellPct} />
                        <div className={cellSlider} />
                    </div>

                    {/* Price Low */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">
                                Price Low{' '}
                                <span className="text-short">{fmtPct(pctFromPrice(priceLow))}</span>
                            </label>
                        </div>
                        <div className={cellInput}>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                <Input type="number" value={priceLow} onChange={(e) => setPriceLow(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                            </div>
                        </div>
                        <div className={cellPct}>{renderPctButtons('low')}</div>
                        <div className={cellSlider}>
                            {currentPrice > 0 && (
                                <Slider min={0} max={currentPrice} step={currentPrice * 0.001} value={[parseFloat(priceLow) || currentPrice * 0.95]} onValueChange={([v]) => setPriceLow(v.toFixed(2))} className="w-full" />
                            )}
                        </div>
                    </div>

                    {/* Price High */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">
                                Price High{' '}
                                <span className="text-long">{fmtPct(pctFromPrice(priceHigh))}</span>
                            </label>
                        </div>
                        <div className={cellInput}>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                                <Input type="number" value={priceHigh} onChange={(e) => setPriceHigh(e.target.value)} placeholder="0.00" className={`${inputClass} pl-6`} />
                            </div>
                        </div>
                        <div className={cellPct}>{renderPctButtons('high')}</div>
                        <div className={cellSlider}>
                            {currentPrice > 0 && (
                                <Slider min={currentPrice} max={currentPrice * 2} step={currentPrice * 0.001} value={[parseFloat(priceHigh) || currentPrice * 1.05]} onValueChange={([v]) => setPriceHigh(v.toFixed(2))} className="w-full" />
                            )}
                        </div>
                    </div>

                    {/* Grid Count */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Grid Count</label>
                        </div>
                        <div className={cellInput}>
                            <Input type="number" value={gridCount} onChange={(e) => setGridCount(e.target.value)} min={2} max={100} className={inputClass} />
                        </div>
                        <div className={cellPct} />
                        <div className={cellSlider}>
                            <Slider min={2} max={100} step={1} value={[parseInt(gridCount) || 10]} onValueChange={([v]) => setGridCount(String(v))} className="w-full" />
                        </div>
                    </div>

                    {/* Margin */}
                    {renderTotalAmountCol()}

                    {/* Deploy */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                        </div>
                        <div className={cellInput}>
                            <Button
                                onClick={handleDeploy}
                                disabled={!isValid || isDeploying}
                                className="w-full h-9 bg-primary hover:bg-primary text-black text-sm font-medium disabled:bg-input disabled:text-muted-foreground"
                            >
                                {isDeploying ? 'Deploying...' : 'Deploy'}
                            </Button>
                        </div>
                        <div className={cellPct} />
                        <div className={cellSlider} />
                    </div>
                </div>
            )}

            {/* Info row */}
            <div className="mt-2 px-1 text-2xs text-muted-foreground">
                {mode === 'bps' && currentPrice > 0 && (
                    <span>
                        Mid: ${fmt(currentPrice)}
                        {bpsInfo && (
                            <>
                                {gridDirection !== 'short' && <>{' · '}{bpsInfo.longsDown} longs ↓</>}
                                {gridDirection !== 'long' && <>{' · '}{bpsInfo.shortsUp} shorts ↑</>}
                                {' · '}{bpsInfo.total} grids{' · '}step ${fmt(bpsInfo.step)}
                                {margin > 0 && bpsInfo.total > 0 && (
                                    <>{' · '}${fmt(notional / bpsInfo.total)}/grid</>
                                )}
                            </>
                        )}
                    </span>
                )}
                {mode === 'range' && rangeInfo && (
                    <span>
                        Mid: ${fmt(rangeInfo.mid)}{' · '}Step: ${fmt(rangeInfo.step)}
                        {' · '}{rangeInfo.levels.filter(l => l.side === 'buy').length} buys ↓
                        {' · '}{rangeInfo.levels.filter(l => l.side === 'sell').length} sells ↑
                        {' · '}{rangeInfo.levels.length} active grids
                        {margin > 0 && rangeInfo.levels.length > 0 && (
                            <>{' · '}${fmt(notional / rangeInfo.levels.length)}/grid</>
                        )}
                    </span>
                )}
            </div>
        </div>
    );
};

export default GridConfigurator;
