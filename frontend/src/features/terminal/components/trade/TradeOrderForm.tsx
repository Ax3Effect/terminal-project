import { useState, useEffect, useCallback, useTransition, useRef, useMemo } from 'react';
import { Info, AlertTriangle } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TickerRow } from '../../data/constants';
import type { ExchangeAccount } from '../../types/types';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useExchangeConfigs } from '../../hooks/useExchangeConfigs';
import { fetchWithAuth, requestWithAuth } from '../../utils/requestWithAuth';
import type { ExchangeMarketsResponse } from '../../types/market';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';
import {
    findMarketBySymbol,
    getMarketRules,
    normalizeSymbolKey,
    parseNumberSafe,
} from '../../utils/marketMeta';
import {
    buildTerminalToastTitle,
    formatStrategyToastDescription,
    formatTradeToastDescription,
    showTerminalError,
    showTerminalSuccess,
} from '../../utils/terminalToast';

interface ScaledPreviewLine {
    id: string;
    price: number;
    label: string;
    color: 'long' | 'short' | 'sl' | 'tp';
    size?: string;
    opacity?: number;
}

interface TradeOrderFormProps {
    activeTicker?: TickerRow;
    activeExchange?: ExchangeAccount;
    selectedCredentialId?: string | null;
    orderbookPrice?: { price: number; ts: number } | null;
    bestBid?: number | null;
    bestAsk?: number | null;
    onScaledPreviewLines?: (lines: ScaledPreviewLine[]) => void;
    scaledLineMoveRef?: React.MutableRefObject<((id: string, price: number) => void) | null>;
    getVisiblePriceRangeRef?: React.MutableRefObject<(() => { min: number; max: number } | null) | null>;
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
    detail?: string;
    is_temporary?: boolean;
}

type SnapshotError = Error & { snapshot?: AccountSnapshot };

interface OrderSubmitResponse {
    ok?: boolean;
    reason?: string;
    detail?: string;
    order?: { id?: string; size?: string | number };
}

const sleep = (ms: number) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

const isReduceOnlyPositionMissingError = (message: string): boolean => {
    const normalized = message.toLowerCase();
    return (
        normalized.includes('position is missing for reduce-only order') ||
        normalized.includes('position_not_found') ||
        (normalized.includes('reduce-only') && normalized.includes('position'))
    );
};

