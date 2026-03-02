import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ExtendedDatafeed } from '../../../datafeed/Datafeed';
import { EXCHANGE_ACCOUNTS } from '../../../data/constants';
import type { ExchangeAccount } from '../../../types/types';
import { requestWithAuth, fetchWithAuth } from '../../../utils/requestWithAuth';

interface HedgedMMConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair: string };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
    streamConnected?: boolean;
}

interface ExchangeCredential {
    id: string;
    exchange_slug: string;
    label: string | null;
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

type Direction = 'long' | 'short';
type DurationPreset = '15m' | '30m' | '1h' | '4h' | '1d' | 'custom';

const DURATION_HOURS: Record<Exclude<DurationPreset, 'custom'>, number> = {
    '15m': 0.25,
    '30m': 0.5,
    '1h': 1,
    '4h': 4,
    '1d': 24,
};

const exchangeInfo = (slug: string) =>
    EXCHANGE_ACCOUNTS.find((e) => e.id === slug);

type GroupedCredentials = Record<string, { exchange: ReturnType<typeof exchangeInfo>; creds: ExchangeCredential[] }>;

const credDisplayLabel = (cred: ExchangeCredential) =>
    cred.label || cred.exchange_slug;

const CredDropdown = ({
    value,
    onChange,
    credentials,
    groupedCredentials,
}: {
    value: string;
    onChange: (v: string) => void;
    credentials: ExchangeCredential[];
    groupedCredentials: GroupedCredentials;
}) => {
    const selected = credentials.find((c) => c.id === value);
    const selExchange = exchangeInfo(selected?.exchange_slug || '');
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <button className="flex w-full items-center gap-2 h-9 px-2.5 bg-input border border-border rounded-lg text-sm text-foreground hover:bg-accent transition-colors">
                    {selExchange?.logoFile && (
                        <img src={selExchange.logoFile} alt="" className="w-4 h-4 rounded-full shrink-0" />
                    )}
                    <span className="truncate flex-1 text-left">
                        {selected
                            ? `${selExchange?.name || selected.exchange_slug} — ${credDisplayLabel(selected)}`
                            : 'Select...'}
                    </span>
                    <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
                {Object.entries(groupedCredentials).map(([slug, group], gi) => (
                    <div key={slug}>
                        {gi > 0 && <DropdownMenuSeparator />}
                        <DropdownMenuLabel className="flex items-center gap-2">
                            {group.exchange?.logoFile && (
                                <img src={group.exchange.logoFile} alt="" className="w-3.5 h-3.5 rounded-full" />
                            )}
                            {group.exchange?.name || slug}
                        </DropdownMenuLabel>
                        {group.creds.map((c) => (
                            <DropdownMenuItem
                                key={c.id}
                                onSelect={() => onChange(c.id)}
                                className={c.id === value ? 'bg-accent' : ''}
                            >
                                <span className="truncate">{credDisplayLabel(c)}</span>
                            </DropdownMenuItem>
                        ))}
                    </div>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

const HedgedMMConfigurator = ({
    credentialId,
    activeTicker,
    activeExchange,
    onClose,
    streamConnected = false,
}: HedgedMMConfiguratorProps) => {
    const activePair = typeof activeTicker?.pair === 'string' && activeTicker.pair.trim() ? activeTicker.pair : 'BTC-USD';
    const asset = (activePair.includes('/') ? activePair.split('/')[0] : activePair.split('-')[0]) || 'BTC';
    const market = activePair.replace('/', '-');
    const pairParts = activePair.includes('/') ? activePair.split('/') : activePair.split('-');
    const quoteAsset = ((pairParts[1] || 'USD').replace(/PERP$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase()) || 'USD';

    // Direction
    const [direction, setDirection] = useState<Direction>('long');

    // Credentials
    const [credentials, setCredentials] = useState<ExchangeCredential[]>([]);
    const [makerCredentialId, setMakerCredentialId] = useState<string>(credentialId || '');
    const [takerCredentialId, setTakerCredentialId] = useState<string>('');

    // Parameters
    const [targetVolume, setTargetVolume] = useState('10000');
    const [targetOI, setTargetOI] = useState('100');
    const [margin, setMargin] = useState('');
    const [stopLossPct, setStopLossPct] = useState('75');

    // Duration
    const [durationPreset, setDurationPreset] = useState<DurationPreset>('1h');
    const [customDuration, setCustomDuration] = useState('');
    const [customDurationUnit, setCustomDurationUnit] = useState<'minutes' | 'hours'>('hours');

    // UI state
    const [isDeploying, setIsDeploying] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [midPrice, setMidPrice] = useState<number | null>(null);

    // Compute session hours from duration
    const sessionHours = useMemo(() => {
        if (durationPreset !== 'custom') return DURATION_HOURS[durationPreset];
        const val = parseFloat(customDuration) || 0;
        return customDurationUnit === 'minutes' ? val / 60 : val;
    }, [durationPreset, customDuration, customDurationUnit]);

    // Fetch ALL credentials
    useEffect(() => {
        fetchWithAuth<ExchangeCredential[]>('/api/v1/keys')
            .then((creds) => {
                setCredentials(creds);
                // Default maker to current exchange credential
                if (credentialId) {
                    setMakerCredentialId(credentialId);
                } else if (creds.length > 0) {
                    setMakerCredentialId(creds[0].id);
                }
                // Default taker to first credential on a DIFFERENT exchange
                const makerSlug = credentialId
                    ? creds.find((c) => c.id === credentialId)?.exchange_slug
                    : creds[0]?.exchange_slug;
                const takerCred = creds.find((c) => c.exchange_slug !== makerSlug);
                if (takerCred) setTakerCredentialId(takerCred.id);
                else if (creds.length > 1) setTakerCredentialId(creds[1].id);
            })
            .catch(() => setCredentials([]));
    }, [credentialId]);

    // Fetch mid price
    useEffect(() => {
        if (!activeTicker?.pair || !activeExchange?.id) return;
        const symbol = activeTicker.pair.replace('/', '-');
        ExtendedDatafeed.getMidPrice(activeExchange.id, symbol).then((price) => {
            if (price && price > 0) setMidPrice(price);
        });
    }, [activeTicker?.pair, activeExchange?.id]);

    // Snapshot balance for maker credential
    const makerSnapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', makerCredentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${makerCredentialId}/snapshot`);
            if (!data.ok && data.is_temporary) throw new Error(data.reason || 'snapshot_unavailable');
            return data;
        },
        enabled: Boolean(makerCredentialId),
        staleTime: 10_000,
        refetchInterval: streamConnected ? false : 15_000,
    });

    // Snapshot balance for taker credential
    const takerSnapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', takerCredentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${takerCredentialId}/snapshot`);
            if (!data.ok && data.is_temporary) throw new Error(data.reason || 'snapshot_unavailable');
            return data;
        },
        enabled: Boolean(takerCredentialId),
        staleTime: 10_000,
        refetchInterval: streamConnected ? false : 15_000,
    });

