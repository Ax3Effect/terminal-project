import { useState, useMemo, useEffect, useRef } from 'react';
import { Loader2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { ExtendedDatafeed } from '../../../datafeed/Datafeed';
import type { Orderbook } from '../../../datafeed/types';
import type { ExchangeAccount } from '../../../types/types';
import type { ExchangeMarketsResponse } from '../../../types/market';
import { resolveQuoteBalanceFromSnapshot } from '../../../utils/balanceGroups';
import { getMarketRules, findMarketBySymbol, normalizeSymbolKey } from '../../../utils/marketMeta';
import { fetchWithAuth, requestWithAuth } from '../../../utils/requestWithAuth';
import type { GridPreviewLine } from './GridConfigurator';

interface RangeGridConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair?: string | null; lastPrice?: number };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
    onPreviewLines?: (lines: GridPreviewLine[]) => void;
    gridLineMoveRef?: React.MutableRefObject<((id: string, price: number) => void) | null>;
    getVisiblePriceRangeRef?: React.MutableRefObject<(() => { min: number; max: number } | null) | null>;
    initialConfig?: Record<string, unknown> | null;
    streamConnected?: boolean;
}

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

type RangeMode = 'long' | 'range' | 'short';

const cellLabel = 'h-4 flex items-center';
const cellInput = 'mt-1.5';
const cellHint = 'h-6 mt-1 flex items-center';
const cellSlider = 'h-4 mt-1 flex items-center';

