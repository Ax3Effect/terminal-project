import { useMemo, useState } from 'react';
import { useQuery, useQueries } from '@tanstack/react-query';
import { Inbox } from 'lucide-react';
import { OpenAPI } from '@/client';
import type { ExchangeCredential } from '../../types/types';
import TablePanel, { TabConfig } from '../common/TablePanel';

// ── Snapshot types (same as TradeBottomPanel) ──────────────────────

interface SnapshotPosition {
    market: string;
    side?: string;
    size: number | string;
    entry_price?: number | string;
    mark_price?: number | string;
    liquidation_price?: number | string;
    unrealized_pnl?: number | string;
    leverage?: number | string;
}

interface AccountSnapshot {
    ok: boolean;
    positions?: SnapshotPosition[];
    reason?: string;
    detail?: string;
    is_temporary?: boolean;
}

interface PortfolioPosition {
    id: string;
    market: string;
    exchange: string;
    side: 'long' | 'short';
    sizeToken: string;
    sizeSymbol: string;
    sizeUsd: string;
    entryPrice: string;
    markPrice: string;
    pnlValue: number;
    pnlFormatted: string;
    pnlPercent: string;
    pnlIsPositive: boolean;
    liqPrice: string;
    leverage: string;
}

// ── Helpers ─────────────────────────────────────────────────────────

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const method = 'GET' as const;
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method, url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
    if (!response.ok) throw new Error(`Request failed with ${response.status}`);
    return response.json() as Promise<T>;
};

const toNumber = (v: number | string | null | undefined): number => {
    if (v === undefined || v === null) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const parsed = Number(String(v).replace(/[$,]/g, ''));
    return Number.isFinite(parsed) ? parsed : 0;
};

const formatAmount = (v: number, d: number) =>
    v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

const fmtPrice = (v: number | string | undefined) => {
    const n = toNumber(v);
    return n ? formatAmount(n, n >= 100 ? 2 : n >= 1 ? 4 : 6) : '-';
};

const parseSide = (pos: SnapshotPosition): 'long' | 'short' => {
    if (typeof pos.side === 'string') {
        const s = pos.side.toLowerCase();
        if (s.includes('short') || s.includes('sell')) return 'short';
        return 'long';
    }
    return toNumber(pos.size) < 0 ? 'short' : 'long';
};

const parseSymbol = (market: string) => {
    if (!market) return 'USD';
    if (market.includes('/')) return market.split('/')[0];
    if (market.includes('-')) return market.split('-')[0];
    return market.replace(/-?PERP$/i, '');
};

const parseLeverage = (pos: SnapshotPosition, side: 'long' | 'short'): string => {
    const lev = toNumber(pos.leverage);
    if (lev > 0) return `${lev.toFixed(1)}x`;
    const entry = toNumber(pos.entry_price);
    const liq = toNumber(pos.liquidation_price);
    if (entry > 0 && liq > 0) {
        const diff = side === 'long' ? entry - liq : liq - entry;
        if (diff > 0) return `${(entry / diff).toFixed(1)}x`;
    }
    return '-';
};

// ── Column config (mirrors TradeBottomPanel style) ──────────────────

const renderDualRow = (top: string, bottom: string, bottomClass = 'text-muted-foreground') => (
    <div className="flex flex-col">
        <span className="text-foreground font-medium">{top}</span>
        <span className={`text-2xs ${bottomClass}`}>{bottom}</span>
    </div>
);

interface Column {
    header: string;
    width: string;
    className?: string;
    render: (row: PortfolioPosition) => React.ReactNode;
}

const positionColumns: Column[] = [
    {
        header: 'Market',
        width: 'minmax(200px, 1.8fr)',
        className: 'text-foreground font-medium',
        render: (row) => {
            const market = row.market.includes(':') ? row.market.split(':')[1] : row.market;
            const isLong = row.side === 'long';
            const sideLabel = isLong ? 'Long' : 'Short';
            const sideColor = isLong ? 'text-long bg-long/20' : 'text-short bg-short/20';
            return (
                <div className="flex items-center gap-1.5 min-w-0">
                    <span className="max-w-[140px] truncate">{market}</span>
                    <span className={`${sideColor} px-1.5 py-0.5 rounded-lg text-2xs font-medium`}>{sideLabel}</span>
                    {row.leverage !== '-' && (
                        <span className="text-muted-foreground bg-card px-1.5 py-0.5 rounded-lg text-2xs font-medium">{row.leverage}</span>
                    )}
                </div>
            );
        },
    },
    {
        header: 'Exchange',
        width: 'minmax(100px, 0.8fr)',
        className: 'text-muted-foreground capitalize',
        render: (row) => <span>{row.exchange}</span>,
    },
    {
        header: 'Size',
        width: 'minmax(130px, 1.05fr)',
        render: (row) => renderDualRow(`${row.sizeToken} ${row.sizeSymbol}`, `$${row.sizeUsd}`),
    },
    {
        header: 'Entry Price',
        width: 'minmax(100px, 1fr)',
        className: 'text-foreground',
        render: (row) => <span>{row.entryPrice}</span>,
    },
    {
        header: 'Mark Price',
        width: 'minmax(100px, 1fr)',
        className: 'text-foreground font-medium',
        render: (row) => <span>{row.markPrice}</span>,
    },
    {
        header: 'P&L',
        width: 'minmax(110px, 1fr)',
        render: (row) => {
            const color = row.pnlIsPositive ? 'text-long' : 'text-short';
            const bgColor = row.pnlIsPositive ? 'bg-long/10' : 'bg-short/10';
            return (
                <div className="flex flex-col font-medium">
                    <span className={`font-medium ${color}`}>{row.pnlFormatted}</span>
                    <span className={`text-2xs px-1 rounded-xl w-fit mt-0.5 ${color} ${bgColor}`}>
                        {row.pnlPercent}
                    </span>
                </div>
            );
        },
    },
    {
        header: 'Est. Liq. Price',
        width: 'minmax(100px, 1fr)',
        className: 'text-accent-yellow',
        render: (row) => <span>{row.liqPrice}</span>,
    },
];

