import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { ExchangeAccount } from '../../types/types';

interface ArbitrageBalanceProps {
    exchangeA: ExchangeAccount;
    exchangeB: ExchangeAccount;
    arbColors?: { colorA: string; colorB: string };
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
    is_temporary?: boolean;
}

type SnapshotError = Error & { snapshot?: AccountSnapshot };

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
    if (!response.ok) throw new Error(`Request failed with ${response.status}`);
    return response.json() as Promise<T>;
};

const toNumber = (value: number | string | null | undefined): number => {
    if (value === undefined || value === null) return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const cleaned = value.replace(/[$,]/g, '');
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
};

const formatMoney = (val: number) =>
    `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const computeStats = (snapshot: AccountSnapshot | undefined) => {
    if (!snapshot?.ok) return { equity: 0, uPnl: 0, exposure: 0 };
    const balances = snapshot.balances || [];
    const positions = snapshot.positions || [];
    const totalBalance = balances.reduce((acc, b) => acc + toNumber(b.total), 0);
    const uPnl = positions.reduce((acc, p) => acc + toNumber(p.unrealized_pnl), 0);
    const exposure = positions.reduce((acc, p) => {
        const size = Math.abs(toNumber(p.size));
        const mark = toNumber(p.mark_price ?? p.entry_price);
        return acc + size * mark;
    }, 0);
    return { equity: totalBalance + uPnl, uPnl, exposure };
};

const ExchangeColumn = ({
    label,
    labelColor,
    exchange,
    snapshot,
    isLoading,
    noKey,
}: {
    label: string;
    labelColor?: string;
    exchange: ExchangeAccount;
    snapshot: AccountSnapshot | undefined;
    isLoading: boolean;
    noKey: boolean;
}) => {
    const stats = useMemo(() => computeStats(snapshot), [snapshot]);
    const leverage = stats.equity > 0 ? stats.exposure / stats.equity : 0;

    return (
        <div className="flex-1 flex flex-col gap-2">
            {/* Header */}
            <div className="flex items-center gap-1.5 mb-1">
                {exchange.logoFile && (
                    <img src={exchange.logoFile} alt="" className="w-4 h-4 rounded-full" />
                )}
                <span className={`text-2xs font-bold ${labelColor ?? 'text-muted-foreground'}`}>{label}</span>
                <span className="text-2xs font-medium text-foreground truncate">{exchange.name}</span>
            </div>

            {noKey ? (
                <span className="text-3xs text-muted-foreground">No API key</span>
            ) : isLoading ? (
                <span className="text-3xs text-muted-foreground">Loading...</span>
            ) : (
                <>
                    <Row label="Equity" value={formatMoney(stats.equity)} />
                    <Row
                        label="uPnL"
                        value={formatMoney(stats.uPnl)}
                        valueClass={stats.uPnl >= 0 ? 'text-long' : 'text-short'}
                    />
                    <Row label="Exposure" value={formatMoney(stats.exposure)} />
                    <Row label="Leverage" value={`${leverage.toFixed(1)}x`} />
                </>
            )}
        </div>
    );
};

const Row = ({
    label,
    value,
    valueClass = 'text-foreground',
}: {
    label: string;
    value: string;
    valueClass?: string;
}) => (
    <div className="flex justify-between items-center">
        <span className="text-2xs text-muted-foreground">{label}</span>
        <span className={`text-2xs font-medium ${valueClass}`}>{value}</span>
    </div>
);

const ArbitrageBalance = ({ exchangeA, exchangeB, arbColors }: ArbitrageBalanceProps) => {
    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
    });

    const credA = useMemo(
        () => (credentialsQuery.data || []).find(c => c.exchange_slug === exchangeA.id) ?? null,
        [credentialsQuery.data, exchangeA.id],
    );
    const credB = useMemo(
        () => (credentialsQuery.data || []).find(c => c.exchange_slug === exchangeB.id) ?? null,
        [credentialsQuery.data, exchangeB.id],
    );

    const snapshotA = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credA?.id],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${credA!.id}/snapshot`);
            if (!data.ok && data.is_temporary) {
                const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable');
                err.snapshot = data;
                throw err;
            }
            return data;
        },
        enabled: Boolean(credA?.id),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    const snapshotB = useQuery<AccountSnapshot, Error>({
        queryKey: ['terminal', 'account-snapshot', credB?.id],
        queryFn: async () => {
            const data = await fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${credB!.id}/snapshot`);
            if (!data.ok && data.is_temporary) {
                const err: SnapshotError = new Error(data.reason || 'snapshot_unavailable');
                err.snapshot = data;
                throw err;
            }
            return data;
        },
        enabled: Boolean(credB?.id),
        staleTime: 10_000,
        refetchInterval: 15_000,
    });

    return (
        <div className="h-full bg-card border border-none rounded-xl flex flex-col p-3">
            <span className="text-2xs font-medium text-muted-foreground mb-3">Balances</span>
            <div className="flex gap-4 flex-1 min-h-0">
                <ExchangeColumn
                    label="A"
                    labelColor={arbColors?.colorA}
                    exchange={exchangeA}
                    snapshot={snapshotA.data}
                    isLoading={snapshotA.isLoading}
                    noKey={!credA}
                />
                <div className="w-px bg-border shrink-0" />
                <ExchangeColumn
                    label="B"
                    labelColor={arbColors?.colorB}
                    exchange={exchangeB}
                    snapshot={snapshotB.data}
                    isLoading={snapshotB.isLoading}
                    noKey={!credB}
                />
            </div>
        </div>
    );
};

export default ArbitrageBalance;
