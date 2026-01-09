import { EXCHANGE_ACCOUNTS } from "../data/constants";
import type { ExchangeAccount } from "../types/types";
import { BaseExchange } from "./BaseExchange";
import { BinanceConnector } from "./connectors/BinanceConnector";
import { ExtendedConnector } from "./connectors/ExtendedConnector";
import { LighterConnector } from "./connectors/LighterConnector";
import type { Bar, ExchangeConfig, Orderbook, SymbolInfo, Ticker } from "./types";

class EmptyConnector extends BaseExchange {
  protected mapResolutionToApi(resolution: string): string {
    void resolution;
    return resolution;
  }
  async getSymbols(): Promise<SymbolInfo[]> {
    return [];
  }
  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
  ): Promise<Bar[]> {
    void symbol;
    void resolution;
    void from;
    void to;
    return [];
  }
  async getOrderbook(symbol: string): Promise<Orderbook> {
    void symbol;
    return { symbol, asks: [], bids: [] };
  }
  async getTicker(symbol: string): Promise<Ticker> {
    void symbol;
    return { symbol, lastPrice: 0 };
  }
  subscribeCandles(
    symbol: string,
    resolution: string,
    onTick: (data: Bar) => void,
  ): string {
    void symbol;
    void resolution;
    void onTick;
    return "empty";
  }
  subscribeOrderbook(symbol: string, onUpdate: (data: Orderbook) => void): string {
    void symbol;
    void onUpdate;
    return "empty";
  }
  subscribeTicker(symbol: string, onUpdate: (data: Ticker) => void): string {
    void symbol;
    void onUpdate;
    return "empty";
  }
  unsubscribe(uid: string): void {
    void uid;
  }
}

const buildExchangeConfig = (acc: ExchangeAccount): ExchangeConfig => ({
  name: acc.name,
  value: acc.name,
  desc: acc.name,
  apiUrl:
    acc.id === "extended"
      ? "/api/proxy/extended"
      : acc.id === "lighter"
        ? "https://api.lighter.xyz"
        : "",
});

const EXCHANGES: ExchangeConfig[] = EXCHANGE_ACCOUNTS.map(buildExchangeConfig);

const SUPPORTED_RESOLUTIONS = [
  "1",
  "5",
  "15",
  "30",
  "60",
  "120",
  "240",
  "1D",
  "1W",
  "1M",
];

type DatafeedConfig = {
  supported_resolutions: string[];
  exchanges: { value: string; name: string; desc: string }[];
  symbols_types: { name: string; value: string }[];
};

const config: DatafeedConfig = {
  supported_resolutions: SUPPORTED_RESOLUTIONS,
  exchanges: EXCHANGES.map((e) => ({ value: e.value, name: e.name, desc: e.desc })),
  symbols_types: [{ name: "Crypto", value: "crypto" }],
};

const connectors: Map<string, BaseExchange> = new Map();

const initConnectors = () => {
  EXCHANGE_ACCOUNTS.forEach((acc) => {
    const exchangeConfig = buildExchangeConfig(acc);
    if (acc.id === "extended") {
      connectors.set(acc.name, new ExtendedConnector(exchangeConfig));
    } else if (acc.id === "lighter") {
      connectors.set(acc.name, new LighterConnector(exchangeConfig));
    } else if (acc.id === "binance") {
      connectors.set(acc.name, new BinanceConnector(exchangeConfig));
    } else {
      connectors.set(acc.name, new EmptyConnector(exchangeConfig));
    }
  });
};

initConnectors();

const getConnector = (exchangeName: string): BaseExchange => {
  const connector = connectors.get(exchangeName);
  if (connector) return connector;

  return new EmptyConnector({
    name: exchangeName,
    value: exchangeName,
    desc: exchangeName,
    apiUrl: "",
  });
};

