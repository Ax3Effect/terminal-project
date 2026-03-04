export interface SnapshotBalance {
    asset: string;
    total: number | string;
    available?: number | string;
}

export interface SnapshotBalanceGroupComponent {
    asset?: string;
    normalized_asset?: string;
    total?: number | string;
    available?: number | string;
    multiplier?: number;
    effective_total?: number | string;
    effective_available?: number | string;
}

export interface SnapshotBalanceGroup {
    group_id?: string;
    assets?: string[];
    total?: number | string;
    available?: number | string;
    components?: SnapshotBalanceGroupComponent[];
}

export interface BalanceSnapshotLike {
    balances?: SnapshotBalance[];
    balance_groups?: SnapshotBalanceGroup[];
}

export interface QuoteBalanceSummary {
    available: number;
    total: number;
    balance: number;
    matchedAssets: string[];
    matchedGroupIds: string[];
    source: 'groups' | 'raw';
}

const USD_STABLE_ASSETS = ['USD', 'USDC', 'USDT', 'USDH', 'USDE', 'USDT0'];
const USD_STABLE_SET = new Set(USD_STABLE_ASSETS);

const normalizeAssetCode = (asset: string | null | undefined): string =>
    String(asset || '').trim().toUpperCase();

const toNumber = (value: number | string | null | undefined): number => {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const parsed = Number(value.replace(/[$,\s]/g, ''));
    return Number.isFinite(parsed) ? parsed : 0;
};

const readGroupTotals = (
    group: SnapshotBalanceGroup,
): { available: number; total: number } => {
    let available = toNumber(group.available);
    let total = toNumber(group.total);

    if ((available > 0 || total > 0) || !group.components?.length) {
        return { available, total };
    }

    for (const component of group.components) {
        const multiplier =
            typeof component.multiplier === 'number' && Number.isFinite(component.multiplier)
                ? component.multiplier
                : 1;
        const componentTotal =
            component.effective_total !== undefined
                ? toNumber(component.effective_total)
                : toNumber(component.total) * multiplier;
        const componentAvailable =
            component.effective_available !== undefined
                ? toNumber(component.effective_available)
                : toNumber(component.available ?? component.total) * multiplier;
        total += componentTotal;
        available += componentAvailable;
    }

    return { available, total };
};

const fallbackEquivalentAssets = (quoteAsset: string): string[] =>
    USD_STABLE_SET.has(quoteAsset) ? USD_STABLE_ASSETS : [quoteAsset];

export const resolveQuoteBalanceFromSnapshot = (
    snapshot: BalanceSnapshotLike | undefined,
    quoteAsset: string,
): QuoteBalanceSummary => {
    const normalizedQuote = normalizeAssetCode(quoteAsset);
    if (!normalizedQuote || !snapshot) {
        return {
            available: 0,
            total: 0,
            balance: 0,
            matchedAssets: [],
            matchedGroupIds: [],
            source: 'raw',
        };
    }

    const groups = (snapshot.balance_groups || []).filter((group) =>
        (group.assets || []).some(
            (asset) => normalizeAssetCode(asset) === normalizedQuote,
        ),
    );

    if (groups.length) {
        let available = 0;
        let total = 0;
        const matchedAssets = new Set<string>();
        const matchedGroupIds: string[] = [];

        for (const group of groups) {
            const { available: groupAvailable, total: groupTotal } = readGroupTotals(group);
            available += groupAvailable;
            total += groupTotal;
            if (group.group_id) matchedGroupIds.push(group.group_id);
            for (const asset of group.assets || []) {
                matchedAssets.add(normalizeAssetCode(asset));
            }
        }

        return {
            available,
            total,
            balance: available > 0 ? available : total,
            matchedAssets: Array.from(matchedAssets),
            matchedGroupIds,
            source: 'groups',
        };
    }

    const candidateAssets = new Set(fallbackEquivalentAssets(normalizedQuote));
    let available = 0;
    let total = 0;
    const matchedAssets = new Set<string>();

    for (const balance of snapshot.balances || []) {
        const asset = normalizeAssetCode(balance.asset);
        if (!asset || !candidateAssets.has(asset)) continue;
        available += toNumber(balance.available ?? balance.total);
        total += toNumber(balance.total);
        matchedAssets.add(asset);
    }

    return {
        available,
        total,
        balance: available > 0 ? available : total,
        matchedAssets: Array.from(matchedAssets),
        matchedGroupIds: [],
        source: 'raw',
    };
};