const gridTemplate = positionColumns.map((c) => c.width).join(' ');

// ── Component ───────────────────────────────────────────────────────

const PortfolioTable = () => {
    const [activeTab, setActiveTab] = useState<'positions' | 'logs' | 'orders'>('positions');
    const [activeView, setActiveView] = useState<'grid' | 'list'>('list');

    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
    });

    const credentials = credentialsQuery.data ?? [];

    const snapshotQueries = useQueries({
        queries: credentials.map((cred) => ({
            queryKey: ['terminal', 'account-snapshot', cred.id],
            queryFn: () => fetchWithAuth<AccountSnapshot>(`/api/v1/accounts/${cred.id}/snapshot`),
            enabled: true,
            staleTime: 10_000,
            refetchInterval: 15_000,
        })),
    });

    const positions: PortfolioPosition[] = useMemo(() => {
        const result: PortfolioPosition[] = [];
        credentials.forEach((cred, idx) => {
            const snap = snapshotQueries[idx]?.data;
            if (!snap?.ok || !snap.positions) return;
            const exchange = cred.label || cred.exchange_slug;

            snap.positions.forEach((pos, posIdx) => {
                const side = parseSide(pos);
                const size = toNumber(pos.size);
                const mark = toNumber(pos.mark_price ?? pos.entry_price);
                const notional = Math.abs(size * mark);
                const pnlValue = toNumber(pos.unrealized_pnl);
                const pnlPercent = notional ? (pnlValue / Math.abs(notional)) * 100 : 0;
                const isPositive = pnlValue >= 0;
                const symbol = parseSymbol(pos.market);

                result.push({
                    id: `${cred.id}-${pos.market}-${posIdx}`,
                    market: pos.market,
                    exchange,
                    side,
                    sizeToken: formatAmount(Math.abs(size), 4),
                    sizeSymbol: symbol,
                    sizeUsd: formatAmount(notional, 2),
                    entryPrice: fmtPrice(pos.entry_price),
                    markPrice: fmtPrice(pos.mark_price),
                    pnlValue,
                    pnlFormatted: `${isPositive ? '+' : ''}${formatAmount(pnlValue, 2)}`,
                    pnlPercent: `${isPositive ? '+' : ''}${pnlPercent.toFixed(2)}%`,
                    pnlIsPositive: isPositive,
                    liqPrice: fmtPrice(pos.liquidation_price),
                    leverage: parseLeverage(pos, side),
                });
            });
        });
        return result;
    }, [credentials, snapshotQueries.map(q => q.data)]);

    const isLoading = credentialsQuery.isLoading || snapshotQueries.some(q => q.isLoading);

    const tabs: TabConfig[] = [
        { id: 'positions', label: 'Active Positions', count: positions.length || undefined },
        { id: 'logs', label: 'Strategy Logs' },
        { id: 'orders', label: 'Open Orders' },
    ];

    const renderTableHeader = () => (
        <div
            className="grid border-b border-border bg-card text-2xs text-muted-foreground"
            style={{ gridTemplateColumns: gridTemplate }}
        >
            {positionColumns.map((col, i) => (
                <div key={i} className="px-4 py-2 font-normal whitespace-nowrap text-left">
                    {col.header}
                </div>
            ))}
        </div>
    );

    const renderEmpty = (label: string) => (
        <div className="flex flex-col items-center justify-center flex-1 h-full text-muted-foreground pt-15">
            <Inbox className="w-10 h-10 mb-2 opacity-30" />
            <span className="text-xs text-muted-foreground/70">
                {isLoading ? 'Loading...' : 'No data available'}
            </span>
            <span className="text-xs text-muted-foreground/70 mt-0.5">
                Your {label} will appear here
            </span>
        </div>
    );

    return (
        <TablePanel
            tabs={tabs}
            activeTab={activeTab}
            onTabChange={(tabId) => setActiveTab(tabId as 'positions' | 'logs' | 'orders')}
            activeView={activeView}
            onViewChange={setActiveView}
            showViewToggle={true}
            tableHeader={activeTab === 'positions' ? renderTableHeader() : undefined}
        >
            {activeTab === 'positions' && (
                positions.length > 0 ? (
                    <div className="text-xs">
                        {positions.map((row) => (
                            <div
                                key={row.id}
                                className="grid border-b border-border/50 hover:bg-accent/50 transition-colors"
                                style={{ gridTemplateColumns: gridTemplate }}
                            >
                                {positionColumns.map((col, i) => (
                                    <div key={i} className={`px-4 py-2 whitespace-nowrap ${col.className || ''}`}>
                                        {col.render(row)}
                                    </div>
                                ))}
                            </div>
                        ))}
                    </div>
                ) : renderEmpty('positions')
            )}

            {activeTab === 'logs' && renderEmpty('strategy logs')}
            {activeTab === 'orders' && renderEmpty('open orders')}
        </TablePanel>
    );
};

export default PortfolioTable;
