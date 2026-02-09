import { BaseExchange, type SubscriptionCallback } from "../BaseExchange";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

interface LighterStreamState {
  callbacks: Map<string, Function>;
  data: any;
  state?: any;
}

type LighterOrderbookState = {
  bids: Map<number, number>;
  asks: Map<number, number>;
  isSynced: boolean;
};

export class LighterConnector extends BaseExchange {
  private readonly WS_BASE = "wss://mainnet.zklighter.elliot.ai/stream";

  private activeSockets: Map<string, WebSocket> = new Map();
  private streams: Map<string, LighterStreamState> = new Map();

  protected mapResolutionToApi(resolution: string): string {
    const map: Record<string, string> = {
      "1": "1m",
      "3": "3m",
      "5": "5m",
      "15": "15m",
      "30": "30m",
      "60": "1h",
      "120": "2h",
      "240": "4h",
      "1D": "1d",
      "1W": "1w",
      "1M": "30d",
    };
    return map[resolution] || "1h";
  }

  private getStreamId(type: string, symbol: string): string {
    return `${type}:${symbol}`;
  }

  async getSymbols(): Promise<SymbolInfo[]> {
    return [
      {
        symbol: "0",
        full_name: "Lighter:BTC-USD",
        description: "BTC / USD",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 4,
        exchange: "Lighter",
        type: "crypto",
      },
      {
        symbol: "1",
        full_name: "Lighter:ETH-USD",
        description: "ETH / USD",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 4,
        exchange: "Lighter",
        type: "crypto",
      },
    ];
  }