    const makerBalance = useMemo(() => {
        const balances = makerSnapshotQuery.data?.balances;
        if (!balances) return null;
        const matching = balances.filter(b => b.asset.toUpperCase() === quoteAsset);
        const total = matching.reduce((acc, b) => acc + parseFloat(String(b.available ?? b.total)), 0);
        return total > 0 ? total : null;
    }, [makerSnapshotQuery.data, quoteAsset]);

    const takerBalance = useMemo(() => {
        const balances = takerSnapshotQuery.data?.balances;
        if (!balances) return null;
        const matching = balances.filter(b => b.asset.toUpperCase() === quoteAsset);
        const total = matching.reduce((acc, b) => acc + parseFloat(String(b.available ?? b.total)), 0);
        return total > 0 ? total : null;
    }, [takerSnapshotQuery.data, quoteAsset]);

    // Derived values
    const targetVolumeNum = parseFloat(targetVolume) || 0;
    const targetOINum = parseFloat(targetOI) || 0;
    const marginNum = parseFloat(margin) || 0;
    const stopLossPctNum = parseFloat(stopLossPct) || 75;

    const oiTokens = midPrice && midPrice > 0 ? targetOINum / midPrice : 0;
    const orderSizeTokens = oiTokens * 0.10;
    const precision = midPrice && midPrice > 1000 ? 4 : 3;
    const orderSizeRounded = parseFloat(orderSizeTokens.toFixed(precision));

