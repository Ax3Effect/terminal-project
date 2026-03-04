import { useEffect, useState, useMemo } from 'react';
import { Loader2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ExtendedDatafeed } from '../../../datafeed/Datafeed';
import type { ExchangeAccount } from '../../../types/types';
import { resolveQuoteBalanceFromSnapshot } from '../../../utils/balanceGroups';
import { requestWithAuth, fetchWithAuth } from '../../../utils/requestWithAuth';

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

interface AvellanedaConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair: string };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
    streamConnected?: boolean;
}

const ORDERS_PER_SIDE = 5;

type Mode = 'manual' | 'auto_risk';
type DurationUnit = 'minutes' | 'hours' | 'days';

const DURATION_MULTIPLIERS: Record<DurationUnit, number> = {
    minutes: 60,
    hours: 3600,
    days: 86400,
};

const AvellanedaConfigurator = ({
    credentialId,
    activeTicker,
    activeExchange,
    onClose,
    streamConnected: _streamConnected = false,
}: AvellanedaConfiguratorProps) => {
    const activePair = typeof activeTicker?.pair === 'string' && activeTicker.pair.trim() ? activeTicker.pair : 'BTC-USD';
    const asset = (activePair.includes('/') ? activePair.split('/')[0] : activePair.split('-')[0]) || 'BTC';
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const quoteAsset = ((pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase()) || 'USD';
    const [budget, setBudget] = useState('');
    const [leverage, setLeverage] = useState('50');
    const [minSpread, setMinSpread] = useState('0.1');
    const [gamma, setGamma] = useState('0.1');
    const [mode, setMode] = useState<Mode>('manual');
    const [maxDrawdown, setMaxDrawdown] = useState('');
    const [durationValue, setDurationValue] = useState('');
    const [durationUnit, setDurationUnit] = useState<DurationUnit>('hours');
    const [isDeploying, setIsDeploying] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [midPrice, setMidPrice] = useState<number | null>(null);

    // Fetch mid price via ExtendedDatafeed (WS cache → HTTP fallback)
    useEffect(() => {
        if (!activeTicker?.pair || !activeExchange?.id) return;
        const symbol = activeTicker.pair.replace('/', '-');
        ExtendedDatafeed.getMidPrice(activeExchange.id, symbol).then((price) => {
            if (price && price > 0) setMidPrice(price);
        });
    }, [activeTicker?.pair, activeExchange?.id]);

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

    const budgetNum = parseFloat(budget) || 0;
    const leverageNum = parseFloat(leverage) || 1;
    const gammaNum = parseFloat(gamma);
    const maxDrawdownNum = parseFloat(maxDrawdown) || 0;
    const durationNum = parseFloat(durationValue) || 0;
    const durationInSeconds = durationNum * DURATION_MULTIPLIERS[durationUnit];

    // Auto-calculate position sizing
    const maxNotional = budgetNum * leverageNum;
    const maxPosition = midPrice && midPrice > 0 ? maxNotional / midPrice : 0;
    const orderSize = maxPosition / ORDERS_PER_SIDE;

    // Round to reasonable precision (4 decimals for BTC-like, 2 for cheaper assets)
    const precision = midPrice && midPrice > 1000 ? 4 : 2;
    const maxPositionRounded = parseFloat(maxPosition.toFixed(precision));
    const orderSizeRounded = parseFloat(orderSize.toFixed(precision));

    const baseValid =
        credentialId &&
        activeTicker?.pair &&
        budgetNum > 0 &&
        leverageNum >= 1 &&
        midPrice &&
        midPrice > 0 &&
        maxPositionRounded > 0 &&
        orderSizeRounded > 0;

    const isValid =
        baseValid &&
        (mode === 'manual'
            ? gammaNum >= 0.01 && gammaNum <= 10
            : maxDrawdownNum > 0);

    const handleDeploy = async () => {
        if (!isValid) return;
        setIsDeploying(true);
        setError(null);

        const market = activeTicker!.pair.replace('/', '-');
        const exchangeSlug = activeExchange?.id || 'extended';

        const configPayload: Record<string, unknown> = {
            market,
            order_size: String(orderSizeRounded),
            max_position: String(maxPositionRounded),
            min_spread_bps: minSpread,
            post_only: true,
            cooldown_seconds: 5,
            use_websocket: true,
            dynamic_kappa: true,
            order_optimization: true,
        };

        if (mode === 'manual') {
            configPayload.gamma = gamma;
        } else {
            configPayload.max_drawdown = maxDrawdownNum;
            configPayload.session_duration_seconds = durationInSeconds;
            configPayload.gamma_min = '0.1';
            configPayload.gamma_max = '1.0';
            configPayload.gamma = '0.1';
        }

        const payload = {
            name: `Avellaneda MM ${market}`,
            exchange_slug: exchangeSlug,
            credential_id: credentialId,
            strategy_type: 'avellaneda',
            config: configPayload,
        };

        try {
            await requestWithAuth<{ ok: boolean; message?: string }>('/api/v1/strategies/validate', {
                method: 'POST',
                body: {
                    exchange_slug: exchangeSlug,
                    strategy_type: 'avellaneda',
                    credential_id: credentialId,
                    config: configPayload,
                },
            });
            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: payload,
            });
            await requestWithAuth(`/api/v1/strategies/${strategy.id}/start`, {
                method: 'POST',
            });
            window.dispatchEvent(new CustomEvent('strategy-deployed'));
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Deploy failed');
        } finally {
            setIsDeploying(false);
        }
    };

    const inputClass = "h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none";

    return (
        <div className="p-4">
            <div className="flex items-center justify-between mb-4">
                <div>
                    <h3 className="text-sm font-medium text-foreground">Avellaneda-Stoikov</h3>
                    <p className="text-2xs text-muted-foreground">Adaptive market making with inventory risk</p>
                </div>
                <button
                    onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground"
                >
                    <X className="w-4 h-4" />
                </button>
            </div>

            {/* Mode toggle */}
            <div className="flex gap-1 mb-3 p-0.5 bg-input/50 rounded-lg w-fit">
                <button
                    onClick={() => setMode('manual')}
                    className={`px-3 py-1 text-2xs font-medium rounded-md transition-colors ${
                        mode === 'manual'
                            ? 'bg-background text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground'
                    }`}
                >
                    Manual
                </button>
                <button
                    onClick={() => setMode('auto_risk')}
                    className={`px-3 py-1 text-2xs font-medium rounded-md transition-colors ${
                        mode === 'auto_risk'
                            ? 'bg-background text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground'
                    }`}
                >
                    Auto Risk
                </button>
            </div>

            {error && (
                <div className="mb-3 px-3 py-2 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg">
                    {error}
                </div>
            )}

            <div className={`grid gap-3 ${mode === 'auto_risk' ? 'grid-cols-8' : 'grid-cols-7'}`}>
                {/* Asset */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Asset</label>
                    <div className="flex items-center gap-2 px-3 h-9 bg-input border border-border rounded-lg">
                        {activeExchange?.logoFile && (
                            <img src={activeExchange.logoFile} alt="" className="w-4 h-4 rounded-full" />
                        )}
                        <span className="text-sm font-medium">{asset}/USD</span>
                    </div>
                    {midPrice ? (
                        <p className="text-[10px] leading-tight text-muted-foreground/60">${midPrice.toLocaleString(undefined, { maximumFractionDigits: 2 })}</p>
                    ) : (
                        <p className="text-[10px] leading-tight text-muted-foreground/60 animate-pulse">Loading price...</p>
                    )}
                </div>

                {/* Budget */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase flex items-center gap-1">
                        Budget ($)
                        {availableBalance != null && (
                            <span className="text-muted-foreground font-normal normal-case">· ${availableBalance.toLocaleString('en-US', { maximumFractionDigits: 0 })}</span>
                        )}
                    </label>
                    <div className="relative">
                        <Input
                            type="number"
                            value={budget}
                            onChange={(e) => setBudget(e.target.value)}
                            placeholder="50"
                            step="any"
                            min={1}
                            className={`${inputClass} ${availableBalance != null ? 'pr-10' : ''}`}
                        />
                        {availableBalance != null && (
                            <button
                                onClick={() => setBudget(String(Math.floor(availableBalance)))}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground hover:text-foreground transition-colors"
                            >
                                MAX
                            </button>
                        )}
                    </div>
                    <p className="text-[10px] leading-tight text-muted-foreground/60">How much USD to allocate</p>
                </div>

                {/* Leverage */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Leverage</label>
                    <Input
                        type="number"
                        value={leverage}
                        onChange={(e) => setLeverage(e.target.value)}
                        placeholder="50"
                        step="1"
                        min={1}
                        max={200}
                        className={inputClass}
                    />
                    <p className="text-[10px] leading-tight text-muted-foreground/60">
                        {budgetNum > 0 ? `$${maxNotional.toLocaleString()} notional` : 'Your market leverage'}
                    </p>
                </div>

                {/* Min Spread */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Min Spread (bps)</label>
                    <Input
                        type="number"
                        value={minSpread}
                        onChange={(e) => setMinSpread(e.target.value)}
                        placeholder="0.1"
                        step="0.1"
                        min={0.1}
                        max={500}
                        className={inputClass}
                    />
                    <p className="text-[10px] leading-tight text-muted-foreground/60">Minimum quote spread</p>
                </div>

                {/* Mode-dependent column */}
                {mode === 'manual' ? (
                    <div className="space-y-1.5">
                        <label className="text-2xs text-muted-foreground uppercase">Gamma</label>
                        <Input
                            type="number"
                            value={gamma}
                            onChange={(e) => setGamma(e.target.value)}
                            placeholder="0.1"
                            step="0.01"
                            min={0.01}
                            max={10}
                            className={inputClass}
                        />
                        <p className="text-[10px] leading-tight text-muted-foreground/60">Low = tight spread, high = wide &amp; safe</p>
                    </div>
                ) : (
                    <div className="space-y-1.5">
                        <label className="text-2xs text-muted-foreground uppercase">Max Drawdown ($)</label>
                        <Input
                            type="number"
                            value={maxDrawdown}
                            onChange={(e) => setMaxDrawdown(e.target.value)}
                            placeholder="100"
                            step="any"
                            min={1}
                            className={inputClass}
                        />
                        <p className="text-[10px] leading-tight text-muted-foreground/60">Stop loss from peak equity</p>
                    </div>
                )}

                {/* Duration (auto risk) or Position (manual) */}
                {mode === 'auto_risk' ? (
                    <div className="space-y-1.5">
                        <label className="text-2xs text-muted-foreground uppercase">Duration</label>
                        <div className="flex gap-1">
                            <Input
                                type="number"
                                value={durationValue}
                                onChange={(e) => setDurationValue(e.target.value)}
                                placeholder="4"
                                step="any"
                                min={0}
                                className={`${inputClass} flex-1 min-w-0`}
                            />
                            <select
                                value={durationUnit}
                                onChange={(e) => setDurationUnit(e.target.value as DurationUnit)}
                                className="h-9 px-1.5 text-2xs bg-input border border-border rounded-lg text-foreground"
                            >
                                <option value="minutes">min</option>
                                <option value="hours">hr</option>
                                <option value="days">day</option>
                            </select>
                        </div>
                        <p className="text-[10px] leading-tight text-muted-foreground/60">
                            {durationNum > 0 ? `${durationInSeconds}s session` : '0 = infinite'}
                        </p>
                    </div>
                ) : null}

                {/* Computed sizing */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Position</label>
                    <div className="flex flex-col justify-center h-9 px-3 bg-input/50 border border-border rounded-lg">
                        {maxPositionRounded > 0 ? (
                            <span className="text-sm font-medium tabular-nums">{maxPositionRounded} {asset}</span>
                        ) : (
                            <span className="text-sm text-muted-foreground">--</span>
                        )}
                    </div>
                    <p className="text-[10px] leading-tight text-muted-foreground/60">
                        {orderSizeRounded > 0
                            ? `${ORDERS_PER_SIDE} orders x ${orderSizeRounded} ${asset}`
                            : 'Max pos / order size'}
                    </p>
                </div>

                {/* Deploy */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                    <Button
                        onClick={handleDeploy}
                        disabled={!isValid || isDeploying}
                        className="w-full h-9 bg-primary hover:bg-primary text-black text-sm font-medium disabled:bg-input disabled:text-muted-foreground"
                    >
                        {isDeploying ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                            'Deploy'
                        )}
                    </Button>
                </div>
            </div>

            {!credentialId && (
                <p className="mt-2 text-2xs text-amber-400">Connect exchange credentials to deploy</p>
            )}
        </div>
    );
};

export default AvellanedaConfigurator;
