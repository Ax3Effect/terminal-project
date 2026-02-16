import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchWithAuth } from '../utils/requestWithAuth';
import type {
    ExchangeConfig,
    ExchangeDataProfileConfig,
    ExchangeTradeConfig,
} from '../types/exchangeConfig';

const DEFAULT_DATA_PROFILE: ExchangeDataProfileConfig = {
    disable_trading_ws: false,
    snapshot_poll_interval_ms: 15_000,
    open_orders_poll_interval_ms: 15_000,
    trade_history_poll_interval_ms: 15_000,
    empty_snapshot_threshold: 2,
    funding_provider: 'none',
    market_stats_provider: 'none',
    margin_model: 'none',
};

const DEFAULT_TRADE_CONFIG: ExchangeTradeConfig = {
    default_time_in_force: 'gtc',
    supports_post_only: true,
    supports_reduce_only: true,
    tp_sl_mode: 'none',
    bracket_order_mode: 'none',
};

export const useExchangeConfigs = () => {
    const query = useQuery<ExchangeConfig[], Error>({
        queryKey: ['terminal', 'exchange-configs'],
        queryFn: () => fetchWithAuth('/api/v1/exchanges/config'),
        staleTime: 60_000,
    });

    const configs = query.data ?? [];

    const bySlug = useMemo(() => {
        const map = new Map<string, ExchangeConfig>();
        for (const config of configs) {
            map.set(config.slug, config);
        }
        return map;
    }, [configs]);

    const aliasToSlug = useMemo(() => {
        const map = new Map<string, string>();
        for (const config of configs) {
            map.set(config.slug.toLowerCase(), config.slug);
            map.set(config.name.toLowerCase(), config.slug);
            for (const alias of config.aliases || []) {
                map.set(String(alias).toLowerCase(), config.slug);
            }
        }
        return map;
    }, [configs]);

    const resolveExchangeSlug = (value: string): string | null => {
        if (!value) return null;
        return aliasToSlug.get(value.toLowerCase()) ?? null;
    };

    const getConfig = (exchangeId?: string | null): ExchangeConfig | null => {
        if (!exchangeId) return null;
        const slug = resolveExchangeSlug(exchangeId);
        if (!slug) return null;
        return bySlug.get(slug) ?? null;
    };

    const getDataProfile = (exchangeId?: string | null): ExchangeDataProfileConfig => {
        return getConfig(exchangeId)?.data_profile ?? DEFAULT_DATA_PROFILE;
    };

    const getTradeConfig = (exchangeId?: string | null): ExchangeTradeConfig => {
        return getConfig(exchangeId)?.trade ?? DEFAULT_TRADE_CONFIG;
    };

    return {
        ...query,
        configs,
        bySlug,
        aliasToSlug,
        resolveExchangeSlug,
        getConfig,
        getDataProfile,
        getTradeConfig,
    };
};
