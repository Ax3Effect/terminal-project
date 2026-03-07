import { toast } from 'sonner';
import { playNotificationTick } from './notificationSound';
import { getTerminalNotificationPreferences } from './notificationPreferences';

const DEFAULT_SUCCESS_DURATION_MS = 3500;
const DEFAULT_ERROR_DURATION_MS = 5000;
const DEFAULT_INFO_DURATION_MS = 3500;
const LIVE_FILL_DURATION_MS = 7000;

const toNumber = (value: unknown): number | null => {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
        const parsed = Number(value.replace(/[$,]/g, ''));
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
};

const formatAmount = (value: number, decimals = 4): string =>
    value.toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: decimals,
    });

const formatPrice = (value: number): string =>
    value.toLocaleString('en-US', {
        minimumFractionDigits: value >= 100 ? 2 : 4,
        maximumFractionDigits: value >= 100 ? 2 : 4,
    });

type TradeToastDetails = {
    market?: string | null;
    side?: string | null;
    size?: number | string | null;
    price?: number | string | null;
    orderType?: string | null;
    exchangeName?: string | null;
    reduceOnly?: boolean;
};

type StrategyToastDetails = {
    name?: string | null;
    market?: string | null;
    exchangeName?: string | null;
    strategyType?: string | null;
};

const normalizeSide = (value: string | null | undefined): string | null => {
    const side = String(value ?? '').trim().toLowerCase();
    if (!side) return null;
    if (side === 'buy' || side === 'long') return 'buy';
    if (side === 'sell' || side === 'short') return 'sell';
    return side;
};

const normalizeOrderType = (value: string | null | undefined): string | null => {
    const orderType = String(value ?? '').trim().toLowerCase();
    if (!orderType) return null;
    if (orderType === 'market' || orderType === 'limit') return orderType;
    return orderType.replace(/_/g, ' ');
};

export const formatTradeToastDescription = ({
    market,
    side,
    size,
    price,
    orderType,
    reduceOnly = false,
}: TradeToastDetails): string => {
    const parts: string[] = [];
    if (market?.trim()) {
        parts.push(market.trim());
    }
    const normalizedSide = normalizeSide(side);
    if (normalizedSide) {
        parts.push(normalizedSide);
    }
    const numericSize = toNumber(size);
    if (numericSize && numericSize > 0) {
        parts.push(formatAmount(numericSize));
    }

    const normalizedOrderType = normalizeOrderType(orderType);
    const numericPrice = toNumber(price);
    if (normalizedOrderType === 'market') {
        parts.push('market');
    } else if (numericPrice && numericPrice > 0) {
        parts.push(`@ ${formatPrice(numericPrice)}`);
        if (normalizedOrderType) {
            parts.push(normalizedOrderType);
        }
    } else if (normalizedOrderType) {
        parts.push(normalizedOrderType);
    }

    if (reduceOnly) {
        parts.push('reduce-only');
    }

    return parts.join(' ');
};

export const formatStrategyToastDescription = ({
    name,
    market,
    strategyType,
}: StrategyToastDetails): string => {
    const parts: string[] = [];
    if (name?.trim()) {
        parts.push(name.trim());
    }
    if (strategyType?.trim()) {
        parts.push(`[${strategyType.trim()}]`);
    }
    if (market?.trim()) {
        parts.push(market.trim());
    }
    return parts.join(' ');
};

export const buildTerminalToastTitle = (title: string, exchangeName?: string | null): string => {
    const normalizedExchange = exchangeName?.trim();
    return normalizedExchange ? `${title} on ${normalizedExchange}` : title;
};

export const showTerminalSuccess = (
    title: string,
    description?: string,
    options?: { duration?: number; id?: string | number },
) => {
    const preferences = getTerminalNotificationPreferences();
    if (!preferences.notificationsEnabled) {
        return;
    }

    toast.success(title, {
        description,
        duration: options?.duration ?? DEFAULT_SUCCESS_DURATION_MS,
        id: options?.id,
    });

    if (preferences.soundEnabled) {
        void playNotificationTick();
    }
};

export const showTerminalError = (title: string, description?: string) => {
    const preferences = getTerminalNotificationPreferences();
    if (!preferences.notificationsEnabled) {
        return;
    }

    toast.error(title, {
        description,
        duration: DEFAULT_ERROR_DURATION_MS,
    });

    if (preferences.soundEnabled) {
        void playNotificationTick();
    }
};

export const showTerminalInfo = (title: string, description?: string) => {
    const preferences = getTerminalNotificationPreferences();
    if (!preferences.notificationsEnabled) {
        return;
    }

    toast.info(title, {
        description,
        duration: DEFAULT_INFO_DURATION_MS,
    });

    if (preferences.soundEnabled) {
        void playNotificationTick();
    }
};

export const showLiveFillToast = (
    order: Record<string, unknown>,
    options?: {
        exchangeName?: string | null;
        toastId?: string;
    },
) => {
    const market = typeof order.market === 'string' ? order.market : 'Unknown market';
    const side = String(order.side ?? '').toLowerCase();
    const filledSize = toNumber(order.filled_size ?? order.filledSize ?? order.size);
    const price =
        toNumber(order.price) ??
        toNumber(order.avg_price) ??
        toNumber(order.avgPrice);
    const exchangeName = options?.exchangeName?.trim() || 'exchange';
    const description = formatTradeToastDescription({
        market,
        side,
        size: filledSize,
        price,
        orderType: order.order_type as string | undefined,
    });

    showTerminalSuccess(buildTerminalToastTitle('Order filled', exchangeName), description, {
        id: options?.toastId,
        duration: LIVE_FILL_DURATION_MS,
    });
};
