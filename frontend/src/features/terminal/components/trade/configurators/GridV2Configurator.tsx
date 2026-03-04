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

interface GridV2ConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair?: string | null; lastPrice?: number };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
    onPreviewLines?: (lines: GridPreviewLine[]) => void;
    gridLineMoveRef?: React.MutableRefObject<((id: string, price: number) => void) | null>;
    streamConnected?: boolean;
}

type Mode = 'bps' | 'spread' | 'range';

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

const cellLabel = 'h-4 flex items-center';
const cellInput = 'mt-1.5';
const cellHint = 'h-6 mt-1 flex items-center';
const cellSlider = 'h-4 mt-1 flex items-center';

const GridV2Configurator = ({
    credentialId,
    activeTicker,
    activeExchange,
    onClose,
    onPreviewLines,
    gridLineMoveRef,
    streamConnected: _streamConnected = false,
}: GridV2ConfiguratorProps) => {
    const activePair =
        typeof activeTicker?.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';
    const asset = (activePair.includes('/') ? activePair.split('/')[0] : activePair.split('-')[0]) || 'BTC';
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const quoteAsset = ((pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase()) || 'USD';
    const marketSymbol = activePair.replace('/', '-').replace('-PERP', '');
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
    const [mode, setMode] = useState<Mode>('bps');
    const [marginStr, setMarginStr] = useState('');
    const [leverageStr, setLeverageStr] = useState('');
    const [maxLossPct, setMaxLossPct] = useState('10');

    // BPS mode
    const [bpsStep, setBpsStep] = useState('10');
    const [levelsPerSide, setLevelsPerSide] = useState('5');

    // Range mode
    const [priceLow, setPriceLow] = useState('');
    const [priceHigh, setPriceHigh] = useState('');
    const [gridCount, setGridCount] = useState('10');

    const [isDeploying, setIsDeploying] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // ── Init defaults ──────────────────────────────────────────────────
    const initializedRef = useRef(false);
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
        setPriceLow((currentPrice * 0.95).toFixed(2));
        setPriceHigh((currentPrice * 1.05).toFixed(2));
    }, [currentPrice]);

    // Default leverage from market rules
    const leverageInitRef = useRef(false);
    useEffect(() => {
        if (leverageInitRef.current) return;
        if (defaultMaxLev > 0) {
            leverageInitRef.current = true;
            setLeverageStr(String(Math.min(defaultMaxLev, 20)));
        }
    }, [defaultMaxLev]);

    // ── Parsed values ──────────────────────────────────────────────────
    const marginNum = parseFloat(marginStr) || 0;
    const leverageNum = parseFloat(leverageStr) || 1;
    const maxLossPctNum = parseFloat(maxLossPct) || 10;
    const bpsStepNum = parseFloat(bpsStep) || 0;
    const levelsPerSideNum = parseInt(levelsPerSide) || 5;
    const priceLowNum = parseFloat(priceLow) || 0;
    const priceHighNum = parseFloat(priceHigh) || 0;
    const gridCountNum = parseInt(gridCount) || 10;

    const notional = marginNum * leverageNum;
    const isSpreadMode = mode === 'spread';

    // ── Grid computation ───────────────────────────────────────────────
    const gridInfo = useMemo(() => {
        if (currentPrice <= 0) return null;

        if (isSpreadMode) {
            // Spread: 1 buy + 1 sell, no fixed grid
            const orderSize = currentPrice > 0 && notional > 0 ? notional / currentPrice / 2 : 0;
            const rounded = lotSize ? Math.floor(orderSize / lotSize) * lotSize : parseFloat(orderSize.toFixed(6));
            return {
                levels: [] as { price: number; side: 'buy' | 'sell' }[],
                totalLevels: 2,
                step: 0,
                orderSize: rounded,
                notionalPerGrid: notional / 2,
            };
        }

        if (mode === 'bps') {
            if (bpsStepNum <= 0 || levelsPerSideNum < 1) return null;
            const step = currentPrice * bpsStepNum / 10000;
            const totalLevels = levelsPerSideNum * 2;
            const levels: { price: number; side: 'buy' | 'sell' }[] = [];
            for (let i = 1; i <= levelsPerSideNum; i++) {
                levels.push({ price: currentPrice - step * i, side: 'buy' });
                levels.push({ price: currentPrice + step * i, side: 'sell' });
            }
            levels.sort((a, b) => a.price - b.price);
            const orderSize = currentPrice > 0 && notional > 0 ? notional / totalLevels / currentPrice : 0;
            const rounded = lotSize ? Math.floor(orderSize / lotSize) * lotSize : parseFloat(orderSize.toFixed(6));
            return {
                levels: levels.filter(l => l.price > 0),
                totalLevels,
                step,
                orderSize: rounded,
                notionalPerGrid: notional / totalLevels,
            };
        }

        // range
        if (priceLowNum <= 0 || priceHighNum <= 0 || priceLowNum >= priceHighNum || gridCountNum < 3) return null;
        const step = (priceHighNum - priceLowNum) / (gridCountNum - 1);
        const levels: { price: number; side: 'buy' | 'sell' }[] = [];
        for (let i = 0; i < gridCountNum; i++) {
            const p = priceLowNum + i * step;
            levels.push({ price: p, side: p < currentPrice ? 'buy' : 'sell' });
        }
        const activeLevels = levels.filter(l => Math.abs(l.price - currentPrice) > step * 0.1);
        const totalLevels = activeLevels.length || gridCountNum;
        const orderSize = currentPrice > 0 && notional > 0 ? notional / totalLevels / currentPrice : 0;
        const rounded = lotSize ? Math.floor(orderSize / lotSize) * lotSize : parseFloat(orderSize.toFixed(6));
        return {
            levels: activeLevels,
            totalLevels,
            step,
            orderSize: rounded,
            notionalPerGrid: notional / totalLevels,
        };
    }, [mode, isSpreadMode, currentPrice, bpsStepNum, levelsPerSideNum, priceLowNum, priceHighNum, gridCountNum, notional, lotSize]);

    const profitPerTrip = gridInfo && gridInfo.step > 0 && gridInfo.orderSize > 0
        ? gridInfo.step * gridInfo.orderSize
        : 0;

    const maxLossUsd = marginNum > 0 ? marginNum * maxLossPctNum / 100 : 0;

    // ── Chart preview lines ────────────────────────────────────────────
    useEffect(() => {
        if (!onPreviewLines || currentPrice <= 0) {
            onPreviewLines?.([]);
            return;
        }

        const lines: GridPreviewLine[] = [];

        if (!isSpreadMode && gridInfo && gridInfo.levels.length > 0) {
            gridInfo.levels.forEach((lvl, i) => {
                lines.push({
                    id: `grid-${lvl.side}-${i}`,
                    price: lvl.price,
                    label: lvl.side === 'buy' ? `B${i + 1}` : `S${i + 1}`,
                    color: lvl.side === 'buy' ? 'long' : 'short',
                });
            });

            if (mode === 'range') {
                lines.push({ id: 'range-low', price: priceLowNum, label: 'RANGE LOW', color: 'sl' });
                lines.push({ id: 'range-high', price: priceHighNum, label: 'RANGE HIGH', color: 'sl' });
            }
        }

        onPreviewLines(lines.filter(l => l.price > 0 && isFinite(l.price)));
        return () => { onPreviewLines([]); };
    }, [mode, isSpreadMode, gridInfo, currentPrice, priceLowNum, priceHighNum]);

    // ── Handle line drag from chart ────────────────────────────────────
    useEffect(() => {
        if (!gridLineMoveRef) return;
        const handler = (id: string, price: number) => {
            const val = price.toFixed(2);
            if (id === 'range-low') setPriceLow(val);
            else if (id === 'range-high') setPriceHigh(val);
        };
        gridLineMoveRef.current = handler;
        return () => { if (gridLineMoveRef.current === handler) gridLineMoveRef.current = null; };
    }, [gridLineMoveRef]);

    // ── Validation ─────────────────────────────────────────────────────
    const isValid = useMemo(() => {
        if (!credentialId || currentPrice <= 0 || marginNum <= 0) return false;
        if (gridInfo && gridInfo.orderSize <= 0) return false;
        if (isSpreadMode) return true;
        if (mode === 'bps') return bpsStepNum > 0 && levelsPerSideNum >= 1;
        return priceLowNum > 0 && priceHighNum > priceLowNum && gridCountNum >= 3;
    }, [credentialId, currentPrice, marginNum, gridInfo, isSpreadMode, mode, bpsStepNum, levelsPerSideNum, priceLowNum, priceHighNum, gridCountNum]);

    // ── Deploy ─────────────────────────────────────────────────────────
    const handleDeploy = async () => {
        if (!isValid || !gridInfo) return;
        setIsDeploying(true);
        setError(null);

        const exchangeSlug = activeExchange?.id || 'extended';

        const configPayload: Record<string, unknown> = {
            market: marketSymbol,
            order_size: String(gridInfo.orderSize),
            mode: isSpreadMode ? 'bps' : mode,
            post_only: true,
            cooldown_seconds: 2,
            ...(tickSize ? { tick_size: String(tickSize) } : {}),
            ...(marginNum > 0 ? { margin: String(marginNum), margin_stop_pct: maxLossPctNum } : {}),
        };

        if (isSpreadMode) {
            configPayload.spacing_bps = '-1';
            configPayload.levels_per_side = 1;
        } else if (mode === 'bps') {
            configPayload.spacing_bps = String(bpsStepNum);
            configPayload.levels_per_side = levelsPerSideNum;
        } else {
            configPayload.lower_price = String(priceLowNum);
            configPayload.upper_price = String(priceHighNum);
            configPayload.num_levels = gridCountNum;
        }

        try {
            await requestWithAuth<{ ok: boolean; message?: string }>('/api/v1/strategies/validate', {
                method: 'POST',
                body: { exchange_slug: exchangeSlug, strategy_type: 'grid_v2', credential_id: credentialId, config: configPayload },
            });

            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: {
                    name: `Grid ${isSpreadMode ? 'Spread' : 'V2'} ${marketSymbol}`,
                    exchange_slug: exchangeSlug,
                    credential_id: credentialId,
                    strategy_type: 'grid_v2',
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

    const pctFromPrice = (val: string) => {
        const v = parseFloat(val);
        if (!v || !currentPrice) return null;
        return ((v - currentPrice) / currentPrice) * 100;
    };
    const fmtPct = (pct: number | null) => {
        if (pct == null) return '';
        return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    };

    const renderPctButtons = (side: 'low' | 'high') => (
        <div className="flex gap-1">
            {pctButtons.map(p => (
                <button key={p} onClick={() => setPctRange(p, side)}
                    className="text-2xs text-muted-foreground hover:text-foreground px-1.5 py-0.5 rounded hover:bg-accent transition-colors">
                    {p}%
                </button>
            ))}
        </div>
    );

    // ── Render: margin column (shared across modes) ────────────────────
    const renderMarginCol = () => (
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
    );

    // ── Render: leverage column ────────────────────────────────────────
    const renderLeverageCol = () => (
        <div>
            <div className={cellLabel}>
                <label className="text-2xs text-muted-foreground uppercase">
                    Leverage
                    {marketRules?.maxLeverage && (
                        <span className="font-normal normal-case"> · max {marketRules.maxLeverage}x</span>
                    )}
                </label>
            </div>
            <div className={cellInput}>
                <div className="relative">
                    <Input type="number" value={leverageStr} onChange={e => setLeverageStr(e.target.value)}
                        placeholder="20" min={1} max={defaultMaxLev} className={inputClass} />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">x</span>
                </div>
            </div>
            <div className={cellHint}>
                {gridInfo && gridInfo.orderSize > 0 && (
                    <span className="text-2xs text-muted-foreground">
                        {gridInfo.orderSize} {asset}/order
                    </span>
                )}
            </div>
            <div className={cellSlider}>
                <Slider min={1} max={defaultMaxLev} step={1}
                    value={[leverageNum]} onValueChange={([v]) => setLeverageStr(String(v))} className="w-full" />
            </div>
        </div>
    );

    // ── Render: max loss column ────────────────────────────────────────
    const renderMaxLossCol = () => (
        <div>
            <div className={cellLabel}>
                <label className="text-2xs text-muted-foreground uppercase">Max Loss</label>
            </div>
            <div className={cellInput}>
                <div className="relative">
                    <Input type="number" value={maxLossPct} onChange={e => setMaxLossPct(e.target.value)}
                        placeholder="10" min={1} max={100} step="1" className={inputClass} />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">%</span>
                </div>
            </div>
            <div className={cellHint}>
                <span className="text-2xs text-muted-foreground">
                    {maxLossUsd > 0 ? `Stop at -$${fmt(maxLossUsd)}` : 'of margin'}
                </span>
            </div>
            <div className={cellSlider}>
                <Slider min={1} max={50} step={1}
                    value={[maxLossPctNum]} onValueChange={([v]) => setMaxLossPct(String(v))} className="w-full" />
            </div>
        </div>
    );

    // ── Render: deploy column ──────────────────────────────────────────
    const renderDeployCol = () => (
        <div>
            <div className={cellLabel}>
                <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
            </div>
            <div className={cellInput}>
                <Button onClick={handleDeploy} disabled={!isValid || isDeploying}
                    className={`w-full h-9 text-sm font-medium disabled:bg-input disabled:text-muted-foreground ${
                        isSpreadMode
                            ? 'bg-sky-500 hover:bg-sky-600 text-black'
                            : 'bg-primary hover:bg-primary text-black'
                    }`}>
                    {isDeploying ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Deploy'}
                </Button>
            </div>
            <div className={cellHint} />
            <div className={cellSlider} />
        </div>
    );

    return (
        <div className="p-4">
            {/* ── Header ─────────────────────────────────────────────── */}
            <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-3">
                    <div>
                        <h3 className="text-sm font-medium text-foreground">Grid Bot</h3>
                        <p className="text-2xs text-muted-foreground">
                            {isSpreadMode ? 'Spread capture — best bid/ask +1 tick' : 'Counter-orders on fills'}
                        </p>
                    </div>
                    {/* Mode toggle */}
                    <div className="flex items-center bg-input rounded-lg p-0.5 ml-2">
                        {(['bps', 'spread', 'range'] as const).map(m => (
                            <button key={m} onClick={() => setMode(m)}
                                className={`px-3 py-1 text-2xs font-medium rounded-xl transition-colors ${
                                    mode === m
                                        ? m === 'spread' ? 'bg-sky-500/20 text-sky-400' : 'bg-accent text-foreground'
                                        : 'text-muted-foreground hover:text-foreground'
                                }`}>
                                {m === 'bps' ? 'BPS' : m === 'spread' ? 'Spread' : 'Range'}
                            </button>
                        ))}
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

            {/* ── Inputs grid ────────────────────────────────────────── */}
            {isSpreadMode ? (
                /* Spread: Asset | Margin | Leverage | Max Loss | Deploy */
                <div className="grid grid-cols-5 gap-3">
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
                    {renderMarginCol()}
                    {renderLeverageCol()}
                    {renderMaxLossCol()}
                    {renderDeployCol()}
                </div>
            ) : mode === 'bps' ? (
                /* BPS: Asset | BPS Step | Levels/side | Margin | Leverage | Max Loss | Deploy */
                <div className="grid grid-cols-7 gap-3">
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

                    {/* BPS Step */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Step (bps)</label>
                        </div>
                        <div className={cellInput}>
                            <div className="relative">
                                <Input type="number" value={bpsStep} onChange={e => setBpsStep(e.target.value)}
                                    placeholder="10" min={1} className={inputClass} />
                            </div>
                        </div>
                        <div className={cellHint}>
                            {gridInfo && gridInfo.step > 0 && (
                                <span className="text-2xs text-muted-foreground">${fmt(gridInfo.step)}/step</span>
                            )}
                        </div>
                        <div className={cellSlider}>
                            <Slider min={1} max={100} step={1} value={[bpsStepNum || 10]}
                                onValueChange={([v]) => setBpsStep(String(v))} className="w-full" />
                        </div>
                    </div>

                    {/* Levels/side */}
                    <div>
                        <div className={cellLabel}>
                            <label className="text-2xs text-muted-foreground uppercase">Levels/side</label>
                        </div>
                        <div className={cellInput}>
                            <Input type="number" value={levelsPerSide} onChange={e => setLevelsPerSide(e.target.value)}
                                placeholder="5" min={1} max={50} className={inputClass} />
                        </div>
                        <div className={cellHint}>
                            {gridInfo && (
                                <span className="text-2xs text-muted-foreground">
                                    {gridInfo.totalLevels} total
                                </span>
                            )}
                        </div>
                        <div className={cellSlider}>
                            <Slider min={1} max={20} step={1} value={[levelsPerSideNum]}
                                onValueChange={([v]) => setLevelsPerSide(String(v))} className="w-full" />
                        </div>
                    </div>

                    {renderMarginCol()}
                    {renderLeverageCol()}
                    {renderMaxLossCol()}
                    {renderDeployCol()}
                </div>
            ) : (
                /* Range: Asset | Price Low | Price High | Grids | Margin | Leverage | Max Loss | Deploy */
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

                    {/* Price Low */}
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
                        <div className={cellHint}>{renderPctButtons('low')}</div>
                        <div className={cellSlider}>
                            {currentPrice > 0 && (
                                <Slider min={currentPrice * 0.8} max={currentPrice} step={currentPrice * 0.001}
                                    value={[priceLowNum || currentPrice * 0.95]}
                                    onValueChange={([v]) => setPriceLow(v.toFixed(2))} className="w-full" />
                            )}
                        </div>
                    </div>

                    {/* Price High */}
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
                        <div className={cellHint}>{renderPctButtons('high')}</div>
                        <div className={cellSlider}>
                            {currentPrice > 0 && (
                                <Slider min={currentPrice} max={currentPrice * 1.2} step={currentPrice * 0.001}
                                    value={[priceHighNum || currentPrice * 1.05]}
                                    onValueChange={([v]) => setPriceHigh(v.toFixed(2))} className="w-full" />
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
                                min={3} max={100} className={inputClass} />
                        </div>
                        <div className={cellHint} />
                        <div className={cellSlider}>
                            <Slider min={3} max={50} step={1} value={[gridCountNum]}
                                onValueChange={([v]) => setGridCount(String(v))} className="w-full" />
                        </div>
                    </div>

                    {renderMarginCol()}
                    {renderLeverageCol()}
                    {renderMaxLossCol()}
                    {renderDeployCol()}
                </div>
            )}

            {/* ── Info row ───────────────────────────────────────────── */}
            <div className="mt-2 px-1 text-2xs text-muted-foreground">
                {currentPrice > 0 && gridInfo && (
                    <span>
                        Mid: ${fmt(currentPrice)}
                        {isSpreadMode ? (
                            <>
                                {' · '}1 buy + 1 sell at best ±1 tick · always maker
                                {gridInfo.orderSize > 0 && <>{' · '}{gridInfo.orderSize} {asset}/order</>}
                            </>
                        ) : (
                            <>
                                {gridInfo.levels.filter(l => l.side === 'buy').length > 0 && (
                                    <>{' · '}{gridInfo.levels.filter(l => l.side === 'buy').length} buys</>
                                )}
                                {gridInfo.levels.filter(l => l.side === 'sell').length > 0 && (
                                    <>{' · '}{gridInfo.levels.filter(l => l.side === 'sell').length} sells</>
                                )}
                                {gridInfo.step > 0 && <>{' · '}step ${fmt(gridInfo.step)}</>}
                                {gridInfo.orderSize > 0 && <>{' · '}{gridInfo.orderSize} {asset}/order</>}
                                {gridInfo.notionalPerGrid > 0 && <>{' · '}${fmt(gridInfo.notionalPerGrid)}/grid</>}
                                {profitPerTrip > 0 && <>{' · '}<span className="text-emerald-400">${fmt(profitPerTrip)}/trip</span></>}
                            </>
                        )}
                    </span>
                )}
            </div>

            {!credentialId && (
                <p className="mt-2 text-2xs text-amber-400">Connect exchange credentials to deploy</p>
            )}
        </div>
    );
};

export default GridV2Configurator;