export const ExtendedDatafeed = {
  onReady: (callback: (config: DatafeedConfig) => void) => {
    setTimeout(() => callback(config), 0);
  },

  searchSymbols: async (
    userInput: string,
    exchange: string,
    symbolType: string,
    onResultReadyCallback: (results: any[]) => void,
  ) => {
    void userInput;
    void symbolType;
    const connector = getConnector(exchange);
    const prefix = connector.name;

    onResultReadyCallback([
      {
        symbol: "BTC-USD",
        full_name: `${prefix}:BTC-USD`,
        description: "Bitcoin / USD",
        exchange: prefix,
        type: "crypto",
      },
      {
        symbol: "ETH-USD",
        full_name: `${prefix}:ETH-USD`,
        description: "Ethereum / USD",
        exchange: prefix,
        type: "crypto",
      },
    ]);
  },

  resolveSymbol: async (
    symbolName: string,
    onSymbolResolvedCallback: (info: any) => void,
    onResolveErrorCallback: (error: string) => void,
  ) => {
    const defaultExchange = EXCHANGE_ACCOUNTS[0]?.name || "Extended Exchange";
    let exchange = defaultExchange;
    let ticker = symbolName;

    if (symbolName.includes(":")) {
      const parts = symbolName.split(":");
      exchange = parts[0];
      ticker = parts[1];
    }

    const connector = getConnector(exchange);

    let pricescale = 100;
    if (ticker.includes("BTC") || ticker.includes("ETH")) pricescale = 100;

    try {
      const symbols = await connector.getSymbols();
      const found = symbols.find(
        (s) => s.symbol === ticker || s.full_name === symbolName,
      );
      if (found) {
        pricescale = Math.pow(10, found.pricePrecision || 2);
      }
    } catch (error) {
      console.warn(`[Datafeed] Symbol lookup failed`, error);
    }

    const symbolInfo = {
      ticker: symbolName,
      name: symbolName,
      full_name: symbolName,
      description: ticker,
      type: "crypto",
      session: "24x7",
      timezone: "Etc/UTC",
      exchange,
      minmov: 1,
      pricescale,
      has_intraday: true,
      has_weekly_and_monthly: true,
      supported_resolutions: config.supported_resolutions,
      volume_precision: 2,
      has_volume: true,
      data_status: "streaming",
    };

    setTimeout(() => onSymbolResolvedCallback(symbolInfo), 0);
    void onResolveErrorCallback;
  },

  getBars: async (
    symbolInfo: any,
    resolution: string,
    periodParams: any,
    onHistoryCallback: (bars: Bar[], meta: { noData: boolean }) => void,
    onErrorCallback: (error: any) => void,
  ) => {
    const { from, to } = periodParams;
    const exchange = symbolInfo.exchange || "Extended Exchange";

    const connector = getConnector(exchange);
    const cleanSymbol = symbolInfo.name.includes(":")
      ? symbolInfo.name.split(":")[1]
      : symbolInfo.name;

    try {
      const bars = await connector.getBars(cleanSymbol, resolution, from, to);

      if (bars.length === 0) {
        onHistoryCallback([], { noData: true });
      } else {
        onHistoryCallback(bars, { noData: false });
      }
    } catch (error) {
      console.error(`[Datafeed] Error fetching ${exchange}:`, error);
      onErrorCallback(error);
    }
  },

  subscribeBars: (
    symbolInfo: any,
    resolution: string,
    onRealtimeCallback: (bar: Bar) => void,
    subscribeUID: string,
    onResetCacheNeededCallback: () => void,
  ) => {
    const exchange = symbolInfo.exchange;
    const connector = getConnector(exchange);
    const cleanSymbol = symbolInfo.name.includes(":")
      ? symbolInfo.name.split(":")[1]
      : symbolInfo.name;

    const subId = connector.subscribeCandles(cleanSymbol, resolution, (bar) => {
      onRealtimeCallback(bar);
    });

    (ExtendedDatafeed as any)._subscribers =
      (ExtendedDatafeed as any)._subscribers || {};
    (ExtendedDatafeed as any)._subscribers[subscribeUID] = { connector, subId };
    void onResetCacheNeededCallback;
  },

  unsubscribeBars: (subscriberUID: string) => {
    const subscribers = (ExtendedDatafeed as any)._subscribers;
    if (subscribers && subscribers[subscriberUID]) {
      const { connector, subId } = subscribers[subscriberUID];
      connector.unsubscribe(subId);
      delete subscribers[subscriberUID];
    }
  },

  getOrderbook: async (exchange: string, symbol: string) => {
    const connector = getConnector(exchange);
    return await connector.getOrderbook(symbol);
  },

  getTicker: async (exchange: string, symbol: string) => {
    const connector = getConnector(exchange);
    return await connector.getTicker(symbol);
  },

  getMarketStats: async (exchange: string, symbol: string) => {
    const connector = getConnector(exchange);
    if (connector instanceof ExtendedConnector) {
      return await connector.getMarketStats(symbol);
    }
    return null;
  },

  getMidPrice: async (exchange: string, symbol: string) => {
    try {
      const connector = getConnector(exchange);
      const ticker = await connector.getTicker(symbol);
      if (ticker.midPrice) return ticker.midPrice;
      if (ticker.lastPrice) return ticker.lastPrice;
      return null;
    } catch {
      return null;
    }
  },

  subscribeOrderbook: (
    exchange: string,
    symbol: string,
    callback: (data: Orderbook) => void,
  ) => {
    const connector = getConnector(exchange);
    return connector.subscribeOrderbook(symbol, callback);
  },

  subscribeTicker: (
    exchange: string,
    symbol: string,
    callback: (data: Ticker) => void,
  ) => {
    const connector = getConnector(exchange);
    return connector.subscribeTicker(symbol, callback);
  },

  unsubscribe: (exchange: string, uid: string) => {
    const connector = getConnector(exchange);
    connector.unsubscribe(uid);
  },
};
