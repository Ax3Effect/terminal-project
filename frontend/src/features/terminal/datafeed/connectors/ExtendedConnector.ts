import { BaseExchange, type SubscriptionCallback } from "../BaseExchange";
import { BackendMarketDataSocket } from "../BackendMarketDataSocket";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

const API_BASE = import.meta.env.VITE_API_URL?.replace(/\/$/, "") || "";
const EXTENDED_BACKEND_BASE = `${API_BASE}/api/v1/exchanges/extended`;

interface BackendMarket {
  symbol: string;
  base_asset?: string;
  quote_asset?: string;
  tick_size?: string | number;
  lot_size?: string | number;
}

interface BackendMarketsResponse {
  items?: BackendMarket[];
}

interface CanonicalOrderbookLevel {
  price?: string | number;
  size?: string | number;
}

interface CanonicalOrderbookResponse {
  bids?: CanonicalOrderbookLevel[];
  asks?: CanonicalOrderbookLevel[];
  timestamp?: string | number;
}

interface LegacyOrderbookLevel {
  price?: string | number;
  qty?: string | number;
}

interface LegacyOrderbookResponse {
  status?: string;
  ts?: string | number;
  data?: {
    bid?: LegacyOrderbookLevel[];
    ask?: LegacyOrderbookLevel[];
    ts?: string | number;
  };
}

const tickSizeToPrecision = (tick: string | number | undefined): number => {
  if (tick === undefined) return 2;
  const text = String(tick);
  const dot = text.indexOf(".");
  if (dot < 0) return 0;
  return Math.max(0, text.length - dot - 1);
};

const toOrderbookLevel = (
  level: CanonicalOrderbookLevel,
) => ({
  price: parseFloat(String(level.price ?? 0)),
  size: parseFloat(String(level.size ?? 0)),
});

const toLegacyOrderbookLevel = (
  level: LegacyOrderbookLevel,
) => ({
  price: parseFloat(String(level.price ?? 0)),
  size: parseFloat(String(level.qty ?? 0)),
});

const isLegacyOrderbookResponse = (
  payload: CanonicalOrderbookResponse | LegacyOrderbookResponse,
): payload is LegacyOrderbookResponse => "data" in payload;

export class ExtendedConnector extends BaseExchange {
  private static readonly sharedMarketDataSocket = new BackendMarketDataSocket(
    "extended",
    30,
  );
  private marketDataSocket = ExtendedConnector.sharedMarketDataSocket;
  private symbolsCache: SymbolInfo[] | null = null;
  private symbolsCacheTime = 0;
  private symbolsCachePromise: Promise<SymbolInfo[]> | null = null;
  private static readonly SYMBOLS_CACHE_TTL = 60_000; // 1 minute
  private rawMarketsResponse: BackendMarketsResponse | null = null;

  protected mapResolutionToApi(resolution: string): string {
    const map: Record<string, string> = {
      "1": "PT1M",
      "5": "PT5M",
      "15": "PT15M",
      "30": "PT30M",
      "60": "PT1H",
      "120": "PT2H",
      "240": "PT4H",
      "1D": "PT24H",
      "1W": "P7D",
      "1M": "P30D",
    };
    return map[resolution] || "PT1H";
  }

  private resolutionToMs(resolution: string): number {
    const value = String(resolution || "").toUpperCase();
    if (value === "1D" || value === "D") return 86_400_000;
    if (value === "1W" || value === "W") return 604_800_000;
    if (value === "1M" || value === "M") return 2_592_000_000;
    const minutes = Number.parseInt(value, 10);
    if (!Number.isFinite(minutes) || minutes <= 0) return 60_000;
    return minutes * 60_000;
  }

  private barStart(timeMs: number, intervalMs: number): number {
    return Math.floor(timeMs / intervalMs) * intervalMs;
  }

  /** Returns cached symbols synchronously, or null if cache is empty/stale */
  getCachedSymbols(): SymbolInfo[] | null {
    const now = Date.now();
    if (this.symbolsCache && now - this.symbolsCacheTime < ExtendedConnector.SYMBOLS_CACHE_TTL) {
      return this.symbolsCache;
    }
    return null;
  }

  /** Returns the raw backend markets response, loading if needed. */
  async getMarketsResponse(): Promise<BackendMarketsResponse> {
    if (!this.rawMarketsResponse) {
      await this.getSymbols();
    }
    return this.rawMarketsResponse ?? { items: [] };
  }

  async getSymbols(): Promise<SymbolInfo[]> {
    const now = Date.now();

    // Return cached data if fresh
    if (this.symbolsCache && now - this.symbolsCacheTime < ExtendedConnector.SYMBOLS_CACHE_TTL) {
      return this.symbolsCache;
    }

    // Dedupe concurrent requests
    if (this.symbolsCachePromise) {
      return this.symbolsCachePromise;
    }

    this.symbolsCachePromise = this.fetchSymbols();
    try {
      const result = await this.symbolsCachePromise;
      this.symbolsCache = result;
      this.symbolsCacheTime = now;
      return result;
    } finally {
      this.symbolsCachePromise = null;
    }
  }

