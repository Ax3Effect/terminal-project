import type {
  DatafeedConfiguration,
  DatafeedErrorCallback,
  HistoryCallback,
  IBasicDataFeed,
  LibrarySymbolInfo,
  OnReadyCallback,
  PeriodParams,
  ResolutionString,
  ResolveCallback,
  SearchSymbolsCallback,
  SubscribeBarsCallback,
} from "charting_library";
import { EXCHANGE_ACCOUNTS } from "../data/constants";
import type { ExchangeAccount } from "../types/types";
import { BaseExchange } from "./BaseExchange";
import { BinanceConnector } from "./connectors/BinanceConnector";
import { ExtendedConnector } from "./connectors/ExtendedConnector";
import { EtherealConnector } from "./connectors/EtherealConnector";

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
    limit?: number,
  ): Promise<Bar[]> {
    void symbol;
    void resolution;
    void from;
    void to;
    void limit;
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

const apiBase = import.meta.env.VITE_API_URL?.replace(/\/$/, "") || "";

const buildExchangeConfig = (acc: ExchangeAccount): ExchangeConfig => ({
  name: acc.name,
  value: acc.name,
  desc: acc.name,
  apiUrl:
    acc.id === "extended"
      ? `${apiBase}/api/v1/extended`
      : acc.id === "lighter"
        ? "https://api.lighter.xyz"
        : acc.id === "ethereal"
          ? "https://tradingview.ethereal.trade"
          : "",
});

const EXCHANGES: ExchangeConfig[] = EXCHANGE_ACCOUNTS.map(buildExchangeConfig);

const toResolution = (value: string) => value as ResolutionString;

const SUPPORTED_RESOLUTIONS: ResolutionString[] = [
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
].map(toResolution);

const config: DatafeedConfiguration = {
  supported_resolutions: SUPPORTED_RESOLUTIONS,
  exchanges: EXCHANGES.map((e) => ({ value: e.value, name: e.name, desc: e.desc })),
  symbols_types: [{ name: "Crypto", value: "crypto" }],
};

const connectors: Map<string, BaseExchange> = new Map();

const initConnectors = () => {
  EXCHANGE_ACCOUNTS.forEach((acc) => {
    const exchangeConfig = buildExchangeConfig(acc);
    let connector: BaseExchange;
    if (acc.id === "extended") {
      connector = new ExtendedConnector(exchangeConfig);
    } else if (acc.id === "lighter") {
      connector = new LighterConnector(exchangeConfig);
    } else if (acc.id === "binance") {
      connector = new BinanceConnector(exchangeConfig);
    } else if (acc.id === "ethereal") {
      connector = new EtherealConnector(exchangeConfig);
    } else {
      connector = new EmptyConnector(exchangeConfig);
    }
    connectors.set(acc.name, connector);
    connectors.set(acc.id, connector);
  });

  // Prefetch symbols for all connectors to warm up cache
  connectors.forEach((connector) => {
    connector.getSymbols().catch(() => {});
  });
};

initConnectors();

const normalizeExchangeKey = (exchangeName: string): string => {
  const key = exchangeName.toLowerCase();
  if (key.includes("extended")) return "extended";
  if (key.includes("variational")) return "variational-omni";
  if (key.includes("lighter")) return "lighter";
  if (key.includes("binance")) return "binance";
  if (key.includes("ethereal")) return "ethereal";
  return exchangeName;
};

const getConnector = (exchangeName: string): BaseExchange => {
  const direct = connectors.get(exchangeName);
  if (direct) return direct;

  const normalizedKey = normalizeExchangeKey(exchangeName);
  const normalized = connectors.get(normalizedKey);
  if (normalized) return normalized;

  return new EmptyConnector({
    name: exchangeName,
    value: exchangeName,
    desc: exchangeName,
    apiUrl: "",
  });
};

type ExtendedDatafeedType = IBasicDataFeed & {
  getOrderbook: (exchange: string, symbol: string) => Promise<Orderbook>;
  getTicker: (exchange: string, symbol: string) => Promise<Ticker>;
  getMarketStats: (exchange: string, symbol: string) => Promise<unknown | null>;
  getMidPrice: (exchange: string, symbol: string) => Promise<number | null>;
  subscribeOrderbook: (
    exchange: string,
    symbol: string,
    callback: (data: Orderbook) => void,
  ) => string;
  subscribeTicker: (
    exchange: string,
    symbol: string,
    callback: (data: Ticker) => void,
  ) => string;
  unsubscribe: (exchange: string, uid: string) => void;
  getBarsForExchange: (exchange: string, symbol: string, resolution: string, from: number, to: number) => Promise<Bar[]>;
};

export const ExtendedDatafeed: ExtendedDatafeedType = {
  onReady: (callback: OnReadyCallback) => {
    setTimeout(() => callback(config), 0);
  },

  searchSymbols: (
    userInput: string,
    exchange: string,
    symbolType: string,
    onResultReadyCallback: SearchSymbolsCallback,
  ) => {
    void userInput;
    void symbolType;
    const connector = getConnector(exchange);
    const prefix = connector.name;

    onResultReadyCallback([
      {
        symbol: "BTC-USD",
        description: "Bitcoin / USD",
        exchange: prefix,
        ticker: `${prefix}:BTC-USD`,
        type: "crypto",
      },
      {
        symbol: "ETH-USD",
        description: "Ethereum / USD",
        exchange: prefix,
        ticker: `${prefix}:ETH-USD`,
        type: "crypto",
      },
    ]);
  },

  resolveSymbol: (
    symbolName: string,
    onSymbolResolvedCallback: ResolveCallback,
    onResolveErrorCallback: DatafeedErrorCallback,
  ) => {
    const defaultExchange = EXCHANGE_ACCOUNTS[0]?.name || "Extended";
    let exchange = defaultExchange;
    let ticker = symbolName;

    if (symbolName.includes(":")) {
      const parts = symbolName.split(":");
      exchange = parts[0];
      ticker = parts[1];
    }

    const connector = getConnector(exchange);

    let pricescale = 100;

    const buildSymbolInfo = (
      scale: number,
    ): LibrarySymbolInfo & { full_name: string } => ({
      ticker: symbolName,
      name: `${exchange}:${ticker}`,
      full_name: symbolName,
      description: ticker,
      type: "crypto",
      session: "24x7",
      timezone: "Etc/UTC",
      exchange,
      listed_exchange: exchange,
      format: "price",
      minmov: 1,
      pricescale: scale,
      has_intraday: true,
      has_weekly_and_monthly: true,
      supported_resolutions: config.supported_resolutions,
      volume_precision: 2,
      data_status: "streaming",
    });

    // Try to use cached symbols synchronously for instant resolution
    const extendedConnector = connector as ExtendedConnector;
    const cachedSymbols = extendedConnector.getCachedSymbols?.();

    if (cachedSymbols) {
      // Cache hit - resolve immediately without waiting
      const found = cachedSymbols.find(
        (s) => s.symbol === ticker || s.full_name === symbolName,
      );
      if (found) {
        pricescale = Math.pow(10, found.pricePrecision ?? 2);
      }
      setTimeout(() => onSymbolResolvedCallback(buildSymbolInfo(pricescale)), 0);
    } else {
      // Cache miss - fetch and wait (will populate cache for next time)
      connector
        .getSymbols()
        .then((symbols) => {
          const found = symbols.find(
            (s) => s.symbol === ticker || s.full_name === symbolName,
          );
          if (found) {
            pricescale = Math.pow(10, found.pricePrecision ?? 2);
          }
          setTimeout(() => onSymbolResolvedCallback(buildSymbolInfo(pricescale)), 0);
        })
        .catch((error) => {
          console.warn(`[Datafeed] Symbol lookup failed`, error);
          setTimeout(() => onSymbolResolvedCallback(buildSymbolInfo(pricescale)), 0);
        });
    }
    void onResolveErrorCallback;
  },

  getBars: (
    symbolInfo: LibrarySymbolInfo,
    resolution: ResolutionString,
    periodParams: PeriodParams,
    onHistoryCallback: HistoryCallback,
    onErrorCallback: DatafeedErrorCallback,
  ) => {
    const { from, to, countBack } = periodParams;
    const exchange = symbolInfo.exchange || "Extended";

    const connector = getConnector(exchange);
    const cleanSymbol = symbolInfo.name.includes(":")
      ? symbolInfo.name.split(":")[1]
      : symbolInfo.name;

    // Use countBack from TradingView - it knows exactly how many bars it needs
    // Don't artificially limit or TV will make additional requests and wait for them
    const limit = countBack || undefined;

    void connector
      .getBars(cleanSymbol, resolution, from, to, limit)
      .then((bars) => {
        if (bars.length === 0) {
          onHistoryCallback([], { noData: true });
        } else {
          onHistoryCallback(bars, { noData: false });
        }
      })
      .catch((error) => {
        console.error(`[Datafeed] Error fetching ${exchange}:`, error);
        onErrorCallback(error instanceof Error ? error.message : String(error));
      });
  },

  subscribeBars: (
    symbolInfo: LibrarySymbolInfo,
    resolution: ResolutionString,
    onRealtimeCallback: SubscribeBarsCallback,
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
      // Check WS cache first — instant, no HTTP round-trip
      const cached = connector.getCachedTicker(symbol);
      if (cached) {
        if (cached.midPrice) return cached.midPrice;
        if (cached.lastPrice) return cached.lastPrice;
      }
      // Fallback to HTTP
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

  getBarsForExchange: (exchange: string, symbol: string, resolution: string, from: number, to: number) => {
    const connector = getConnector(exchange);
    return connector.getBars(symbol, resolution, from, to);
  },
};