const TradeOrderForm = ({
    activeTicker,
    activeExchange,
    selectedCredentialId,
    orderbookPrice,
    bestBid,
    bestAsk,
    onScaledPreviewLines,
    scaledLineMoveRef,
    getVisiblePriceRangeRef,
    streamConnected = false,
}: TradeOrderFormProps) => {
    const { getDataProfile, getTradeConfig } = useExchangeConfigs();
    const queryClient = useQueryClient();
    const exchangeDataProfile = getDataProfile(activeExchange?.id ?? null);
    const exchangeTradeConfig = getTradeConfig(activeExchange?.id ?? null);
    const tpSlSupported = exchangeTradeConfig.tp_sl_mode !== 'none';

    const refreshAfterTrade = useCallback(
        (credentialId: string) => {
            // The terminal relies on periodic polling (15s) when trading stream updates aren't available.
            // After any trade action, force a quick burst of refetches so balances/positions feel instant.
            const refetchIfIdle = () => {
                const snapshotKey = ['terminal', 'account-snapshot', credentialId] as const;
                const snapshotState = queryClient.getQueryState(snapshotKey);
                if (snapshotState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
                }

                const ordersKey = ['terminal', 'open-orders', credentialId] as const;
                const ordersState = queryClient.getQueryState(ordersKey);
                if (ordersState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: ordersKey });
                }

                const tradesKey = ['terminal', 'trade-history', credentialId] as const;
                const tradesState = queryClient.getQueryState(tradesKey);
                if (tradesState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: tradesKey });
                }

                const orderHistoryKey = ['terminal', 'order-history', credentialId] as const;
                const orderHistoryState = queryClient.getQueryState(orderHistoryKey);
                if (orderHistoryState?.fetchStatus !== 'fetching') {
                    void queryClient.refetchQueries({ queryKey: orderHistoryKey });
                }
            };

            queryClient.invalidateQueries({
                queryKey: ['terminal', 'account-snapshot', credentialId],
            });
            queryClient.invalidateQueries({
                queryKey: ['terminal', 'open-orders', credentialId],
            });
            queryClient.invalidateQueries({
                queryKey: ['terminal', 'trade-history', credentialId],
            });
            queryClient.invalidateQueries({
                queryKey: ['terminal', 'order-history', credentialId],
            });

            refetchIfIdle();
            window.setTimeout(refetchIfIdle, 2000);
            window.setTimeout(refetchIfIdle, 6000);
        },
        [queryClient],
    );
    // State
    const [marginMode, setMarginMode] = useState<'CROSS' | 'ISOLATED'>('CROSS');
    const [leverage, setLeverage] = useState(20);
    const [orderType, setOrderType] = useState('LIMIT');
    const [amountMode, setAmountMode] = useState<'USD' | 'ASSET'>(() => {
        const saved = localStorage.getItem('trade-amount-mode');
        return saved === 'USD' ? 'USD' : 'ASSET';
    });
    const [price, setPrice] = useState('');
    const [amount, setAmount] = useState('');
    const [sliderVal, setSliderVal] = useState(0);
    const lastAmountSource = useRef<'input' | 'slider' | null>(null);
    const sliderDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pricePrefilled = useRef(false);
    const [, startTransition] = useTransition();
    const [isLeverageModalOpen, setIsLeverageModalOpen] = useState(false);

    // Advanced Checks
    const [reduceOnly, setReduceOnly] = useState(false);
    const [postOnly, setPostOnly] = useState(false);
    const [tpSl, setTpSl] = useState(false);

    // TP/SL Values
    const [tpPrice, setTpPrice] = useState('');
    const [slPrice, setSlPrice] = useState('');

    // PRO order settings
    const [proMode, setProMode] = useState<'SPLIT' | 'CHASE' | 'SCALED'>('SPLIT');
    // Split settings (TWAP/VWAP)
    const [splitDuration, setSplitDuration] = useState<'5m' | '15m' | '30m' | '1h' | '4h' | 'custom'>('30m');
    const [splitCustomDuration, setSplitCustomDuration] = useState('');
    const [splitStrategy, setSplitStrategy] = useState<'twap' | 'vwap'>('vwap');
    const [splitUrgency, setSplitUrgency] = useState(50); // 0 = passive, 100 = aggressive
    const [splitLimitOnly, setSplitLimitOnly] = useState(false);
    // Chase Limit settings
    const [chaseDistance, setChaseDistance] = useState('0.01'); // % from best price
    const [chaseMax, setChaseMax] = useState('0.5'); // max % deviation from start
    const [chaseRetry, setChaseRetry] = useState('100'); // retry interval ms
    // Scaled order settings
    const [scaledPriceFrom, setScaledPriceFrom] = useState('');
    const [scaledPriceTo, setScaledPriceTo] = useState('');
    const [scaledOrderCount, setScaledOrderCount] = useState('5');
    const [scaledDistribution, setScaledDistribution] = useState<'linear' | 'ascending' | 'descending'>('linear');
    const [scaledSkew, setScaledSkew] = useState(50); // 0 = mild, 100 = extreme

    // Auto-fill price from best bid/ask/mid
    const [autoBid, setAutoBid] = useState(false);
    const [autoAsk, setAutoAsk] = useState(false);
    const [autoMid, setAutoMid] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState<string | null>(null);
    const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

    useEffect(() => {
        if (!exchangeTradeConfig.supports_reduce_only && reduceOnly) {
            setReduceOnly(false);
        }
        if (!exchangeTradeConfig.supports_post_only && postOnly) {
            setPostOnly(false);
        }
        if (!tpSlSupported && tpSl) {
            setTpSl(false);
            setTpPrice('');
            setSlPrice('');
        }
    }, [
        exchangeTradeConfig.supports_post_only,
        exchangeTradeConfig.supports_reduce_only,
        postOnly,
        reduceOnly,
        tpSl,
        tpSlSupported,
    ]);

    useEffect(() => { localStorage.setItem('trade-amount-mode', amountMode); }, [amountMode]);

    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', selectedCredentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(
                `/api/v1/accounts/${selectedCredentialId}/snapshot`,
            );
            if (!data.ok && data.is_temporary) {
                const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable');
                err.snapshot = data;
                throw err;
            }
            return data;
        },
        enabled: Boolean(selectedCredentialId),
        staleTime: 10_000,
        refetchInterval:
            exchangeDataProfile.disable_trading_ws
                ? exchangeDataProfile.snapshot_poll_interval_ms
                : (streamConnected ? false : exchangeDataProfile.snapshot_poll_interval_ms),
    });

    const marketsQuery = useQuery<ExchangeMarketsResponse, Error>({
        queryKey: ['exchange-markets', activeExchange?.id ?? ''],
        queryFn: () => ExtendedDatafeed.getExchangeMarkets(activeExchange?.id ?? ''),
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
    const activePair =
        typeof activeTicker.pair === 'string' && activeTicker.pair.trim()
            ? activeTicker.pair
            : 'BTC-USD';

    const toNumber = (value: number | string | null | undefined): number => {
        if (value === undefined || value === null) return 0;
        if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
        const cleaned = value.replace(/[$,]/g, '');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : 0;
    };

    // Derived Data
    // Extract base asset from pair like "BTC/USD-PERP" -> "BTC"
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const asset = pairParts[0] || 'BTC';
    const quoteAsset = (pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'USD';
    const marketSymbol = activePair.replace('/', '-').replace('-PERP', '');
    const marketSymbolKey = normalizeSymbolKey(marketSymbol);
    // If no API key is connected, treat available balance as 0.
    const fallbackBalance = selectedCredentialId
        ? parseFloat((activeExchange.balance || '$0').replace(/,/g, '').replace('$', ''))
        : 0;
    const snapshotBalances = snapshotQuery.data?.ok ? snapshotQuery.data.balances || [] : [];
    // Filter balances by the current market's quote asset (USD, USDT, USDe, etc.)
    const quoteBalances = snapshotBalances.filter(
        (bal) => bal.asset.toUpperCase() === quoteAsset,
    );
    const availableBalance = quoteBalances.reduce(
        (acc, bal) => acc + toNumber(bal.available ?? bal.total),
        0,
    );
    const totalBalance = quoteBalances.reduce(
        (acc, bal) => acc + toNumber(bal.total),
        0,
    );
    const balance =
        snapshotQuery.data?.ok
            ? (availableBalance > 0 ? availableBalance : totalBalance)
            : fallbackBalance;

    const isUsdLike = quoteAsset === 'USD' || quoteAsset === 'USDC';
    const balanceCurrencySymbol = isUsdLike ? '$' : '';
    const displayQuote = quoteAsset === 'USDE' ? 'USDe' : quoteAsset;
    const balanceCurrencySuffix = !isUsdLike ? ` ${displayQuote}` : '';
    const displayAvailableBalance = `${balanceCurrencySymbol}${(selectedCredentialId ? balance : 0).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}${balanceCurrencySuffix}`;

    const marketRules = (() => {
        const items = marketsQuery.data?.items || [];
        const entry = findMarketBySymbol(items, marketSymbolKey, asset, quoteAsset);
        if (!entry) return null;
        const rules = getMarketRules(entry);
        return {
            assetPrecision: rules.assetPrecision,
            minOrderSize: rules.minOrderSize,
            minOrderSizeChange: rules.orderSizeStep,
            maxLeverage: rules.maxLeverage,
        };
    })();

    const maxAllowedLeverage = (() => {
        const marketMax = marketRules?.maxLeverage;
        if (typeof marketMax === 'number' && Number.isFinite(marketMax) && marketMax > 0) {
            return Math.max(1, Math.floor(marketMax));
        }
        if (
            typeof activeTicker.leverage === 'number' &&
            Number.isFinite(activeTicker.leverage) &&
            activeTicker.leverage > 0
        ) {
            return Math.max(1, Math.floor(activeTicker.leverage));
        }
        return 125;
    })();

    const leveragePresets = useMemo(() => {
        const basePresets = [2, 5, 10, 20, 25, 50, 75, 100, 125];
        const filtered = basePresets.filter(val => val <= maxAllowedLeverage);
        if (!filtered.includes(maxAllowedLeverage)) {
            filtered.push(maxAllowedLeverage);
        }
        const uniqueSorted = Array.from(new Set(filtered)).sort((a, b) => a - b);
        return uniqueSorted.slice(-5);
    }, [maxAllowedLeverage]);

    useEffect(() => {
        setLeverage(prev => Math.min(Math.max(1, prev), maxAllowedLeverage));
    }, [maxAllowedLeverage]);

    // Calculations
    const currentPrice = parseFloat((activeTicker.price || '0').replace(/,/g, ''));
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

    // Clear scaled/grid prices on ticker change to prevent stale chart lines
    useEffect(() => {
        setScaledPriceFrom('');
        setScaledPriceTo('');
        setPrice('');
        setAmount('');
        setSliderVal(0);
        setTpPrice('');
        setSlPrice('');
        onScaledPreviewLines?.([]);
        pricePrefilled.current = false;
    }, [activePair]);

    // Prefill price with mid on ticker change
    useEffect(() => {
        if (!pricePrefilled.current && bestBid != null && bestAsk != null) {
            const mid = parseFloat(((bestBid + bestAsk) / 2).toPrecision(12));
            setPrice(formatInput(mid.toString()));
            pricePrefilled.current = true;
        }
    }, [bestBid, bestAsk]);

    // Apply orderbook price click
    useEffect(() => {
        if (orderbookPrice != null) {
            setOrderType('LIMIT');
            setPrice(formatInput(orderbookPrice.price.toString()));
            setAutoBid(false);
            setAutoAsk(false);
            setAutoMid(false);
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

    const handleSubmitProOrder = async (side: 'buy' | 'sell') => {
        if (!selectedCredentialId || !activeExchange) {
            setSubmitError('Connect an API key to place orders.');
            return;
        }
        const amountValue = parseFloat(amount.replace(/,/g, ''));
        if (!amountValue || amountValue <= 0) {
            setSubmitError('Enter a valid amount.');
            return;
        }
        const market = marketSymbol;
        const sizeValue = amountMode === 'USD' ? amountValue / executionPrice : amountValue;

        setIsSubmitting(true);
        setSubmitError(null);
        setSubmitSuccess(null);

        try {
            let strategyType: string;
            let config: Record<string, unknown>;

            if (proMode === 'SPLIT') {
                strategyType = splitStrategy; // 'twap' or 'vwap'
                const durationMap: Record<string, number> = {
                    '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400,
                };
                const duration = splitDuration === 'custom'
                    ? parseInt(splitCustomDuration || '1800', 10)
                    : durationMap[splitDuration] || 1800;
                config = {
                    market,
                    side,
                    total_qty: sizeValue,
                    duration_seconds: duration,
                    urgency_bps: splitUrgency * 2, // 0-100 slider -> 0-200 bps
                    limit_only: splitLimitOnly,
                };
            } else if (proMode === 'CHASE') {
                strategyType = 'chase';
                config = {
                    market,
                    side,
                    total_qty: sizeValue,
                    chase_distance_bps: parseFloat(chaseDistance) * 100, // % to bps
                    max_deviation_bps: parseFloat(chaseMax) * 100,
                    retry_interval_ms: parseInt(chaseRetry, 10) || 100,
                };
            } else {
                // SCALED
                strategyType = 'scale';
                config = {
                    market,
                    side,
                    total_qty: sizeValue,
                    price_from: parseFloat(scaledPriceFrom.replace(/,/g, '')) || 0,
                    price_to: parseFloat(scaledPriceTo.replace(/,/g, '')) || 0,
                    num_orders: parseInt(scaledOrderCount, 10) || 5,
                    distribution: scaledDistribution,
                    skew: scaledSkew,
                };
            }

            // 1. Create strategy
            const createRes = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: {
                    exchange_slug: activeExchange.id,
                    name: `${strategyType.toUpperCase()} ${market} ${side}`,
                    strategy_type: strategyType,
                    credential_id: selectedCredentialId,
                    config,
                },
            });
            if (!createRes.id) {
                const message = (createRes as any).detail || 'Failed to create strategy.';
                setSubmitError(message);
                showTerminalError('Failed to submit PRO order', message);
                return;
            }

            // 2. Start strategy
            const startRes = await requestWithAuth<{ id: string }>(`/api/v1/strategies/${createRes.id}/start`, {
                method: 'POST',
            });
            if (!startRes.id) {
                const message = (startRes as any).detail || 'Failed to start strategy.';
                setSubmitError(message);
                showTerminalError('Failed to submit PRO order', message);
                return;
            }

            setSubmitSuccess(`${strategyType.toUpperCase()} order started`);
            showTerminalSuccess(
                buildTerminalToastTitle('PRO strategy started', activeExchange?.name),
                formatStrategyToastDescription({
                    name: `${strategyType.toUpperCase()} ${market} ${side}`,
                    market,
                    exchangeName: activeExchange?.name,
                    strategyType,
                }),
            );
            refreshAfterTrade(selectedCredentialId);
        } catch (err: any) {
            const message = err?.message || 'Failed to submit PRO order.';
            setSubmitError(message);
            showTerminalError('Failed to submit PRO order', message);
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleSubmitOrder = async (side: 'buy' | 'sell') => {
        setSubmitError(null);
        setSubmitSuccess(null);

        if (!selectedCredentialId) {
            setSubmitError('Connect an API key to place orders.');
            return;
        }
        if (orderType === 'PRO') {
            await handleSubmitProOrder(side);
            return;
        }

        const amountValue = parseFloat(amount.replace(/,/g, ''));
        if (!amountValue || amountValue <= 0) {
            setSubmitError('Enter a valid amount.');
            return;
        }

        const market = marketSymbol;
        const orderTypeValue = orderType === 'MARKET' ? 'market' : 'limit';
        const priceValue =
            orderTypeValue === 'market'
                ? undefined
                : parseFloat(price.replace(/,/g, '')) || undefined;
        if (orderTypeValue === 'limit' && (!priceValue || priceValue <= 0)) {
            setSubmitError('Enter a valid price.');
            return;
        }

        const parseOptionalPrice = (value: string): number | null => {
            const trimmed = value.trim();
            if (!trimmed) return null;
            const parsed = parseFloat(trimmed.replace(/,/g, ''));
            if (!Number.isFinite(parsed) || parsed <= 0) return null;
            return parsed;
        };

        const entryReferencePrice =
            orderTypeValue === 'limit' && priceValue ? priceValue : executionPrice;
        const tpValue = parseOptionalPrice(tpPrice);
        const slValue = parseOptionalPrice(slPrice);
        const hasTpInput = tpPrice.trim().length > 0;
        const hasSlInput = slPrice.trim().length > 0;
        if (tpSl && ((hasTpInput && tpValue === null) || (hasSlInput && slValue === null))) {
            setSubmitError('Enter valid TP/SL prices.');
            return;
        }
        if (tpSl && tpValue === null && slValue === null) {
            setSubmitError('Enter a take profit and/or stop loss price.');
            return;
        }
        if (tpSl) {
            if (!Number.isFinite(entryReferencePrice) || entryReferencePrice <= 0) {
                setSubmitError('Entry price unavailable for TP/SL validation.');
                return;
            }
            if (side === 'buy') {
                if (tpValue !== null && tpValue <= entryReferencePrice) {
                    setSubmitError('Take profit must be above entry price for long orders.');
                    return;
                }
                if (slValue !== null && slValue >= entryReferencePrice) {
                    setSubmitError('Stop loss must be below entry price for long orders.');
                    return;
                }
            } else {
                if (tpValue !== null && tpValue >= entryReferencePrice) {
                    setSubmitError('Take profit must be below entry price for short orders.');
                    return;
                }
                if (slValue !== null && slValue <= entryReferencePrice) {
                    setSubmitError('Stop loss must be above entry price for short orders.');
                    return;
                }
            }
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
            const entryPayload: Record<string, unknown> = {
                market,
                side,
                order_type: orderTypeValue,
                price: priceValue,
                size: normalized.size,
                time_in_force: exchangeTradeConfig.default_time_in_force,
                post_only:
                    orderTypeValue === 'market' || !exchangeTradeConfig.supports_post_only
                        ? false
                        : postOnly,
                reduce_only: exchangeTradeConfig.supports_reduce_only ? reduceOnly : false,
            };
            const tpSlEnabled = tpSlSupported && tpSl && (tpValue !== null || slValue !== null);
            if (
                tpSlEnabled &&
                exchangeTradeConfig.tp_sl_mode === 'separate' &&
                exchangeTradeConfig.bracket_order_mode === 'none'
            ) {
                setSubmitError('TP/SL is not available for this exchange.');
                return;
            }
            if (exchangeTradeConfig.tp_sl_mode === 'inline' && tpSlEnabled) {
                entryPayload.tpSlType = 'ORDER';
                if (tpValue !== null) {
                    entryPayload.takeProfit = {
                        triggerPrice: tpValue,
                        triggerPriceType: 'LAST',
                        price: tpValue,
                        priceType: 'LIMIT',
                    };
                }
                if (slValue !== null) {
                    entryPayload.stopLoss = {
                        triggerPrice: slValue,
                        triggerPriceType: 'LAST',
                        price: slValue,
                        priceType: 'LIMIT',
                    };
                }
            }
            const response = await requestWithAuth<OrderSubmitResponse>(`/api/v1/accounts/${selectedCredentialId}/orders`, {
                method: 'POST',
                body: entryPayload,
            });
            if (!response.ok) {
                const message = response.detail || response.reason || 'Order placement failed.';
                setSubmitError(message);
                showTerminalError('Order placement failed', message);
            } else {
                const parsedPlacedSize =
                    response.order?.size !== undefined && response.order?.size !== null
                        ? Number(response.order.size)
                        : NaN;
                const bracketSize =
                    Number.isFinite(parsedPlacedSize) && parsedPlacedSize > 0
                        ? parsedPlacedSize
                        : normalized.size;
                const bracketErrors: string[] = [];
                let bracketPlacedCount = 0;
                if (tpSlEnabled && exchangeTradeConfig.tp_sl_mode === 'separate') {
                    if (exchangeTradeConfig.bracket_order_mode === 'none') {
                        setSubmitError('TP/SL is not available for this exchange.');
                    } else {
                        const closeSide = side === 'buy' ? 'sell' : 'buy';
                        const bracketOrders = [
                            tpValue !== null ? { kind: 'tp' as const, label: 'take profit', price: tpValue } : null,
                            slValue !== null ? { kind: 'sl' as const, label: 'stop loss', price: slValue } : null,
                        ].filter((item): item is { kind: 'tp' | 'sl'; label: string; price: number } => item !== null);

                        for (const bracket of bracketOrders) {
                            const maxAttempts = 6;
                            let placed = false;
                            let finalError = 'failed';
                            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                                try {
                                    const bracketResponse = await requestWithAuth<OrderSubmitResponse>(
                                        `/api/v1/accounts/${selectedCredentialId}/orders`,
                                        {
                                            method: 'POST',
                                            body:
                                                exchangeTradeConfig.bracket_order_mode ===
                                                'stop_market_reduce_only'
                                                    ? {
                                                        market,
                                                        side: closeSide,
                                                        order_type: 'market',
                                                        size: bracketSize,
                                                        reduce_only: true,
                                                        stop_price: bracket.price,
                                                        stop_type: bracket.kind === 'tp' ? 0 : 1,
                                                    }
                                                    : {
                                                        market,
                                                        side: closeSide,
                                                        order_type: 'limit',
                                                        price: bracket.price,
                                                        size: bracketSize,
                                                        time_in_force: exchangeTradeConfig.default_time_in_force,
                                                        post_only: false,
                                                        reduce_only: true,
                                                    },
                                        },
                                    );
                                    if (bracketResponse.ok) {
                                        placed = true;
                                        bracketPlacedCount += 1;
                                        break;
                                    }

                                    finalError = bracketResponse.detail || bracketResponse.reason || 'failed';
                                    const shouldRetry =
                                        attempt < maxAttempts &&
                                        isReduceOnlyPositionMissingError(finalError);
                                    if (shouldRetry) {
                                        await sleep(Math.min(250 * attempt, 1000));
                                        continue;
                                    }
                                    break;
                                } catch (error) {
                                    finalError = error instanceof Error ? error.message : 'failed';
                                    const shouldRetry =
                                        attempt < maxAttempts &&
                                        isReduceOnlyPositionMissingError(finalError);
                                    if (shouldRetry) {
                                        await sleep(Math.min(250 * attempt, 1000));
                                        continue;
                                    }
                                    break;
                                }
                            }

                            if (!placed) {
                                bracketErrors.push(`${bracket.label}: ${finalError}`);
                            }
                        }
                    }
                }
                const entryDescription = formatTradeToastDescription({
                    market,
                    side,
                    size: bracketSize,
                    price: orderTypeValue === 'market' ? null : priceValue,
                    orderType: orderTypeValue,
                    reduceOnly: exchangeTradeConfig.supports_reduce_only ? reduceOnly : false,
                });
                const toastDescription = entryDescription || market;
                const baseSuccess = entryDescription
                    ? `Order submitted: ${entryDescription}.`
                    : 'Order submitted.';
                if (tpSlEnabled && exchangeTradeConfig.tp_sl_mode === 'inline') {
                    setSubmitSuccess(`${baseSuccess} TP/SL submitted.`);
                    showTerminalSuccess(
                        buildTerminalToastTitle('Order submitted', activeExchange?.name),
                        `${toastDescription}. TP/SL submitted.`,
                    );
                } else if (tpSlEnabled && bracketPlacedCount > 0 && bracketErrors.length === 0) {
                    setSubmitSuccess(`${baseSuccess} TP/SL orders submitted.`);
                    showTerminalSuccess(
                        buildTerminalToastTitle('Order submitted', activeExchange?.name),
                        `${toastDescription}. TP/SL orders submitted.`,
                    );
                } else if (tpSlEnabled && bracketPlacedCount > 0 && bracketErrors.length > 0) {
                    setSubmitSuccess(`${baseSuccess} TP/SL partially submitted.`);
                    showTerminalSuccess(
                        buildTerminalToastTitle('Order submitted', activeExchange?.name),
                        `${toastDescription}. TP/SL partially submitted.`,
                    );
                } else {
                    setSubmitSuccess(baseSuccess);
                    showTerminalSuccess(
                        buildTerminalToastTitle('Order submitted', activeExchange?.name),
                        toastDescription,
                    );
                }
                if (bracketErrors.length > 0) {
                    const message = `Entry order submitted, but TP/SL placement failed: ${bracketErrors.join(' | ')}`;
                    setSubmitError(message);
                    showTerminalError('TP/SL placement issue', message);
                }
                setAmount('');
                setSliderVal(0);
                setTpPrice('');
                setSlPrice('');
                setTpSl(false);
                refreshAfterTrade(selectedCredentialId);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Order placement failed.';
            setSubmitError(message);
            showTerminalError('Order placement failed', message);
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
                            if (sliderDebounceRef.current) clearTimeout(sliderDebounceRef.current);
                            sliderDebounceRef.current = setTimeout(() => {
                                lastAmountSource.current = 'slider';
                                setSliderVal(nextVal);
                            }, 2);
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

    // Set price to mid (average of best bid and ask)
    const handleSetMidPrice = useCallback(() => {
        if (bestBid != null && bestAsk != null) {
            const mid = parseFloat(((bestBid + bestAsk) / 2).toPrecision(12));
            setPrice(formatInput(mid.toString()));
        }
        setAutoBid(false);
        setAutoAsk(false);
        setAutoMid(false);
    }, [bestBid, bestAsk]);

    const handleSetBidPrice = useCallback(() => {
        if (bestBid != null) setPrice(formatInput(bestBid.toString()));
        setAutoBid(false);
        setAutoAsk(false);
        setAutoMid(false);
    }, [bestBid]);

    const handleSetAskPrice = useCallback(() => {
        if (bestAsk != null) setPrice(formatInput(bestAsk.toString()));
        setAutoBid(false);
        setAutoAsk(false);
        setAutoMid(false);
    }, [bestAsk]);

    // Auto-fill price interval
    useEffect(() => {
        if (!autoBid && !autoAsk && !autoMid) return;
        const interval = setInterval(() => {
            if (autoBid && bestBid != null) {
                setPrice(formatInput(bestBid.toString()));
            } else if (autoAsk && bestAsk != null) {
                setPrice(formatInput(bestAsk.toString()));
            } else if (autoMid && bestBid != null && bestAsk != null) {
                const mid = parseFloat(((bestBid + bestAsk) / 2).toPrecision(12));
                setPrice(formatInput(mid.toString()));
            }
        }, 10);
        return () => clearInterval(interval);
    }, [autoBid, autoAsk, autoMid, bestBid, bestAsk]);

    const toggleAutoBid = useCallback(() => {
        setAutoBid(prev => !prev);
        setAutoAsk(false);
        setAutoMid(false);
    }, []);

    const toggleAutoAsk = useCallback(() => {
        setAutoAsk(prev => !prev);
        setAutoBid(false);
        setAutoMid(false);
    }, []);

    const toggleAutoMid = useCallback(() => {
        setAutoMid(prev => !prev);
        setAutoBid(false);
        setAutoAsk(false);
    }, []);

    // Handle scaled line drag from chart
    const handleScaledLineMove = useCallback((id: string, newPrice: number) => {
        const formatted = formatInput(newPrice.toFixed(2));
        if (id === 'scaled-from') {
            setScaledPriceFrom(formatted);
        } else if (id === 'scaled-to') {
            setScaledPriceTo(formatted);
        }
    }, []);

    // Register scaled line move handler
    useEffect(() => {
        if (scaledLineMoveRef) {
            scaledLineMoveRef.current = handleScaledLineMove;
        }
        return () => {
            if (scaledLineMoveRef) {
                scaledLineMoveRef.current = null;
            }
        };
    }, [scaledLineMoveRef, handleScaledLineMove]);

    // Calculate size weight for scaled orders using geometric progression
    // slider (0-100) maps to skew factor: ascending uses >1, descending uses <1
    const calculateSizeWeight = useCallback((index: number, total: number, distribution: string, slider: number) => {
        if (distribution === 'linear' || total <= 1) return 1;

        // Map slider (0-100) to skew factor
        // At slider=0: skewFactor=1.0 (equal), at slider=100: skewFactor approaches extreme
        const intensity = slider / 100; // 0 to 1

        let skewFactor: number;
        if (distribution === 'ascending') {
            // Larger orders at end (higher indices): skewFactor > 1
            skewFactor = 1 + intensity * 1.5; // 1.0 to 2.5
        } else {
            // Larger orders at start (lower indices): skewFactor < 1
            skewFactor = 1 / (1 + intensity * 1.5); // 1.0 to 0.4
        }

        // Geometric progression: r^index
        return Math.pow(skewFactor, index);
    }, []);

    // Determine scaled order side based on price range vs current price
    const scaledSide = useMemo(() => {
        const priceFrom = parseFloat(scaledPriceFrom.replace(/,/g, '')) || 0;
        const priceTo = parseFloat(scaledPriceTo.replace(/,/g, '')) || 0;
        if (!priceFrom || !priceTo) return 'buy'; // default
        const avgScaledPrice = (priceFrom + priceTo) / 2;
        // If avg scaled price is below current price → buying dips → BUY
        // If avg scaled price is above current price → selling rallies → SELL
        return avgScaledPrice < currentPrice ? 'buy' : 'sell';
    }, [scaledPriceFrom, scaledPriceTo, currentPrice]);

    // Emit scaled order preview lines to chart
    useEffect(() => {
        if (!onScaledPreviewLines) return;

        // Only show lines when in PRO mode with SCALED selected
        if (orderType !== 'PRO' || proMode !== 'SCALED') {
            onScaledPreviewLines([]);
            return;
        }

        const priceFrom = parseFloat(scaledPriceFrom.replace(/,/g, ''));
        const priceTo = parseFloat(scaledPriceTo.replace(/,/g, ''));
        const orderCount = parseInt(scaledOrderCount, 10);
        const totalAmount = parseFloat(amount.replace(/,/g, '')) || 0;

        // Determine color based on side
        const lineColor: 'long' | 'short' = scaledSide === 'buy' ? 'long' : 'short';

        // Need valid price range
        if (!priceFrom || !priceTo || priceFrom <= 0 || priceTo <= 0 || orderCount < 2) {
            // Still show boundary lines even without full range
            const lines: ScaledPreviewLine[] = [];
            if (priceFrom > 0) {
                lines.push({ id: 'scaled-from', price: priceFrom, label: 'FROM', color: lineColor });
            }
            if (priceTo > 0) {
                lines.push({ id: 'scaled-to', price: priceTo, label: 'TO', color: lineColor });
            }
            onScaledPreviewLines(lines);
            return;
        }

        const lines: ScaledPreviewLine[] = [];

        // Calculate all weights for size distribution
        const weights: number[] = [];
        for (let i = 0; i < orderCount; i++) {
            weights.push(calculateSizeWeight(i, orderCount, scaledDistribution, scaledSkew));
        }
        const totalWeight = weights.reduce((a, b) => a + b, 0);
        const maxWeight = Math.max(...weights);
        const minWeight = Math.min(...weights);

        // Helper to create line data
        const createLine = (i: number): ScaledPreviewLine => {
            const ratio = i / (orderCount - 1);
            const price = priceFrom + (priceTo - priceFrom) * ratio;

            let label: string;
            if (i === 0) {
                label = 'FROM';
            } else if (i === orderCount - 1) {
                label = 'LAST';
            } else {
                label = `${i + 1}`;
            }

            const orderSize = totalAmount > 0 ? (totalAmount * weights[i]) / totalWeight : 0;
            const sizeStr = orderSize > 0 ? orderSize.toFixed(4) : '';

            const normalizedWeight = maxWeight === minWeight ? 1 : (weights[i] - minWeight) / (maxWeight - minWeight);
            const opacity = 0.3 + normalizedWeight * 0.7;

            let lineId: string;
            if (i === 0) {
                lineId = 'scaled-from';
            } else if (i === orderCount - 1) {
                lineId = 'scaled-to';
            } else {
                lineId = `scaled-order-${i}`;
            }

            return { id: lineId, price, label, color: lineColor, size: sizeStr, opacity };
        };

        // Add FROM and LAST first
        lines.push(createLine(0));                    // FROM
        if (orderCount > 1) {
            lines.push(createLine(orderCount - 1));   // LAST
        }

        // Add intermediate lines after (they will be processed later, rendered below)
        for (let i = 1; i < orderCount - 1; i++) {
            lines.push(createLine(i));
        }

        onScaledPreviewLines(lines);
    }, [orderType, proMode, scaledPriceFrom, scaledPriceTo, scaledOrderCount, scaledDistribution, scaledSkew, scaledSide, amount, onScaledPreviewLines, calculateSizeWeight]);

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
                        <div className="flex bg-card border border-border rounded-xl p-1">
                            {['LIMIT', 'MARKET', 'PRO'].map(type => (
                                type === 'PRO' ? (
                                    <TooltipProvider key={type} delayDuration={200}>
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <button
                                                    onClick={() => setOrderType(type)}
                                                    className={`flex-1 py-1 text-2xs font-bold rounded-xl transition-colors ${orderType === type ? 'bg-secondary text-muted-foreground shadow-sm' : 'text-muted-foreground/50 hover:text-muted-foreground'}`}
                                                >
                                                    {type}
                                                </button>
                                            </TooltipTrigger>
                                            <TooltipContent side="bottom" className="text-2xs">
                                                Planned to release soon
                                            </TooltipContent>
                                        </Tooltip>
                                    </TooltipProvider>
                                ) : (
                                    <button
                                        key={type}
                                        onClick={() => setOrderType(type)}
                                        className={`flex-1 py-1 text-2xs font-bold rounded-xl transition-colors ${orderType === type ? 'bg-secondary text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
                                    >
                                        {type}
                                    </button>
                                )
                            ))}
                        </div>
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
                            <span className="text-white font-medium">{displayAvailableBalance}</span>
                        </div>

                        {/* 4. Inputs */}
                        {orderType === 'PRO' ? (
                            /* PRO Mode UI */
                            <div className="space-y-3">
                                {/* SPLIT / CHASE / SCALED Toggle */}
                                <div className="flex bg-secondary border border-border rounded-xl p-1">
                                    {(['SPLIT', 'CHASE', 'SCALED'] as const).map(mode => (
                                        <button
                                            key={mode}
                                            onClick={() => setProMode(mode)}
                                            className={`flex-1 py-1.5 text-2xs font-bold rounded-lg transition-colors ${proMode === mode ? 'bg-card text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
                                        >
                                            {mode}
                                        </button>
                                    ))}
                                </div>

                                {proMode === 'SPLIT' && (
                                    /* SPLIT Order Settings (TWAP/VWAP) */
                                    <div className="space-y-3">
                                        {/* Duration Selector */}
                                        <div className="space-y-1.5">
                                            <span className="text-2xs text-muted-foreground px-1">Execute over</span>
                                            <div className="flex gap-1">
                                                {(['5m', '15m', '30m', '1h', '4h', 'custom'] as const).map(d => (
                                                    <button
                                                        key={d}
                                                        onClick={() => setSplitDuration(d)}
                                                        className={`flex-1 py-1.5 text-2xs font-bold rounded-lg border transition-colors ${splitDuration === d
                                                            ? 'bg-primary/10 border-primary text-primary'
                                                            : 'bg-secondary border-border text-muted-foreground hover:text-foreground hover:border-border-subtle'
                                                        }`}
                                                    >
                                                        {d === 'custom' ? '...' : d}
                                                    </button>
                                                ))}
                                            </div>
                                            {splitDuration === 'custom' && (
                                                <div className="space-y-1">
                                                    <div className="relative group">
                                                        <Input
                                                            type="text"
                                                            value={splitCustomDuration}
                                                            onChange={e => {
                                                                const val = e.target.value.replace(/\D/g, '');
                                                                setSplitCustomDuration(val);
                                                            }}
                                                            onBlur={() => {
                                                                const num = parseInt(splitCustomDuration, 10);
                                                                if (num < 1) setSplitCustomDuration('1');
                                                                else if (num > 1440) setSplitCustomDuration('1440');
                                                            }}
                                                            className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                            placeholder="30"
                                                        />
                                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">min</span>
                                                    </div>
                                                    <span className="text-3xs text-muted-foreground px-1">Min: 1m, Max: 24h</span>
                                                </div>
                                            )}
                                        </div>

                                        {/* Strategy Toggle */}
                                        <div className="space-y-1.5">
                                            <span className="text-2xs text-muted-foreground px-1">Trajectory</span>
                                            <div className="flex gap-2 px-1">
                                                <label className="flex items-center gap-2 cursor-pointer group">
                                                    <button
                                                        onClick={() => setSplitStrategy('twap')}
                                                        className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center transition-colors ${splitStrategy === 'twap' ? 'border-primary' : 'border-muted-foreground/50'}`}
                                                    >
                                                        {splitStrategy === 'twap' && <div className="w-1.5 h-1.5 rounded-full bg-primary" />}
                                                    </button>
                                                    <span className={`text-2xs ${splitStrategy === 'twap' ? 'text-foreground' : 'text-muted-foreground'}`}>By time (TWAP)</span>
                                                </label>
                                                <label className="flex items-center gap-2 cursor-pointer group">
                                                    <button
                                                        onClick={() => setSplitStrategy('vwap')}
                                                        className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center transition-colors ${splitStrategy === 'vwap' ? 'border-primary' : 'border-muted-foreground/50'}`}
                                                    >
                                                        {splitStrategy === 'vwap' && <div className="w-1.5 h-1.5 rounded-full bg-primary" />}
                                                    </button>
                                                    <span className={`text-2xs ${splitStrategy === 'vwap' ? 'text-foreground' : 'text-muted-foreground'}`}>By market volume (VWAP)</span>
                                                </label>
                                            </div>
                                        </div>

                                        {/* Urgency Slider */}
                                        <div className="space-y-1.5">
                                            <div className="flex justify-between text-2xs px-1">
                                                <span className="text-muted-foreground">Aggressiveness</span>
                                                <span className={`font-medium ${splitUrgency < 33 ? 'text-long' : splitUrgency > 66 ? 'text-short' : 'text-foreground'}`}>
                                                    {splitUrgency < 33 ? 'Passive' : splitUrgency > 66 ? 'Aggressive' : 'Balanced'}
                                                </span>
                                            </div>
                                            <div className="px-1">
                                                <Slider
                                                    value={[splitUrgency]}
                                                    onValueChange={(v) => setSplitUrgency(v[0] ?? 50)}
                                                    min={0}
                                                    max={100}
                                                    step={1}
                                                    className="w-full"
                                                    rangeClassName="bg-gradient-to-r from-long via-foreground to-short"
                                                    thumbClassName="bg-white border-2 border-primary"
                                                />
                                            </div>
                                            <div className="flex justify-between text-3xs px-1">
                                                <span className="text-long">cheaper, slower</span>
                                                <span className="text-short">faster, costlier</span>
                                            </div>
                                        </div>

                                        {/* Passive Only Checkbox */}
                                        <div className="space-y-1.5 px-1">
                                            <label className="flex items-center gap-2 cursor-pointer group select-none">
                                                <Checkbox
                                                    checked={splitLimitOnly}
                                                    onCheckedChange={checked => setSplitLimitOnly(Boolean(checked))}
                                                    className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                                />
                                                <span className="text-2xs text-foreground group-hover:text-gray-300">Limit orders only (no taker fees)</span>
                                            </label>
                                            {splitLimitOnly && (
                                                <div className="flex items-center gap-2 px-2 py-1.5 bg-accent-yellow/10 border border-accent-yellow/30 rounded-lg animate-in fade-in duration-200">
                                                    <AlertTriangle className="w-3 h-3 text-accent-yellow shrink-0" />
                                                    <span className="text-3xs text-accent-yellow">Order may not fully execute within the specified time</span>
                                                </div>
                                            )}
                                        </div>

                                        {/* Amount */}
                                        <div className="space-y-1">
                                            <div className="flex justify-between text-2xs text-muted-foreground px-1">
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
                                                    className="w-full border border-input group-hover:border-white/20 rounded-xl pl-3 pr-12 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                    placeholder="0.00"
                                                />
                                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">
                                                    {amountMode === 'USD' ? 'USD' : asset}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {proMode === 'CHASE' && (
                                    /* Chase Limit Order Settings */
                                    <div className="space-y-3">
                                        {/* Chase Parameters */}
                                        <div className="grid grid-cols-2 gap-2">
                                            <div className="space-y-1">
                                                <span className="text-2xs text-muted-foreground px-1">Distance %</span>
                                                <div className="relative group">
                                                    <Input
                                                        type="number"
                                                        value={chaseDistance}
                                                        onChange={e => setChaseDistance(e.target.value)}
                                                        onBlur={() => {
                                                            const num = parseFloat(chaseDistance);
                                                            if (isNaN(num) || num < 0.001) setChaseDistance('0.001');
                                                            else if (num > 1) setChaseDistance('1');
                                                        }}
                                                        min={0.001}
                                                        max={1}
                                                        step={0.001}
                                                        className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 pr-8 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                        placeholder="0.01"
                                                    />
                                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">%</span>
                                                </div>
                                                <span className="text-3xs text-muted-foreground px-1">0.001% - 1%</span>
                                            </div>
                                            <div className="space-y-1">
                                                <span className="text-2xs text-muted-foreground px-1">Max Chase %</span>
                                                <div className="relative group">
                                                    <Input
                                                        type="number"
                                                        value={chaseMax}
                                                        onChange={e => setChaseMax(e.target.value)}
                                                        onBlur={() => {
                                                            const num = parseFloat(chaseMax);
                                                            if (isNaN(num) || num < 0.1) setChaseMax('0.1');
                                                            else if (num > 5) setChaseMax('5');
                                                        }}
                                                        min={0.1}
                                                        max={5}
                                                        step={0.1}
                                                        className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 pr-8 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                        placeholder="0.5"
                                                    />
                                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">%</span>
                                                </div>
                                                <span className="text-3xs text-muted-foreground px-1">0.1% - 5%</span>
                                            </div>
                                        </div>

                                        {/* Retry Interval */}
                                        <div className="space-y-1">
                                            <span className="text-2xs text-muted-foreground px-1">Update Interval</span>
                                            <div className="relative group">
                                                <Input
                                                    type="number"
                                                    value={chaseRetry}
                                                    onChange={e => setChaseRetry(e.target.value)}
                                                    onBlur={() => {
                                                        const num = parseInt(chaseRetry, 10);
                                                        if (isNaN(num) || num < 50) setChaseRetry('50');
                                                        else if (num > 5000) setChaseRetry('5000');
                                                    }}
                                                    min={50}
                                                    max={5000}
                                                    step={50}
                                                    className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 pr-10 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                    placeholder="100"
                                                />
                                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">ms</span>
                                            </div>
                                            <span className="text-3xs text-muted-foreground px-1">50ms - 5000ms</span>
                                        </div>

                                        {/* Amount */}
                                        <div className="space-y-1">
                                            <div className="flex justify-between text-2xs text-muted-foreground px-1">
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
                                                    className="w-full border border-input group-hover:border-white/20 rounded-xl pl-3 pr-12 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                    placeholder="0.00"
                                                />
                                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">
                                                    {amountMode === 'USD' ? 'USD' : asset}
                                                </span>
                                            </div>
                                        </div>

                                        {/* Info */}
                                        <div className="bg-secondary/50 rounded-xl p-2.5 text-2xs text-muted-foreground space-y-0.5">
                                            <div>Tracks best bid/ask with {chaseDistance}% offset</div>
                                            <div>Max deviation: {chaseMax}% from initial price</div>
                                            <div>Update interval: every {chaseRetry}ms</div>
                                        </div>
                                    </div>
                                )}

                                {proMode === 'SCALED' && (
                                    /* Scaled Order Settings */
                                    <div className="space-y-3">
                                        {/* Price Range */}
                                        <div className="space-y-1.5">
                                            <div className="flex items-center justify-between px-1">
                                                <span className="text-2xs text-muted-foreground">Price Range</span>
                                                <div className="flex gap-1">
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            const visibleRange = getVisiblePriceRangeRef?.current?.() ?? null;
                                                            const from = currentPrice * 0.999;
                                                            const to = visibleRange ? visibleRange.min : currentPrice * 0.95;
                                                            setScaledPriceFrom(formatInput(from.toFixed(2)));
                                                            setScaledPriceTo(formatInput(to.toFixed(2)));
                                                        }}
                                                        className="px-1.5 py-0.5 rounded text-3xs font-bold bg-long/20 hover:bg-long/30 text-long transition-colors"
                                                    >
                                                        LONG
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            const visibleRange = getVisiblePriceRangeRef?.current?.() ?? null;
                                                            const from = currentPrice * 1.001;
                                                            const to = visibleRange ? visibleRange.max : currentPrice * 1.05;
                                                            setScaledPriceFrom(formatInput(from.toFixed(2)));
                                                            setScaledPriceTo(formatInput(to.toFixed(2)));
                                                        }}
                                                        className="px-1.5 py-0.5 rounded text-3xs font-bold bg-short/20 hover:bg-short/30 text-short transition-colors"
                                                    >
                                                        SHORT
                                                    </button>
                                                </div>
                                            </div>
                                            <div className="grid grid-cols-2 gap-2">
                                                <div className="relative group">
                                                    <Input
                                                        type="text"
                                                        value={scaledPriceFrom}
                                                        onChange={e => setScaledPriceFrom(formatInput(e.target.value))}
                                                        className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                        placeholder="0.00"
                                                    />
                                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">From</span>
                                                </div>
                                                <div className="relative group">
                                                    <Input
                                                        type="text"
                                                        value={scaledPriceTo}
                                                        onChange={e => setScaledPriceTo(formatInput(e.target.value))}
                                                        className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                        placeholder="0.00"
                                                    />
                                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">To</span>
                                                </div>
                                            </div>
                                        </div>

                                        {/* Order Count */}
                                        <div className="space-y-1.5">
                                            <span className="text-2xs text-muted-foreground px-1">Number of Orders</span>
                                            <div className="flex gap-1">
                                                {(['3', '5', '10', '15', '20'] as const).map(count => (
                                                    <button
                                                        key={count}
                                                        onClick={() => setScaledOrderCount(count)}
                                                        className={`flex-1 py-1.5 text-2xs font-bold rounded-lg border transition-colors ${scaledOrderCount === count
                                                            ? 'bg-primary/10 border-primary text-primary'
                                                            : 'bg-secondary border-border text-muted-foreground hover:text-foreground hover:border-border-subtle'
                                                        }`}
                                                    >
                                                        {count}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>

                                        {/* Distribution Type */}
                                        <div className="space-y-1.5">
                                            <span className="text-2xs text-muted-foreground px-1">Distribution</span>
                                            <div className="flex gap-2 px-1">
                                                <label className="flex items-center gap-2 cursor-pointer group">
                                                    <button
                                                        onClick={() => setScaledDistribution('linear')}
                                                        className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center transition-colors ${scaledDistribution === 'linear' ? 'border-primary' : 'border-muted-foreground/50'}`}
                                                    >
                                                        {scaledDistribution === 'linear' && <div className="w-1.5 h-1.5 rounded-full bg-primary" />}
                                                    </button>
                                                    <span className={`text-2xs ${scaledDistribution === 'linear' ? 'text-foreground' : 'text-muted-foreground'}`}>Linear</span>
                                                </label>
                                                <label className="flex items-center gap-2 cursor-pointer group">
                                                    <button
                                                        onClick={() => setScaledDistribution('ascending')}
                                                        className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center transition-colors ${scaledDistribution === 'ascending' ? 'border-primary' : 'border-muted-foreground/50'}`}
                                                    >
                                                        {scaledDistribution === 'ascending' && <div className="w-1.5 h-1.5 rounded-full bg-primary" />}
                                                    </button>
                                                    <span className={`text-2xs ${scaledDistribution === 'ascending' ? 'text-foreground' : 'text-muted-foreground'}`}>Ascending</span>
                                                </label>
                                                <label className="flex items-center gap-2 cursor-pointer group">
                                                    <button
                                                        onClick={() => setScaledDistribution('descending')}
                                                        className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center transition-colors ${scaledDistribution === 'descending' ? 'border-primary' : 'border-muted-foreground/50'}`}
                                                    >
                                                        {scaledDistribution === 'descending' && <div className="w-1.5 h-1.5 rounded-full bg-primary" />}
                                                    </button>
                                                    <span className={`text-2xs ${scaledDistribution === 'descending' ? 'text-foreground' : 'text-muted-foreground'}`}>Descending</span>
                                                </label>
                                            </div>
                                        </div>

                                        {/* Size Skew Slider - only show when not linear */}
                                        {scaledDistribution !== 'linear' && (
                                            <div className="space-y-1.5">
                                                <div className="flex justify-between text-2xs px-1">
                                                    <span className="text-muted-foreground">Size Skew</span>
                                                    <span className="text-foreground font-medium">
                                                        {scaledSkew < 33 ? 'Mild' : scaledSkew > 66 ? 'Extreme' : 'Moderate'}
                                                        {' '}
                                                        <span className="text-muted-foreground">
                                                            ({(1 + (scaledSkew / 100) * 1.5).toFixed(2)}×)
                                                        </span>
                                                    </span>
                                                </div>
                                                <Slider
                                                    value={[scaledSkew]}
                                                    onValueChange={(v) => setScaledSkew(v[0] ?? 50)}
                                                    min={0}
                                                    max={100}
                                                    step={1}
                                                    className="w-full"
                                                />
                                            </div>
                                        )}

                                        {/* Amount */}
                                        <div className="space-y-1">
                                            <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                                <span>Total Amount</span>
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
                                                    className="w-full border border-input group-hover:border-white/20 rounded-xl pl-3 pr-12 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                    placeholder="0.00"
                                                />
                                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">
                                                    {amountMode === 'USD' ? 'USD' : asset}
                                                </span>
                                            </div>
                                        </div>

                                        {/* Info */}
                                        {(() => {
                                            const orderCount = parseInt(scaledOrderCount, 10) || 1;
                                            const totalAmount = parseFloat(amount.replace(/,/g, '')) || 0;

                                            // Calculate skew factor from slider
                                            const intensity = scaledSkew / 100;
                                            let skewFactor = 1;
                                            if (scaledDistribution === 'ascending') {
                                                skewFactor = 1 + intensity * 1.5;
                                            } else if (scaledDistribution === 'descending') {
                                                skewFactor = 1 / (1 + intensity * 1.5);
                                            }

                                            // Calculate all weights using geometric progression
                                            const weights: number[] = [];
                                            for (let i = 0; i < orderCount; i++) {
                                                if (scaledDistribution === 'linear') {
                                                    weights.push(1);
                                                } else {
                                                    weights.push(Math.pow(skewFactor, i));
                                                }
                                            }
                                            const totalWeight = weights.reduce((a, b) => a + b, 0);

                                            // Calculate per-order sizes
                                            const orderSizes = weights.map(w => (totalAmount * w) / totalWeight);
                                            const minSize = Math.min(...orderSizes);
                                            const maxSize = Math.max(...orderSizes);

                                            const getDistributionLabel = () => {
                                                if (scaledDistribution === 'linear') return 'Equal size';
                                                if (scaledDistribution === 'ascending') return 'Larger at higher prices';
                                                return 'Larger at lower prices';
                                            };

                                            return (
                                                <div className="bg-secondary/50 rounded-xl p-2.5 text-2xs text-muted-foreground space-y-0.5">
                                                    <div>{scaledOrderCount} orders from {scaledPriceFrom || '–'} to {scaledPriceTo || '–'}</div>
                                                    <div>{getDistributionLabel()}</div>
                                                    {scaledDistribution === 'linear' ? (
                                                        <div>Per order: ~{totalAmount ? (totalAmount / orderCount).toFixed(4) : '0'} {amountMode === 'USD' ? 'USD' : asset}</div>
                                                    ) : (
                                                        <div>Size range: {minSize.toFixed(4)} – {maxSize.toFixed(4)} {amountMode === 'USD' ? 'USD' : asset}</div>
                                                    )}
                                                </div>
                                            );
                                        })()}
                                    </div>
                                )}
                            </div>
                        ) : (
                        <div className="space-y-3">
                            {/* Price Input */}
                            {orderType !== 'MARKET' && (
                                <div className="space-y-1">
                                    <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                        <span>Price</span>
                                        <div className="flex gap-2 items-center">
                                            <div className="flex items-center gap-0.5">
                                                <button
                                                    type="button"
                                                    onClick={toggleAutoBid}
                                                    className={`w-2.5 h-2.5 rounded-[2px] border transition-colors ${autoBid ? 'bg-primary border-primary' : 'border-muted-foreground/50 hover:border-primary'}`}
                                                />
                                                <Button
                                                    type="button"
                                                    variant="link"
                                                    size="sm"
                                                    className="h-auto px-0 text-2xs font-medium text-muted-foreground hover:text-primary"
                                                    onClick={handleSetBidPrice}
                                                >
                                                    Bid
                                                </Button>
                                            </div>
                                            <div className="flex items-center gap-0.5">
                                                <button
                                                    type="button"
                                                    onClick={toggleAutoAsk}
                                                    className={`w-2.5 h-2.5 rounded-[2px] border transition-colors ${autoAsk ? 'bg-primary border-primary' : 'border-muted-foreground/50 hover:border-primary'}`}
                                                />
                                                <Button
                                                    type="button"
                                                    variant="link"
                                                    size="sm"
                                                    className="h-auto px-0 text-2xs font-medium text-muted-foreground hover:text-primary"
                                                    onClick={handleSetAskPrice}
                                                >
                                                    Ask
                                                </Button>
                                            </div>
                                            <div className="flex items-center gap-0.5">
                                                <button
                                                    type="button"
                                                    onClick={toggleAutoMid}
                                                    className={`w-2.5 h-2.5 rounded-[2px] border transition-colors ${autoMid ? 'bg-primary border-primary' : 'border-muted-foreground/50 hover:border-primary'}`}
                                                />
                                                <Button
                                                    type="button"
                                                    variant="link"
                                                    size="sm"
                                                    className="h-auto px-0 text-2xs font-medium text-muted-foreground hover:text-primary"
                                                    onClick={handleSetMidPrice}
                                                >
                                                    Mid
                                                </Button>
                                            </div>
                                        </div>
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
                                        className="w-full border border-input group-hover:border-white/20 rounded-xl pl-3 pr-12 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                        placeholder="0.00"
                                    />
                                    <span className="absolute right-3 top-1/2 -translate-y-1/2  text-2xs text-muted-foreground font-bold">
                                        {amountMode === 'USD' ? 'USD' : asset}
                                    </span>
                                </div>
                            </div>
                        </div>
                        )}

                        {/* 5. Custom Slider */}
                        {orderType !== 'PRO' && renderSlider()}

                        {/* 6. Additional Options (Checkboxes) - hidden for PRO */}
                        {orderType !== 'PRO' && (
                            <div className="flex items-center justify-between py-1 border-t border-border border-b">
                                <div className="flex items-center gap-4">
                                    <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                        <Checkbox
                                            checked={reduceOnly}
                                            onCheckedChange={checked => setReduceOnly(Boolean(checked))}
                                            disabled={!exchangeTradeConfig.supports_reduce_only}
                                            className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                        />
                                        <span className={`text-2xs group-hover:text-gray-300 ${exchangeTradeConfig.supports_reduce_only ? 'text-foreground' : 'text-muted-foreground'}`}>Reduce Only</span>
                                    </label>
                                    <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                        <Checkbox
                                            checked={postOnly}
                                            onCheckedChange={checked => setPostOnly(Boolean(checked))}
                                            disabled={!exchangeTradeConfig.supports_post_only}
                                            className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                        />
                                        <span className={`text-2xs group-hover:text-gray-300 ${exchangeTradeConfig.supports_post_only ? 'text-foreground' : 'text-muted-foreground'}`}>Post Only</span>
                                    </label>
                                </div>
                                <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                    <Checkbox
                                        checked={tpSl}
                                        onCheckedChange={checked => setTpSl(Boolean(checked))}
                                        disabled={!tpSlSupported}
                                        className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                    />
                                    <span className={`text-2xs group-hover:text-gray-300 ${tpSlSupported ? 'text-foreground' : 'text-muted-foreground'}`}>TP/SL</span>
                                </label>
                            </div>
                        )}

                        {/* TP/SL Inputs (Conditional) */}
                        {orderType !== 'PRO' && tpSl && (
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
                        {orderType === 'PRO' && proMode === 'SCALED' ? (
                            /* Single button for SCALED mode based on price range position */
                            <Button
                                disabled={orderValue === 0 || isOverBalance || isSubmitting}
                                onClick={() => handleSubmitOrder(scaledSide)}
                                className={`w-full h-9 rounded-xl font-bold text-2xs text-black transition-all active:scale-[0.98] shadow-lg ${
                                    scaledSide === 'buy'
                                        ? 'bg-long hover:bg-long-light disabled:bg-long/50'
                                        : 'bg-short hover:bg-red-400 disabled:bg-short/50'
                                } disabled:cursor-not-allowed disabled:shadow-none`}
                            >
                                {isSubmitting ? 'Submitting...' : scaledSide === 'buy' ? 'BUY / LONG' : 'SELL / SHORT'}
                            </Button>
                        ) : (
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
                        )}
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
                            max={maxAllowedLeverage}
                            step={1}
                            onValueChange={(value) => {
                                const next = value[0] ?? leverage;
                                setLeverage(Math.min(Math.max(1, next), maxAllowedLeverage));
                            }}
                            className="w-full"
                            rangeClassName="bg-gradient-to-r from-primary to-brand-400"
                            thumbClassName="bg-white border-2 border-primary"
                        />

                        {/* Presets */}
                        <div className="grid grid-cols-5 gap-2">
                            {leveragePresets.map(val => (
                                <Button
                                    key={val}
                                    onClick={() => setLeverage(val)}
                                    className={`h-7 rounded-xl text-xs font-bold transition-all ${leverage === val
                                        ? 'bg-primary text-black shadow-lg shadow-primary/20'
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
                                <p className="text-xs text-brand-300 font-bold">Max Leverage: {maxAllowedLeverage}x</p>
                                <p className="text-[10px] text-primary/80 leading-relaxed">
                                    High leverage increases liquidation risk. Always manage your risk exposure carefully.
                                </p>
                            </div>
                        </div>

                        {/* Confirm Button */}
                        <Button
                            onClick={() => setIsLeverageModalOpen(false)}
                            className="w-full h-11 bg-primary hover:bg-primary/80 text-black font-bold rounded-xl transition-all active:scale-[0.98]"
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
