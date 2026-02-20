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
import { BaseExchange } from "./BaseExchange";
import { BinanceConnector } from "./connectors/BinanceConnector";
import { ExtendedConnector } from "./connectors/ExtendedConnector";
import { EtherealConnector } from "./connectors/EtherealConnector";
import { HyperliquidConnector } from "./connectors/HyperliquidConnector";
import { LighterConnector } from "./connectors/LighterConnector";
import type { ExchangeMarketsResponse } from "../types/market";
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
type ExchangeCatalogItem = {
  slug: string;
  name: string;
  status: string;
  aliases: string[];
  base_url?: string | null;
};

type ExchangeConfigApiItem = {
  slug?: string;
  name?: string;
  status?: string;
  aliases?: string[];
  base_url?: string | null;
};

const FALLBACK_EXCHANGES: ExchangeCatalogItem[] = [
  {
    slug: "extended",
    name: "Extended",
    status: "active",
    aliases: ["extended", "Extended", "extendedexchange"],
    base_url: null,
  },
  {
    slug: "variational-omni",
    name: "Variational",
    status: "active",
    aliases: ["variational", "variational-omni", "Variational"],
    base_url: null,
  },
  {
    slug: "ethereal",
    name: "Ethereal",
    status: "active",
    aliases: ["ethereal", "Ethereal"],
    base_url: "https://tradingview.ethereal.trade",
  },
  {
    slug: "hyperliquid",
    name: "Hyperliquid",
    status: "active",
    aliases: ["hyperliquid", "Hyperliquid", "hl"],
    base_url: null,
  },
];

const chartApiUrlForSlug = (slug: string, baseUrl?: string | null): string => {
  if (slug === "extended") return `${apiBase}/api/v1/extended`;
  if (slug === "ethereal") return "https://tradingview.ethereal.trade";
  if (slug === "lighter") return "https://api.lighter.xyz";
  if (slug === "binance") return "";
  if (slug === "hyperliquid") return "";
  return baseUrl || "";
};

const buildExchangeConfig = (exchange: ExchangeCatalogItem): ExchangeConfig => ({
  name: exchange.name,
  value: exchange.name,
  desc: exchange.name,
  apiUrl: chartApiUrlForSlug(exchange.slug, exchange.base_url),
});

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

let exchangeCatalog: ExchangeCatalogItem[] = [...FALLBACK_EXCHANGES];
let exchangeAliases = new Map<string, string>();
let catalogLoadPromise: Promise<void> | null = null;
let catalogLoaded = false;

const connectors: Map<string, BaseExchange> = new Map();
const connectorsBySlug: Map<string, BaseExchange> = new Map();

const connectorFactories: Record<string, (config: ExchangeConfig) => BaseExchange> = {
  extended: (config) => new ExtendedConnector(config),
  ethereal: (config) => new EtherealConnector(config),
  lighter: (config) => new LighterConnector(config),
  binance: (config) => new BinanceConnector(config),
  hyperliquid: (config) => new HyperliquidConnector(config),
};

const setConnectorKey = (key: string, connector: BaseExchange) => {
  connectors.set(key, connector);
  connectors.set(key.toLowerCase(), connector);
};

const buildConnector = (exchange: ExchangeCatalogItem): BaseExchange => {
  const exchangeConfig = buildExchangeConfig(exchange);
  return connectorFactories[exchange.slug]
    ? connectorFactories[exchange.slug](exchangeConfig)
    : new EmptyConnector(exchangeConfig);
};

const rebuildExchangeAliasMap = () => {
  exchangeAliases = new Map<string, string>();
  exchangeCatalog.forEach((exchange) => {
    exchangeAliases.set(exchange.slug.toLowerCase(), exchange.slug);
    exchangeAliases.set(exchange.name.toLowerCase(), exchange.slug);
    exchange.aliases.forEach((alias) => {
      exchangeAliases.set(alias.toLowerCase(), exchange.slug);
    });
  });
};

const rebuildConnectors = () => {
  connectors.clear();
  exchangeCatalog.forEach((exchange) => {
    // Keep a single connector instance per slug across catalog refreshes.
    // Rebuilding the map should not recreate live connectors, otherwise multiple
    // market-data websockets can stay active for the same exchange.
    let connector = connectorsBySlug.get(exchange.slug);
    if (!connector) {
      connector = buildConnector(exchange);
      connectorsBySlug.set(exchange.slug, connector);
    }
    setConnectorKey(exchange.slug, connector);
    setConnectorKey(exchange.name, connector);
    exchange.aliases.forEach((alias) => setConnectorKey(alias, connector));
  });
  const uniqueConnectors = new Set(connectors.values());
  uniqueConnectors.forEach((connector) => {
    connector.getSymbols().catch(() => {});
  });
};

