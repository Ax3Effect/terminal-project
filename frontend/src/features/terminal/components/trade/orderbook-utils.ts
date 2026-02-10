/** Shared orderbook utilities used by TradeOrderbook and ArbitrageOrderbook */

export interface OrderbookLevel {
    price: number;
    size: number;
}

/**
 * Groups raw orderbook levels into price-step buckets.
 * Bids are floored to step, asks are ceiled to step.
 */
export function groupOrders(
    orders: { price: number; size: number }[],
    isBid: boolean,
    step: number,
): { price: number; size: number }[] {
    const groups = new Map<number, number>();

    orders.forEach((o) => {
        let p = o.price;
        if (step >= 1) {
            p = isBid ? Math.floor(p / step) * step : Math.ceil(p / step) * step;
        } else {
            const inv = 1 / step;
            p = isBid ? Math.floor(p * inv) / inv : Math.ceil(p * inv) / inv;
        }
        p = Number(p.toFixed(8));
        groups.set(p, (groups.get(p) || 0) + o.size);
    });

    return Array.from(groups.entries())
        .map(([price, size]) => ({ price, size }))
        .sort((a, b) => (isBid ? b.price - a.price : a.price - b.price));
}

/**
 * Derives precision dropdown options from a set of orderbook prices.
 * Returns multiplier steps like ["0.01", "0.1", "0.5", "1", "10"].
 */
export function derivePrecisionOptions(prices: number[]): string[] {
    let maxDecimals = 0;
    for (const p of prices) {
        const str = String(p);
        const dotIdx = str.indexOf('.');
        if (dotIdx >= 0) {
            const dec = str.length - dotIdx - 1;
            if (dec > maxDecimals) maxDecimals = dec;
        }
    }
    const tick = Math.pow(10, -maxDecimals);
    const multipliers = [1, 10, 50, 100, 1000];
    return multipliers.map((m) => {
        const val = tick * m;
        if (val >= 1) return String(Math.round(val));
        const decimals = Math.round(maxDecimals - Math.log10(m));
        return val.toFixed(Math.max(0, decimals));
    });
}

/** Count decimal places in a numeric string */
export function countDecimals(val: string): number {
    if (Math.floor(Number(val)) === Number(val)) return 0;
    return val.split('.')[1]?.length || 0;
}

/** Create a price formatter for a given precision string */
export function makeFormatPrice(precision: string): (val: number) => string {
    const decimals = countDecimals(precision);
    return (val: number) =>
        val.toLocaleString('en-US', {
            minimumFractionDigits: decimals,
            maximumFractionDigits: decimals,
        });
}

/** Create a value/size formatter with optional USD denomination */
export function makeFormatValue(
    denomination: 'BTC' | 'USD',
    refPrice: number,
): (val: number) => string {
    return (val: number) => {
        if (!val && val !== 0) return '-';
        if (denomination === 'USD') {
            return (val * refPrice).toLocaleString('en-US', { maximumFractionDigits: 2 });
        }
        return val.toFixed(4);
    };
}

/** Create a total formatter with optional USD denomination */
export function makeFormatTotal(
    denomination: 'BTC' | 'USD',
    refPrice: number,
): (val: number) => string {
    return (val: number) => {
        if (!val && val !== 0) return '-';
        if (denomination === 'USD') {
            return Math.round(val * refPrice).toLocaleString('en-US');
        }
        return val.toFixed(4);
    };
}
