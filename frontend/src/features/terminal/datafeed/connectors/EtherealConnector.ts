import { BaseExchange } from "../BaseExchange";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

const API_BASE = import.meta.env.VITE_API_URL?.replace(/\/$/, "") || "";
const ETHEREAL_BACKEND_BASE = `${API_BASE}/api/v1/exchanges/ethereal`;
const POLL_INTERVAL_MS = 500;

interface UdfResponse {
  s: string;
  t: number[];
  c: number[];
  o: number[];
  h: number[];
  l: number[];
  v: number[];
}

interface BackendMarket {
  symbol: string;
  base_asset?: string;
  quote_asset?: string;
  tick_size?: string | number;
}

interface BackendMarketsResponse {
  items?: BackendMarket[];
}

interface BackendOrderbook {
  market?: string;
  bids?: Array<{ price?: string | number; size?: string | number }>;
  asks?: Array<{ price?: string | number; size?: string | number }>;
  timestamp?: string | number;
}

type Stream<T> = {
  callbacks: Map<string, (data: T) => void>;
  intervalId: ReturnType<typeof setInterval> | null;
};

export class EtherealConnector extends BaseExchange {
  private streams: Map<string, Stream<Orderbook | Ticker>> = new Map();
  private marketsPromise: Promise<void> | null = null;
  private marketAliasToCanonical: Map<string, string> = new Map();
  private defaultMarket = "BTC-USD";

  protected mapResolutionToApi(resolution: string): string {
    return resolution;
  }

  private cleanupSymbol(symbol: string): string {
    const raw = String(symbol || "").trim().toUpperCase();
    if (!raw) return "";
    const withoutExchange = raw.includes(":") ? raw.split(":")[1] : raw;
    const normalized = withoutExchange.replace(/[_/]/g, "-").replace(/-PERP$/i, "");
    return normalized.replace(/-+/g, "-").replace(/^-|-$/g, "");
  }

  private aliasKey(symbol: string): string {
    return this.cleanupSymbol(symbol).replace(/[^A-Z0-9]/g, "").replace(/PERP/g, "");
  }

  private canonicalFromSymbol(symbol: string): string {
    const cleaned = this.cleanupSymbol(symbol);
    if (!cleaned) return this.defaultMarket;
    if (cleaned.includes("-")) {
      const parts = cleaned.split("-").filter(Boolean);
      if (parts.length >= 2) {
        return `${parts[0]}-${parts.slice(1).join("-")}`;
      }
    }
    const byAlias = this.marketAliasToCanonical.get(this.aliasKey(cleaned));
    if (byAlias) return byAlias;
    return cleaned;
  }

  private registerAlias(alias: string, canonical: string): void {
    const key = this.aliasKey(alias);
    if (!key) return;
    this.marketAliasToCanonical.set(key, canonical);
  }

  private registerMarket(item: BackendMarket): void {
    const canonical = this.canonicalFromSymbol(item.symbol);
    this.registerAlias(item.symbol, canonical);
    this.registerAlias(canonical, canonical);

    const base = String(item.base_asset || "").trim().toUpperCase();
    const quote = String(item.quote_asset || "").trim().toUpperCase();
    if (base && quote) {
      this.registerAlias(`${base}-${quote}`, canonical);
      this.registerAlias(`${base}/${quote}`, canonical);
      this.registerAlias(`${base}_${quote}`, canonical);
      this.registerAlias(`${base}${quote}`, canonical);
      this.registerAlias(`${base}${quote}-PERP`, canonical);
    }
  }

  private async ensureMarketsLoaded(): Promise<void> {
    if (this.marketAliasToCanonical.size > 0) return;
    if (!this.marketsPromise) {
      this.marketsPromise = (async () => {
        try {
          const response = await this.fetchJson<BackendMarketsResponse>(
            `${ETHEREAL_BACKEND_BASE}/markets`,
          );
          const items = response.items || [];
          if (items.length > 0) {
            this.defaultMarket = this.canonicalFromSymbol(items[0].symbol);
          }
          for (const item of items) {
            if (!item?.symbol) continue;
            this.registerMarket(item);
          }
        } catch (error) {
          console.error(`[${this.name}] Failed to load market aliases`, error);
        }
      })().finally(() => {
        this.marketsPromise = null;
      });
    }
    await this.marketsPromise;
  }

  private normalizeSymbol(symbol: string): string {
    const byAlias = this.marketAliasToCanonical.get(this.aliasKey(symbol));
    if (byAlias) return byAlias;
    return this.canonicalFromSymbol(symbol);
  }

  private toTradingViewSymbol(symbol: string): string {
    const normalized = this.normalizeSymbol(symbol);
    const [base, quote] = normalized.split("-", 2);
    return `${base}${quote || "USD"}-Perp`;
  }

  private toPrecisionFromTick(tick: string | number | undefined): number {
    if (tick === undefined) return 2;
    const text = String(tick);
    const dot = text.indexOf(".");
    if (dot < 0) return 0;
    return Math.max(0, text.length - dot - 1);
  }

