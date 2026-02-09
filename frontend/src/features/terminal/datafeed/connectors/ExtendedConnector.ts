import { BaseExchange, type SubscriptionCallback } from "../BaseExchange";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

const API_BASE = import.meta.env.VITE_API_URL?.replace(/\/$/, "") || "";
const EXTENDED_BACKEND_BASE = `${API_BASE}/api/v1/exchanges/extended`;

type OrderbookStreamState = {
  bids: Map<number, number>;
  asks: Map<number, number>;
  lastSeq: number;
  isSynced: boolean;
  symbol: string;
};

interface BackendMarket {
  symbol: string;
  base_asset?: string;
  quote_asset?: string;
  tick_size?: string | number;
  lot_size?: string | number;
  raw?: Record<string, any>;
}

interface BackendMarketsResponse {
  items?: BackendMarket[];
}

const tickSizeToPrecision = (tick: string | number | undefined): number => {
  if (tick === undefined) return 2;
  const text = String(tick);
  const dot = text.indexOf(".");
  if (dot < 0) return 0;
  return Math.max(0, text.length - dot - 1);
};

export class ExtendedConnector extends BaseExchange {
  private readonly WS_BASE = "wss://api.starknet.extended.exchange";
  private activeSockets: Map<string, WebSocket> = new Map();
  private symbolsCache: SymbolInfo[] | null = null;
  private symbolsCacheTime = 0;
  private symbolsCachePromise: Promise<SymbolInfo[]> | null = null;
  private static readonly SYMBOLS_CACHE_TTL = 60_000; // 1 minute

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

