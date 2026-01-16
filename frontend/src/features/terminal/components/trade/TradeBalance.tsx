import { useEffect, useMemo, useState } from 'react';
import { ChevronsUpDown, Check } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { ActivePosition, ExchangeAccount } from '../../types/types';

interface TradeBalanceProps {
    activeExchange: ExchangeAccount;
    activePositions: ActivePosition[];
    selectedCredentialId?: string | null;
    onCredentialChange?: (credentialId: string | null) => void;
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

interface SnapshotPosition {
    market: string;
    side?: string;
    size: number | string;
    entry_price?: number | string;
    mark_price?: number | string;
    unrealized_pnl?: number | string;
}

interface AccountSnapshot {
    ok: boolean;
    balances?: SnapshotBalance[];
    positions?: SnapshotPosition[];
    reason?: string;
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

const TradeBalance = ({
    activeExchange,
    activePositions,
    selectedCredentialId,
    onCredentialChange,
}: TradeBalanceProps) => {
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    const [internalCredentialId, setInternalCredentialId] = useState<string | null>(null);
    const credentialId = selectedCredentialId ?? internalCredentialId;
    const setCredentialId = onCredentialChange ?? setInternalCredentialId;

    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
    });

    const exchangeCredentials = useMemo(
        () =>
            (credentialsQuery.data || []).filter(
                (cred) => cred.exchange_slug === activeExchange.id,
            ),
        [credentialsQuery.data, activeExchange.id],
    );