const RangeGridConfigurator = ({
    credentialId,
    activeTicker,
    activeExchange,
    onClose,
    onPreviewLines,
    gridLineMoveRef,
    getVisiblePriceRangeRef,
    initialConfig,
    streamConnected: _streamConnected = false,
}: RangeGridConfiguratorProps) => {
    const activePair =
        typeof activeTicker?.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const asset = (activePair.includes('/') ? activePair.split('/')[0] : activePair.split('-')[0]) || 'BTC';
    const marketSymbol = activePair.replace('/', '-').replace('-PERP', '');
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const quoteAsset = ((pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase()) || 'USD';
    const fallbackPrice = activeTicker?.lastPrice ?? 0;

    // ── Orderbook mid price (real-time) ────────────────────────────────
    const [orderbookData, setOrderbookData] = useState<Orderbook | null>(null);

    useEffect(() => {
        if (!activeExchange?.id) return;
        const symbol = activePair.replace('/', '-').replace('-PERP', '');
        setOrderbookData(null);

        const subUid = ExtendedDatafeed.subscribeOrderbook(activeExchange.id, symbol, (data: Orderbook) => {
            setOrderbookData(data);
        });

        return () => { if (subUid) ExtendedDatafeed.unsubscribe(activeExchange.id, subUid); };
    }, [activeExchange?.id, activePair]);

    const midPrice = useMemo(() => {
        if (!orderbookData) return 0;
        const ask = orderbookData.asks.length > 0 ? orderbookData.asks[0].price : 0;
        const bid = orderbookData.bids.length > 0 ? orderbookData.bids[0].price : 0;
        if (ask > 0 && bid > 0) return (ask + bid) / 2;
        return 0;
    }, [orderbookData]);

    const currentPrice = midPrice || fallbackPrice;

    // ── Market info (max leverage, tick size, lot size) ────────────────
    const marketsQuery = useQuery<ExchangeMarketsResponse, Error>({
        queryKey: ['exchange-markets', activeExchange?.id],
        queryFn: () => ExtendedDatafeed.getExchangeMarkets(activeExchange!.id),
        enabled: Boolean(activeExchange?.id),
        staleTime: 60_000,
    });

    const marketRules = useMemo(() => {
        const items = marketsQuery.data?.items || [];
        const found = findMarketBySymbol(items, normalizeSymbolKey(marketSymbol), asset, 'USD');
        return found ? getMarketRules(found) : null;
    }, [marketsQuery.data, marketSymbol, asset]);

    const tickSize = useMemo(() => {
        const items = marketsQuery.data?.items || [];
        const found = findMarketBySymbol(items, normalizeSymbolKey(marketSymbol), asset, 'USD');
        if (!found?.tick_size) return null;
        const v = Number(found.tick_size);
        return Number.isFinite(v) && v > 0 ? v : null;
    }, [marketsQuery.data, marketSymbol, asset]);

    const lotSize = useMemo(() => {
        const items = marketsQuery.data?.items || [];
        const found = findMarketBySymbol(items, normalizeSymbolKey(marketSymbol), asset, 'USD');
        const v = Number(found?.lot_size ?? found?.min_order_size ?? 0);
        return Number.isFinite(v) && v > 0 ? v : null;
    }, [marketsQuery.data, marketSymbol, asset]);

    const defaultMaxLev = marketRules?.maxLeverage ?? 20;

    // ── Balance ────────────────────────────────────────────────────────
    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${credentialId}/snapshot`);
            if (!data.ok && data.is_temporary) throw new Error(data.reason || 'snapshot_unavailable');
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

    // ── State ──────────────────────────────────────────────────────────
    const [rangeMode, setRangeMode] = useState<RangeMode>('range');
    const [marginStr, setMarginStr] = useState('');
    const [leverageStr, setLeverageStr] = useState('');
    const [priceLow, setPriceLow] = useState('');
    const [priceHigh, setPriceHigh] = useState('');
    const [slLow, setSlLow] = useState('');
    const [slHigh, setSlHigh] = useState('');
    const [gridCount, setGridCount] = useState('11');
    const [isDeploying, setIsDeploying] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // ── Apply repeat config ──────────────────────────────────────────
    const repeatAppliedRef = useRef(false);
    useEffect(() => {
        if (repeatAppliedRef.current || !initialConfig) return;
        repeatAppliedRef.current = true;
        const cfg = initialConfig;
        if (cfg.direction) setRangeMode(String(cfg.direction).toLowerCase() as RangeMode);
        if (cfg.margin != null) setMarginStr(String(cfg.margin));
        if (cfg.lower_price != null) setPriceLow(String(cfg.lower_price));
        if (cfg.upper_price != null) setPriceHigh(String(cfg.upper_price));
        if (cfg.stop_loss_lower != null) setSlLow(String(cfg.stop_loss_lower));
        if (cfg.stop_loss_upper != null) setSlHigh(String(cfg.stop_loss_upper));
        if (cfg.num_levels != null) setGridCount(String(cfg.num_levels));
        if (cfg.leverage != null) setLeverageStr(String(cfg.leverage));
    }, [initialConfig]);

    // ── Init defaults ──────────────────────────────────────────────────
    const initializedRef = useRef(!!initialConfig);
    const lastPairRef = useRef(activePair);
    useEffect(() => {
        if (lastPairRef.current !== activePair) {
            lastPairRef.current = activePair;
            initializedRef.current = false;
        }
    }, [activePair]);

    useEffect(() => {
        if (initializedRef.current || currentPrice <= 0) return;
        initializedRef.current = true;
        const visibleRange = getVisiblePriceRangeRef?.current?.() ?? null;
        if (visibleRange) {
            const span = visibleRange.max - visibleRange.min;
            const slMargin = span * 0.15;
            setPriceLow(visibleRange.min.toFixed(2));
            setPriceHigh(visibleRange.max.toFixed(2));
            setSlLow((visibleRange.min - slMargin).toFixed(2));
            setSlHigh((visibleRange.max + slMargin).toFixed(2));
        } else {
            setPriceLow((currentPrice * 0.95).toFixed(2));
            setPriceHigh((currentPrice * 1.05).toFixed(2));
            setSlLow((currentPrice * 0.90).toFixed(2));
            setSlHigh((currentPrice * 1.10).toFixed(2));
        }
    }, [currentPrice]);

    const leverageInitRef = useRef(!!(initialConfig?.leverage));
    useEffect(() => {
        if (leverageInitRef.current) return;
        if (defaultMaxLev > 0) {
            leverageInitRef.current = true;
            setLeverageStr(String(defaultMaxLev));
        }
    }, [defaultMaxLev]);

    // ── Parsed values ──────────────────────────────────────────────────
    const marginNum = parseFloat(marginStr) || 0;
    const leverageNum = parseFloat(leverageStr) || 1;
    const priceLowNum = parseFloat(priceLow) || 0;
    const priceHighNum = parseFloat(priceHigh) || 0;
    const slLowNum = parseFloat(slLow) || 0;
    const slHighNum = parseFloat(slHigh) || 0;
    const gridCountNum = parseInt(gridCount) || 11;

    const notional = marginNum * leverageNum;

    // ── Grid computation ───────────────────────────────────────────────
    const gridInfo = useMemo(() => {
        if (currentPrice <= 0 || priceLowNum <= 0 || priceHighNum <= 0 || priceLowNum >= priceHighNum || gridCountNum < 3)
            return null;

        const step = (priceHighNum - priceLowNum) / (gridCountNum - 1);
        const levels: { price: number; side: 'buy' | 'sell' }[] = [];
        for (let i = 0; i < gridCountNum; i++) {
            const p = priceLowNum + i * step;
            const side: 'buy' | 'sell' = rangeMode === 'long' ? 'buy' : rangeMode === 'short' ? 'sell' : (p < currentPrice ? 'buy' : 'sell');
            levels.push({ price: p, side });
        }
        const orderSize = currentPrice > 0 && notional > 0
            ? notional / gridCountNum / currentPrice
            : 0;
        const rounded = lotSize
            ? Math.floor(orderSize / lotSize) * lotSize
            : parseFloat(orderSize.toFixed(6));
        return {
            levels,
            totalLevels: gridCountNum,
            step,
            orderSize: rounded,
            notionalPerGrid: notional / gridCountNum,
        };
    }, [currentPrice, priceLowNum, priceHighNum, gridCountNum, notional, lotSize, rangeMode]);

    const profitPerTrip = gridInfo && gridInfo.step > 0 && gridInfo.orderSize > 0
        ? gridInfo.step * gridInfo.orderSize
        : 0;

    // ── Chart preview lines ────────────────────────────────────────────
    useEffect(() => {
        if (!onPreviewLines || currentPrice <= 0) {
            onPreviewLines?.([]);
            return;
        }

        const lines: GridPreviewLine[] = [];

        if (gridInfo && gridInfo.levels.length > 0) {
            gridInfo.levels.forEach((lvl, i) => {
                lines.push({
                    id: `grid-${lvl.side}-${i}`,
                    price: lvl.price,
                    label: lvl.side === 'buy' ? `B${i + 1}` : `S${i + 1}`,
                    color: lvl.side === 'buy' ? 'long' : 'short',
                });
            });
        }

        // Range boundaries
        if (priceLowNum > 0) lines.push({ id: 'range-low', price: priceLowNum, label: 'RANGE LOW', color: 'tp' });
        if (priceHighNum > 0) lines.push({ id: 'range-high', price: priceHighNum, label: 'RANGE HIGH', color: 'tp' });

        // Stop loss lines
        if (slLowNum > 0) lines.push({ id: 'sl-low', price: slLowNum, label: 'SL LOW', color: 'sl' });
        if (slHighNum > 0) lines.push({ id: 'sl-high', price: slHighNum, label: 'SL HIGH', color: 'sl' });

        onPreviewLines(lines.filter(l => l.price > 0 && isFinite(l.price)));
        return () => { onPreviewLines([]); };
    }, [gridInfo, currentPrice, priceLowNum, priceHighNum, slLowNum, slHighNum]);

    // ── Handle line drag from chart ────────────────────────────────────
    useEffect(() => {
        if (!gridLineMoveRef) return;
        const handler = (id: string, price: number) => {
            const val = price.toFixed(2);
            if (id === 'range-low') setPriceLow(val);
            else if (id === 'range-high') setPriceHigh(val);
            else if (id === 'sl-low') setSlLow(val);
            else if (id === 'sl-high') setSlHigh(val);
        };
        gridLineMoveRef.current = handler;
        return () => { if (gridLineMoveRef.current === handler) gridLineMoveRef.current = null; };
    }, [gridLineMoveRef]);

    // ── Validation ─────────────────────────────────────────────────────
    const isValid = useMemo(() => {
        if (!credentialId || currentPrice <= 0 || marginNum <= 0) return false;
        if (gridInfo && gridInfo.orderSize <= 0) return false;
        if (priceLowNum <= 0 || priceHighNum <= priceLowNum || gridCountNum < 3) return false;
        if (slLowNum > 0 && slLowNum >= priceLowNum) return false;
        if (slHighNum > 0 && slHighNum <= priceHighNum) return false;
        return true;
    }, [credentialId, currentPrice, marginNum, gridInfo, priceLowNum, priceHighNum, gridCountNum, slLowNum, slHighNum]);

    // ── Deploy ─────────────────────────────────────────────────────────
    const handleDeploy = async () => {
        if (!isValid || !gridInfo) return;
        setIsDeploying(true);
        setError(null);

        const exchangeSlug = activeExchange?.id || 'extended';

        const configPayload: Record<string, unknown> = {
            market: marketSymbol,
            order_size: String(gridInfo.orderSize),
            lower_price: String(priceLowNum),
            upper_price: String(priceHighNum),
            num_levels: gridCountNum,
            post_only: true,
            cooldown_seconds: 2,
            ...(tickSize ? { tick_size: String(tickSize) } : {}),
            ...(marginNum > 0 ? { margin: String(marginNum) } : {}),
            ...(slLowNum > 0 ? { stop_loss_lower: String(slLowNum) } : {}),
            ...(slHighNum > 0 ? { stop_loss_upper: String(slHighNum) } : {}),
            direction: rangeMode.toUpperCase(),
        };

        try {
            await requestWithAuth<{ ok: boolean; message?: string }>('/api/v1/strategies/validate', {
                method: 'POST',
                body: { exchange_slug: exchangeSlug, strategy_type: 'range_grid', credential_id: credentialId, config: configPayload },
            });

            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: {
                    name: `Range Grid ${marketSymbol}`,
                    exchange_slug: exchangeSlug,
                    credential_id: credentialId,
                    strategy_type: 'range_grid',
                    config: configPayload,
                },
            });

            await requestWithAuth(`/api/v1/strategies/${strategy.id}/start`, { method: 'POST' });
            window.dispatchEvent(new CustomEvent('strategy-deployed'));
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Deploy failed');
        } finally {
            setIsDeploying(false);
        }
    };

    // ── Helpers ─────────────────────────────────────────────────────────
    const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

    const setPctRange = (pct: number, side: 'low' | 'high') => {
        if (currentPrice <= 0) return;
        if (side === 'low') setPriceLow((currentPrice * (1 - pct / 100)).toFixed(2));
        else setPriceHigh((currentPrice * (1 + pct / 100)).toFixed(2));
    };

    const setPctSl = (pct: number, side: 'low' | 'high') => {
        if (currentPrice <= 0) return;
        if (side === 'low') setSlLow((currentPrice * (1 - pct / 100)).toFixed(2));
        else setSlHigh((currentPrice * (1 + pct / 100)).toFixed(2));
    };

    const pctFromPrice = (val: string) => {
        const v = parseFloat(val);
        if (!v || !currentPrice) return null;
        return ((v - currentPrice) / currentPrice) * 100;
    };
    const fmtPct = (pct: number | null) => {
        if (pct == null) return '';
        return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    };

    const renderPctButtons = (setter: (pct: number, side: 'low' | 'high') => void, side: 'low' | 'high') => (
        <div className="flex gap-1">
            {pctButtons.map(p => (
                <button key={p} onClick={() => setter(p, side)}
                    className="text-2xs text-muted-foreground hover:text-foreground px-1.5 py-0.5 rounded hover:bg-accent transition-colors">
                    {p}%
                </button>
            ))}
        </div>
    );

    return (
        <div className="p-4">
            {/* ── Header ─────────────────────────────────────────────── */}
            <div className="flex items-center justify-between mb-3">
                <div>
                    <h3 className="text-sm font-medium text-foreground">Range Grid</h3>
                    <div className="flex items-center gap-2 mt-1">
                        <div className="flex items-center bg-input rounded-lg p-0.5">
                            {(['long', 'range', 'short'] as const).map(m => (
                                <button key={m} onClick={() => setRangeMode(m)}
                                    className={`px-3 py-1 text-2xs font-medium rounded-xl transition-colors ${
                                        rangeMode === m
                                            ? m === 'long' ? 'bg-emerald-500/20 text-emerald-400'
                                            : m === 'short' ? 'bg-red-500/20 text-red-400'
                                            : 'bg-accent text-foreground'
                                            : 'text-muted-foreground hover:text-foreground'
                                    }`}>
                                    {m === 'long' ? 'Long' : m === 'range' ? 'Range' : 'Short'}
                                </button>
                            ))}
                        </div>
                        <span className="text-2xs text-muted-foreground">
                            {rangeMode === 'long'
                                ? 'Only buys — profit when price bounces up'
                                : rangeMode === 'short'
                                ? 'Only sells — profit when price bounces down'
                                : 'Buys below + sells above — profit from any bounce'}
                        </span>
                    </div>
                </div>
                <button onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground">
                    <X className="w-4 h-4" />
                </button>
            </div>

            {error && (
                <div className="mb-3 px-3 py-2 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg">{error}</div>
            )}

            {/* ── Inputs grid (8 cols) ──────────────────────────────── */}
            <div className="grid grid-cols-8 gap-3">
                {/* Asset */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">Asset</label>
                    </div>
                    <div className={cellInput}>
                        <div className="flex items-center gap-2 px-3 h-9 bg-input border border-border rounded-lg">
                            {activeExchange?.logoFile && <img src={activeExchange.logoFile} alt="" className="w-4 h-4 rounded-full" />}
                            <span className="text-sm font-medium">{asset}/USD</span>
                        </div>
                    </div>
                    <div className={cellHint}>
                        {currentPrice > 0 && <span className="text-2xs text-muted-foreground">${fmt(currentPrice)}</span>}
                    </div>
                    <div className={cellSlider} />
                </div>

                {/* Range Low */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">
                            Range Low <span className="text-short">{fmtPct(pctFromPrice(priceLow))}</span>
                        </label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                            <Input type="number" value={priceLow} onChange={e => setPriceLow(e.target.value)}
                                placeholder="0.00" className={`${inputClass} pl-6`} />
                        </div>
                    </div>
                    <div className={cellHint}>{renderPctButtons(setPctRange, 'low')}</div>
                    <div className={cellSlider}>
                        {currentPrice > 0 && (
                            <Slider min={currentPrice * 0.8} max={currentPrice} step={currentPrice * 0.001}
                                value={[priceLowNum || currentPrice * 0.95]}
                                onValueChange={([v]) => setPriceLow(v.toFixed(2))} className="w-full" />
                        )}
                    </div>
                </div>

                {/* Range High */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">
                            Range High <span className="text-long">{fmtPct(pctFromPrice(priceHigh))}</span>
                        </label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                            <Input type="number" value={priceHigh} onChange={e => setPriceHigh(e.target.value)}
                                placeholder="0.00" className={`${inputClass} pl-6`} />
                        </div>
                    </div>
                    <div className={cellHint}>{renderPctButtons(setPctRange, 'high')}</div>
                    <div className={cellSlider}>
                        {currentPrice > 0 && (
                            <Slider min={currentPrice} max={currentPrice * 1.2} step={currentPrice * 0.001}
                                value={[priceHighNum || currentPrice * 1.05]}
                                onValueChange={([v]) => setPriceHigh(v.toFixed(2))} className="w-full" />
                        )}
                    </div>
                </div>

                {/* SL Low */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">
                            SL Low <span className="text-short">{fmtPct(pctFromPrice(slLow))}</span>
                        </label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                            <Input type="number" value={slLow} onChange={e => setSlLow(e.target.value)}
                                placeholder="0.00" className={`${inputClass} pl-6`} />
                        </div>
                    </div>
                    <div className={cellHint}>{renderPctButtons(setPctSl, 'low')}</div>
                    <div className={cellSlider}>
                        {currentPrice > 0 && (
                            <Slider min={currentPrice * 0.7} max={currentPrice * 0.95} step={currentPrice * 0.001}
                                value={[slLowNum || currentPrice * 0.90]}
                                onValueChange={([v]) => setSlLow(v.toFixed(2))} className="w-full" />
                        )}
                    </div>
                </div>

                {/* SL High */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">
                            SL High <span className="text-long">{fmtPct(pctFromPrice(slHigh))}</span>
                        </label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                            <Input type="number" value={slHigh} onChange={e => setSlHigh(e.target.value)}
                                placeholder="0.00" className={`${inputClass} pl-6`} />
                        </div>
                    </div>
                    <div className={cellHint}>{renderPctButtons(setPctSl, 'high')}</div>
                    <div className={cellSlider}>
                        {currentPrice > 0 && (
                            <Slider min={currentPrice * 1.05} max={currentPrice * 1.3} step={currentPrice * 0.001}
                                value={[slHighNum || currentPrice * 1.10]}
                                onValueChange={([v]) => setSlHigh(v.toFixed(2))} className="w-full" />
                        )}
                    </div>
                </div>

                {/* Grid Count */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">Grids</label>
                    </div>
                    <div className={cellInput}>
                        <Input type="number" value={gridCount} onChange={e => setGridCount(e.target.value)}
                            min={3} max={50} className={inputClass} />
                    </div>
                    <div className={cellHint}>
                        {gridInfo && gridInfo.orderSize > 0 && (
                            <span className="text-2xs text-muted-foreground">{gridInfo.orderSize} {asset}/order</span>
                        )}
                    </div>
                    <div className={cellSlider}>
                        <Slider min={3} max={50} step={1} value={[gridCountNum]}
                            onValueChange={([v]) => setGridCount(String(v))} className="w-full" />
                    </div>
                </div>

                {/* Margin */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase flex items-center gap-1">
                            Margin
                            {availableBalance != null && (
                                <span className="text-muted-foreground font-normal normal-case">· ${fmt(availableBalance)}</span>
                            )}
                        </label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                            <Input type="number" value={marginStr} onChange={e => setMarginStr(e.target.value)}
                                placeholder="0.00" className={`${inputClass} pl-6 ${availableBalance != null ? 'pr-14' : ''}`} />
                            {availableBalance != null && (
                                <button onClick={() => setMarginStr(String(availableBalance))}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 text-2xs font-medium text-primary hover:text-primary transition-colors">
                                    MAX
                                </button>
                            )}
                        </div>
                    </div>
                    <div className={cellHint}>
                        <span className="text-2xs text-muted-foreground">
                            {leverageNum}x · ${fmt(notional)} notional
                        </span>
                    </div>
                    <div className={cellSlider}>
                        {availableBalance != null && availableBalance > 0 && (
                            <Slider min={0} max={availableBalance} step={availableBalance * 0.01}
                                value={[marginNum]} onValueChange={([v]) => setMarginStr(v.toFixed(2))} className="w-full" />
                        )}
                    </div>
                </div>

                {/* Deploy */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                    </div>
                    <div className={cellInput}>
                        <Button onClick={handleDeploy} disabled={!isValid || isDeploying}
                            className="w-full h-9 text-sm font-medium disabled:bg-input disabled:text-muted-foreground bg-primary hover:bg-primary text-black">
                            {isDeploying ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Deploy'}
                        </Button>
                    </div>
                    <div className={cellHint} />
                    <div className={cellSlider} />
                </div>
            </div>

            {/* ── Info row ───────────────────────────────────────────── */}
            <div className="mt-2 px-1 text-2xs text-muted-foreground">
                {currentPrice > 0 && gridInfo && (
                    <span>
                        Mid: ${fmt(currentPrice)}
                        {gridInfo.levels.filter(l => l.side === 'buy').length > 0 && (
                            <>{' · '}{gridInfo.levels.filter(l => l.side === 'buy').length} buys</>
                        )}
                        {gridInfo.levels.filter(l => l.side === 'sell').length > 0 && (
                            <>{' · '}{gridInfo.levels.filter(l => l.side === 'sell').length} sells</>
                        )}
                        {gridInfo.step > 0 && <>{' · '}step ${fmt(gridInfo.step)}</>}
                        {gridInfo.notionalPerGrid > 0 && <>{' · '}${fmt(gridInfo.notionalPerGrid)}/grid</>}
                        {profitPerTrip > 0 && <>{' · '}<span className="text-emerald-400">${fmt(profitPerTrip)}/trip</span></>}
                    </span>
                )}
            </div>

            {!credentialId && (
                <p className="mt-2 text-2xs text-amber-400">Connect exchange credentials to deploy</p>
            )}
        </div>
    );
};

export default RangeGridConfigurator;