  async getSymbols(): Promise<SymbolInfo[]> {
    await this.ensureMarketsLoaded();
    try {
      const response = await this.fetchJson<BackendMarketsResponse>(
        `${ETHEREAL_BACKEND_BASE}/markets`,
      );
      const items = response.items || [];
      if (items.length > 0) {
        this.marketAliasToCanonical.clear();
        this.defaultMarket = this.canonicalFromSymbol(items[0].symbol);
        for (const item of items) {
          if (!item?.symbol) continue;
          this.registerMarket(item);
        }
        return items
          .filter((item) => Boolean(item.symbol))
          .map((item) => {
            const symbol = this.normalizeSymbol(item.symbol);
            const base = item.base_asset || symbol.split("-")[0] || symbol;
            const quote = item.quote_asset || symbol.split("-")[1] || "USD";
            const pricePrecision = this.toPrecisionFromTick(item.tick_size);
            return {
              symbol,
              full_name: `${this.name}:${symbol}`,
              description: `${base} / ${quote}`,
              pricePrecision,
              minMove: 1,
              volumePrecision: 4,
            };
          });
      }
    } catch (error) {
      console.error(`[${this.name}] Failed to fetch symbols`, error);
    }

    return [
      {
        symbol: "BTC-USD",
        full_name: `${this.name}:BTC-USD`,
        description: "Bitcoin / USD",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 4,
      },
    ];
  }

  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
  ): Promise<Bar[]> {
    await this.ensureMarketsLoaded();
    const mapped = this.toTradingViewSymbol(symbol);
    const res = this.mapResolutionToApi(resolution);
    const url =
      `https://tradingview.ethereal.trade/v1/last-price/history` +
      `?symbol=${encodeURIComponent(mapped)}&resolution=${res}&from=${from}&to=${to}&countback=300`;

    try {
      const data = await this.fetchJson<UdfResponse>(url);
      if (data.s !== "ok" || !Array.isArray(data.t)) return [];

      return data.t.map((time, i) => ({
        time: time * 1000,
        open: data.o[i],
        high: data.h[i],
        low: data.l[i],
        close: data.c[i],
        volume: data.v[i],
      }));
    } catch (error) {
      console.error(`[${this.name}] Failed to fetch bars`, error);
      return [];
    }
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    await this.ensureMarketsLoaded();
    const market = this.normalizeSymbol(symbol);
    const url = `${ETHEREAL_BACKEND_BASE}/markets/${encodeURIComponent(market)}/orderbook?depth=30`;
    try {
      const data = await this.fetchJson<BackendOrderbook>(url);
      const asks = (data.asks || [])
        .map((entry) => ({
          price: Number(entry.price ?? 0),
          size: Number(entry.size ?? 0),
        }))
        .filter((entry) => Number.isFinite(entry.price) && Number.isFinite(entry.size));
      const bids = (data.bids || [])
        .map((entry) => ({
          price: Number(entry.price ?? 0),
          size: Number(entry.size ?? 0),
        }))
        .filter((entry) => Number.isFinite(entry.price) && Number.isFinite(entry.size));
      return {
        symbol: this.normalizeSymbol(data.market || market),
        asks,
        bids,
        timestamp: data.timestamp ? Number(data.timestamp) : Date.now(),
      };
    } catch (error) {
      console.error(`[${this.name}] Failed to fetch orderbook`, error);
      return { symbol: market, asks: [], bids: [], timestamp: Date.now() };
    }
  }

  async getTicker(symbol: string): Promise<Ticker> {
    await this.ensureMarketsLoaded();
    const market = this.normalizeSymbol(symbol);
    const orderbook = await this.getOrderbook(market);
    const bestBid = orderbook.bids[0]?.price ?? 0;
    const bestAsk = orderbook.asks[0]?.price ?? 0;
    const midPrice =
      bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : (bestBid || bestAsk || 0);
    return {
      symbol: orderbook.symbol,
      lastPrice: midPrice,
      midPrice: midPrice || undefined,
    };
  }

  subscribeCandles(
    _symbol: string,
    _resolution: string,
    _onTick: (data: Bar) => void,
  ): string {
    return "ethereal-candle-stub";
  }

  private subscribeWithPolling<T extends Orderbook | Ticker>(
    streamId: string,
    uid: string,
    poll: () => Promise<T>,
    onUpdate: (data: T) => void,
  ): string {
    let stream = this.streams.get(streamId) as Stream<T> | undefined;
    if (!stream) {
      stream = { callbacks: new Map(), intervalId: null };
      this.streams.set(streamId, stream as Stream<Orderbook | Ticker>);

      const runPoll = async () => {
        try {
          const data = await poll();
          stream?.callbacks.forEach((cb) => cb(data));
        } catch (error) {
          console.error(`[${this.name}] Polling error for ${streamId}`, error);
        }
      };

      void runPoll();
      stream.intervalId = setInterval(() => {
        void runPoll();
      }, POLL_INTERVAL_MS);
    }

    stream.callbacks.set(uid, onUpdate);
    return `${streamId}::${uid}`;
  }

  subscribeOrderbook(
    symbol: string,
    onUpdate: (data: Orderbook) => void,
  ): string {
    const market = this.normalizeSymbol(symbol);
    const uid = Math.random().toString(36).slice(2);
    const streamId = `ob:${market}`;
    return this.subscribeWithPolling(streamId, uid, () => this.getOrderbook(market), onUpdate);
  }

  subscribeTicker(
    symbol: string,
    onUpdate: (data: Ticker) => void,
  ): string {
    const market = this.normalizeSymbol(symbol);
    const uid = Math.random().toString(36).slice(2);
    const streamId = `ticker:${market}`;
    return this.subscribeWithPolling(streamId, uid, () => this.getTicker(market), onUpdate);
  }

  unsubscribe(uid: string): void {
    const [streamId, callbackId] = uid.split("::");
    if (!streamId || !callbackId) return;
    const stream = this.streams.get(streamId);
    if (!stream) return;
    stream.callbacks.delete(callbackId);
    if (stream.callbacks.size === 0) {
      if (stream.intervalId) {
        clearInterval(stream.intervalId);
      }
      this.streams.delete(streamId);
    }
  }
}
