import { useState, useMemo, useEffect, useRef } from 'react';
import { Loader2, X, ChevronDown, ChevronUp } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { ExtendedDatafeed } from '../../../datafeed/Datafeed';
import type { Orderbook } from '../../../datafeed/types';
import type { ExchangeAccount } from '../../../types/types';
import type { ExchangeMarketsResponse } from '../../../types/market';
import { getMarketRules, findMarketBySymbol, normalizeSymbolKey, parseNumberSafe } from '../../../utils/marketMeta';
import { truncateToDecimals } from '../../../utils/format';
import { fetchWithAuth, requestWithAuth } from '../../../utils/requestWithAuth';
import type { GridPreviewLine } from './GridConfigurator';

interface SpreadGridConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair?: string | null; lastPrice?: number };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
    onPreviewLines?: (lines: GridPreviewLine[]) => void;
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

type SpacingMode = 'bba' | 'fixed';

const inputClass =
    'h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none';

const cellLabel = 'h-4 flex items-center';
const cellInput = 'mt-1.5';
const cellHint = 'h-6 mt-1 flex items-center';
const cellSlider = 'h-4 mt-1 flex items-center';

const SpreadGridConfigurator = ({
    credentialId,
    activeTicker,
    activeExchange,
    onClose,
    onPreviewLines,
}: SpreadGridConfiguratorProps) => {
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

    const bestBid = orderbookData?.bids?.[0]?.price ?? 0;
    const bestAsk = orderbookData?.asks?.[0]?.price ?? 0;
    const midPrice = useMemo(() => {
        if (bestAsk > 0 && bestBid > 0) return (bestAsk + bestBid) / 2;
        return 0;
    }, [bestAsk, bestBid]);

    const currentPrice = midPrice || fallbackPrice;
    const spread = bestAsk > 0 && bestBid > 0 ? bestAsk - bestBid : 0;
    const spreadBps = currentPrice > 0 && spread > 0 ? (spread / currentPrice) * 10000 : 0;

    // ── Market info ────────────────────────────────────────────────────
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

    const marketInfo = useMemo(() => {
        const items = marketsQuery.data?.items || [];
        const found = findMarketBySymbol(items, normalizeSymbolKey(marketSymbol), asset, 'USD');
        if (!found) return { lotSize: null, tickSize: null, minOrderSize: null, assetPrecision: 6 };
        const lotSize = parseNumberSafe(found.lot_size ?? found.order_size_step ?? null);
        const tickSize = parseNumberSafe(found.tick_size ?? null);
        const minOrderSize = parseNumberSafe(found.min_order_size ?? null);
        const rules = getMarketRules(found);
        const assetPrecision = rules.assetPrecision ?? 6;
        return {
            lotSize: lotSize && lotSize > 0 ? lotSize : null,
            tickSize: tickSize && tickSize > 0 ? tickSize : null,
            minOrderSize: minOrderSize && minOrderSize > 0 ? minOrderSize : null,
            assetPrecision,
        };
    }, [marketsQuery.data, marketSymbol, asset]);

    const { lotSize, assetPrecision } = marketInfo;

    const defaultMaxLev = marketRules?.maxLeverage ?? 20;

    /** Round qty down to lot_size step, or truncate to assetPrecision */
    const roundQty = (raw: number): number => {
        if (raw <= 0) return 0;
        if (lotSize && lotSize > 0) return Math.floor(raw / lotSize) * lotSize;
        return truncateToDecimals(raw, assetPrecision);
    };

    /** Format qty for display using assetPrecision */
    const fmtQty = (qty: number): string => {
        if (qty <= 0) return '0';
        return qty.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: assetPrecision });
    };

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
        refetchInterval: 15_000,
    });

    const availableBalance = useMemo(() => {
        const balances = snapshotQuery.data?.balances;
        if (!balances) return null;
        const matching = balances.filter(b => b.asset.toUpperCase() === quoteAsset);
        const total = matching.reduce((acc, b) => acc + parseFloat(String(b.available ?? b.total)), 0);
        return total > 0 ? total : null;
    }, [snapshotQuery.data, quoteAsset]);

    // ── State ──────────────────────────────────────────────────────────
    const [spacingMode, setSpacingMode] = useState<SpacingMode>('bba');
    const [orderSizeUsdStr, setOrderSizeUsdStr] = useState('');   // notional USD per order
    const [spacingBpsStr, setSpacingBpsStr] = useState('20');
    const [resetThresholdStr, setResetThresholdStr] = useState('20');
    const [maxInvUsdStr, setMaxInvUsdStr] = useState('');         // max inventory in USD
    const [stopLossStr, setStopLossStr] = useState('50');
    const [leverageStr, setLeverageStr] = useState('');
    const [marginStr, setMarginStr] = useState('');

    // Phase 2 fields
    const [chaseOnFill, setChaseOnFill] = useState(true);
    const [maxResetsStr, setMaxResetsStr] = useState('5');
    const [minSpreadTicksStr, setMinSpreadTicksStr] = useState('1');
    const [closeOnStop, setCloseOnStop] = useState(true);
    const [unwindMode, setUnwindMode] = useState<'MARKET' | 'AGGRESSIVE_LIMIT'>('MARKET');

    const [showAdvanced, setShowAdvanced] = useState(false);
    const [isDeploying, setIsDeploying] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // ── Init defaults ──────────────────────────────────────────────────
    const leverageInitRef = useRef(false);
    useEffect(() => {
        if (leverageInitRef.current) return;
        if (defaultMaxLev > 0) {
            leverageInitRef.current = true;
            setLeverageStr(String(defaultMaxLev));
        }
    }, [defaultMaxLev]);

    // Auto-compute order size from margin + leverage
    const marginNum = parseFloat(marginStr) || 0;
    const leverageNum = parseFloat(leverageStr) || 1;
    const notional = marginNum * leverageNum;

    // Order size: user types USD notional, we convert to qty for API
    const orderSizeUsdNum = parseFloat(orderSizeUsdStr) || 0;

    // Auto order size from margin (fallback when user hasn't typed)
    const autoOrderSizeUsd = useMemo(() => {
        if (notional <= 0) return 0;
        return notional / 2;  // half notional per side
    }, [notional]);

    const effectiveOrderSizeUsd = orderSizeUsdNum > 0 ? orderSizeUsdNum : autoOrderSizeUsd;
    const effectiveOrderSizeQty = useMemo(() => {
        if (currentPrice <= 0 || effectiveOrderSizeUsd <= 0) return 0;
        return roundQty(effectiveOrderSizeUsd / currentPrice);
    }, [currentPrice, effectiveOrderSizeUsd, lotSize, assetPrecision]);

    // Max inventory: user types USD, convert to qty for API
    const maxInvUsdNum = parseFloat(maxInvUsdStr) || 0;
    const maxInventoryQty = useMemo(() => {
        if (currentPrice <= 0 || maxInvUsdNum <= 0) return 0;
        return roundQty(maxInvUsdNum / currentPrice);
    }, [currentPrice, maxInvUsdNum, lotSize, assetPrecision]);

    const spacingBpsNum = parseFloat(spacingBpsStr) || 20;
    const resetThresholdNum = parseFloat(resetThresholdStr) || 20;
    const stopLossNum = parseFloat(stopLossStr) || 50;
    const maxResetsNum = parseInt(maxResetsStr) || 5;
    const minSpreadTicksNum = parseInt(minSpreadTicksStr) ?? 1;

    // Effective spacing_bps for API
    const effectiveSpacingBps = spacingMode === 'bba' ? -1 : spacingBpsNum;

    // ── Preview lines ──────────────────────────────────────────────────
    useEffect(() => {
        if (!onPreviewLines || currentPrice <= 0) {
            onPreviewLines?.([]);
            return;
        }

        const lines: GridPreviewLine[] = [];

        if (spacingMode === 'bba') {
            if (bestBid > 0) lines.push({ id: 'sg-buy', price: bestBid, label: 'BUY (BBA)', color: 'long' });
            if (bestAsk > 0) lines.push({ id: 'sg-sell', price: bestAsk, label: 'SELL (BBA)', color: 'short' });
        } else {
            const offset = currentPrice * spacingBpsNum / 10000;
            const buyPrice = currentPrice - offset;
            const sellPrice = currentPrice + offset;
            if (buyPrice > 0) lines.push({ id: 'sg-buy', price: buyPrice, label: `BUY -${spacingBpsNum}bps`, color: 'long' });
            if (sellPrice > 0) lines.push({ id: 'sg-sell', price: sellPrice, label: `SELL +${spacingBpsNum}bps`, color: 'short' });
        }

        onPreviewLines(lines.filter(l => l.price > 0 && isFinite(l.price)));
        return () => { onPreviewLines([]); };
    }, [spacingMode, spacingBpsNum, currentPrice, bestBid, bestAsk]);

    // ── Validation ─────────────────────────────────────────────────────
    const validationErrors = useMemo(() => {
        const errors: string[] = [];
        if (!credentialId) errors.push('Connect exchange credentials');
        if (currentPrice <= 0) errors.push('Waiting for market price');
        if (effectiveOrderSizeQty <= 0) errors.push('Order size must be positive');
        const minSize = marketInfo.minOrderSize ?? lotSize;
        if (minSize && effectiveOrderSizeQty > 0 && effectiveOrderSizeQty < minSize)
            errors.push(`Order size below exchange minimum (${fmtQty(minSize)} ${asset})`);
        if (maxInvUsdNum > 0 && maxInventoryQty <= effectiveOrderSizeQty) errors.push('Max inventory must be greater than order size');
        if (maxInvUsdNum <= 0) errors.push('Max inventory must be positive');
        if (stopLossNum <= 0) errors.push('Stop loss must be positive');
        if (spacingMode === 'fixed' && spacingBpsNum <= 0) errors.push('Spacing must be positive');
        if (spacingMode === 'fixed' && resetThresholdNum <= spacingBpsNum)
            errors.push('Reset threshold must be greater than spacing');
        if (maxResetsNum < 1) errors.push('Max resets/min must be at least 1');
        if (isNaN(minSpreadTicksNum) || minSpreadTicksNum < 0) errors.push('Min spread ticks must be >= 0');
        return errors;
    }, [credentialId, currentPrice, effectiveOrderSizeQty, lotSize, maxInvUsdNum, maxInventoryQty,
        stopLossNum, spacingMode, spacingBpsNum, resetThresholdNum,
        maxResetsNum, minSpreadTicksNum]);

    const isValid = validationErrors.length === 0;

    // ── Deploy ─────────────────────────────────────────────────────────
    const handleDeploy = async () => {
        if (!isValid) return;
        setIsDeploying(true);
        setError(null);

        const exchangeSlug = activeExchange?.id || 'extended';

        const configPayload: Record<string, unknown> = {
            market: marketSymbol,
            order_size: String(effectiveOrderSizeQty),
            spacing_bps: String(effectiveSpacingBps),
            reset_threshold_bps: String(resetThresholdNum),
            min_spread_ticks: minSpreadTicksNum,
            chase_on_fill: chaseOnFill,
            max_inventory: String(maxInventoryQty),
            session_stop_loss_usd: String(stopLossNum),
            max_resets_per_minute: maxResetsNum,
            close_on_stop: closeOnStop,
            unwind_mode: unwindMode,
        };

        try {
            await requestWithAuth<{ ok: boolean; message?: string }>('/api/v1/strategies/validate', {
                method: 'POST',
                body: { exchange_slug: exchangeSlug, strategy_type: 'spread_grid', credential_id: credentialId, config: configPayload },
            });

            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: {
                    name: `Spread Grid ${marketSymbol}`,
                    exchange_slug: exchangeSlug,
                    credential_id: credentialId,
                    strategy_type: 'spread_grid',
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
    const fmt4 = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 });

    return (
        <div className="p-4">
            {/* ── Header ─────────────────────────────────────────────── */}
            <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-3">
                    <div>
                        <h3 className="text-sm font-medium text-foreground">Spread Grid</h3>
                        <p className="text-2xs text-muted-foreground">
                            {spacingMode === 'bba'
                                ? 'Join best bid/ask — requotes on BBO change'
                                : `Fixed offset ±${spacingBpsNum}bps from mid`}
                        </p>
                    </div>
                    {/* Mode toggle */}
                    <div className="flex items-center bg-input rounded-lg p-0.5 ml-2">
                        {(['bba', 'fixed'] as const).map(m => (
                            <button key={m} onClick={() => setSpacingMode(m)}
                                className={`px-3 py-1 text-2xs font-medium rounded-xl transition-colors ${
                                    spacingMode === m
                                        ? m === 'bba' ? 'bg-sky-500/20 text-sky-400' : 'bg-accent text-foreground'
                                        : 'text-muted-foreground hover:text-foreground'
                                }`}>
                                {m === 'bba' ? 'Join BBA' : 'Fixed BPS'}
                            </button>
                        ))}
                    </div>
                </div>
                <button onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground">
                    <X className="w-4 h-4" />
                </button>
            </div>

            {validationErrors.length > 0 && !isDeploying && (
                <div className="mb-3 px-3 py-2 text-xs text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-lg">
                    {validationErrors.map((e, i) => <div key={i}>{e}</div>)}
                </div>
            )}

            {error && (
                <div className="mb-3 px-3 py-2 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg">{error}</div>
            )}

            {/* ── Main inputs grid ──────────────────────────────────── */}
            <div className={`grid gap-3 ${spacingMode === 'fixed' ? 'grid-cols-8' : 'grid-cols-7'}`}>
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
                        {currentPrice > 0 && <span className="text-2xs text-muted-foreground">{fmt(currentPrice)} USD</span>}
                    </div>
                    <div className={cellSlider}>
                        {spreadBps > 0 && <span className="text-2xs text-muted-foreground">spread {spreadBps.toFixed(1)}bps</span>}
                    </div>
                </div>

                {/* Spacing BPS (only in fixed mode) */}
                {spacingMode === 'fixed' && (
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Spacing (bps)</label>
                        </div>
                        <div className={cellInput}>
                            <Input type="number" value={spacingBpsStr} onChange={e => setSpacingBpsStr(e.target.value)}
                                placeholder="20" min={1} className={inputClass} />
                        </div>
                        <div className={cellHint}>
                            {currentPrice > 0 && spacingBpsNum > 0 && (
                                <span className="text-2xs text-muted-foreground">
                                    ±{fmt(currentPrice * spacingBpsNum / 10000)} USD
                                </span>
                            )}
                        </div>
                        <div className={cellSlider}>
                            <Slider min={1} max={100} step={1} value={[spacingBpsNum || 20]}
                                onValueChange={([v]) => setSpacingBpsStr(String(v))} className="w-full" />
                        </div>
                    </div>
                )}

                {/* Order Size (USD notional) */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">Order Size</label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">USD</span>
                            <Input type="number" value={orderSizeUsdStr || (autoOrderSizeUsd > 0 ? String(Math.round(autoOrderSizeUsd)) : '')}
                                onChange={e => setOrderSizeUsdStr(e.target.value)}
                                placeholder={autoOrderSizeUsd > 0 ? String(Math.round(autoOrderSizeUsd)) : '100'}
                                className={`${inputClass} pl-10`} />
                        </div>
                    </div>
                    <div className={cellHint}>
                        {effectiveOrderSizeQty > 0 && (
                            <span className="text-2xs text-muted-foreground">
                                {fmtQty(effectiveOrderSizeQty)} {asset}
                            </span>
                        )}
                    </div>
                    <div className={cellSlider} />
                </div>

                {/* Margin */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase flex items-center gap-1">
                            Margin
                            {availableBalance != null && (
                                <span className="text-muted-foreground font-normal normal-case">· {fmt(availableBalance)} USD</span>
                            )}
                        </label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">USD</span>
                            <Input type="number" value={marginStr} onChange={e => setMarginStr(e.target.value)}
                                placeholder="0.00" className={`${inputClass} pl-10 ${availableBalance != null ? 'pr-14' : ''}`} />
                            {availableBalance != null && (
                                <button onClick={() => setMarginStr(String(availableBalance))}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 text-2xs font-medium text-primary hover:text-primary transition-colors">
                                    MAX
                                </button>
                            )}
                        </div>
                    </div>
                    <div className={cellHint}>
                        <div className="flex items-center gap-1">
                            {[5, 10, 20, defaultMaxLev].filter((v, i, a) => a.indexOf(v) === i && v <= defaultMaxLev).map(lev => (
                                <button key={lev}
                                    onClick={() => setLeverageStr(String(lev))}
                                    className={`px-1.5 py-0 text-2xs rounded transition-colors cursor-pointer ${
                                        leverageNum === lev
                                            ? 'bg-accent text-foreground'
                                            : 'text-muted-foreground hover:text-foreground'
                                    }`}>
                                    {lev}x
                                </button>
                            ))}
                            <span className="text-2xs text-muted-foreground ml-1">{fmt(notional)} USD</span>
                        </div>
                    </div>
                    <div className={cellSlider}>
                        {availableBalance != null && availableBalance > 0 && (
                            <Slider min={0} max={availableBalance} step={availableBalance * 0.01}
                                value={[marginNum]} onValueChange={([v]) => setMarginStr(v.toFixed(2))} className="w-full" />
                        )}
                    </div>
                </div>

                {/* Max Inventory (USD) */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">Max Inv</label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">USD</span>
                            <Input type="number" value={maxInvUsdStr} onChange={e => setMaxInvUsdStr(e.target.value)}
                                placeholder="5000" min={0} className={`${inputClass} pl-10`} />
                        </div>
                    </div>
                    <div className={cellHint}>
                        {maxInventoryQty > 0 && (
                            <span className="text-2xs text-muted-foreground">
                                {fmtQty(maxInventoryQty)} {asset}
                            </span>
                        )}
                    </div>
                    <div className={cellSlider} />
                </div>

                {/* Stop Loss */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase">Stop Loss</label>
                    </div>
                    <div className={cellInput}>
                        <div className="relative">
                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">USD</span>
                            <Input type="number" value={stopLossStr} onChange={e => setStopLossStr(e.target.value)}
                                placeholder="50" min={1} className={`${inputClass} pl-10`} />
                        </div>
                    </div>
                    <div className={cellHint}>
                        <div className="flex items-center gap-1">
                            {[5, 10, 25, 50].map(pct => (
                                <button key={pct}
                                    onClick={() => marginNum > 0 && setStopLossStr(String(Math.round(marginNum * pct / 100)))}
                                    className={`px-1.5 py-0 text-2xs rounded transition-colors ${
                                        marginNum > 0 && stopLossNum === Math.round(marginNum * pct / 100)
                                            ? 'bg-accent text-foreground'
                                            : 'text-muted-foreground hover:text-foreground'
                                    } ${marginNum <= 0 ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}>
                                    {pct}%
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className={cellSlider}>
                        <Slider min={10} max={Math.max(500, marginNum)} step={10} value={[stopLossNum]}
                            onValueChange={([v]) => setStopLossStr(String(v))} className="w-full" />
                    </div>
                </div>

                {/* Deploy */}
                <div>
                    <div className={cellLabel}>
                        <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                    </div>
                    <div className={cellInput}>
                        <Button onClick={handleDeploy} disabled={!isValid || isDeploying}
                            className={`w-full h-9 text-sm font-medium disabled:bg-input disabled:text-muted-foreground ${
                                spacingMode === 'bba'
                                    ? 'bg-sky-500 hover:bg-sky-600 text-black'
                                    : 'bg-primary hover:bg-primary text-black'
                            }`}>
                            {isDeploying ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Deploy'}
                        </Button>
                    </div>
                    <div className={cellHint} />
                    <div className={cellSlider} />
                </div>
            </div>

            {/* ── Advanced toggle ────────────────────────────────────── */}
            <button
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="mt-3 flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground transition-colors"
            >
                {showAdvanced ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                Advanced
            </button>

            {showAdvanced && (
                <div className="mt-2 grid grid-cols-7 gap-3 pt-2 border-t border-border">
                    {/* Reset Threshold */}
                    {spacingMode === 'fixed' && (
                        <div>
                            <div className={cellLabel}>
                                <label className="text-2xs text-muted-foreground uppercase">Reset (bps)</label>
                            </div>
                            <div className={cellInput}>
                                <Input type="number" value={resetThresholdStr} onChange={e => setResetThresholdStr(e.target.value)}
                                    placeholder="20" min={1} className={inputClass} />
                            </div>
                            <div className={cellHint}>
                                <span className="text-2xs text-muted-foreground">drift threshold</span>
                            </div>
                        </div>
                    )}

                    {/* Max Resets/min */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Max Resets/m</label>
                        </div>
                        <div className={cellInput}>
                            <Input type="number" value={maxResetsStr} onChange={e => setMaxResetsStr(e.target.value)}
                                placeholder="5" min={1} max={20} className={inputClass} />
                        </div>
                        <div className={cellHint}>
                            <span className="text-2xs text-muted-foreground">whipsaw limit</span>
                        </div>
                    </div>

                    {/* Min Spread Ticks (STP) */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase" title="Self-Trade Prevention: minimum tick gap between your own buy and sell orders to avoid trading against yourself">STP Ticks</label>
                        </div>
                        <div className={cellInput}>
                            <Input type="number" value={minSpreadTicksStr} onChange={e => setMinSpreadTicksStr(e.target.value)}
                                placeholder="1" min={0} max={10} className={inputClass} />
                        </div>
                        <div className={cellHint}>
                            <span className="text-2xs text-muted-foreground">prevents self-trading</span>
                        </div>
                    </div>

                    {/* Chase on Fill toggle */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase" title="When at max inventory, moves exit order to best price (BBO) to close position faster instead of waiting at the original level">Chase Fills</label>
                        </div>
                        <div className={cellInput}>
                            <button onClick={() => setChaseOnFill(!chaseOnFill)}
                                className={`w-full h-9 text-sm rounded-lg border transition-colors ${
                                    chaseOnFill
                                        ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-400'
                                        : 'bg-input border-border text-muted-foreground'
                                }`}>
                                {chaseOnFill ? 'ON' : 'OFF'}
                            </button>
                        </div>
                        <div className={cellHint}>
                            <span className="text-2xs text-muted-foreground">chase exit to BBO at max inv</span>
                        </div>
                    </div>

                    {/* Unwind Mode */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Unwind</label>
                        </div>
                        <div className={cellInput}>
                            <div className="flex items-center bg-input rounded-lg p-0.5 h-9">
                                {(['MARKET', 'AGGRESSIVE_LIMIT'] as const).map(m => (
                                    <button key={m} onClick={() => setUnwindMode(m)}
                                        className={`flex-1 px-1 py-1 text-2xs font-medium rounded-xl transition-colors ${
                                            unwindMode === m
                                                ? 'bg-accent text-foreground'
                                                : 'text-muted-foreground hover:text-foreground'
                                        }`}>
                                        {m === 'MARKET' ? 'Market' : 'Limit'}
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className={cellHint}>
                            <span className="text-2xs text-muted-foreground">on reset/stop</span>
                        </div>
                    </div>

                    {/* Close on Stop */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Close on Stop</label>
                        </div>
                        <div className={cellInput}>
                            <button onClick={() => setCloseOnStop(!closeOnStop)}
                                className={`w-full h-9 text-sm rounded-lg border transition-colors ${
                                    closeOnStop
                                        ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-400'
                                        : 'bg-input border-border text-muted-foreground'
                                }`}>
                                {closeOnStop ? 'ON' : 'OFF'}
                            </button>
                        </div>
                        <div className={cellHint}>
                            <span className="text-2xs text-muted-foreground">unwind on stop</span>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Info row ───────────────────────────────────────────── */}
            <div className="mt-2 px-1 text-2xs text-muted-foreground">
                {currentPrice > 0 && (
                    <span>
                        Mid: {fmt(currentPrice)}
                        {bestBid > 0 && <>{' · '}Bid: {fmt4(bestBid)}</>}
                        {bestAsk > 0 && <>{' · '}Ask: {fmt4(bestAsk)}</>}
                        {spreadBps > 0 && <>{' · '}Spread: {spreadBps.toFixed(1)}bps</>}
                        {effectiveOrderSizeQty > 0 && <>{' · '}{fmtQty(effectiveOrderSizeQty)} {asset}/order ({fmt(effectiveOrderSizeUsd)} USD)</>}
                        {spacingMode === 'bba' && <>{' · '}<span className="text-sky-400">Join BBA</span></>}
                        {chaseOnFill && <>{' · '}<span className="text-emerald-400">chase</span></>}
                    </span>
                )}
            </div>

            {!credentialId && (
                <p className="mt-2 text-2xs text-amber-400">Connect exchange credentials to deploy</p>
            )}
        </div>
    );
};

export default SpreadGridConfigurator;