  /** Returns cached symbols synchronously, or null if cache is empty/stale */
  getCachedSymbols(): SymbolInfo[] | null {
    const now = Date.now();
    if (this.symbolsCache && now - this.symbolsCacheTime < ExtendedConnector.SYMBOLS_CACHE_TTL) {
      return this.symbolsCache;
    }
    return null;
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
    const url = `${this.config.apiUrl}/info/markets/${symbol}/orderbook`;
    try {
      const res = await this.fetchJson<any>(url);
      const status = String(res.status || "").toLowerCase();
      if (status !== "ok" || !res.data) {
        throw new Error("Invalid orderbook response");
      }

      const data = res.data;
      const timestamp = res.ts || data.ts || Date.now();

      return {
        symbol,
        timestamp,
        asks: data.ask.map((a: any) => ({
          price: parseFloat(a.price),
          size: parseFloat(a.qty),
        })),
        bids: data.bid.map((b: any) => ({
          price: parseFloat(b.price),
          size: parseFloat(b.qty),
        })),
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

  private connect(
    path: string,
    onMessage: (msg: any) => void,
    explicitUid?: string,
  ): string {
    const uid = explicitUid || Math.random().toString(36).slice(2);
    const url = `${this.WS_BASE}${path}`;

    console.log(`[${this.name}] Connecting WS: ${url}`);
    const ws = new WebSocket(url);

    ws.onmessage = (event) => {
      if (event.data === "ping") {
        ws.send("pong");
        return;
      }

      try {
        const data = JSON.parse(event.data);
        onMessage(data);
      } catch (error) {
        console.error(`[${this.name}] WS parse error`, error);
      }
    };

    ws.onopen = () => console.log(`[${this.name}] WS Connected: ${path}`);
    ws.onerror = (error) => console.error(`[${this.name}] WS Error: ${path}`, error);
    ws.onclose = () => console.log(`[${this.name}] WS Closed: ${path}`);

    this.activeSockets.set(uid, ws);
    return uid;
  }

  private streams: Map<
    string,
    {
      callbacks: Map<string, Function>;
      ws: WebSocket | null;
      data: any;
      state?: any;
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

    let stream = this.streams.get(streamId);

    if (!stream) {
      const interval = this.mapResolutionToApi(resolution);
      const path = `/stream.extended.exchange/v1/candles/${symbol}/trades?interval=${interval}`;

      stream = {
        callbacks: new Map(),
        ws: null,
        data: null,
      };
      this.streams.set(streamId, stream);

      this.connect(path, (msg: any) => {
        if (msg.data && Array.isArray(msg.data)) {
          msg.data.forEach((c: any) => {
            const bar: Bar = {
              time: c.T,
              open: parseFloat(c.o),
              high: parseFloat(c.h),
              low: parseFloat(c.l),
              close: parseFloat(c.c),
              volume: parseFloat(c.v),
            };
            stream?.callbacks.forEach((cb) => cb(bar));
          });
        }
      });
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
      const state = {
        bids: new Map<number, number>(),
        asks: new Map<number, number>(),
        lastSeq: 0,
        isSynced: false,
        symbol,
      };

      stream = {
        callbacks: new Map(),
        ws: null,
        data: null,
        state,
      };
      this.streams.set(streamId, stream);

      const path = `/stream.extended.exchange/v1/orderbooks/${symbol}`;

      const processMsg = (msg: any) => {
        const streamRef = stream;
        if (!streamRef?.state) return;
        const s = streamRef.state as OrderbookStreamState;
        const { type, seq, ts, data } = msg;

        const emit = () => {
          const bidEntries = Array.from(s.bids.entries()) as Array<[number, number]>;
          const sortedBids = bidEntries
            .sort((a, b) => b[0] - a[0])
            .map(([price, size]) => ({ price, size }));

          const askEntries = Array.from(s.asks.entries()) as Array<[number, number]>;
          const sortedAsks = askEntries
            .sort((a, b) => a[0] - b[0])
            .map(([price, size]) => ({ price, size }));

          const result: Orderbook = {
            symbol,
            timestamp: ts,
            bids: sortedBids,
            asks: sortedAsks,
          };

          streamRef.data = result;
          streamRef.callbacks.forEach((cb) => cb(result));
        };

        const applyUpdate = (content: any, isDelta: boolean) => {
          if (content?.b) {
            content.b.forEach((x: any) => {
              const price = Number(x.p);
              const val = Number(x.q);
              let newSize = val;
              if (isDelta) {
                const current = s.bids.get(price) || 0;
                newSize = current + val;
              }
              if (newSize <= 0.00000001) s.bids.delete(price);
              else s.bids.set(price, newSize);
            });
          }
          if (content?.a) {
            content.a.forEach((x: any) => {
              const price = Number(x.p);
              const val = Number(x.q);
              let newSize = val;
              if (isDelta) {
                const current = s.asks.get(price) || 0;
                newSize = current + val;
              }
              if (newSize <= 0.00000001) s.asks.delete(price);
              else s.asks.set(price, newSize);
            });
          }
        };

        if (type === "SNAPSHOT") {
          s.bids.clear();
          s.asks.clear();
          applyUpdate(data, false);
          s.isSynced = true;
          s.lastSeq = seq;
          emit();
        } else if (type === "DELTA") {
          if (!s.isSynced) return;
          if (seq !== s.lastSeq + 1) {
            console.warn(`[${this.name}] Seq gap ${s.lastSeq}->${seq}`);
            return;
          }
          applyUpdate(data, true);
          s.lastSeq = seq;
          emit();
        }
      };

      this.connect(path, processMsg, streamId);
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
        ws: null,
        data: null,
      };
      this.streams.set(streamId, stream);

      let currentTicker: Ticker = {
        symbol,
        lastPrice: 0,
        high24h: 0,
        low24h: 0,
        volume24h: 0,
        midPrice: 0,
      };

      this.getTicker(symbol).then((snapshot) => {
        currentTicker = { ...currentTicker, ...snapshot };
        stream?.callbacks.forEach((cb) => cb(currentTicker));
        stream!.data = currentTicker;
      });

      const path = `/stream.extended.exchange/v1/publicTrades/${symbol}`;

      this.connect(
        path,
        (msg: any) => {
          if (msg.data && Array.isArray(msg.data) && msg.data.length > 0) {
            const lastTrade = msg.data[msg.data.length - 1];
            currentTicker.lastPrice = Number(lastTrade.p);
            stream!.data = currentTicker;
            stream?.callbacks.forEach((cb) => cb(currentTicker));
          }
        },
        streamId,
      );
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
        // Close and remove the WebSocket from activeSockets
        const ws = this.activeSockets.get(streamId);
        if (ws) {
          ws.onclose = null; // prevent reconnect logs
          ws.close();
          this.activeSockets.delete(streamId);
        }
      }
    }
  }
}