const buildDatafeedConfig = (): DatafeedConfiguration => ({
  supported_resolutions: SUPPORTED_RESOLUTIONS,
  exchanges: exchangeCatalog.map((exchange) => ({
    value: exchange.name,
    name: exchange.name,
    desc: exchange.name,
  })),
  symbols_types: [{ name: "Crypto", value: "crypto" }],
});

const normalizeCatalog = (items: unknown): ExchangeCatalogItem[] => {
  if (!Array.isArray(items)) return [];
  const normalized: ExchangeCatalogItem[] = [];
  for (const item of items) {
    const record = item as ExchangeConfigApiItem;
    const slug = typeof record.slug === "string" ? record.slug : "";
    const name = typeof record.name === "string" ? record.name : "";
    if (!slug || !name) continue;
    const aliases = Array.isArray(record.aliases)
      ? record.aliases.filter((alias): alias is string => typeof alias === "string")
      : [];
    normalized.push({
      slug,
      name,
      status: typeof record.status === "string" ? record.status : "unknown",
      aliases,
      base_url: typeof record.base_url === "string" ? record.base_url : null,
    });
  }
  return normalized;
};

const loadExchangeCatalog = async (): Promise<void> => {
  try {
    const response = await fetch(`${apiBase}/api/v1/exchanges/config`);
    if (!response.ok) {
      throw new Error(`exchange config request failed: ${response.status}`);
    }
    const payload = (await response.json()) as unknown;
    const catalog = normalizeCatalog(payload).filter(
      (exchange) => exchange.status.toLowerCase() === "active",
    );
    if (catalog.length > 0) {
      exchangeCatalog = catalog;
    }
  } catch {
    // fall back to static catalog
  }
  rebuildExchangeAliasMap();
  rebuildConnectors();
  catalogLoaded = true;
};

const ensureExchangeCatalogLoaded = async (): Promise<void> => {
  if (catalogLoaded) return;
  if (!catalogLoadPromise) {
    catalogLoadPromise = loadExchangeCatalog().finally(() => {
      catalogLoadPromise = null;
    });
  }
  await catalogLoadPromise;
};

rebuildExchangeAliasMap();
rebuildConnectors();

const normalizeExchangeKey = (exchangeName: string): string => {
  const key = exchangeName.trim().toLowerCase();
  const mapped = exchangeAliases.get(key);
  if (mapped) return mapped;
  if (key.includes("extended")) return "extended";
  if (key.includes("variational")) return "variational-omni";
  if (key.includes("lighter")) return "lighter";
  if (key.includes("binance")) return "binance";
  if (key.includes("ethereal")) return "ethereal";
  if (key.includes("hyperliquid")) return "hyperliquid";
  return exchangeName;
};

const getConnector = (exchangeName: string): BaseExchange => {
  const direct = connectors.get(exchangeName);
  if (direct) return direct;
  const lower = connectors.get(exchangeName.toLowerCase());
  if (lower) return lower;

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
  getExchangeMarkets: (exchangeId: string) => Promise<ExchangeMarketsResponse>;
};

export const ExtendedDatafeed: ExtendedDatafeedType = {
  onReady: (callback: OnReadyCallback) => {
    void ensureExchangeCatalogLoaded().finally(() => {
      setTimeout(() => callback(buildDatafeedConfig()), 0);
    });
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
    const defaultExchange = exchangeCatalog[0]?.name || "Extended";
    let exchange = defaultExchange;
    let ticker = symbolName;

    if (symbolName.includes(":")) {
      const idx = symbolName.indexOf(":");
      exchange = symbolName.substring(0, idx);
      ticker = symbolName.substring(idx + 1);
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
      supported_resolutions: SUPPORTED_RESOLUTIONS,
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
      ? symbolInfo.name.substring(symbolInfo.name.indexOf(":") + 1)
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
      ? symbolInfo.name.substring(symbolInfo.name.indexOf(":") + 1)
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

  getExchangeMarkets: async (exchangeId: string): Promise<ExchangeMarketsResponse> => {
    await ensureExchangeCatalogLoaded();
    const connector = getConnector(exchangeId) as any;
    if (typeof connector.getMarketsResponse === 'function') {
      return connector.getMarketsResponse() as ExchangeMarketsResponse;
    }
    // Fallback for connectors without getMarketsResponse
    const response = await fetch(`${apiBase}/api/v1/exchanges/${exchangeId}/markets`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as ExchangeMarketsResponse;
  },
};
