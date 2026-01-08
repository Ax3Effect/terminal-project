export interface Position {
    id: string;
    market: string;
    size: { token: string; symbol: string; usd: string };
    entryPrice: string;
    oraclePrice: string;
    pnl: { value: string; percent: string; isPositive: boolean };
    liqPrice: string;
    funding: string;
    mm: string;
    tpSl: { tp: string; sl: string } | null;
}

export interface OpenOrder {
    id: string;
    market: string;
    type: string;
    direction: string;
    directionType: 'long' | 'short';
    filled: { token: string; symbol: string; usd: string };
    total: { token: string; symbol: string; usd: string };
    price: string;
    reduceOnly: string;
    trigger: string;
    time: string;
    expires: string;
}

export interface OrderHistory {
    id: string;
    market: string;
    type: string;
    direction: string;
    filled: { token: string; symbol: string; usd: string | null };
    total: { token: string; symbol: string; usd: string | null };
    price: string;
    reduceOnly: string;
    status: string;
    time: string;
}

export interface TradeHistory {
    id: string;
    market: string;
    type: string;
    direction: string;
    filledSize: { token: string; symbol: string; usd: string };
    filledPrice: string;
    fees: string;
    time: string;
}

export interface PnL {
    id: string;
    market: string;
    direction: string;
    size: { token: string; symbol: string; usd: string };
    avgEntry: string;
    avgExit: string;
    closedPnl: { value: string; percent: string; isPositive: boolean };
    fees: string;
    funding: string;
    duration: string;
    openTime: string;
    closeTime: string;
}

export interface Strategy {
    id: string;
    name: string;
    market: string;
    status: 'Running' | 'Paused' | 'Stopped';
    inventory: { token: string; symbol: string; usd: string };
    hedgeTolerance: string;
    currentDeviation: string;
    pnl: { value: string; percent: string; isPositive: boolean };
    uptime: string;
}

export const MOCK_DATA_EXTENDED = {
    strategies: [
        {
            id: 'strat-1',
            name: 'Delta Neutral MM',
            market: 'BTC/USD',
            status: 'Running',
            inventory: { token: '12.4500', symbol: 'BTC', usd: '1,076,820.50' },
            hedgeTolerance: '1.00%',
            currentDeviation: '0.42%',
            pnl: { value: '+$4,250.80', percent: '+1.25%', isPositive: true },
            uptime: '4d 12h 15m'
        }
    ] as Strategy[],
    positions: [
        {
            id: 'pos-1',
            market: 'ETH-USD',
            size: { token: '3.6030', symbol: 'ETH', usd: '10,509.04' },
            entryPrice: '2,837.8',
            oraclePrice: '2,916.7',
            pnl: { value: '+284.37', percent: '+2.78%', isPositive: true },
            liqPrice: '1,962.8',
            funding: '-16.28',
            mm: '265.88',
            tpSl: null,
        },
        {
            id: 'pos-2',
            market: 'BTC-USD',
            size: { token: '0.17893', symbol: 'BTC', usd: '15,623.38' },
            entryPrice: '86,269',
            oraclePrice: '87,316',
            pnl: { value: '-187.27', percent: '-1.21%', isPositive: false },
            liqPrice: '104,871',
            funding: '29.71',
            mm: '395.27',
            tpSl: null,
        },
    ] as Position[],
    openOrders: [
        {
            id: 'ord-1',
            market: 'BTC-USD',
            type: 'Limit',
            direction: 'Open Long',
            directionType: 'long',
            filled: { token: '0.00000', symbol: 'BTC', usd: '0.00' },
            total: { token: '0.00012', symbol: 'BTC', usd: '10.47' },
            price: '87,267',
            reduceOnly: 'No',
            trigger: '-',
            time: '2025-12-25 13:16:20',
            expires: 'Expires in 30 days',
        },
    ] as OpenOrder[],
    orderHistory: [
        {
            id: 'hist-1',
            market: 'BTC-USD',
            type: 'Limit',
            direction: 'Open Long',
            filled: { token: '0.00000', symbol: 'BTC', usd: '0.00' },
            total: { token: '0.00012', symbol: 'BTC', usd: '10.47' },
            price: '87,267',
            reduceOnly: 'No',
            status: 'Open',
            time: '2025-12-25 13:16:20',
        },
        // ... (previous history)
        {
            id: 'hist-2',
            market: 'ETH-USD',
            type: 'Market',
            direction: 'Close Long',
            filled: { token: '1.9800', symbol: 'ETH', usd: null },
            total: { token: '1.9800', symbol: 'ETH', usd: null },
            price: 'Market',
            reduceOnly: 'Yes',
            status: 'Filled',
            time: '2025-12-19 07:58:53',
        },
    ] as OrderHistory[],
    tradeHistory: [
        {
            id: 'trade-1',
            market: 'ETH-USD',
            type: 'Market',
            direction: 'Close Long',
            filledSize: { token: '1.9800', symbol: 'ETH', usd: '5,780.02' },
            filledPrice: '2,919.2',
            fees: '$1.73',
            time: '2025-12-19 07:58:53',
        },
    ] as TradeHistory[],
    pnl: [
        {
            id: 'pnl-1',
            market: 'SOL-USD',
            direction: 'Long',
            size: { token: '152.500', symbol: 'SOL', usd: '19,619.39' },
            avgEntry: '127.68',
            avgExit: '128.65',
            closedPnl: { value: '+$143.53', percent: '+0.74%', isPositive: true },
            fees: '$6.79',
            funding: '$2.25',
            duration: '17h 54m',
            openTime: '2025-12-16 22:58:37',
            closeTime: '2025-12-17 16:53:08',
        },
    ] as PnL[],
};

export const MOCK_DATA_VARIATIONAL = {
    strategies: [], // Variational Omni Exchange has no strategies yet
    positions: [
        {
            id: 'pos-variational-1',
            market: 'Variational Omni Exchange:BTC-USD',
            size: { token: '0.5000', symbol: 'BTC', usd: '43,500.00' },
            entryPrice: '87,000',
            oraclePrice: '87,000', // Will be dynamic
            pnl: { value: '0.00', percent: '0.00%', isPositive: true },
            liqPrice: '75,000',
            funding: '12.50',
            mm: '1000.00',
            tpSl: { tp: '90,000', sl: '85,000' },
        }
    ] as Position[],
    openOrders: [],
    orderHistory: [],
    tradeHistory: [],
    pnl: []
};

export const MOCK_DATA = MOCK_DATA_EXTENDED; // Default fallback
