import { useState, useEffect, useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import { useFundingData } from '../hooks/useFundingData';
import {
    EXCHANGE_ALIASES,
    FUNDING_ENABLED_SLUGS_KEY,
    FUNDING_VISIBLE_COLUMNS_KEY,
} from '../constants';
import type { ArbOpportunity, AssetFundingRow, ExchangeInfo, FundingRate } from '../types';
import FundingExchangeSelector from './FundingExchangeSelector';
import FundingTable from './FundingTable';
import ExecutionPanel from './ExecutionPanel';

// ── Fetch terminal exchange accounts (for connected status) ──

interface TerminalAccount {
    id: string;
    name: string;
    status: 'connected' | 'disconnected';
}

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${OpenAPI.BASE}${path}`, { headers });
    if (!res.ok) throw new Error(`Request failed: ${res.status}`);
    return res.json();
};

// ── localStorage helpers ──

const readArray = (key: string): string[] | null => {
    try {
        const stored = localStorage.getItem(key);
        if (stored) {
            const parsed = JSON.parse(stored);
            if (Array.isArray(parsed)) return parsed;
        }
    } catch {}
    return null;
};

const writeArray = (key: string, arr: string[]) => {
    try { localStorage.setItem(key, JSON.stringify(arr)); } catch {}
};

// ── Derive ArbOpportunity for ExecutionPanel ──

const deriveOpportunity = (
    row: AssetFundingRow,
    visibleSlugs: string[],
    exchanges: ExchangeInfo[],
): ArbOpportunity | undefined => {
    const entries = visibleSlugs
        .filter(slug => row.rates[slug])
        .map(slug => ({ slug, funding: row.rates[slug] }));

    if (entries.length < 2) return undefined;

    const sorted = [...entries].sort((a, b) => a.funding.r8h - b.funding.r8h);
    const long = sorted[0];
    const short = sorted[sorted.length - 1];

    const longEx = exchanges.find(e => e.slug === long.slug);
    const shortEx = exchanges.find(e => e.slug === short.slug);

    const spreadFunding: FundingRate = {
        r1h: short.funding.r1h - long.funding.r1h,
        r8h: short.funding.r8h - long.funding.r8h,
        r1d: short.funding.r1d - long.funding.r1d,
        rYear: short.funding.rYear - long.funding.rYear,
        maxLev: null,
    };

    return {
        id: row.asset,
        asset: row.asset,
        longEx: longEx?.display_name ?? long.slug,
        shortEx: shortEx?.display_name ?? short.slug,
        longLogoKey: EXCHANGE_ALIASES[long.slug] || long.slug,
        shortLogoKey: EXCHANGE_ALIASES[short.slug] || short.slug,
        longInterval: longEx?.funding_interval_h ?? null,
        shortInterval: shortEx?.funding_interval_h ?? null,
        funding: spreadFunding,
        longFunding: long.funding,
        shortFunding: short.funding,
        maxLevLong: long.funding.maxLev,
        maxLevShort: short.funding.maxLev,
        spread: spreadFunding.r8h,
        volume: null,
    };
};

// ── Main Component ──

const Funding = () => {
    // Funding data
    const { rows, exchanges, avgApr, isLoading, isFetching, error, refetch } = useFundingData();

    // Terminal exchange accounts (for connected status)
    const terminalQuery = useQuery<TerminalAccount[]>({
        queryKey: ['terminal', 'exchange-accounts'],
        queryFn: () => fetchWithAuth('/api/v1/exchanges/linked'),
        staleTime: 30_000,
        retry: false,
    });

    // Compute which funding slugs are "connected" (have API keys)
    const connectedSlugs = useMemo(() => {
        const accounts = (terminalQuery.data ?? []).filter(a => a.status === 'connected');
        const connectedAliases = new Set(
            accounts.map(a => EXCHANGE_ALIASES[a.id] || a.id),
        );
        const result = new Set<string>();
        for (const ex of exchanges) {
            const alias = EXCHANGE_ALIASES[ex.slug] || ex.slug;
            if (connectedAliases.has(alias)) {
                result.add(ex.slug);
            }
        }
        return result;
    }, [terminalQuery.data, exchanges]);

    // Enabled slugs (shown in bar, controlled by settings gear)
    const [enabledSlugs, setEnabledSlugs] = useState<string[]>(() => readArray(FUNDING_ENABLED_SLUGS_KEY) ?? []);

    // Visible columns (shown in table, toggled by clicking bar buttons)
    const [visibleColumns, setVisibleColumns] = useState<string[]>(() => readArray(FUNDING_VISIBLE_COLUMNS_KEY) ?? []);

    // Selected row
    const [selectedAsset, setSelectedAsset] = useState<string | null>(null);

    // Order amount (from ExecutionPanel, shared with table)
    const [orderAmount, setOrderAmount] = useState(0);

    // Initialize on first load: default enabled = connected exchanges (or all if none connected)
    const [initialized, setInitialized] = useState(false);
    useEffect(() => {
        if (initialized || exchanges.length === 0) return;
        // Only initialize if no localStorage values
        const hasStored = readArray(FUNDING_ENABLED_SLUGS_KEY) !== null;
        if (hasStored) {
            setInitialized(true);
            return;
        }

        const defaultSlugs = connectedSlugs.size > 0
            ? exchanges.filter(ex => connectedSlugs.has(ex.slug)).map(ex => ex.slug)
            : exchanges.map(ex => ex.slug);

        setEnabledSlugs(defaultSlugs);
        setVisibleColumns(defaultSlugs);
        writeArray(FUNDING_ENABLED_SLUGS_KEY, defaultSlugs);
        writeArray(FUNDING_VISIBLE_COLUMNS_KEY, defaultSlugs);
        setInitialized(true);
    }, [exchanges, connectedSlugs, initialized]);

    // Persist enabled slugs
    const handleEnabledChange = useCallback((slugs: string[]) => {
        setEnabledSlugs(slugs);
        writeArray(FUNDING_ENABLED_SLUGS_KEY, slugs);
    }, []);

    // Persist visible columns
    const handleVisibleColumnsChange = useCallback((slugs: string[]) => {
        setVisibleColumns(slugs);
        writeArray(FUNDING_VISIBLE_COLUMNS_KEY, slugs);
    }, []);

    // Auto-select first row
    useEffect(() => {
        if (rows.length === 0) {
            setSelectedAsset(null);
            return;
        }
        if (selectedAsset && rows.some(r => r.asset === selectedAsset)) return;
        setSelectedAsset(rows[0].asset);
    }, [rows, selectedAsset]);

    // Derive ArbOpportunity for ExecutionPanel
    const selectedRow = rows.find(r => r.asset === selectedAsset);
    const selectedOpp = selectedRow
        ? deriveOpportunity(selectedRow, visibleColumns, exchanges)
        : undefined;

    return (
        <div className="page-container-padded">
            <div className="mx-[5%] xl:mx-[10%] min-w-0 flex flex-col gap-3 h-full">
                <FundingExchangeSelector
                    exchanges={exchanges}
                    connectedSlugs={connectedSlugs}
                    enabledSlugs={enabledSlugs}
                    visibleColumns={visibleColumns}
                    onEnabledChange={handleEnabledChange}
                    onVisibleColumnsChange={handleVisibleColumnsChange}
                />
                <div className="flex gap-6 flex-1 min-h-0">
                    <FundingTable
                        rows={rows}
                        exchanges={exchanges}
                        visibleColumns={visibleColumns}
                        isLoading={isLoading}
                        isFetching={isFetching}
                        error={error}
                        selectedAsset={selectedAsset}
                        onSelect={setSelectedAsset}
                        onRefresh={refetch}
                        avgApr={avgApr}
                        orderAmount={orderAmount}
                    />
                    <ExecutionPanel selectedOpp={selectedOpp} onAmountChange={setOrderAmount} />
                </div>
            </div>
        </div>
    );
};

export default Funding;