    const estCycleTime = 8;
    const totalCycles = sessionHours > 0 ? (sessionHours * 3600) / estCycleTime : 0;
    const volPerExchange = targetVolumeNum / 2;

    // Credential helpers
    const makerCred = credentials.find((c) => c.id === makerCredentialId);
    const takerCred = credentials.find((c) => c.id === takerCredentialId);
    const makerExchange = exchangeInfo(makerCred?.exchange_slug || '');
    const takerExchange = exchangeInfo(takerCred?.exchange_slug || '');

    // Group credentials by exchange for dropdown
    const groupedCredentials = useMemo(() => {
        const groups: Record<string, { exchange: ReturnType<typeof exchangeInfo>; creds: ExchangeCredential[] }> = {};
        for (const c of credentials) {
            if (!groups[c.exchange_slug]) {
                groups[c.exchange_slug] = { exchange: exchangeInfo(c.exchange_slug), creds: [] };
            }
            groups[c.exchange_slug].creds.push(c);
        }
        return groups;
    }, [credentials]);

    const isValid =
        makerCredentialId !== takerCredentialId &&
        makerCredentialId &&
        takerCredentialId &&
        targetVolumeNum > 0 &&
        targetOINum > 0 &&
        sessionHours > 0 &&
        orderSizeRounded > 0;

    const handleDeploy = async () => {
        if (!isValid) return;
        if (makerCredentialId === takerCredentialId) {
            setError('Maker and taker credentials must differ');
            return;
        }
        setIsDeploying(true);
        setError(null);

        const makerExchangeSlug = makerCred?.exchange_slug || activeExchange?.id || '';
        const takerExchangeSlug = takerCred?.exchange_slug || '';

        const configPayload = {
            market_a: market,
            market_b: market,
            target_volume_notional: String(targetVolumeNum),
            target_oi_notional: String(targetOINum),
            session_hours: sessionHours,
            order_size: String(orderSizeRounded),
            buildup_side: direction === 'long' ? 'buy' : 'sell',
            cooldown_seconds: 2,
            ...(marginNum > 0 ? { margin: String(marginNum), stop_loss_pct: stopLossPctNum } : {}),
        };

        try {
            await requestWithAuth<{ ok: boolean; message?: string }>('/api/v1/strategies/validate', {
                method: 'POST',
                body: {
                    exchange_slug: makerExchangeSlug,
                    strategy_type: 'hedged_mm',
                    credential_id: makerCredentialId,
                    config: configPayload,
                },
            });

            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: {
                    name: `HMM ${direction.toUpperCase()} ${market}`,
                    exchange_slug: makerExchangeSlug,
                    credential_id: makerCredentialId,
                    strategy_type: 'hedged_mm',
                    config: configPayload,
                },
            });

            await requestWithAuth(`/api/v1/strategies/${strategy.id}/legs`, {
                method: 'POST',
                body: {
                    exchange_slug: makerExchangeSlug,
                    credential_id: makerCredentialId,
                    market: market,
                    role: 'maker',
                },
            });