  private async fetchSymbols(): Promise<SymbolInfo[]> {
    try {
      const response = await this.fetchJson<BackendMarketsResponse>(
        `${EXTENDED_BACKEND_BASE}/markets`,
      );
      this.rawMarketsResponse = response;
      const items = response.items || [];
      return items
        .filter((item) => Boolean(item.symbol))
        .map((item) => {
          const base = item.base_asset || item.symbol.split("-")[0] || item.symbol;
          const quote = item.quote_asset || item.symbol.split("-")[1] || "USD";
          return {
            symbol: item.symbol,
            full_name: `${this.name}:${item.symbol}`,
            description: `${base} / ${quote}`,
            pricePrecision: tickSizeToPrecision(item.tick_size),
            minMove: 1,
            volumePrecision: 2,
          };
        });
    } catch (error) {
      console.error(`[${this.name}] Failed to fetch symbols`, error);
      return [];
    }
  }

  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
    limit?: number,
  ): Promise<Bar[]> {
    const interval = this.mapResolutionToApi(resolution);
    const startTime = from * 1000;
    const endTime = to * 1000;
    const barsLimit = limit ?? 1000;

    const url = `${this.config.apiUrl}/info/candles/${symbol}/trades?interval=${interval}&startTime=${startTime}&endTime=${endTime}&limit=${barsLimit}`;

    try {
      const data = await this.fetchJson<any>(url);

      const status = String(data.status || "").toLowerCase();
      if (status !== "ok" || !data.data || data.data.length === 0) {
        return [];
      }

      const bars = data.data.map((candle: any) => ({
        time: candle.T,
        open: parseFloat(candle.o),
        high: parseFloat(candle.h),
        low: parseFloat(candle.l),
        close: parseFloat(candle.c),
        volume: parseFloat(candle.v || "0"),
      }));

      bars.sort((a: Bar, b: Bar) => a.time - b.time);
      return bars;
    } catch (error) {
      console.error(`[${this.name}] Error getting bars:`, error);
      return [];
    }
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    const encodedSymbol = encodeURIComponent(symbol);
    const url = `${EXTENDED_BACKEND_BASE}/markets/${encodedSymbol}/orderbook?depth=50`;
    try {
      const res = await this.fetchJson<CanonicalOrderbookResponse | LegacyOrderbookResponse>(url);
      if (isLegacyOrderbookResponse(res)) {
        const legacyStatus = String(res.status || "").toLowerCase();
        if (legacyStatus !== "ok" || !res.data) {
          throw new Error("Invalid orderbook response");
        }
        const data = res.data;
        const timestamp = Number(res.ts || data.ts || Date.now());
        return {
          symbol,
          timestamp,
          asks: (data.ask || []).map((ask) => toLegacyOrderbookLevel(ask)),
          bids: (data.bid || []).map((bid) => toLegacyOrderbookLevel(bid)),
        };
      }

      const canonical = res as CanonicalOrderbookResponse;
      return {
        symbol,
        timestamp: Number(canonical.timestamp || Date.now()),
        asks: (canonical.asks || []).map((ask) => toOrderbookLevel(ask)),
        bids: (canonical.bids || []).map((bid) => toOrderbookLevel(bid)),
      };
    } catch (error) {
      console.error(`[${this.name}] Error getting orderbook:`, error);
      return { symbol, asks: [], bids: [] };
    }
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const url = `${this.config.apiUrl}/info/markets/${symbol}/stats`;
    try {
      const res = await this.fetchJson<any>(url);
      const status = String(res.status || "").toLowerCase();
      if (status !== "ok" || !res.data) {
        throw new Error("Invalid stats response");
      }

      const d = res.data;
      return {
        symbol,
        lastPrice: parseFloat(d.lastPrice),
        high24h: parseFloat(d.dailyHigh),
        low24h: parseFloat(d.dailyLow),
        volume24h: parseFloat(d.dailyVolume),
        midPrice: parseFloat(d.markPrice),
      };
    } catch {
      return { symbol, lastPrice: 0 };
    }
  }

  async getMarketStats(symbol: string): Promise<any> {
    const url = `${this.config.apiUrl}/info/markets/${symbol}/stats`;
    try {
      const res = await this.fetchJson<any>(url);
      const status = String(res.status || "").toLowerCase();
      if (status !== "ok" || !res.data) {
        throw new Error("Invalid stats response");
      }
      return res.data;
    } catch (error) {
      console.error(`[${this.name}] Error getting market stats:`, error);
      throw error;
    }
  }

  private streams: Map<
    string,
    {
      callbacks: Map<string, Function>;
      data: any;
      state?: any;
      proxyUid?: string;
    }
  > = new Map();

  private getStreamId(type: "ob" | "ticker" | "candles", symbol: string, extra?: string) {
    return `${type}:${symbol}${extra ? `:${extra}` : ""}`;
  }

  subscribeCandles(
    symbol: string,
    resolution: string,
    onTick: SubscriptionCallback<Bar>,
  ): string {
    const uid = Math.random().toString(36).slice(2);
    const streamId = this.getStreamId("candles", symbol, resolution);
    const intervalMs = this.resolutionToMs(resolution);

    let stream = this.streams.get(streamId);

    if (!stream) {
      stream = {
        callbacks: new Map(),
        data: null,
      };
      this.streams.set(streamId, stream);

      let currentBar: Bar | null = null;

      const now = Math.floor(Date.now() / 1000);
      this.getBars(symbol, resolution, now - 300, now).then((bars) => {
        if (bars.length === 0) return;
        currentBar = { ...bars[bars.length - 1] };
        const streamRef = this.streams.get(streamId);
        if (!streamRef || !currentBar) return;
        streamRef.data = currentBar;
        streamRef.callbacks.forEach((cb) => cb(currentBar as Bar));
      });

      const obSubId = this.subscribeOrderbook(symbol, (orderbook) => {
        const bestBid = orderbook.bids?.[0]?.price ?? 0;
        const bestAsk = orderbook.asks?.[0]?.price ?? 0;
        const price =
          bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : bestBid || bestAsk || 0;
        if (price <= 0) return;

        const barTime = this.barStart(Date.now(), intervalMs);
        if (!currentBar || barTime > currentBar.time) {
          currentBar = {
            time: barTime,
            open: price,
            high: price,
            low: price,
            close: price,
            volume: currentBar?.volume ?? 0,
          };
        } else {
          currentBar.close = price;
          if (price > currentBar.high) currentBar.high = price;
          if (price < currentBar.low) currentBar.low = price;
        }

        const streamRef = this.streams.get(streamId);
        if (!streamRef || !currentBar) return;
        streamRef.data = currentBar;
        streamRef.callbacks.forEach((cb) => cb(currentBar as Bar));
      });

      stream.state = { obSubId };
    }

    stream.callbacks.set(uid, onTick);
    return `${streamId}::${uid}`;
  }

  subscribeOrderbook(
    symbol: string,
    onUpdate: SubscriptionCallback<Orderbook>,
  ): string {
    const uid = Math.random().toString(36).slice(2);
    const streamId = this.getStreamId("ob", symbol);

    let stream = this.streams.get(streamId);

    if (!stream) {
      stream = {
        callbacks: new Map(),
        data: null,
      };
      this.streams.set(streamId, stream);

      stream.proxyUid = this.marketDataSocket.subscribeOrderbook(symbol, (orderbook) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        streamRef.data = orderbook;
        streamRef.callbacks.forEach((cb) => cb(orderbook));
      }, 30);
    } else if (stream.data) {
      setTimeout(() => onUpdate(stream?.data), 0);
    }

    stream.callbacks.set(uid, onUpdate);
    return `${streamId}::${uid}`;
  }

  subscribeTicker(symbol: string, onUpdate: SubscriptionCallback<Ticker>): string {
    const uid = Math.random().toString(36).slice(2);
    const streamId = this.getStreamId("ticker", symbol);

    let stream = this.streams.get(streamId);

    if (!stream) {
      stream = {
        callbacks: new Map(),
        data: null,
      };
      this.streams.set(streamId, stream);

      this.getTicker(symbol).then((snapshot) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        streamRef.data = snapshot;
        streamRef.callbacks.forEach((cb) => cb(snapshot));
      });
      stream.proxyUid = this.marketDataSocket.subscribeTicker(symbol, (ticker) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        streamRef.data = ticker;
        streamRef.callbacks.forEach((cb) => cb(ticker));
      });
    } else if (stream.data) {
      setTimeout(() => onUpdate(stream?.data), 0);
    }

    stream.callbacks.set(uid, onUpdate);
    return `${streamId}::${uid}`;
  }

  unsubscribe(fullUid: string): void {
    const [streamId, subUid] = fullUid.split("::");
    const stream = this.streams.get(streamId);

    if (stream) {
      stream.callbacks.delete(subUid);

      // Clean up when no more listeners on this stream
      if (stream.callbacks.size === 0) {
        this.streams.delete(streamId);
        if (stream.state?.obSubId) {
          this.unsubscribe(String(stream.state.obSubId));
        }
        if (stream.proxyUid) {
          this.marketDataSocket.unsubscribe(stream.proxyUid);
        }
      }
    }
  }
}
