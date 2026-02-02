import { useState, useEffect, useCallback, useTransition, useRef } from 'react';
import { Info, AlertTriangle } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { TickerRow } from '../../data/constants';
import type { ExchangeAccount } from '../../types/types';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';

interface TradeOrderFormProps {
    activeTicker?: TickerRow;
    activeExchange?: ExchangeAccount;
    selectedCredentialId?: string | null;
    orderbookPrice?: { price: number; ts: number } | null;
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
}

interface MarketInfo {
    symbol: string;
    raw?: Record<string, any>;
}

interface MarketsResponse {
    items: MarketInfo[];
}

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = {
        Accept: 'application/json',
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
    if (!response.ok) {
        throw new Error(`Request failed with ${response.status}`);
    }
    return response.json() as Promise<T>;
};

const requestWithAuth = async <T,>(
    path: string,
    options: { method?: 'DELETE' | 'GET' | 'HEAD' | 'OPTIONS' | 'PATCH' | 'POST' | 'PUT'; body?: unknown } = {},
): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: options.method ?? 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = {
        Accept: 'application/json',
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (options.body) {
        headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${OpenAPI.BASE}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (!response.ok) {
        throw new Error(`Request failed with ${response.status}`);
    }
    return response.json() as Promise<T>;
};

const TradeOrderForm = ({
    activeTicker,
    activeExchange,
    selectedCredentialId,
    orderbookPrice,
}: TradeOrderFormProps) => {
    const queryClient = useQueryClient();
    // State
    const [marginMode, setMarginMode] = useState<'CROSS' | 'ISOLATED'>('CROSS');
    const [leverage, setLeverage] = useState(20);
    const [orderType, setOrderType] = useState('LIMIT');
    const [amountMode, setAmountMode] = useState<'USD' | 'ASSET'>('ASSET'); // Default to Asset (BTC)
    const [price, setPrice] = useState('');
    const [amount, setAmount] = useState('');
    const [sliderVal, setSliderVal] = useState(0);
    const lastAmountSource = useRef<'input' | 'slider' | null>(null);
    const [, startTransition] = useTransition();
    const [isLeverageModalOpen, setIsLeverageModalOpen] = useState(false);

    // Advanced Checks
    const [reduceOnly, setReduceOnly] = useState(false);
    const [postOnly, setPostOnly] = useState(false);
    const [tpSl, setTpSl] = useState(false);

    // TP/SL Values
    const [tpPrice, setTpPrice] = useState('');
    const [slPrice, setSlPrice] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState<string | null>(null);
    const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', selectedCredentialId],
        queryFn: () => fetchWithAuth(`/api/v1/accounts/${selectedCredentialId}/snapshot`),
        enabled: Boolean(selectedCredentialId),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    const marketsQuery = useQuery<MarketsResponse, Error>({
        queryKey: ['terminal', 'markets', activeExchange?.id ?? ''],
        queryFn: () => fetchWithAuth(`/api/v1/exchanges/${activeExchange?.id}/markets`),
        enabled: Boolean(activeExchange?.id),
        staleTime: 60_000,
    });

    if (!activeTicker || !activeExchange) {
        return (
            <div className="h-full w-full flex items-center justify-center text-2xs text-muted-foreground bg-card border border-border rounded-xl">
                Market data unavailable.
            </div>
        );
    }

    const toNumber = (value: number | string | undefined): number => {
        if (value === undefined) return 0;
        if (typeof value === 'number') return value;
        const cleaned = value.replace(/[$,]/g, '');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : 0;
    };

    const parseNumberSafe = (value: number | string | undefined): number | null => {
        if (value === undefined) return null;
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        const cleaned = value.replace(/[$,]/g, '');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : null;
    };

    // Derived Data
    // Extract base asset from pair like "BTC/USD-PERP" -> "BTC"
    const asset = activeTicker.pair.split('/')[0];
    const marketSymbol = activeTicker.pair.replace('/', '-').replace('-PERP', '');
    const fallbackBalance = parseFloat(
        (activeExchange.balance || '$0').replace(/,/g, '').replace('$', ''),
    );
    const snapshotBalances = snapshotQuery.data?.ok ? snapshotQuery.data.balances || [] : [];
    const availableBalance = snapshotBalances.reduce(
        (acc, bal) => acc + toNumber(bal.available ?? bal.total),
        0,
    );
    const totalBalance = snapshotBalances.reduce(
        (acc, bal) => acc + toNumber(bal.total),
        0,
    );
    const balance =
        snapshotQuery.data?.ok
            ? (availableBalance > 0 ? availableBalance : totalBalance)
            : fallbackBalance;

    const marketRules = (() => {
        const items = marketsQuery.data?.items || [];
        const entry = items.find(item => item.symbol === marketSymbol);
        if (!entry) return null;
        const raw = entry.raw || {};
        const trading =
            (raw.trading_config as Record<string, unknown> | undefined) ||
            (raw.tradingConfig as Record<string, unknown> | undefined) ||
            {};
        const assetPrecision =
            (raw.asset_precision as number | undefined) ??
            (raw.assetPrecision as number | undefined) ??
            null;
        const minOrderSize =
            (trading.min_order_size as string | number | undefined) ??
            (trading.minOrderSize as string | number | undefined) ??
            null;
        const minOrderSizeChange =
            (trading.min_order_size_change as string | number | undefined) ??
            (trading.minOrderSizeChange as string | number | undefined) ??
            null;
        return {
            assetPrecision: assetPrecision === null ? null : Number(assetPrecision),
            minOrderSize,
            minOrderSizeChange,
        };
    })();

    // Calculations
    const currentPrice = parseFloat(activeTicker.price.replace(/,/g, ''));
    // Strip commas from price state before parsing
    const executionPrice = orderType === 'MARKET' ? currentPrice : (parseFloat(price.replace(/,/g, '')) || currentPrice);

    const calculateOrderValue = () => {
        // Strip commas from amount state before parsing
        const amt = parseFloat(amount.replace(/,/g, '')) || 0;
        if (amountMode === 'USD') return amt;
        return amt * executionPrice;
    };

    const orderValue = calculateOrderValue();
    const marginRequired = orderValue / leverage;
    const estFees = orderValue * 0.0005;

    // Validation
    const isOverBalance = marginRequired + estFees > balance;
    const availableAfter = balance - marginRequired - estFees;

    // Liquidation Price Calculation (simplified)
    // For LONG: Liq Price = Entry * (1 - 1/leverage + maintenance margin)
    // For SHORT: Liq Price = Entry * (1 + 1/leverage - maintenance margin)
    const maintenanceMargin = 0.005; // 0.5% maintenance margin
    const liqPriceLong = executionPrice * (1 - (1 / leverage) + maintenanceMargin);
    const liqPriceShort = executionPrice * (1 + (1 / leverage) - maintenanceMargin);

    // Slider Logic
    useEffect(() => {
        if (sliderVal === 0) {
            if (lastAmountSource.current === 'slider') {
                startTransition(() => {
                    setAmount('0');
                });
            }
            return;
        }
        const maxOrderValue = balance * leverage * 0.99;
        const targetOrderValue = maxOrderValue * (sliderVal / 100);

        if (amountMode === 'USD') {
            startTransition(() => {
                setAmount(formatInput(targetOrderValue.toFixed(2)));
            });
        } else {
            startTransition(() => {
                setAmount(formatInput((targetOrderValue / executionPrice).toFixed(6)));
            });
        }
    }, [sliderVal, marginMode, leverage, balance, amountMode, executionPrice, startTransition]);

    // Helper: Clean and format number with commas
    const formatInput = (val: string) => {
        // 1. Clean: remove all non-numeric chars except dot
        const clean = val.replace(/[^0-9.]/g, '');
        if (clean === '') return '';

        // 2. Prevent multiple dots
        const parts = clean.split('.');
        if (parts.length > 2) return val; // basic safeguard, return prev val or ignore? simplified: use first split

        // 3. Format Integer part with commas
        const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');

        // 4. Return formatted
        return parts.length > 1 ? `${intPart}.${parts[1]}` : intPart;
    };

    // Apply orderbook price click
    useEffect(() => {
        if (orderbookPrice != null) {
            setOrderType('LIMIT');
            setPrice(formatInput(orderbookPrice.price.toString()));
        }
    }, [orderbookPrice]);

    const handlePriceChange = (val: string) => {
        setPrice(formatInput(val));
    };

    const handleAmountChange = (val: string) => {
        lastAmountSource.current = 'input';
        setAmount(formatInput(val));
        setSliderVal(0);
    };

    const handleSubmitOrder = async (side: 'buy' | 'sell') => {
        setSubmitError(null);
        setSubmitSuccess(null);

        if (!selectedCredentialId) {
            setSubmitError('Connect an API key to place orders.');
            return;
        }
        if (activeExchange.id !== 'extended') {
            setSubmitError('Order placement is only supported on Extended for now.');
            return;
        }
        if (orderType === 'PRO') {
            setSubmitError('Stop orders are not supported yet.');
            return;
        }
        if (tpSl) {
            setSubmitError('TP/SL is not supported yet.');
            return;
        }

        const amountValue = parseFloat(amount.replace(/,/g, ''));
        if (!amountValue || amountValue <= 0) {
            setSubmitError('Enter a valid amount.');
            return;
        }

        const market = activeTicker.pair.replace('/', '-').replace('-PERP', '');
        const orderTypeValue = orderType === 'MARKET' ? 'market' : 'limit';
        const priceValue =
            orderTypeValue === 'market'
                ? undefined
                : parseFloat(price.replace(/,/g, '')) || undefined;
        if (orderTypeValue === 'limit' && (!priceValue || priceValue <= 0)) {
            setSubmitError('Enter a valid price.');
            return;
        }
        const sizeValue =
            amountMode === 'USD' ? amountValue / executionPrice : amountValue;

        const normalizeSize = (value: number) => {
            if (!marketRules) return { size: value, error: null as string | null };
            let adjusted = value;
            const step = parseNumberSafe(marketRules.minOrderSizeChange ?? undefined);
            if (step && step > 0) {
                adjusted = Math.floor(adjusted / step + 1e-12) * step;
            }
            const precision = marketRules.assetPrecision;
            if (typeof precision === 'number' && Number.isFinite(precision)) {
                const factor = 10 ** precision;
                adjusted = Math.floor(adjusted * factor + 1e-12) / factor;
            }
            const minSize = parseNumberSafe(marketRules.minOrderSize ?? undefined);
            if (minSize && adjusted < minSize) {
                return {
                    size: adjusted,
                    error: `Order size below minimum (${minSize}).`,
                };
            }
            if (adjusted <= 0) {
                return {
                    size: adjusted,
                    error: 'Order size is too small after rounding.',
                };
            }
            return { size: adjusted, error: null };
        };

        const normalized = normalizeSize(sizeValue);
        if (normalized.error) {
            setSubmitError(normalized.error);
            return;
        }

        setIsSubmitting(true);
        try {
            const response = await requestWithAuth<{
                ok?: boolean;
                reason?: string;
                order?: { id?: string };
            }>(`/api/v1/accounts/${selectedCredentialId}/orders`, {
                method: 'POST',
                body: {
                    market,
                    side,
                    order_type: orderTypeValue,
                    price: priceValue,
                    size: normalized.size,
                    time_in_force: 'gtc',
                    post_only: orderTypeValue === 'market' ? false : postOnly,
                    reduce_only: reduceOnly,
                },
            });
            if (!response.ok) {
                setSubmitError(response.reason || 'Order placement failed.');
            } else {
                setSubmitSuccess(
                    response.order?.id ? `Order submitted (#${response.order.id}).` : 'Order submitted.',
                );
                setAmount('');
                setSliderVal(0);
                queryClient.invalidateQueries({
                    queryKey: ['terminal', 'open-orders', selectedCredentialId],
                });
                queryClient.invalidateQueries({
                    queryKey: ['terminal', 'account-snapshot', selectedCredentialId],
                });
            }
        } catch (error) {
            setSubmitError(error instanceof Error ? error.message : 'Order placement failed.');
        } finally {
            setIsSubmitting(false);
        }
    };

    const toggleMarginMode = () => {
        setMarginMode(prev => prev === 'CROSS' ? 'ISOLATED' : 'CROSS');
    };

    // Custom Slider Component
    const renderSlider = () => {
        const ticks = [0, 25, 50, 75, 100];

        return (
            <div className="mb-4 mt-2">
                <div className="relative h-6 flex items-center">
                    <Slider
                        value={[sliderVal]}
                        onValueChange={(value) => {
                            const nextVal = value[0] ?? 0;
                            if (nextVal === sliderVal) return;
                            lastAmountSource.current = 'slider';
                            setSliderVal(nextVal);
                        }}
                        max={100}
                        min={0}
                        step={1}
                        className="w-full"
                        rangeClassName={isOverBalance ? 'bg-short/70' : 'bg-primary/50'}
                        thumbClassName={isOverBalance ? 'bg-short' : 'bg-primary'}
                    />

                    {/* Ticks */}
                    <div className="absolute w-full h-1.5 flex justify-between px-0.5 pointer-events-none">
                        {ticks.map(tick => (
                            <div key={tick} className={`w-[2px] h-full ${sliderVal >= tick ? 'bg-primary' : 'bg-black/50'}`} />
                        ))}
                    </div>
                </div>

                {/* Percentage Labels */}
                <div className="flex justify-between mt-1 px-0.5">
                    {ticks.map(tick => (
                            <Button
                                key={tick}
                                onClick={() => {
                                    lastAmountSource.current = 'slider';
                                    setSliderVal(tick);
                                }}
                                variant="ghost"
                                size="sm"
                                className={`h-auto px-0 py-0 text-3xs font-medium transition-colors ${sliderVal === tick ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                            >
                            {tick}%
                        </Button>
                    ))}
                </div>
            </div>
        );
    };

    // Set price to last traded price
    const handleSetLastPrice = useCallback(() => {
        setPrice(formatInput(activeTicker.price.replace(/,/g, '')));
    }, [activeTicker.price]);

    return (
        <>
            <div className="h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden">
                {/* SCROLLABLE CONTENT */}
                <div className="flex-1 overflow-auto p-3">
                    <div className="flex flex-col gap-3">
                        {/* Margin Mode & Leverage */}
                        <div className="flex items-center justify-between">
                            <Button
                                onClick={toggleMarginMode}
                                className="h-7 rounded-xl text-2xs font-bold px-3 py-1.5 bg-secondary hover:bg-white/10 text-white transition-colors border border-border active:scale-95"
                            >
                                {marginMode}
                            </Button>

                            <Button
                                onClick={() => setIsLeverageModalOpen(true)}
                                className="h-7 rounded-xl text-2xs font-bold px-3 py-1.5 bg-secondary hover:bg-white/10 text-white transition-colors border border-border active:scale-95"
                            >
                                {leverage}x
                            </Button>
                        </div>
                        {/* 1. Order Type Selector (Top) */}
                        <Tabs value={orderType} onValueChange={value => setOrderType(value)}>
                            <TabsList className="flex w-full bg-card border border-border rounded-xl p-1">
                                {['LIMIT', 'MARKET', 'PRO'].map(type => (
                                    <TabsTrigger
                                        key={type}
                                        value={type}
                                        className="flex-1 py-1.5 text-2xs font-bold rounded-xl data-[state=active]:bg-secondary data-[state=active]:text-primary text-muted-foreground hover:text-foreground"
                                    >
                                        {type}
                                    </TabsTrigger>
                                ))}
                            </TabsList>
                        </Tabs>
                        {/* 3. Available Balance */}
                        <div className="flex justify-between items-center  text-2xs text-foreground px-1">
                            <div className="flex items-center gap-1">
                                <span>Available</span>
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="inline-flex items-center">
                                                <Info className="w-2.5 h-2.5 text-muted-foreground" />
                                            </span>
                                        </TooltipTrigger>
                                        <TooltipContent side="top" className="text-2xs">
                                            Balance available for new orders after margin and fees.
                                        </TooltipContent>
                                    </Tooltip>
                                </TooltipProvider>
                            </div>
                            <span className="text-white font-medium  ">{activeExchange.balance}</span>
                        </div>

                        {/* 4. Inputs */}
                        <div className="space-y-3">
                            {/* Price Input */}
                            {orderType !== 'MARKET' && (
                                <div className="space-y-1">
                                    <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                        <span>Price</span>
                                        <Button
                                            type="button"
                                            variant="link"
                                            size="sm"
                                            className="h-auto px-0 text-2xs font-medium text-muted-foreground hover:text-primary"
                                            onClick={handleSetLastPrice}
                                        >
                                            Last
                                        </Button>
                                    </div>
                                    <div className="relative group">
                                        <Input
                                            type="text"
                                            value={price}
                                            onChange={e => handlePriceChange(e.target.value)}
                                            className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                            placeholder="0.00"
                                        />
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2  text-2xs text-muted-foreground font-bold">USD</span>
                                    </div>
                                </div>
                            )}

                            {/* Amount Input */}
                            <div className="space-y-1">
                                <div className="flex justify-between  text-2xs text-muted-foreground px-1">
                                    <span>Amount</span>
                                    <div className="flex gap-2">
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className={`h-auto px-0 text-2xs ${amountMode === 'ASSET' ? 'text-primary font-bold' : 'text-muted-foreground hover:text-white'}`}
                                            onClick={() => setAmountMode('ASSET')}
                                        >
                                            {asset}
                                        </Button>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className={`h-auto px-0 text-2xs ${amountMode === 'USD' ? 'text-primary font-bold' : 'text-muted-foreground hover:text-white'}`}
                                            onClick={() => setAmountMode('USD')}
                                        >
                                            USD
                                        </Button>
                                    </div>
                                </div>
                                <div className="relative group">
                                    <Input
                                        type="text"
                                        value={amount}
                                        onChange={e => handleAmountChange(e.target.value)}
                                        className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                        placeholder="0.00"
                                    />
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2  text-2xs text-muted-foreground font-bold">
                                        {amountMode === 'USD' ? 'USD' : asset}
                                    </span>
                                </div>
                            </div>
                        </div>

                        {/* 5. Custom Slider */}
                        {renderSlider()}

                        {/* 6. Additional Options (Checkboxes) */}
                        <div className="flex items-center justify-between py-1 border-t border-border border-b">
                            <div className="flex items-center gap-4">
                                <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                    <Checkbox
                                        checked={reduceOnly}
                                        onCheckedChange={checked => setReduceOnly(Boolean(checked))}
                                        className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                    />
                                    <span className="text-2xs text-foreground group-hover:text-gray-300">Reduce Only</span>
                                </label>
                                <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                    <Checkbox
                                        checked={postOnly}
                                        onCheckedChange={checked => setPostOnly(Boolean(checked))}
                                        className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                    />
                                    <span className="text-2xs text-foreground group-hover:text-gray-300">Post Only</span>
                                </label>
                            </div>
                            <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                <Checkbox
                                    checked={tpSl}
                                    onCheckedChange={checked => setTpSl(Boolean(checked))}
                                    className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                />
                                <span className="text-2xs text-foreground group-hover:text-gray-300">TP/SL</span>
                            </label>
                        </div>

                        {/* TP/SL Inputs (Conditional) */}
                        {tpSl && (
                            <div className="grid grid-cols-2 gap-3 animate-in fade-in slide-in-from-top-2 duration-200">
                                <div className="space-y-1">
                                    <span className=" text-2xs text-long font-bold px-1">Take Profit</span>
                                    <div className="relative">
                                        <Input
                                            type="text"
                                            value={tpPrice}
                                            onChange={e => setTpPrice(e.target.value)}
                                            className="w-full border border-input rounded-xl px-2 py-1.5 text-right text-xs text-white focus-visible:ring-0 focus-visible:border-long placeholder:text-muted-foreground"
                                            placeholder="Price"
                                        />
                                    </div>
                                </div>
                                <div className="space-y-1">
                                    <span className=" text-2xs text-short font-bold px-1">Stop Loss</span>
                                    <div className="relative">
                                        <Input
                                            type="text"
                                            value={slPrice}
                                            onChange={e => setSlPrice(e.target.value)}
                                            className="w-full border border-input rounded-xl px-2 py-1.5 text-right text-xs text-white focus-visible:ring-0 focus-visible:border-short placeholder:text-muted-foreground"
                                            placeholder="Price"
                                        />
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* BOTTOM SECTION */}
                    <div className="flex flex-col gap-3 mt-4">
                        {/* Warning if over balance */}
                        {isOverBalance && orderValue > 0 && (
                            <div className="flex items-center gap-2 px-3 py-2 bg-short/10 border border-short/30 rounded-xl animate-in fade-in duration-200">
                                <AlertTriangle className="w-4 h-4 text-short shrink-0" />
                                <span className="text-2xs text-short font-medium">Insufficient margin for this order</span>
                            </div>
                        )}
                        {submitError && (
                            <div className="flex items-center gap-2 px-3 py-2 bg-short/10 border border-short/30 rounded-xl animate-in fade-in duration-200">
                                <AlertTriangle className="w-4 h-4 text-short shrink-0" />
                                <span className="text-2xs text-short font-medium">{submitError}</span>
                            </div>
                        )}
                        {submitSuccess && (
                            <div className="flex items-center gap-2 px-3 py-2 bg-long/10 border border-long/30 rounded-xl animate-in fade-in duration-200">
                                <span className="text-2xs text-long font-medium">{submitSuccess}</span>
                            </div>
                        )}

                        {/* Summary Stats */}
                        <div className={`bg-secondary rounded-xl p-3 space-y-2 border transition-colors ${isOverBalance && orderValue > 0 ? 'border-short/50' : 'border-border'}`}>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Order Value</span>
                                <span className="text-white font-bold">${orderValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Margin Required</span>
                                <span className={`font-bold ${isOverBalance ? 'text-short' : 'text-white'}`}>
                                    ${marginRequired.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Est. Fees (0.05%)</span>
                                <span className="text-foreground font-medium">${estFees.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Available After</span>
                                <span className={`font-bold ${availableAfter < 0 ? 'text-short' : 'text-white'}`}>
                                    ${availableAfter.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </span>
                            </div>

                            {/* Liquidation Price */}
                            {orderValue > 0 && (
                                <div className="flex justify-between text-2xs pt-2 border-t border-border mt-2">
                                    <span className="text-muted-foreground">Est. Liq Price</span>
                                    <div className="flex gap-3">
                                        <span className="text-long font-medium" title="Long position">
                                            L: ${liqPriceLong.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                        </span>
                                        <span className="text-short font-medium" title="Short position">
                                            S: ${liqPriceShort.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                        </span>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Buy / Sell Buttons */}
                        <div className="grid grid-cols-2 gap-2">
                            <Button
                                disabled={orderValue === 0 || isOverBalance || isSubmitting}
                                onClick={() => handleSubmitOrder('buy')}
                                className="w-full h-9 rounded-xl font-bold text-2xs text-black transition-all active:scale-[0.98] shadow-lg bg-long hover:bg-long-light disabled:bg-long/50 disabled:cursor-not-allowed disabled:shadow-none truncate"
                            >
                                {isSubmitting ? 'Submitting...' : 'BUY / LONG'}
                            </Button>
                            <Button
                                disabled={orderValue === 0 || isOverBalance || isSubmitting}
                                onClick={() => handleSubmitOrder('sell')}
                                className="w-full h-9 rounded-xl font-bold text-2xs text-black transition-all active:scale-[0.98] shadow-lg bg-short hover:bg-red-400 disabled:bg-short/50 disabled:cursor-not-allowed disabled:shadow-none truncate"
                            >
                                {isSubmitting ? 'Submitting...' : 'SELL / SHORT'}
                            </Button>
                        </div>
                    </div>
                </div>
            </div>
            <Dialog open={isLeverageModalOpen} onOpenChange={setIsLeverageModalOpen}>
                <DialogContent className="max-w-sm bg-card border border-border rounded-2xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">Adjust Leverage</DialogTitle>
                    </DialogHeader>
                    <div className="flex flex-col gap-6">
                        {/* Current Value Display */}
                        <div className="flex items-center justify-between">
                            <span className="text-muted-foreground text-sm">Current Leverage</span>
                            <span className="text-3xl font-bold text-primary">{leverage}x</span>
                        </div>

                        {/* Slider */}
                        <Slider
                            value={[leverage]}
                            min={1}
                            max={125}
                            step={1}
                            onValueChange={(value) => setLeverage(value[0] ?? leverage)}
                            className="w-full"
                            rangeClassName="bg-gradient-to-r from-brand-500 to-brand-400"
                            thumbClassName="bg-white border-2 border-primary"
                        />

                        {/* Presets */}
                        <div className="grid grid-cols-5 gap-2">
                            {[5, 10, 25, 50, 100].map(val => (
                                <Button
                                    key={val}
                                    onClick={() => setLeverage(val)}
                                    className={`h-7 rounded-xl text-xs font-bold transition-all ${leverage === val
                                        ? 'bg-primary text-black shadow-lg shadow-brand-500/20'
                                        : 'bg-secondary text-muted-foreground hover:bg-accent hover:text-white'
                                        }`}
                                >
                                    {val}x
                                </Button>
                            ))}
                        </div>

                        {/* Info */}
                        <div className="bg-primary/10 border border-primary/20 rounded-xl p-3 flex items-start gap-3">
                            <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                            <div className="space-y-1">
                                <p className="text-xs text-brand-300 font-bold">Max Leverage: 125x</p>
                                <p className="text-[10px] text-primary/80 leading-relaxed">
                                    High leverage increases liquidation risk. Always manage your risk exposure carefully.
                                </p>
                            </div>
                        </div>

                        {/* Confirm Button */}
                        <Button
                            onClick={() => setIsLeverageModalOpen(false)}
                            className="w-full h-11 bg-primary hover:bg-brand-400 text-black font-bold rounded-xl transition-all active:scale-[0.98]"
                        >
                            Confirm
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
        </>
    );
};

export default TradeOrderForm;