  protected resolveMarketId(symbol: string): number {
    const numeric = parseInt(symbol, 10);
    if (!Number.isNaN(numeric)) return numeric;

    switch (symbol.toUpperCase()) {
      case "BTC-USD":
        return 1;
      case "ETH-USD":
        return 2;
      default:
        return 1;
    }
  }

  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
    limit?: number,
  ): Promise<Bar[]> {
    const url = "https://mainnet.zklighter.elliot.ai/api/v1/candlesticks";
    const resApi = this.mapResolutionToApi(resolution);

    const startTs = from * 1000;
    const endTs = to * 1000;
    const countBack = limit ?? 2000;
    const marketId = this.resolveMarketId(symbol);

    const query = `market_id=${marketId}&resolution=${resApi}&start_timestamp=${startTs}&end_timestamp=${endTs}&count_back=${countBack}`;

    try {
      const data = await this.fetchJson<any>(`${url}?${query}`);
      const candles = Array.isArray(data) ? data : data.candlesticks || [];

      return candles
        .map((c: any) => {
          let time = parseInt(c.timestamp, 10);
          if (time < 10000000000) {
            time *= 1000;
          }

          return {
            time,
            open: parseFloat(c.open),
            high: parseFloat(c.high),
            low: parseFloat(c.low),
            close: parseFloat(c.close),
            volume: parseFloat(c.volume),
          };
        })
        .sort((a: Bar, b: Bar) => a.time - b.time);
    } catch (error) {
      console.warn(`[${this.name}] Failed to fetch bars:`, error);
      return [];
    }
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    const marketId = this.resolveMarketId(symbol);
    const url = `${this.config.apiUrl}/orderbook/${marketId}`;
    try {
      const res = await this.fetchJson<any>(url);
      return {
        symbol,
        timestamp: Date.now(),
        asks: res.asks?.map((x: any) => ({
          price: parseFloat(x.price),
          size: parseFloat(x.size),
        })) || [],
        bids: res.bids?.map((x: any) => ({
          price: parseFloat(x.price),
          size: parseFloat(x.size),
        })) || [],
      };
    } catch {
      return { symbol, asks: [], bids: [] };
    }
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const marketId = this.resolveMarketId(symbol);
    const url = `${this.config.apiUrl}/markets/${marketId}/stats`;
    try {
      const res = await this.fetchJson<any>(url);
      return {
        symbol,
        lastPrice: parseFloat(res.last_trade_price || "0"),
        high24h: parseFloat(res.daily_price_high || "0"),
        low24h: parseFloat(res.daily_price_low || "0"),
        volume24h: parseFloat(res.daily_base_token_volume || "0"),
        midPrice: parseFloat(res.mid_price || "0"),
      };
    } catch {
      return { symbol, lastPrice: 0 };
    }
  }

  private connect(
    channelName: string,
    onMessage: (msg: any) => void,
  ): string {
    const url = this.WS_BASE;
    const uid = Math.random().toString(36).slice(2);

    console.log(`[${this.name}] Connecting WS: ${url} for ${channelName}`);
    const ws = new WebSocket(url);

    ws.onopen = () => {
      console.log(`[${this.name}] WS Connected. Subscribing to ${channelName}`);
      const payload = {
        type: "subscribe",
        channel: channelName,
      };
      ws.send(JSON.stringify(payload));
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type?.startsWith("update/")) {
          onMessage(data);
        }
      } catch (error) {
        console.error(`[${this.name}] WS parse error`, error);
      }
    };

    ws.onerror = (error) => console.error(`[${this.name}] WS Error`, error);
    ws.onclose = () => console.log(`[${this.name}] WS Closed: ${channelName}`);

    this.activeSockets.set(uid, ws);
    return uid;
  }

  subscribeCandles(
    symbol: string,
    resolution: string,
    onTick: SubscriptionCallback<Bar>,
  ): string {
    const uid = Math.random().toString(36).slice(2);
    const streamId = this.getStreamId("candles", symbol);

    let stream = this.streams.get(streamId);

    if (!stream) {
      const resApi = this.mapResolutionToApi(resolution);
      const channelName = `candlestick/${resApi}/${symbol}`;

      stream = {
        callbacks: new Map(),
        data: null,
      };
      this.streams.set(streamId, stream);

      this.connect(channelName, (msg: any) => {
        if (msg.data) {
          const c = msg.data;
          const bar: Bar = {
            time: Number(c.timestamp),
            open: parseFloat(c.open),
            high: parseFloat(c.high),
            low: parseFloat(c.low),
            close: parseFloat(c.close),
            volume: parseFloat(c.volume),
          };
          stream?.callbacks.forEach((cb) => cb(bar));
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
        isSynced: false,
      };

      stream = {
        callbacks: new Map(),
        data: null,
        state,
      };
      this.streams.set(streamId, stream);

      const channelName = `orderbook/${symbol}`;

      const processMsg = (msg: any) => {
        const streamRef = stream;
        if (!streamRef?.state) return;
        const s = streamRef.state as LighterOrderbookState;

        if (msg.type === "update/orderbook_snapshot") {
          s.bids.clear();
          s.asks.clear();
          msg.data.bids?.forEach((b: any) =>
            s.bids.set(Number(b.price), Number(b.size)),
          );
          msg.data.asks?.forEach((a: any) =>
            s.asks.set(Number(a.price), Number(a.size)),
          );
          s.isSynced = true;
        }

        if (msg.type === "update/orderbook_delta" && s.isSynced) {
          msg.data.bids?.forEach((b: any) => {
            const price = Number(b.price);
            const size = Number(b.size);
            if (size <= 0) s.bids.delete(price);
            else s.bids.set(price, size);
          });
          msg.data.asks?.forEach((a: any) => {
            const price = Number(a.price);
            const size = Number(a.size);
            if (size <= 0) s.asks.delete(price);
            else s.asks.set(price, size);
          });
        }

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
          timestamp: Date.now(),
          bids: sortedBids,
          asks: sortedAsks,
        };

        streamRef.data = result;
        streamRef.callbacks.forEach((cb) => cb(result));
      };

      this.connect(channelName, processMsg);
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

      const channelName = `trades/${symbol}`;

      this.connect(channelName, (msg: any) => {
        if (msg.data && Array.isArray(msg.data) && msg.data.length > 0) {
          const lastTrade = msg.data[msg.data.length - 1];
          currentTicker.lastPrice = Number(lastTrade.price);
          stream!.data = currentTicker;
          stream!.callbacks.forEach((cb) => cb(currentTicker));
        }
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
    }
  }
}
