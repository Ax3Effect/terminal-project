export interface Bar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
}

export interface OrderbookEntry {
    price: number;
    size: number;
    total?: number;
}

export interface Orderbook {
    asks: OrderbookEntry[];
    bids: OrderbookEntry[];
    timestamp?: number;
    symbol: string;
}

export interface Ticker {
    symbol: string;
    lastPrice: number;
    high24h?: number;
    low24h?: number;
    volume24h?: number;
    midPrice?: number;
}
export interface SymbolInfo {
    symbol: string;       // "BTC-USD"
    full_name: string;    // "Extended:BTC-USD"
    description: string;  // "Bitcoin / USD"
    pricePrecision: number; // кол-во знаков (например, 2 для BTC, 4 для ETH)
    minMove: number;      // минимальный шаг цены
    volumePrecision: number;
    exchange?: string;
    type?: string;
}
export interface ExchangeConfig {
    name: string;
    value: string;
    desc: string;
    apiUrl: string;
}
