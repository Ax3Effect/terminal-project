import { useEffect, useMemo, useState } from 'react';
import { ChevronsUpDown, Check } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { ExchangeAccount } from '../../types/types';

interface TradeBalanceProps {
    activeExchange: ExchangeAccount;
    selectedCredentialId?: string | null;
    onCredentialChange?: (credentialId: string | null) => void;
    streamConnected?: boolean;
    tabMode?: boolean;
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
    detail?: string;
    is_temporary?: boolean;
}

type SnapshotError = Error & { snapshot?: AccountSnapshot };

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
    selectedCredentialId,
    onCredentialChange,
    streamConnected = false,
    tabMode = false,
}: TradeBalanceProps) => {
    const debugEthereal =
        typeof window !== 'undefined' &&
        window.localStorage.getItem('cent_debug_ethereal') === '1' &&
        activeExchange.id === 'ethereal';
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
        // Avoid clearing the selected credential while credentials are still loading/refetching,
        // which can cause downstream queries (positions, orderbook subs) to briefly reset to empty.
        if (!credentialsQuery.isSuccess) return;
        if (debugEthereal) {
            console.log(
                `[TradeBalance] creds exchange=${activeExchange.id} isFetching=${credentialsQuery.isFetching} exchangeCreds=${exchangeCredentials.length} currentCred=${credentialId ?? 'null'}`,
            );
        }
        if (!exchangeCredentials.length) {
            if (debugEthereal) console.log('[TradeBalance] setting credentialId=null (no exchange credentials)');
            setCredentialId(null);
            return;
        }
        if (!credentialId) {
            if (debugEthereal) console.log(`[TradeBalance] selecting default credentialId=${exchangeCredentials[0].id}`);
            setCredentialId(exchangeCredentials[0].id);
            return;
        }
        const stillValid = exchangeCredentials.some(
            (cred) => cred.id === credentialId,
        );
        if (!stillValid) {
            if (debugEthereal) console.log(`[TradeBalance] credentialId invalid; switching to ${exchangeCredentials[0].id}`);
            setCredentialId(exchangeCredentials[0].id);
        }
    }, [credentialsQuery.isSuccess, exchangeCredentials, credentialId, setCredentialId]);

    const snapshotQuery = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credentialId],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(
                `/api/v1/accounts/${credentialId}/snapshot`,
            );
            // For temporary failures, keep last good data in the cache to avoid positions flicker.
            if (!data.ok && data.is_temporary) {
                const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable');
                err.snapshot = data;
                throw err;
            }
            return data;
        },
        enabled: Boolean(credentialId),
        staleTime: 10_000,
        // Ethereal trading stream support is incomplete; keep polling even when the stream socket is connected.
        refetchInterval: activeExchange.id === 'ethereal' ? 15_000 : (streamConnected ? false : 15_000),
    });

    const toNumber = (value: number | string | null | undefined): number => {
        if (value === undefined || value === null) return 0;
        if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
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

    const useSnapshot = Boolean(hasSnapshot);
    const equity = useSnapshot ? totalBalance + snapshotUnrealized : 0;
    const uPnl = useSnapshot ? snapshotUnrealized : 0;

    // Maintenance Margin (Simulator: 5% of position value)
    const exposure = useSnapshot ? snapshotExposure : 0;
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
        const tempReason = (snapshotQuery.error as SnapshotError | null)?.snapshot?.reason;
        const tempDetail = (snapshotQuery.error as SnapshotError | null)?.snapshot?.detail;
        if (tempReason) {
            const reason = tempReason || 'unavailable';
            if (reason === 'mm_bot_timeout') {
                return 'Account data unavailable (mm bot timeout).';
            }
            if (reason === 'mm_bot_unavailable') {
                return tempDetail
                    ? `Account data unavailable (mm bot offline: ${tempDetail}).`
                    : 'Account data unavailable (mm bot offline).';
            }
            if (reason === 'rate_limited') {
                return 'Account data unavailable (rate limited).';
            }
            return `Account data unavailable (${reason}).`;
        }
        if (snapshotQuery.data && !snapshotQuery.data.ok) {
            const reason = snapshotQuery.data.reason || 'unavailable';
            if (reason === 'invalid_credentials') {
                return 'Account data unavailable (invalid credentials).';
            }
            if (reason === 'rate_limited') {
                return 'Account data unavailable (rate limited).';
            }
            if (reason === 'subaccount_missing') {
                return 'No Ethereal subaccount found for this sender. Use "Link This Wallet" and make sure saved address is the owner wallet (sender), not the exported signer address.';
            }
            if (reason === 'mm_bot_unavailable') {
                return 'Account data unavailable (mm bot offline).';
            }
            if (reason === 'mm_bot_timeout') {
                return 'Account data unavailable (mm bot timeout).';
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
        <div className="h-full bg-card border border-none rounded-xl flex flex-col p-3 relative">
            {/* Header Row with Selector */}
            <div className="flex justify-between items-center mb-4">
                <span className="text-2xs font-medium text-muted-foreground">Account</span>
                {tabMode ? (
                    /* Read-only label when tab mode is active */
                    <div className="h-7 flex items-center gap-1.5 bg-accent border border-border rounded-lg px-2 py-1">
                        <span className="text-2xs font-medium text-white">
                            {accountPrefix}:{selectedLabel}
                        </span>
                    </div>
                ) : (
                    <div className="relative">
                        <button
                            onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                            className="h-7 flex items-center gap-1.5 bg-accent hover:bg-accentAlt border border-border rounded-lg px-2 py-1 transition-colors group"
                        >
                            <span className="text-2xs font-medium text-white group-hover:text-primary transition-colors">
                                {accountPrefix}:{selectedLabel}
                            </span>
                            <ChevronsUpDown className="w-2.5 h-2.5 text-muted-foreground group-hover:text-foreground" />
                        </button>

                        {/* Dropdown */}
                        {isDropdownOpen && (
                            <>
                                <div
                                    className="fixed inset-0 z-40"
                                    onClick={() => setIsDropdownOpen(false)}
                                />
                                <div className="absolute right-0 top-full mt-1 w-48 bg-popover border border-border rounded-lg shadow-xl z-50 py-1 animate-in fade-in slide-in-from-top-2 duration-150">
                                    {exchangeCredentials.length === 0 && (
                                        <div className="px-3 py-2 text-2xs text-muted-foreground">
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
                                            className={`w-full flex items-center justify-between px-3 py-2 text-2xs hover:bg-accent transition-colors ${credentialId === credential.id ? 'text-primary' : 'text-foreground'}`}
                                        >
                                            <div className="flex flex-col items-start">
                                                <span className="font-medium">{accountPrefix}:{credential.label || credential.api_key_hint || 'API Key'}</span>
                                                <span className="text-3xs text-muted-foreground capitalize">trading</span>
                                            </div>
                                            {credentialId === credential.id && (
                                                <Check className="w-3.5 h-3.5 text-primary" />
                                            )}
                                        </button>
                                    ))}
                                </div>
                            </>
                        )}
                    </div>
                )}
            </div>

            {statusMessage && (
                <div className="mb-3 text-3xs text-muted-foreground">
                    {statusMessage}
                </div>
            )}

            {/* Data Rows */}
            <div className="flex flex-col gap-3">
                {/* Unrealized PnL */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-muted-foreground font-medium">Unrealized PnL</span>
                    <span className={`text-2xs font-medium text-right ${uPnl >= 0 ? 'text-long' : 'text-short'}`}>
                        {formatMoney(uPnl)}
                    </span>
                </div>

                {/* Equity */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-muted-foreground font-medium">Equity</span>
                    <span className="text-2xs font-medium text-foreground text-right">
                        {formatMoney(equity)}
                    </span>
                </div>

                {/* Margin Ratio with color indication */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-muted-foreground font-medium">Margin Ratio</span>
                    <span className={`text-2xs font-medium text-right ${getMarginColor(marginUsage)}`}>
                        {formatPct(marginUsage)}
                    </span>
                </div>

                {/* Exposure */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-muted-foreground font-medium">Exposure</span>
                    <span className="text-2xs font-medium text-foreground text-right">
                        {formatMoney(exposure)}
                    </span>
                </div>

                {/* Account Leverage */}
                <div className="flex justify-between items-center">
                    <span className="text-2xs text-muted-foreground font-medium">Account Leverage</span>
                    <span className="text-2xs font-medium text-foreground text-right">
                        {formatLev(leverage)}x
                    </span>
                </div>
            </div>
        </div>
    );
};

export default TradeBalance;
