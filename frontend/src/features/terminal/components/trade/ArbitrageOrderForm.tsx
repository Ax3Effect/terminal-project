import { useState, useEffect, useCallback, useTransition, useRef, useMemo } from 'react';
import { Info, AlertTriangle, ArrowLeftRight } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TickerRow } from '../../data/constants';
import type { ExchangeAccount } from '../../types/types';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { resolveQuoteBalanceFromSnapshot } from '../../utils/balanceGroups';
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

/* ── Types ── */

interface ArbitrageOrderFormProps {
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
    activeTicker?: TickerRow;
    activeTickerB?: TickerRow;
    bestBid?: number | null;
    bestAsk?: number | null;
    orderbookPrice?: { price: number; ts: number } | null;
    arbColors?: { colorA: string; colorB: string };
    streamConnected?: boolean;
}

interface ExchangeCredential {
    id: string;
    exchange_slug: string;
    label: string | null;
    api_key_hint: string | null;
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

type ArbMode = 'TAKER_TAKER' | 'LIMIT_TAKER';
type OrderType = 'limit' | 'market';

/* ── Helpers ── */

const formatInput = (val: string) => {
    const clean = val.replace(/[^0-9.]/g, '');
    if (clean === '') return '';
    const parts = clean.split('.');
    if (parts.length > 2) return val;
    const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.length > 1 ? `${intPart}.${parts[1]}` : intPart;
};

const formatCurrency = (v: number, quote = 'USD') => {
    const formatted = v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (quote === 'USD' || quote === 'USDC') return `$${formatted}`;
    const display = quote === 'USDE' ? 'USDe' : quote;
    return `${formatted} ${display}`;
};
const formatUsd = (v: number) => formatCurrency(v);

const getArbitrageLegLabel = (pair: string, exchangeName: string) => {
    const rawPair = pair.trim();
    if (rawPair.includes(':')) {
        const [prefix] = rawPair.split(':');
        if (prefix.trim()) return prefix.trim().toUpperCase();
    }
    return exchangeName.slice(0, 3).toUpperCase();
};

/* ── Market rules extraction ── */
function extractMarketRules(marketsData: ExchangeMarketsResponse | undefined, marketSymbolKey: string, asset: string, quoteAsset: string) {
    const items = marketsData?.items || [];
    const entry = findMarketBySymbol(items, marketSymbolKey, asset, quoteAsset);
    if (!entry) return null;
    const rules = getMarketRules(entry);
    return {
        assetPrecision: rules.assetPrecision,
        minOrderSize: rules.minOrderSize,
        minOrderSizeChange: rules.orderSizeStep,
        maxLeverage: rules.maxLeverage,
    };
}

type MarketRules = ReturnType<typeof extractMarketRules>;

function normalizeSize(value: number, rules: MarketRules): { size: number; error: string | null } {
    if (!rules) return { size: value, error: null };
    let adjusted = value;
    const step = parseNumberSafe(rules.minOrderSizeChange ?? undefined);
    if (step && step > 0) adjusted = Math.floor(adjusted / step + 1e-12) * step;
    const precision = rules.assetPrecision;
    if (typeof precision === 'number' && Number.isFinite(precision)) {
        const factor = 10 ** precision;
        adjusted = Math.floor(adjusted * factor + 1e-12) / factor;
    }
    const minSize = parseNumberSafe(rules.minOrderSize ?? undefined);
    if (minSize && adjusted < minSize) return { size: adjusted, error: `Order size below minimum (${minSize}).` };
    if (adjusted <= 0) return { size: adjusted, error: 'Order size is too small after rounding.' };
    return { size: adjusted, error: null };
}

/* ══════════════════════════════════════════════════════════════
   COMPONENT
   ══════════════════════════════════════════════════════════════ */

const ArbitrageOrderForm = ({
    exchangeA,
    exchangeB,
    activeTicker,
    activeTickerB,
    bestBid: _bestBid,
    bestAsk: _bestAsk,
    orderbookPrice,
    arbColors,
    streamConnected: _streamConnected = false,
}: ArbitrageOrderFormProps) => {
    const queryClient = useQueryClient();
    const [, startTransition] = useTransition();

    /* ── Refresh helper ── */
    const refreshAfterTrade = useCallback(
        (credentialId: string) => {
            const refetchIfIdle = () => {
                for (const key of [
                    ['terminal', 'account-snapshot', credentialId],
                    ['terminal', 'open-orders', credentialId],
                    ['terminal', 'trade-history', credentialId],
                    ['terminal', 'order-history', credentialId],
                ] as const) {
                    const state = queryClient.getQueryState(key);
                    if (state?.fetchStatus !== 'fetching') void queryClient.refetchQueries({ queryKey: key, exact: true });
                }
            };
            queryClient.invalidateQueries({ queryKey: ['terminal', 'account-snapshot', credentialId] });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'open-orders', credentialId] });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'trade-history', credentialId] });
            queryClient.invalidateQueries({ queryKey: ['terminal', 'order-history', credentialId] });
            refetchIfIdle();
            window.setTimeout(refetchIfIdle, 2000);
            window.setTimeout(refetchIfIdle, 6000);
        },
        [queryClient],
    );

    /* ── State ── */
    const [arbMode, setArbMode] = useState<ArbMode>('TAKER_TAKER');
    const [orderTypeA, setOrderTypeA] = useState<OrderType>('market');
    const [orderTypeB, setOrderTypeB] = useState<OrderType>('market');
    const [limitSwapped, setLimitSwapped] = useState(false); // for LIMIT_TAKER: which side gets the limit leg

    const [leverage, setLeverage] = useState(20);
    const [isLeverageModalOpen, setIsLeverageModalOpen] = useState(false);
    const [amountMode, setAmountMode] = useState<'USD' | 'ASSET'>(() => {
        const saved = localStorage.getItem('trade-amount-mode');
        return saved === 'USD' ? 'USD' : 'ASSET';
    });
    const [amount, setAmount] = useState('');
    const [priceA, setPriceA] = useState('');
    const [priceB, setPriceB] = useState('');
    const [sliderVal, setSliderVal] = useState(0);
    const lastAmountSource = useRef<'input' | 'slider' | null>(null);
    const sliderDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pricePrefilled = useRef(false);

    useEffect(() => { localStorage.setItem('trade-amount-mode', amountMode); }, [amountMode]);

    const [isSubmitting, setIsSubmitting] = useState(false);
    const [resultA, setResultA] = useState<{ ok: boolean; msg: string } | null>(null);
    const [resultB, setResultB] = useState<{ ok: boolean; msg: string } | null>(null);
    const [submitError, setSubmitError] = useState<string | null>(null);

    // Strategy mode: use backend delta_neutral strategy instead of raw orders
    const [useStrategy, setUseStrategy] = useState(false);
    const [strategyResult, setStrategyResult] = useState<{ ok: boolean; msg: string } | null>(null);

    // Chase Limit + Post Only + Reduce Only (for LIMIT_TAKER mode)
    const [chaseEnabled, setChaseEnabled] = useState(false);
    const [postOnly, setPostOnly] = useState(false);
    const [reduceOnly, setReduceOnly] = useState(false);

    // Auto-fill price from best bid/ask/mid (for limit legs)
    const [autoBid, setAutoBid] = useState(false);
    const [autoAsk, setAutoAsk] = useState(false);
    const [autoMid, setAutoMid] = useState(false);

    /* ── Mode → order types sync ── */
    useEffect(() => {
        if (arbMode === 'TAKER_TAKER') {
            setOrderTypeA('market');
            setOrderTypeB('market');
        } else if (arbMode === 'LIMIT_TAKER') {
            setOrderTypeA(limitSwapped ? 'market' : 'limit');
            setOrderTypeB(limitSwapped ? 'limit' : 'market');
        }
        setAutoBid(false);
        setAutoAsk(false);
        setAutoMid(false);
        setChaseEnabled(false);
        setPostOnly(false);
        setReduceOnly(false);
    }, [arbMode, limitSwapped]);

    /* ── Derived pair info ── */
    const activePair = typeof activeTicker?.pair === 'string' && activeTicker.pair.trim() ? activeTicker.pair : 'BTC-USD';
    const activePairB = typeof activeTickerB?.pair === 'string' && activeTickerB.pair.trim() ? activeTickerB.pair : activePair;
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const asset = pairParts[0] || 'BTC';
    const quoteAsset = (pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'USD';
    const marketSymbol = activePair.replace('/', '-').replace('-PERP', '');
    const marketSymbolB = activePairB.replace('/', '-').replace('-PERP', '');
    const marketSymbolKey = normalizeSymbolKey(marketSymbol);
    const legLabelA = getArbitrageLegLabel(activePair, exchangeA.name);
    const legLabelB = getArbitrageLegLabel(activePairB, exchangeB.name);

    /* ── Credentials auto-resolve ── */
    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
    });

    const credentialA = useMemo(() => {
        return (credentialsQuery.data || []).find((c) => c.exchange_slug === exchangeA.id) ?? null;
    }, [credentialsQuery.data, exchangeA.id]);

    const credentialB = useMemo(() => {
        return (credentialsQuery.data || []).find((c) => c.exchange_slug === exchangeB.id) ?? null;
    }, [credentialsQuery.data, exchangeB.id]);

    /* ── Account snapshots ── */
    const snapshotQueryA = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialA?.id],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${credentialA!.id}/snapshot`);
            if (!data.ok && data.is_temporary) { const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable'); err.snapshot = data; throw err; }
            return data;
        },
        enabled: Boolean(credentialA?.id),
        staleTime: 10_000,
        // TradeBottomPanel owns periodic snapshot polling to avoid duplicate timers per observer.
        refetchInterval: false,
    });

    const snapshotQueryB = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialB?.id],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${credentialB!.id}/snapshot`);
            if (!data.ok && data.is_temporary) { const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable'); err.snapshot = data; throw err; }
            return data;
        },
        enabled: Boolean(credentialB?.id),
        staleTime: 10_000,
        // TradeBottomPanel owns periodic snapshot polling to avoid duplicate timers per observer.
        refetchInterval: false,
    });

    /* ── Market rules for both exchanges ── */
    const marketsQueryA = useQuery<ExchangeMarketsResponse, Error>({
        queryKey: ['exchange-markets', exchangeA.id],
        queryFn: () => ExtendedDatafeed.getExchangeMarkets(exchangeA.id),
        enabled: Boolean(exchangeA.id),
        staleTime: 60_000,
    });
    const marketsQueryB = useQuery<ExchangeMarketsResponse, Error>({
        queryKey: ['exchange-markets', exchangeB.id],
        queryFn: () => ExtendedDatafeed.getExchangeMarkets(exchangeB.id),
        enabled: Boolean(exchangeB.id),
        staleTime: 60_000,
    });

    const marketSymbolKeyB = normalizeSymbolKey(marketSymbolB);
    const pairPartsB = activePairB.includes('/') ? activePairB.split('/') : activePairB.split('-');
    const assetB = pairPartsB[0] || asset;
    const quoteAssetB = (pairPartsB[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'USD';
    const marketRulesA = useMemo(() => extractMarketRules(marketsQueryA.data, marketSymbolKey, asset, quoteAsset), [marketsQueryA.data, marketSymbolKey, asset, quoteAsset]);
    const marketRulesB = useMemo(() => extractMarketRules(marketsQueryB.data, marketSymbolKeyB, assetB, quoteAssetB), [marketsQueryB.data, marketSymbolKeyB, assetB, quoteAssetB]);

    /* ── Balance calculations ── */
    const getBalance = (
        snapshot: AccountSnapshot | undefined,
        exchange: ExchangeAccount,
        credId: string | null | undefined,
        quoteSymbol: string,
    ) => {
        if (!credId) return 0;
        if (snapshot?.ok) {
            return resolveQuoteBalanceFromSnapshot(snapshot, quoteSymbol).balance;
        }
        return parseFloat((exchange.balance || '$0').replace(/,/g, '').replace('$', ''));
    };

    const balanceA = getBalance(snapshotQueryA.data, exchangeA, credentialA?.id, quoteAsset);
    const balanceB = getBalance(snapshotQueryB.data, exchangeB, credentialB?.id, quoteAssetB);
    const minBalance = Math.min(balanceA, balanceB);

    /* ── Max leverage from market rules ── */
    const maxLevA = marketRulesA?.maxLeverage ?? 125;
    const maxLevB = marketRulesB?.maxLeverage ?? 125;
    const maxAllowedLeverage = Math.min(
        Math.max(1, Math.floor(maxLevA)),
        Math.max(1, Math.floor(maxLevB)),
    );

    const leveragePresets = useMemo(() => {
        const base = [2, 5, 10, 20, 25, 50, 75, 100, 125];
        const filtered = base.filter((v) => v <= maxAllowedLeverage);
        if (!filtered.includes(maxAllowedLeverage)) filtered.push(maxAllowedLeverage);
        return Array.from(new Set(filtered)).sort((a, b) => a - b).slice(-5);
    }, [maxAllowedLeverage]);

    useEffect(() => {
        setLeverage((prev) => Math.min(Math.max(1, prev), maxAllowedLeverage));
    }, [maxAllowedLeverage]);

    /* ── Price & calculations ── */
    const currentPrice = parseFloat((activeTicker?.price || '0').replace(/,/g, ''));
    const calcOrderValue = () => {
        const amt = parseFloat(amount.replace(/,/g, '')) || 0;
        if (amountMode === 'USD') return amt;
        return amt * currentPrice;
    };
    const orderValue = calcOrderValue();
    const marginRequired = orderValue / leverage;
    const estFees = orderValue * 0.0005 * 2; // both legs

    /* ── Slider ── */
    useEffect(() => {
        if (sliderVal === 0) {
            if (lastAmountSource.current === 'slider') startTransition(() => setAmount('0'));
            return;
        }
        const maxOrderValue = minBalance * leverage * 0.99;
        const targetOrderValue = maxOrderValue * (sliderVal / 100);
        if (amountMode === 'USD') {
            startTransition(() => setAmount(formatInput(targetOrderValue.toFixed(2))));
        } else {
            startTransition(() => setAmount(formatInput((targetOrderValue / currentPrice).toFixed(6))));
        }
    }, [sliderVal, leverage, minBalance, amountMode, currentPrice, startTransition]);

    /* ── Clear on ticker change ── */
    useEffect(() => {
        setAmount('');
        setPriceA('');
        setPriceB('');
        setSliderVal(0);
        setResultA(null);
        setResultB(null);
        setSubmitError(null);
        setStrategyResult(null);
        setAutoBid(false);
        setAutoAsk(false);
        setAutoMid(false);
        setChaseEnabled(false);
        setPostOnly(false);
        setReduceOnly(false);
        pricePrefilled.current = false;
    }, [activePair]);

    /* ── Prefill price with mid on ticker change ── */
    useEffect(() => {
        if (!pricePrefilled.current && _bestBid != null && _bestAsk != null) {
            const mid = formatInput(parseFloat(((_bestBid + _bestAsk) / 2).toPrecision(12)).toString());
            setPriceA(mid);
            setPriceB(mid);
            pricePrefilled.current = true;
        }
    }, [_bestBid, _bestAsk]);

    /* ── Orderbook price click ── */
    useEffect(() => {
        if (orderbookPrice != null) {
            const formatted = formatInput(orderbookPrice.price.toString());
            if (orderTypeA === 'limit') setPriceA(formatted);
            if (orderTypeB === 'limit') setPriceB(formatted);
        }
    }, [orderbookPrice]);

    const handleAmountChange = (val: string) => {
        lastAmountSource.current = 'input';
        setAmount(formatInput(val));
        setSliderVal(0);
    };

    /* ── Auto-fill price helpers ── */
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

    // Auto-fill price interval — sets price on all limit legs
    useEffect(() => {
        if (!autoBid && !autoAsk && !autoMid) return;
        const interval = setInterval(() => {
            let value: string | null = null;
            if (autoBid && _bestBid != null) {
                value = formatInput(_bestBid.toString());
            } else if (autoAsk && _bestAsk != null) {
                value = formatInput(_bestAsk.toString());
            } else if (autoMid && _bestBid != null && _bestAsk != null) {
                value = formatInput(parseFloat(((_bestBid + _bestAsk) / 2).toPrecision(12)).toString());
            }
            if (value !== null) {
                if (orderTypeA === 'limit') setPriceA(value);
                if (orderTypeB === 'limit') setPriceB(value);
            }
        }, 10);
        return () => clearInterval(interval);
    }, [autoBid, autoAsk, autoMid, _bestBid, _bestAsk, orderTypeA, orderTypeB]);

    useEffect(() => {
        if (!chaseEnabled) {
            setAutoMid(false);
            return;
        }

        setAutoBid(false);
        setAutoAsk(false);
        setAutoMid(true);

        const chasePrice =
            _bestBid != null && _bestAsk != null
                ? formatInput(parseFloat(((_bestBid + _bestAsk) / 2).toPrecision(12)).toString())
                : currentPrice > 0
                    ? formatInput(currentPrice.toString())
                    : '';

        if (!chasePrice) return;
        if (orderTypeA === 'limit') setPriceA(chasePrice);
        if (orderTypeB === 'limit') setPriceB(chasePrice);
    }, [chaseEnabled, _bestBid, _bestAsk, currentPrice, orderTypeA, orderTypeB]);

    /* ── Submit via delta_neutral strategy ── */
    const handleStrategySubmit = async (directionA: 'buy' | 'sell') => {
        setSubmitError(null);
        setResultA(null);
        setResultB(null);
        setStrategyResult(null);

        if (!credentialA?.id) { setSubmitError(`No API key for ${exchangeA.name}.`); return; }
        if (!credentialB?.id) { setSubmitError(`No API key for ${exchangeB.name}.`); return; }

        const amountValue = parseFloat(amount.replace(/,/g, ''));
        if (!amountValue || amountValue <= 0) { setSubmitError('Enter a valid amount.'); return; }

        const sizeValue = amountMode === 'USD' ? amountValue / currentPrice : amountValue;

        // Map arb modes to DN leg modes
        // "long" leg does BUY, "short" leg does SELL in the backend
        // directionA = 'buy' means: A is long (BUY), B is short (SELL)
        // directionA = 'sell' means: A is short (SELL), B is long (BUY)
        const longExchange = directionA === 'buy' ? exchangeA : exchangeB;
        const shortExchange = directionA === 'buy' ? exchangeB : exchangeA;
        const longCred = directionA === 'buy' ? credentialA : credentialB;
        const shortCred = directionA === 'buy' ? credentialB : credentialA;

        // Determine maker/taker per leg based on arb mode
        let longMode: 'maker' | 'taker' = 'taker';
        let shortMode: 'maker' | 'taker' = 'taker';
        if (arbMode === 'LIMIT_TAKER') {
            // The limit side is the "maker" in DN terms
            const limitIsA = !limitSwapped; // A=limit by default, B=limit when swapped
            if (directionA === 'buy') {
                // A=long, B=short
                longMode = limitIsA ? 'maker' : 'taker';
                shortMode = limitIsA ? 'taker' : 'maker';
            } else {
                // A=short, B=long → long=B, short=A
                longMode = limitIsA ? 'taker' : 'maker';
                shortMode = limitIsA ? 'maker' : 'taker';
            }
        }

        setIsSubmitting(true);
        try {
            // 1. Create delta_neutral strategy
            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: {
                    exchange_slug: longExchange.id,
                    name: `DN ${marketSymbol} ${longMode}/${shortMode}`,
                    strategy_type: 'delta_neutral',
                    credential_id: longCred.id,
                    config: {
                        total_qty: sizeValue,
                        leg_a_mode: longMode,
                        leg_b_mode: shortMode,
                        maker_limit_offset_bps: 1,
                        maker_timeout_seconds: 30,
                        unwind_on_partial: true,
                    },
                },
            });
            if (!strategy.id) {
                const message = (strategy as any).detail || 'Failed to create strategy.';
                setSubmitError(message);
                showTerminalError('Failed to start delta-neutral strategy', message);
                return;
            }

            // 2. Create long leg
            const longMarket = longExchange.id === exchangeA.id ? marketSymbol : marketSymbolB;
            await requestWithAuth(`/api/v1/strategies/${strategy.id}/legs`, {
                method: 'POST',
                body: {
                    exchange_slug: longExchange.id,
                    credential_id: longCred.id,
                    market: longMarket,
                    role: 'long',
                },
            });

            // 3. Create short leg
            const shortMarket = shortExchange.id === exchangeA.id ? marketSymbol : marketSymbolB;
            await requestWithAuth(`/api/v1/strategies/${strategy.id}/legs`, {
                method: 'POST',
                body: {
                    exchange_slug: shortExchange.id,
                    credential_id: shortCred.id,
                    market: shortMarket,
                    role: 'short',
                },
            });

            // 4. Start strategy
            const startRes = await requestWithAuth<{ id: string }>(`/api/v1/strategies/${strategy.id}/start`, {
                method: 'POST',
            });
            if (!startRes.id) {
                const message = (startRes as any).detail || 'Failed to start strategy.';
                setSubmitError(message);
                showTerminalError('Failed to start delta-neutral strategy', message);
                return;
            }

            setStrategyResult({ ok: true, msg: `DN strategy started` });
            showTerminalSuccess(
                buildTerminalToastTitle(
                    'Delta-neutral strategy started',
                    `${longExchange.name} + ${shortExchange.name}`,
                ),
                formatStrategyToastDescription({
                    name: `DN ${marketSymbol} ${longMode}/${shortMode}`,
                    market: `${longMarket} / ${shortMarket}`,
                    exchangeName: `${longExchange.name} + ${shortExchange.name}`,
                    strategyType: 'delta-neutral',
                }),
            );
            window.dispatchEvent(new CustomEvent('strategy-deployed'));

            setAmount('');
            setSliderVal(0);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Strategy submission failed.';
            setSubmitError(message);
            showTerminalError('Failed to start delta-neutral strategy', message);
        } finally {
            setIsSubmitting(false);
        }
    };

    /* ── Submit order ── */
    const handleArbitrageSubmit = async (directionA: 'buy' | 'sell') => {
        setSubmitError(null);
        setResultA(null);
        setResultB(null);

        const directionB: 'buy' | 'sell' = directionA === 'buy' ? 'sell' : 'buy';

        if (!credentialA?.id) { setSubmitError(`No API key for ${exchangeA.name}.`); return; }
        if (!credentialB?.id) { setSubmitError(`No API key for ${exchangeB.name}.`); return; }

        const amountValue = parseFloat(amount.replace(/,/g, ''));
        if (!amountValue || amountValue <= 0) { setSubmitError('Enter a valid amount.'); return; }

        // Validate limit prices
        if (orderTypeA === 'limit') {
            const p = parseFloat(priceA.replace(/,/g, ''));
            if (!p || p <= 0) { setSubmitError(`Enter a valid price for ${exchangeA.name}.`); return; }
        }
        if (orderTypeB === 'limit') {
            const p = parseFloat(priceB.replace(/,/g, ''));
            if (!p || p <= 0) { setSubmitError(`Enter a valid price for ${exchangeB.name}.`); return; }
        }

        const sizeValue = amountMode === 'USD' ? amountValue / currentPrice : amountValue;

        // Normalize for both exchanges
        const normA = normalizeSize(sizeValue, marketRulesA);
        if (normA.error) { setSubmitError(`${exchangeA.name}: ${normA.error}`); return; }
        const normB = normalizeSize(sizeValue, marketRulesB);
        if (normB.error) { setSubmitError(`${exchangeB.name}: ${normB.error}`); return; }

        setIsSubmitting(true);
        try {
            const payloadA: Record<string, unknown> = {
                market: marketSymbol,
                side: directionA,
                order_type: orderTypeA,
                size: normA.size,
                time_in_force: 'gtc',
                post_only: orderTypeA === 'limit' && postOnly,
                reduce_only: reduceOnly,
            };
            if (orderTypeA === 'limit') {
                payloadA.price = parseFloat(priceA.replace(/,/g, ''));
            }

            const payloadB: Record<string, unknown> = {
                market: marketSymbolB,
                side: directionB,
                order_type: orderTypeB,
                size: normB.size,
                time_in_force: 'gtc',
                post_only: orderTypeB === 'limit' && postOnly,
                reduce_only: reduceOnly,
            };
            if (orderTypeB === 'limit') {
                payloadB.price = parseFloat(priceB.replace(/,/g, ''));
            }

            const [resA, resB] = await Promise.allSettled([
                requestWithAuth<OrderSubmitResponse>(`/api/v1/accounts/${credentialA.id}/orders`, { method: 'POST', body: payloadA }),
                requestWithAuth<OrderSubmitResponse>(`/api/v1/accounts/${credentialB.id}/orders`, { method: 'POST', body: payloadB }),
            ]);

            // Process A
            if (resA.status === 'fulfilled') {
                const r = resA.value;
                if (r.ok) {
                    setResultA({
                        ok: true,
                        msg: formatTradeToastDescription({
                            market: marketSymbol,
                            side: directionA,
                            size: r.order?.size ?? normA.size,
                            price: orderTypeA === 'limit' ? payloadA.price as number : null,
                            orderType: orderTypeA,
                        }) || 'Submitted',
                    });
                } else {
                    setResultA({ ok: false, msg: r.detail || r.reason || 'Failed' });
                }
            } else {
                setResultA({ ok: false, msg: resA.reason?.message || 'Network error' });
            }

            // Process B
            if (resB.status === 'fulfilled') {
                const r = resB.value;
                if (r.ok) {
                    setResultB({
                        ok: true,
                        msg: formatTradeToastDescription({
                            market: marketSymbolB,
                            side: directionB,
                            size: r.order?.size ?? normB.size,
                            price: orderTypeB === 'limit' ? payloadB.price as number : null,
                            orderType: orderTypeB,
                        }) || 'Submitted',
                    });
                } else {
                    setResultB({ ok: false, msg: r.detail || r.reason || 'Failed' });
                }
            } else {
                setResultB({ ok: false, msg: resB.reason?.message || 'Network error' });
            }

            // Refresh both
            refreshAfterTrade(credentialA.id);
            refreshAfterTrade(credentialB.id);

            // Clear amount on success
            const aOk = resA.status === 'fulfilled' && resA.value.ok;
            const bOk = resB.status === 'fulfilled' && resB.value.ok;
            if (aOk && bOk) {
                setAmount('');
                setSliderVal(0);
                const legA = formatTradeToastDescription({
                    market: marketSymbol,
                    side: directionA,
                    size: normA.size,
                    price: orderTypeA === 'limit' ? payloadA.price as number : null,
                    orderType: orderTypeA,
                    exchangeName: exchangeA.name,
                });
                const legB = formatTradeToastDescription({
                    market: marketSymbolB,
                    side: directionB,
                    size: normB.size,
                    price: orderTypeB === 'limit' ? payloadB.price as number : null,
                    orderType: orderTypeB,
                    exchangeName: exchangeB.name,
                });
                showTerminalSuccess(
                    buildTerminalToastTitle(
                        'Arbitrage orders submitted',
                        `${exchangeA.name} + ${exchangeB.name}`,
                    ),
                    `${legA} | ${legB}`,
                );
            } else {
                showTerminalError('Arbitrage submission incomplete', 'One or both exchanges rejected the order.');
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Submission failed.';
            setSubmitError(message);
            showTerminalError('Arbitrage submission failed', message);
        } finally {
            setIsSubmitting(false);
        }
    };

    /* ── Close both ── */
    const handleCloseAll = async () => {
        setSubmitError(null);
        setResultA(null);
        setResultB(null);

        if (!credentialA?.id || !credentialB?.id) {
            setSubmitError('Both exchanges must have API keys connected.');
            return;
        }

        setIsSubmitting(true);
        try {
            const isAlreadyFlat = (response: OrderSubmitResponse | null | undefined) => {
                const reason = String(response?.reason ?? '').toLowerCase();
                const detail = String(response?.detail ?? '').toLowerCase();
                return reason === 'position_not_found'
                    || detail.includes('position_not_found')
                    || detail.includes('no position');
            };

            const closeLeg = async (credentialId: string, market: string) => {
                return requestWithAuth<OrderSubmitResponse>(`/api/v1/accounts/${credentialId}/positions/close`, {
                    method: 'POST',
                    body: { market },
                }).catch(() => null);
            };

            const [resA, resB] = await Promise.allSettled([
                closeLeg(credentialA.id, marketSymbol),
                closeLeg(credentialB.id, marketSymbolB),
            ]);

            const responseA = resA.status === 'fulfilled' ? resA.value : null;
            const responseB = resB.status === 'fulfilled' ? resB.value : null;
            const closedA = Boolean(responseA?.ok || isAlreadyFlat(responseA));
            const closedB = Boolean(responseB?.ok || isAlreadyFlat(responseB));

            setResultA({
                ok: closedA,
                msg: responseA?.ok ? 'Closed' : isAlreadyFlat(responseA) ? 'Already flat' : responseA?.detail || responseA?.reason || 'Failed',
            });
            setResultB({
                ok: closedB,
                msg: responseB?.ok ? 'Closed' : isAlreadyFlat(responseB) ? 'Already flat' : responseB?.detail || responseB?.reason || 'Failed',
            });

            refreshAfterTrade(credentialA.id);
            refreshAfterTrade(credentialB.id);
            if (closedA && closedB) {
                showTerminalSuccess(
                    buildTerminalToastTitle(
                        'Arbitrage positions closed',
                        `${exchangeA.name} + ${exchangeB.name}`,
                    ),
                    `${exchangeA.name} ${marketSymbol} | ${exchangeB.name} ${marketSymbolB}`,
                );
            } else {
                showTerminalError('Arbitrage close incomplete', 'One or both exchanges did not close cleanly.');
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Close failed.';
            setSubmitError(message);
            showTerminalError('Arbitrage close failed', message);
        } finally {
            setIsSubmitting(false);
        }
    };

    /* ── Early return ── */
    if (!activeTicker) {
        return (
            <div className="h-full w-full flex items-center justify-center text-2xs text-muted-foreground bg-card border border-none rounded-xl">
                Select a market pair.
            </div>
        );
    }

    const isOverBalance = marginRequired + estFees / 2 > minBalance;

    /* ══════════════════════════════════════════════════════════════
       RENDER
       ══════════════════════════════════════════════════════════════ */
    return (
        <>
            <div className="h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden">
                <div className="flex-1 overflow-auto p-3">
                    <div className="flex flex-col gap-3">

                        {/* ── Mode Selector ── */}
                        <div className="flex bg-card border border-border rounded-xl p-1">
                            {([
                                { key: 'TAKER_TAKER', label: 'TAKER+TAKER' },
                                { key: 'LIMIT_TAKER', label: 'LIMIT+TAKER' },
                            ] as const).map(({ key, label }) => (
                                <button
                                    key={key}
                                    onClick={() => setArbMode(key)}
                                    className={`flex-1 py-1 text-2xs font-bold rounded-xl transition-colors ${arbMode === key ? 'bg-secondary text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        {/* ── Swap button for LIMIT_TAKER ── */}
                        {arbMode === 'LIMIT_TAKER' && (
                            <div className="flex items-center justify-center">
                                <button
                                    onClick={() => setLimitSwapped((p) => !p)}
                                    className="flex items-center gap-1.5 text-2xs text-muted-foreground hover:text-foreground transition-colors px-2 py-1 rounded-lg hover:bg-secondary"
                                >
                                    <ArrowLeftRight className="w-3 h-3" />
                                    <span>
                                        {limitSwapped
                                            ? `${exchangeB.name} = Limit, ${exchangeA.name} = Taker`
                                            : `${exchangeA.name} = Limit, ${exchangeB.name} = Taker`}
                                    </span>
                                </button>
                            </div>
                        )}

                        {/* ── Exchange Leg Cards ── */}
                        {[
                            { ex: exchangeA, cred: credentialA, snapshot: snapshotQueryA.data, balance: balanceA, orderType: orderTypeA, price: priceA, setPrice: setPriceA, label: 'A', result: resultA, labelColor: arbColors?.colorA ?? exchangeA.color },
                            { ex: exchangeB, cred: credentialB, snapshot: snapshotQueryB.data, balance: balanceB, orderType: orderTypeB, price: priceB, setPrice: setPriceB, label: 'B', result: resultB, labelColor: arbColors?.colorB ?? exchangeB.color },
                        ].map(({ ex, cred, balance, orderType: ot, price: p, setPrice: setP, label, result, labelColor }) => {
                            const isChasePriceField = chaseEnabled && arbMode === 'LIMIT_TAKER' && ot === 'limit';

                            return (
                            <div key={label} className="bg-secondary/50 rounded-xl p-2.5 space-y-2 border border-border">
                                {/* Header */}
                                <div className="flex items-center justify-between">
                                    <div className="flex items-center gap-1.5">
                                        <span className={`text-2xs font-bold ${labelColor}`}>{label}</span>
                                        <span className="text-2xs font-medium text-foreground">{ex.name}</span>
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                        {cred ? (
                                            <span className="text-3xs text-long">connected</span>
                                        ) : (
                                            <span className="text-3xs text-short">no key</span>
                                        )}
                                    </div>
                                </div>

                                {/* Order type + Balance */}
                                <div className="flex items-center justify-between">
                                    <span className={`text-2xs font-bold px-1.5 py-0.5 rounded ${ot === 'market' ? 'bg-accent/20 text-accent' : 'bg-primary/20 text-primary'}`}>
                                        {ot.toUpperCase()}
                                    </span>
                                    <span className="text-2xs text-muted-foreground">
                                        Bal: <span className="text-foreground font-medium">{formatCurrency(balance, quoteAsset)}</span>
                                    </span>
                                </div>

                                {/* Limit price input */}
                                {ot === 'limit' && (
                                    <div className="space-y-1">
                                        <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                            <span>{isChasePriceField ? 'Chase' : 'Price'}</span>
                                            {!isChasePriceField && (
                                                <div className="flex gap-2 items-center">
                                                    <div className="flex items-center gap-0.5">
                                                        <button
                                                            type="button"
                                                            onClick={toggleAutoBid}
                                                            className={`w-2.5 h-2.5 rounded-[2px] border transition-colors ${autoBid ? 'bg-muted-foreground/35 border-muted-foreground/60' : 'border-muted-foreground/35 hover:border-muted-foreground/55'}`}
                                                        />
                                                        <Button
                                                            type="button"
                                                            variant="link"
                                                            size="sm"
                                                            className="h-auto px-0 text-2xs font-medium text-muted-foreground/80 hover:text-muted-foreground"
                                                            onClick={() => {
                                                                if (_bestBid != null) setP(formatInput(_bestBid.toString()));
                                                                setAutoBid(false); setAutoAsk(false); setAutoMid(false);
                                                            }}
                                                        >
                                                            Bid
                                                        </Button>
                                                    </div>
                                                    <div className="flex items-center gap-0.5">
                                                        <button
                                                            type="button"
                                                            onClick={toggleAutoAsk}
                                                            className={`w-2.5 h-2.5 rounded-[2px] border transition-colors ${autoAsk ? 'bg-muted-foreground/35 border-muted-foreground/60' : 'border-muted-foreground/35 hover:border-muted-foreground/55'}`}
                                                        />
                                                        <Button
                                                            type="button"
                                                            variant="link"
                                                            size="sm"
                                                            className="h-auto px-0 text-2xs font-medium text-muted-foreground/80 hover:text-muted-foreground"
                                                            onClick={() => {
                                                                if (_bestAsk != null) setP(formatInput(_bestAsk.toString()));
                                                                setAutoBid(false); setAutoAsk(false); setAutoMid(false);
                                                            }}
                                                        >
                                                            Ask
                                                        </Button>
                                                    </div>
                                                    <div className="flex items-center gap-0.5">
                                                        <button
                                                            type="button"
                                                            onClick={toggleAutoMid}
                                                            className={`w-2.5 h-2.5 rounded-[2px] border transition-colors ${autoMid ? 'bg-muted-foreground/35 border-muted-foreground/60' : 'border-muted-foreground/35 hover:border-muted-foreground/55'}`}
                                                        />
                                                        <Button
                                                            type="button"
                                                            variant="link"
                                                            size="sm"
                                                            className="h-auto px-0 text-2xs font-medium text-muted-foreground/80 hover:text-muted-foreground"
                                                            onClick={() => {
                                                                if (_bestBid != null && _bestAsk != null) setP(formatInput(parseFloat(((_bestBid + _bestAsk) / 2).toPrecision(12)).toString()));
                                                                setAutoBid(false); setAutoAsk(false); setAutoMid(false);
                                                            }}
                                                        >
                                                            Mid
                                                        </Button>
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                        {isChasePriceField ? (
                                            <div className="relative">
                                                <div className="w-full border border-input rounded-xl px-3 py-2 text-right font-bold text-xs text-primary bg-background/40 select-none">
                                                    Enabled
                                                </div>
                                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold uppercase">
                                                    Chase
                                                </span>
                                            </div>
                                        ) : (
                                            <div className="relative group">
                                                <Input
                                                    type="text"
                                                    value={p}
                                                    onChange={(e) => setP(formatInput(e.target.value))}
                                                    className="w-full border border-input group-hover:border-white/20 rounded-xl px-3 py-2 text-right font-bold text-xs text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                                    placeholder="0.00"
                                                />
                                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">USD</span>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {/* Per-leg result */}
                                {result && (
                                    <div className={`text-2xs font-medium px-1 ${result.ok ? 'text-long' : 'text-short'}`}>
                                        {result.ok ? 'OK' : 'ERR'}: {result.msg}
                                    </div>
                                )}
                            </div>
                        )})}

                        {/* ── Leverage ── */}
                        <div className="flex items-center justify-between">
                            <span className="text-2xs text-muted-foreground">Leverage</span>
                            <Button
                                onClick={() => setIsLeverageModalOpen(true)}
                                className="h-7 rounded-xl text-2xs font-bold px-3 py-1.5 bg-secondary hover:bg-white/10 text-white transition-colors border border-border active:scale-95"
                            >
                                {leverage}x
                            </Button>
                        </div>

                        {/* ── Amount Input ── */}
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
                                    onChange={(e) => handleAmountChange(e.target.value)}
                                    className="w-full border border-input group-hover:border-white/20 rounded-xl pl-3 pr-12 py-2.5 text-right font-bold text-sm text-white focus-visible:ring-0 focus-visible:border-primary transition-colors"
                                    placeholder="0.00"
                                />
                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">
                                    {amountMode === 'USD' ? 'USD' : asset}
                                </span>
                            </div>
                        </div>

                        {/* ── Slider ── */}
                        <div className="mb-2 mt-1">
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
                                <div className="absolute w-full h-1.5 flex justify-between px-0.5 pointer-events-none">
                                    {[0, 25, 50, 75, 100].map((tick) => (
                                        <div key={tick} className={`w-[2px] h-full ${sliderVal >= tick ? 'bg-primary' : 'bg-black/50'}`} />
                                    ))}
                                </div>
                            </div>
                            <div className="flex justify-between mt-1 px-0.5">
                                {[0, 25, 50, 75, 100].map((tick) => (
                                    <Button
                                        key={tick}
                                        onClick={() => { lastAmountSource.current = 'slider'; setSliderVal(tick); }}
                                        variant="ghost"
                                        size="sm"
                                        className={`h-auto px-0 py-0 text-3xs font-medium transition-colors ${sliderVal === tick ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                                    >
                                        {tick}%
                                    </Button>
                                ))}
                            </div>
                        </div>

                        {/* ── Order options (checkboxes) ── */}
                        <div className="flex items-center gap-4 py-1 border-t border-border border-b">
                            <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                <Checkbox
                                    checked={reduceOnly}
                                    onCheckedChange={checked => setReduceOnly(Boolean(checked))}
                                    className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                />
                                <span className="text-2xs text-foreground group-hover:text-gray-300">Reduce Only</span>
                            </label>
                            {arbMode === 'LIMIT_TAKER' && (
                                <>
                                    <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                        <Checkbox
                                            checked={postOnly}
                                            onCheckedChange={checked => setPostOnly(Boolean(checked))}
                                            className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                        />
                                        <span className="text-2xs text-foreground group-hover:text-gray-300">Post Only</span>
                                    </label>
                                    <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                        <Checkbox
                                            checked={chaseEnabled}
                                            onCheckedChange={checked => setChaseEnabled(Boolean(checked))}
                                            className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                        />
                                        <span className="text-2xs text-foreground group-hover:text-gray-300">Chase</span>
                                    </label>
                                </>
                            )}
                        </div>

                        {/* ── Summary Stats ── */}
                        <div className={`bg-secondary rounded-xl p-3 space-y-2 border transition-colors ${isOverBalance && orderValue > 0 ? 'border-short/50' : 'border-border'}`}>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Order Value (per leg)</span>
                                <span className="text-white font-bold">{formatUsd(orderValue)}</span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Margin Required (per leg)</span>
                                <span className={`font-bold ${isOverBalance ? 'text-short' : 'text-white'}`}>{formatUsd(marginRequired)}</span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Est. Fees (both legs)</span>
                                <span className="text-foreground font-medium">{formatUsd(estFees)}</span>
                            </div>
                        </div>

                        {/* ── Errors / Warnings ── */}
                        {isOverBalance && orderValue > 0 && (
                            <div className="flex items-center gap-2 px-3 py-2 bg-short/10 border border-short/30 rounded-xl animate-in fade-in duration-200">
                                <AlertTriangle className="w-4 h-4 text-short shrink-0" />
                                <span className="text-2xs text-short font-medium">Insufficient margin on one or both exchanges</span>
                            </div>
                        )}
                        {submitError && (
                            <div className="flex items-center gap-2 px-3 py-2 bg-short/10 border border-short/30 rounded-xl animate-in fade-in duration-200">
                                <AlertTriangle className="w-4 h-4 text-short shrink-0" />
                                <span className="text-2xs text-short font-medium">{submitError}</span>
                            </div>
                        )}
                        {strategyResult && (
                            <div className={`flex items-center gap-2 px-3 py-2 rounded-xl animate-in fade-in duration-200 ${strategyResult.ok ? 'bg-long/10 border border-long/30' : 'bg-short/10 border border-short/30'}`}>
                                <Info className={`w-4 h-4 shrink-0 ${strategyResult.ok ? 'text-long' : 'text-short'}`} />
                                <span className={`text-2xs font-medium ${strategyResult.ok ? 'text-long' : 'text-short'}`}>{strategyResult.msg}</span>
                            </div>
                        )}

                        {/* ── Action Buttons ── */}
                        <div className="flex flex-col gap-2 mt-1">
                            {/* Strategy toggle */}
                            <div className="flex items-center justify-between">
                                <label className="flex items-center gap-2 cursor-pointer group select-none">
                                    <Checkbox
                                        checked={useStrategy}
                                        onCheckedChange={checked => { setUseStrategy(Boolean(checked)); setStrategyResult(null); }}
                                        className="size-3 rounded-[2px] border-gray-600 data-[state=checked]:bg-primary data-[state=checked]:border-primary text-black"
                                    />
                                    <span className="text-2xs text-foreground group-hover:text-gray-300">Use DN Strategy</span>
                                </label>
                                {useStrategy && (
                                    <span className="text-3xs text-muted-foreground">
                                        {arbMode === 'TAKER_TAKER' ? 'taker/taker' : !limitSwapped ? 'maker/taker' : 'taker/maker'}
                                    </span>
                                )}
                            </div>

                            {/* OPEN row */}
                            <div className="grid grid-cols-2 gap-2">
                                <Button
                                    disabled={orderValue === 0 || isOverBalance || isSubmitting || !credentialA?.id || !credentialB?.id}
                                    onClick={() => useStrategy ? handleStrategySubmit('buy') : handleArbitrageSubmit('buy')}
                                    className="w-full h-9 rounded-xl font-bold text-3xs text-black transition-all active:scale-[0.98] shadow-lg hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none p-0 overflow-hidden"
                                    style={{ background: 'linear-gradient(115deg, var(--color-long) 50%, var(--color-short) 50%)' }}
                                >
                                    {isSubmitting ? '...' : (
                                        <span className="flex items-center justify-between w-full px-2.5">
                                            <span>LONG {legLabelA}</span>
                                            <span>SHORT {legLabelB}</span>
                                        </span>
                                    )}
                                </Button>
                                <Button
                                    disabled={orderValue === 0 || isOverBalance || isSubmitting || !credentialA?.id || !credentialB?.id}
                                    onClick={() => useStrategy ? handleStrategySubmit('sell') : handleArbitrageSubmit('sell')}
                                    className="w-full h-9 rounded-xl font-bold text-3xs text-black transition-all active:scale-[0.98] shadow-lg hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none p-0 overflow-hidden"
                                    style={{ background: 'linear-gradient(115deg, var(--color-short) 50%, var(--color-long) 50%)' }}
                                >
                                    {isSubmitting ? '...' : (
                                        <span className="flex items-center justify-between w-full px-2.5">
                                            <span>SHORT {legLabelA}</span>
                                            <span>LONG {legLabelB}</span>
                                        </span>
                                    )}
                                </Button>
                            </div>

                            {/* CLOSE row */}
                            <Button
                                disabled={isSubmitting || !credentialA?.id || !credentialB?.id}
                                onClick={handleCloseAll}
                                className="w-full h-8 rounded-xl font-bold text-2xs text-foreground transition-all active:scale-[0.98] bg-secondary hover:bg-white/10 border border-border disabled:opacity-50 disabled:cursor-not-allowed truncate"
                            >
                                {isSubmitting ? 'CLOSING...' : 'CLOSE BOTH'}
                            </Button>
                        </div>
                    </div>
                </div>
            </div>

            {/* ── Leverage Modal ── */}
            <Dialog open={isLeverageModalOpen} onOpenChange={setIsLeverageModalOpen}>
                <DialogContent className="max-w-sm bg-card border border-border rounded-2xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">Adjust Leverage</DialogTitle>
                    </DialogHeader>
                    <div className="flex flex-col gap-6">
                        <div className="flex items-center justify-between">
                            <span className="text-muted-foreground text-sm">Current Leverage</span>
                            <span className="text-3xl font-bold text-primary">{leverage}x</span>
                        </div>
                        <Slider
                            value={[leverage]}
                            min={1}
                            max={maxAllowedLeverage}
                            step={1}
                            onValueChange={(value) => setLeverage(Math.min(Math.max(1, value[0] ?? leverage), maxAllowedLeverage))}
                            className="w-full"
                            rangeClassName="bg-gradient-to-r from-primary to-brand-400"
                            thumbClassName="bg-white border-2 border-primary"
                        />
                        <div className="grid grid-cols-5 gap-2">
                            {leveragePresets.map((val) => (
                                <Button
                                    key={val}
                                    onClick={() => setLeverage(val)}
                                    className={`h-7 rounded-xl text-xs font-bold transition-all ${leverage === val ? 'bg-primary text-black shadow-lg shadow-primary/20' : 'bg-secondary text-muted-foreground hover:bg-accent hover:text-white'}`}
                                >
                                    {val}x
                                </Button>
                            ))}
                        </div>
                        <div className="bg-primary/10 border border-primary/20 rounded-xl p-3 flex items-start gap-3">
                            <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                            <div className="space-y-1">
                                <p className="text-xs text-brand-300 font-bold">Max Leverage: {maxAllowedLeverage}x</p>
                                <p className="text-[10px] text-primary/80 leading-relaxed">
                                    Leverage applies to both exchange legs. High leverage increases liquidation risk.
                                </p>
                            </div>
                        </div>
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

export default ArbitrageOrderForm;