    useEffect(() => {
        if (!exchangeCredentials.length) {
            setCredentialId(null);
            return;
        }
        if (!credentialId) {
            setCredentialId(exchangeCredentials[0].id);
            return;
        }
        const stillValid = exchangeCredentials.some(
            (cred) => cred.id === credentialId,
        );
        if (!stillValid) {
            setCredentialId(exchangeCredentials[0].id);
        }
    }, [exchangeCredentials, credentialId, setCredentialId]);

    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialId],
        queryFn: () => fetchWithAuth(`/api/v1/accounts/${credentialId}/snapshot`),
        enabled: Boolean(credentialId),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    // Calculate stats based on active exchange
    const exchangeKey = activeExchange.id.replace(/-/g, ' ').toLowerCase();
    const exchangePositions = activePositions.filter(p => {
        const venue = p.venue.toLowerCase();
        return venue.includes(exchangeKey) || venue === activeExchange.name.toLowerCase();
    });

    const toNumber = (value: number | string | undefined): number => {
        if (value === undefined) return 0;
        if (typeof value === 'number') return value;
        const cleaned = value.replace(/[$,]/g, '');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : 0;
    };

    const hasSnapshot = snapshotQuery.data?.ok;
    const snapshotBalances = hasSnapshot ? snapshotQuery.data?.balances || [] : [];
    const snapshotPositions = hasSnapshot ? snapshotQuery.data?.positions || [] : [];
    const totalBalance = snapshotBalances.reduce(
        (acc, bal) => acc + toNumber(bal.total),
        0,
    );

    const snapshotExposure = snapshotPositions.reduce((acc, pos) => {
        const size = Math.abs(toNumber(pos.size));
        const markPrice = toNumber(pos.mark_price ?? pos.entry_price);
        return acc + (size * markPrice);
    }, 0);

    const snapshotUnrealized = snapshotPositions.reduce((acc, pos) => {
        if (pos.unrealized_pnl !== undefined) {
            return acc + toNumber(pos.unrealized_pnl);
        }
        const entry = toNumber(pos.entry_price);
        const mark = toNumber(pos.mark_price);
        const size = toNumber(pos.size);
        if (!entry || !mark || !size) return acc;
        const isShort = String(pos.side || '').toLowerCase() === 'sell';
        const pnl = isShort ? (entry - mark) * size : (mark - entry) * size;
        return acc + pnl;
    }, 0);

    // Parse size strings like "$8,450" to numbers
    const fallbackExposure = exchangePositions.reduce((acc, pos) => {
        const val = parseFloat(pos.size.replace(/[$,]/g, ''));
        return acc + (isNaN(val) ? 0 : val);
    }, 0);

    const equity = hasSnapshot ? totalBalance + snapshotUnrealized : activeExchange.equity;
    const uPnl = hasSnapshot ? snapshotUnrealized : activeExchange.uPnl;

    // Maintenance Margin (Simulator: 5% of position value)
    const exposure = hasSnapshot ? snapshotExposure : fallbackExposure;
    const maintenanceMargin = exposure > 0 ? exposure * 0.05 : 0;

    // Margin Usage = Maintenance Margin / Equity
    const marginUsage = equity > 0 ? (maintenanceMargin / equity) * 100 : 0;

    // Account Leverage = Total Position Value / Equity
    const leverage = equity > 0 ? exposure / equity : 0;

    // Margin risk color
    const getMarginColor = (usage: number) => {
        if (usage < 50) return 'text-long';
        if (usage < 80) return 'text-accent-yellow';
        return 'text-short';
    };

    const accountPrefix = activeExchange.id === 'variational-omni' ? 'VOX' : 'EXT';
    const selectedCredential = exchangeCredentials.find(
        (cred) => cred.id === credentialId,
    );
    const selectedLabel =
        selectedCredential?.label ||
        selectedCredential?.api_key_hint ||
        (exchangeCredentials.length ? 'API Key' : 'No API Key');

    const statusMessage = (() => {
        if (!exchangeCredentials.length) {
            return 'No API keys connected for this exchange.';
        }
        if (snapshotQuery.isLoading) {
            return 'Loading account data...';
        }
        if (snapshotQuery.data && !snapshotQuery.data.ok) {
            const reason = snapshotQuery.data.reason || 'unavailable';
            if (reason === 'invalid_credentials') {
                return 'Account data unavailable (invalid credentials).';
            }
            if (reason === 'rate_limited') {
                return 'Account data unavailable (rate limited).';
            }
            if (reason === 'mm_bot_unavailable') {
                return 'Account data unavailable (mm bot offline).';
            }
            return `Account data unavailable (${reason}).`;
        }
        if (snapshotQuery.error) {
            return 'Account data unavailable.';
        }
        return null;
    })();

    // Format helpers
    const formatMoney = (val: number) => `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const formatPct = (val: number) => `${val.toFixed(2)}%`;
    const formatLev = (val: number) => `${val.toFixed(1)}`;

    return (
        <div className="h-full bg-bg-primary border border-none rounded-xl flex flex-col p-3 relative">
            {/* Header Row with Selector */}
            <div className="flex justify-between items-center mb-4">
                <span className="text-2xs uppercase font-medium text-text-muted">Account</span>
                <div className="relative">
                    <button
                        onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                        className="flex items-center gap-1.5 bg-bg-hover hover:bg-bg-hoverAlt border border-border rounded-lg px-2 py-1 transition-colors group"
                    >
                        <span className="text-2xs font-medium text-long group-hover:text-brand-400 transition-colors">
                            {accountPrefix}:{selectedLabel}
                        </span>
                        <ChevronsUpDown className="w-2.5 h-2.5 text-text-muted group-hover:text-text-primary" />
                    </button>

                    {/* Dropdown */}
                    {isDropdownOpen && (
                        <>
                            <div
                                className="fixed inset-0 z-40"
                                onClick={() => setIsDropdownOpen(false)}
                            />
                            <div className="absolute right-0 top-full mt-1 w-48 bg-bg-dropdown border border-border rounded-lg shadow-xl z-50 py-1 animate-in fade-in slide-in-from-top-2 duration-150">
                                {exchangeCredentials.length === 0 && (
                                    <div className="px-3 py-2 text-2xs text-text-muted">
                                        No API keys connected
                                    </div>
                                )}
                                {exchangeCredentials.map(credential => (
                                    <button
                                        key={credential.id}
                                        onClick={() => {
                                            setCredentialId(credential.id);
                                            setIsDropdownOpen(false);
                                        }}
                                        className={`w-full flex items-center justify-between px-3 py-2 text-2xs hover:bg-bg-hover transition-colors ${credentialId === credential.id ? 'text-brand-400' : 'text-text-secondary'
                                            }`}
                                    >
                                        <div className="flex flex-col items-start">
                                            <span className="font-medium">{accountPrefix}:{credential.label || credential.api_key_hint || 'API Key'}</span>
                                            <span className="text-3xs text-text-muted capitalize">trading</span>
                                        </div>
                                        {credentialId === credential.id && (
                                            <Check className="w-3.5 h-3.5 text-brand-400" />
                                        )}
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                </div>
            </div>

            {statusMessage && (
                <div className="mb-3 text-3xs text-text-muted">
                    {statusMessage}
                </div>
            )}

            {/* Data Rows */}
            <div className="flex flex-col gap-3">
                {/* Unrealized PnL */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Unrealized PnL</span>
                    <span className={`text-2xs font-medium text-right ${uPnl >= 0 ? 'text-long' : 'text-short'}`}>
                        {formatMoney(uPnl)}
                    </span>
                </div>

                {/* Equity */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Equity</span>
                    <span className="text-2xs font-medium text-text-primary text-right">
                        {formatMoney(equity)}
                    </span>
                </div>

                {/* Margin Ratio with color indication */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Margin Ratio</span>
                    <span className={`text-2xs font-medium text-right ${getMarginColor(marginUsage)}`}>
                        {formatPct(marginUsage)}
                    </span>
                </div>

                {/* Exposure */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Exposure</span>
                    <span className="text-2xs font-medium text-text-primary text-right">
                        {formatMoney(exposure)}
                    </span>
                </div>

                {/* Account Leverage */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-text-muted font-medium">Account Leverage</span>
                    <span className="text-2xs font-medium text-text-primary text-right">
                        {formatLev(leverage)}x
                    </span>
                </div>
            </div>
        </div>
    );
};

export default TradeBalance;