            await requestWithAuth(`/api/v1/strategies/${strategy.id}/legs`, {
                method: 'POST',
                body: {
                    exchange_slug: takerExchangeSlug,
                    credential_id: takerCredentialId,
                    market: market,
                    role: 'taker',
                },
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

    const inputClass =
        'h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none';

    const fmtPrice = (n: number) =>
        n.toLocaleString(undefined, { maximumFractionDigits: 2 });

    const warning = !makerCredentialId
        ? 'Select maker credentials'
        : !takerCredentialId
            ? 'Select taker credentials'
            : makerCredentialId === takerCredentialId
                ? 'Maker and taker should differ'
                : null;

    return (
        <div className="px-4 py-3 space-y-2.5">
            {/* Header row: title + direction + market + close */}
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <h3 className="text-sm font-medium text-foreground">Hedged MM</h3>
                    <div className="flex items-center bg-input rounded-lg p-0.5">
                        {(['long', 'short'] as const).map((d) => (
                            <button
                                key={d}
                                onClick={() => setDirection(d)}
                                className={`px-2.5 py-0.5 text-2xs font-medium rounded-xl transition-colors ${
                                    direction === d
                                        ? d === 'long'
                                            ? 'bg-emerald-500/20 text-emerald-400'
                                            : 'bg-red-500/20 text-red-400'
                                        : 'text-muted-foreground hover:text-foreground'
                                }`}
                            >
                                {d === 'long' ? 'Long' : 'Short'}
                            </button>
                        ))}
                    </div>
                    <span className="text-2xs font-medium text-muted-foreground">{asset}/USD</span>
                </div>
                <button onClick={onClose} className="p-1 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground">
                    <X className="w-4 h-4" />
                </button>
            </div>

            {error && (
                <div className="px-3 py-1.5 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg">{error}</div>
            )}

            {/* Main controls row */}
            <div className="grid gap-2 items-end" style={{ gridTemplateColumns: '1.5fr 1.5fr 1fr 1fr auto 1fr 0.6fr auto' }}>
                {/* Maker */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">Maker</label>
                    <CredDropdown value={makerCredentialId} onChange={setMakerCredentialId} credentials={credentials} groupedCredentials={groupedCredentials} />
                </div>

                {/* Taker */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">Taker</label>
                    <CredDropdown value={takerCredentialId} onChange={setTakerCredentialId} credentials={credentials} groupedCredentials={groupedCredentials} />
                </div>

                {/* Volume */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">Vol ($)</label>
                    <Input type="number" value={targetVolume} onChange={(e) => setTargetVolume(e.target.value)} placeholder="10000" step="any" min={1} className={inputClass} />
                </div>

                {/* OI */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">OI ($)</label>
                    <Input type="number" value={targetOI} onChange={(e) => setTargetOI(e.target.value)} placeholder="100" step="any" min={1} className={inputClass} />
                </div>

                {/* Duration */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">Duration</label>
                    <div className="flex items-center gap-0.5">
                        {(['15m', '30m', '1h', '4h', '1d'] as const).map((d) => (
                            <button
                                key={d}
                                onClick={() => setDurationPreset(durationPreset === d ? 'custom' : d)}
                                className={`px-1.5 h-9 text-2xs font-medium rounded-lg transition-colors ${
                                    durationPreset === d ? 'bg-accent text-foreground' : 'bg-input text-muted-foreground hover:text-foreground'
                                }`}
                            >
                                {d}
                            </button>
                        ))}
                        {durationPreset === 'custom' && (
                            <>
                                <Input type="number" value={customDuration} onChange={(e) => setCustomDuration(e.target.value)} placeholder="1" min={1} className={`${inputClass} w-12`} />
                                <select value={customDurationUnit} onChange={(e) => setCustomDurationUnit(e.target.value as 'minutes' | 'hours')} className="h-9 px-1 text-2xs bg-input border border-border rounded-lg text-foreground">
                                    <option value="minutes">m</option>
                                    <option value="hours">h</option>
                                </select>
                            </>
                        )}
                    </div>
                </div>

                {/* Margin */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">Margin ($)</label>
                    <Input type="number" value={margin} onChange={(e) => setMargin(e.target.value)} placeholder="--" step="any" min={0} className={inputClass} />
                </div>

                {/* Stop % */}
                <div className="space-y-1">
                    <label className="text-2xs text-muted-foreground uppercase">Stop %</label>
                    <Input type="number" value={stopLossPct} onChange={(e) => setStopLossPct(e.target.value)} placeholder="75" step="1" min={1} max={100} className={inputClass} />
                </div>

                {/* Deploy */}
                <div>
                    <Button
                        onClick={handleDeploy}
                        disabled={!isValid || isDeploying}
                        className={`w-full h-9 text-sm font-medium disabled:bg-input disabled:text-muted-foreground ${
                            direction === 'long' ? 'bg-emerald-500 hover:bg-emerald-600 text-black' : 'bg-red-500 hover:bg-red-600 text-white'
                        }`}
                    >
                        {isDeploying ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Deploy'}
                    </Button>
                </div>
            </div>

            {/* Info block */}
            {midPrice && midPrice > 0 && targetOINum > 0 && sessionHours > 0 && (
                <div className="px-3 py-2 bg-input/30 border border-border/50 rounded-lg space-y-2">
                    {/* Calculator */}
                    <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-[11px] text-muted-foreground">
                        <span>Maker: {makerExchange?.name || makerCred?.exchange_slug || '—'} {market}{makerBalance != null ? ` · $${makerBalance.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : ''}</span>
                        <span>Taker: {takerExchange?.name || takerCred?.exchange_slug || '—'} {market}{takerBalance != null ? ` · $${takerBalance.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : ''}</span>
                        <span>
                            Direction: <span className={direction === 'long' ? 'text-emerald-400' : 'text-red-400'}>
                                {direction === 'long' ? 'LONG' : 'SHORT'}
                            </span> ({direction === 'long' ? 'buy' : 'sell'} on maker)
                        </span>
                        <span>Session: {sessionHours >= 1 ? `${sessionHours.toFixed(1)}h` : `${(sessionHours * 60).toFixed(0)}m`}</span>
                        <span>OI: ~{oiTokens.toFixed(precision)} {asset} (${fmtPrice(targetOINum)}) each side</span>
                        <span>Volume: ~${fmtPrice(volPerExchange)} per exchange</span>
                        <span>Order size: ~{orderSizeRounded} {asset} (${fmtPrice(orderSizeRounded * midPrice)})</span>
                        <span>Cycles: ~{Math.round(totalCycles)} @ {estCycleTime}s/cycle</span>
                    </div>

                    {/* How it works */}
                    <div className="border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground/80 space-y-1">
                        <p className="text-muted-foreground font-medium">How it works</p>
                        <p>
                            <span className="text-foreground/70">Phase 1 — Buildup</span> (first ~5% of session):
                            {' '}Places POST_ONLY {direction === 'long' ? 'buy' : 'sell'} orders on Maker, instantly hedges each fill
                            with a MARKET {direction === 'long' ? 'sell' : 'buy'} on Taker. Builds up to target OI on both sides.
                        </p>
                        <p>
                            <span className="text-foreground/70">Phase 2 — Churn</span> (remaining ~95%):
                            {' '}Round-trips ({direction === 'long' ? 'sell→buy→sell' : 'buy→sell→buy'}...) around the OI position
                            to generate target volume. Each maker fill is hedged immediately on taker.
                        </p>
                        <p>
                            <span className="text-foreground/70">Urgency</span>:
                            {' '}Adapts speed automatically — if behind schedule, increases order size (up to 5x),
                            tightens price (up to best+1tick), and shortens cooldowns. Never crosses the spread.
                        </p>
                        <p>
                            <span className="text-foreground/70">Unwind</span>:
                            {' '}At session end, closes all positions — limit orders on Maker (repricing every 5s),
                            falls back to market after 60s. Then market-closes Taker side.
                        </p>
                        <p>
                            <span className="text-foreground/70">Safety</span>:
                            {' '}Position reconciliation every 30s. Tracks all execution costs: spread between fill prices + fees from both legs.
                            {marginNum > 0
                                ? ` Allocated margin: $${fmtPrice(marginNum)}. Stops and unwinds when costs reach ${stopLossPctNum}% ($${fmtPrice(marginNum * stopLossPctNum / 100)}).`
                                : ' Set Margin to enable auto-stop based on execution cost.'}
                        </p>
                    </div>
                </div>
            )}

            {warning && <p className="text-2xs text-amber-400">{warning}</p>}
        </div>
    );
};

export default HedgedMMConfigurator;
