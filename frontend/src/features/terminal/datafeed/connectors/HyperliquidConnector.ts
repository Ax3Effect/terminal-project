import { BaseExchange } from "../BaseExchange";
import { BackendMarketDataSocket } from "../BackendMarketDataSocket";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

const API_BASE = import.meta.env.VITE_API_URL?.replace(/\/$/, "") || "";
const HL_BACKEND_BASE = `${API_BASE}/api/v1/exchanges/hyperliquid`;
const HL_INFO_URL = "https://api.hyperliquid.xyz/info";

interface BackendMarket {
  symbol: string;
  base_asset?: string;
  quote_asset?: string;
  tick_size?: string | number;
  exchange_market_id?: string | null;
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

interface HlCandle {
  t: number;
  T: number;
  s: string;
  i: string;
  o: string;
  c: string;
  h: string;
  l: string;
  v: string;
  n: number;
}

interface StreamState {
  callbacks: Map<string, Function>;
  data: any;
  proxyUid?: string;
}

export class HyperliquidConnector extends BaseExchange {
  private static readonly sharedMarketDataSocket = new BackendMarketDataSocket(
    "hyperliquid",
    30,
  );
  private marketDataSocket = HyperliquidConnector.sharedMarketDataSocket;

  private streams: Map<string, StreamState> = new Map();
  private cachedOrderbooks: Map<string, Orderbook> = new Map();
  private cachedTickers: Map<string, Ticker> = new Map();

  private marketsPromise: Promise<void> | null = null;
  private marketAliasToCanonical: Map<string, string> = new Map();
  private marketData: Map<string, BackendMarket> = new Map();
  private defaultMarket = "BTC-USD";

  private symbolsCache: SymbolInfo[] | null = null;
  private symbolsCacheTime = 0;
  private static readonly SYMBOLS_CACHE_TTL = 60_000;
  private rawMarketsResponse: BackendMarketsResponse | null = null;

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
      "D": "1d",
      "1W": "1w",
      "W": "1w",
      "1M": "1M",
      "M": "1M",
    };
    return map[resolution] || "1h";
  }

  // ─── Symbol helpers ─────────────────────────────────────────────

  private static readonly EXCHANGE_PREFIXES = new Set([
    "HYPERLIQUID", "HL", "EXTENDED", "ETHEREAL", "VARIATIONAL", "VARIATIONAL-OMNI",
  ]);

  private cleanupSymbol(symbol: string): string {
    let raw = String(symbol || "").trim();
    if (!raw) return "";
    // Handle colon-prefixed symbols
    if (raw.includes(":")) {
      const [prefix, ...rest] = raw.split(":");
      const upperPrefix = prefix.toUpperCase();
      if (HyperliquidConnector.EXCHANGE_PREFIXES.has(upperPrefix)) {
        // Strip exchange prefix, uppercase the rest
        raw = rest.join(":").toUpperCase();
      } else {
        // HIP-3 DEX prefix — lowercase prefix (API convention), uppercase asset
        raw = prefix.toLowerCase() + ":" + rest.join(":").toUpperCase();
      }
    } else {
      raw = raw.toUpperCase();
    }
    const normalized = raw
      .replace(/[_/]/g, "-")
      .replace(/-PERP$/i, "");
    return normalized.replace(/-+/g, "-").replace(/^-|-$/g, "");
  }

  private aliasKey(symbol: string): string {
    return this.cleanupSymbol(symbol)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .replace(/PERP/g, "");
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
            `${HL_BACKEND_BASE}/markets`,
          );
          this.rawMarketsResponse = response;
          const items = response.items || [];
          if (items.length > 0) {
            this.defaultMarket = this.canonicalFromSymbol(items[0].symbol);
          }
          for (const item of items) {
            if (!item?.symbol) continue;
            this.registerMarket(item);
            const canonical = this.canonicalFromSymbol(item.symbol);
            this.marketData.set(canonical, item);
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

  /** Extract the coin name for Hyperliquid info API (e.g. "BTC-USD" → "BTC") */
  private toCoin(symbol: string): string {
    const normalized = this.normalizeSymbol(symbol);
    return normalized.split("-")[0];
  }

  private tickSizeToPrecision(tick: string | number | undefined): number {
    if (tick === undefined) return 2;
    const text = String(tick);
    const dot = text.indexOf(".");
    if (dot < 0) return 0;
    return Math.max(0, text.length - dot - 1);
  }

  getCachedSymbols(): SymbolInfo[] | null {
    const now = Date.now();
    if (
      this.symbolsCache &&
      now - this.symbolsCacheTime < HyperliquidConnector.SYMBOLS_CACHE_TTL
    ) {
      return this.symbolsCache;
    }
    return null;
  }

  override getCachedTicker(symbol: string): Ticker | null {
    const market = this.normalizeSymbol(symbol);
    return this.cachedTickers.get(market) ?? null;
  }

  /** Returns the raw backend markets response, loading if needed (shared with getSymbols). */
  async getMarketsResponse(): Promise<BackendMarketsResponse> {
    await this.ensureMarketsLoaded();
    return this.rawMarketsResponse ?? { items: [] };
  }

  // ─── Public API ─────────────────────────────────────────────────

  async getSymbols(): Promise<SymbolInfo[]> {
    const now = Date.now();
    if (
      this.symbolsCache &&
      now - this.symbolsCacheTime < HyperliquidConnector.SYMBOLS_CACHE_TTL
    ) {
      return this.symbolsCache;
    }

    await this.ensureMarketsLoaded();

    if (this.marketData.size > 0) {
      const symbols: SymbolInfo[] = [];
      for (const [canonical, market] of this.marketData) {
        const parts = canonical.split("-");
        const base = market.base_asset || parts[0] || canonical;
        const quote = market.quote_asset || parts[1] || "USD";
        symbols.push({
          symbol: canonical,
          full_name: `${this.name}:${canonical}`,
          description: `${base} / ${quote}`,
          pricePrecision: this.tickSizeToPrecision(market.tick_size),
          minMove: 1,
          volumePrecision: 4,
        });
      }
      if (symbols.length > 0) {
        this.symbolsCache = symbols;
        this.symbolsCacheTime = now;
        return symbols;
      }
    }

    const fallback = [
      {
        symbol: "BTC-USD",
        full_name: `${this.name}:BTC-USD`,
        description: "Bitcoin / USD",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 4,
      },
    ];
    this.symbolsCache = fallback;
    this.symbolsCacheTime = now;
    return fallback;
  }

  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
    limit?: number,
  ): Promise<Bar[]> {
    await this.ensureMarketsLoaded();
    const coin = this.toCoin(symbol);
    const interval = this.mapResolutionToApi(resolution);
    const startTime = from * 1000;
    const endTime = to * 1000;

    try {
      const response = await fetch(HL_INFO_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "candleSnapshot",
          req: { coin, interval, startTime, endTime },
        }),
      });
      if (!response.ok) {
        throw new Error(`Hyperliquid candle fetch failed: ${response.status}`);
      }
      const candles = (await response.json()) as HlCandle[];
      if (!Array.isArray(candles)) return [];

      const bars = candles.map((c) => ({
        time: c.t,
        open: parseFloat(c.o),
        high: parseFloat(c.h),
        low: parseFloat(c.l),
        close: parseFloat(c.c),
        volume: parseFloat(c.v),
      }));

      bars.sort((a, b) => a.time - b.time);

      if (limit && bars.length > limit) {
        return bars.slice(bars.length - limit);
      }
      return bars;
    } catch (error) {
      console.error(`[${this.name}] Failed to fetch bars`, error);
      return [];
    }
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    await this.ensureMarketsLoaded();
    const market = this.normalizeSymbol(symbol);

    const cached = this.cachedOrderbooks.get(market);
    if (cached) return cached;

    const url = `${HL_BACKEND_BASE}/markets/${encodeURIComponent(market)}/orderbook?depth=30`;
    try {
      const data = await this.fetchJson<BackendOrderbook>(url);
      const asks = (data.asks || [])
        .map((entry) => ({
          price: Number(entry.price ?? 0),
          size: Number(entry.size ?? 0),
        }))
        .filter(
          (entry) => Number.isFinite(entry.price) && Number.isFinite(entry.size),
        );
      const bids = (data.bids || [])
        .map((entry) => ({
          price: Number(entry.price ?? 0),
          size: Number(entry.size ?? 0),
        }))
        .filter(
          (entry) => Number.isFinite(entry.price) && Number.isFinite(entry.size),
        );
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

    const cached = this.cachedTickers.get(market);
    if (cached) return cached;

    const orderbook = await this.getOrderbook(market);
    const bestBid = orderbook.bids[0]?.price ?? 0;
    const bestAsk = orderbook.asks[0]?.price ?? 0;
    const midPrice =
      bestBid > 0 && bestAsk > 0
        ? (bestBid + bestAsk) / 2
        : bestBid || bestAsk || 0;
    return {
      symbol: orderbook.symbol,
      lastPrice: midPrice,
      midPrice: midPrice || undefined,
    };
  }

  private resolutionToMs(resolution: string): number {
    const r = resolution.toUpperCase();
    if (r === "1D" || r === "D") return 86400000;
    if (r === "1W" || r === "W") return 604800000;
    if (r === "1M" || r === "M") return 2592000000;
    const num = parseInt(r, 10);
    if (Number.isNaN(num) || num <= 0) return 60000;
    return num * 60000;
  }

  private barStart(time: number, intervalMs: number): number {
    return Math.floor(time / intervalMs) * intervalMs;
  }

  subscribeCandles(
    symbol: string,
    resolution: string,
    onTick: (data: Bar) => void,
  ): string {
    const market = this.normalizeSymbol(symbol);
    const uid = Math.random().toString(36).slice(2);
    const streamId = `candle:${market}:${resolution}`;
    const intervalMs = this.resolutionToMs(resolution);

    let stream = this.streams.get(streamId);
    if (!stream) {
      stream = { callbacks: new Map(), data: null };
      this.streams.set(streamId, stream);

      let currentBar: Bar | null = null;

      const now = Math.floor(Date.now() / 1000);
      this.getBars(market, resolution, now - 300, now).then((bars) => {
        if (bars.length > 0) {
          currentBar = { ...bars[bars.length - 1] };
          const s = this.streams.get(streamId);
          if (s) {
            s.data = currentBar;
            s.callbacks.forEach((cb) => cb(currentBar!));
          }
        }
      });

      const obSubId = this.subscribeOrderbook(market, (ob) => {
        const bestBid = ob.bids[0]?.price ?? 0;
        const bestAsk = ob.asks[0]?.price ?? 0;
        const price =
          bestBid > 0 && bestAsk > 0
            ? (bestBid + bestAsk) / 2
            : bestBid || bestAsk;
        if (!price || price <= 0) return;
        const barTime = this.barStart(Date.now(), intervalMs);

        if (!currentBar || barTime > currentBar.time) {
          currentBar = {
            time: barTime,
            open: price,
            high: price,
            low: price,
            close: price,
          };
        } else {
          currentBar.close = price;
          if (price > currentBar.high) currentBar.high = price;
          if (price < currentBar.low) currentBar.low = price;
        }

        const s = this.streams.get(streamId);
        if (s) {
          s.data = currentBar;
          s.callbacks.forEach((cb) => cb(currentBar!));
        }
      });

      const pollTimer = setInterval(() => {
        const nowSec = Math.floor(Date.now() / 1000);
        this.getBars(
          market,
          resolution,
          nowSec - Math.ceil(intervalMs / 1000) * 2,
          nowSec,
        ).then((bars) => {
          if (bars.length > 0) {
            const latest = bars[bars.length - 1];
            const barTime = this.barStart(Date.now(), intervalMs);
            if (latest.time < barTime) {
              const s = this.streams.get(streamId);
              if (s) s.callbacks.forEach((cb) => cb(latest));
            }
          }
        });
      }, intervalMs);

      (stream as any)._obSubId = obSubId;
      (stream as any)._pollTimer = pollTimer;
    } else if (stream.data) {
      setTimeout(() => onTick(stream!.data), 0);
    }

    stream.callbacks.set(uid, onTick);
    return `${streamId}::${uid}`;
  }

  subscribeOrderbook(
    symbol: string,
    onUpdate: (data: Orderbook) => void,
  ): string {
    const market = this.normalizeSymbol(symbol);
    const uid = Math.random().toString(36).slice(2);
    const streamId = `ob:${market}`;

    let stream = this.streams.get(streamId);
    if (!stream) {
      stream = { callbacks: new Map(), data: null };
      this.streams.set(streamId, stream);
      stream.proxyUid = this.marketDataSocket.subscribeOrderbook(
        market,
        (orderbook) => {
          const streamRef = this.streams.get(streamId);
          if (!streamRef) return;
          this.cachedOrderbooks.set(market, orderbook);
          streamRef.data = orderbook;
          streamRef.callbacks.forEach((cb) => cb(orderbook));
        },
        30,
      );
      this.getOrderbook(market).then((snapshot) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        this.cachedOrderbooks.set(market, snapshot);
        streamRef.data = snapshot;
        streamRef.callbacks.forEach((cb) => cb(snapshot));
      });
    } else if (stream.data) {
      setTimeout(() => onUpdate(stream!.data), 0);
    }

    stream.callbacks.set(uid, onUpdate);
    return `${streamId}::${uid}`;
  }

  subscribeTicker(
    symbol: string,
    onUpdate: (data: Ticker) => void,
  ): string {
    const market = this.normalizeSymbol(symbol);
    const uid = Math.random().toString(36).slice(2);
    const streamId = `ticker:${market}`;

    let stream = this.streams.get(streamId);
    if (!stream) {
      stream = { callbacks: new Map(), data: null };
      this.streams.set(streamId, stream);
      stream.proxyUid = this.marketDataSocket.subscribeTicker(
        market,
        (ticker) => {
          const streamRef = this.streams.get(streamId);
          if (!streamRef) return;
          this.cachedTickers.set(market, ticker);
          streamRef.data = ticker;
          streamRef.callbacks.forEach((cb) => cb(ticker));
        },
      );
      this.getTicker(market).then((snapshot) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        this.cachedTickers.set(market, snapshot);
        streamRef.data = snapshot;
        streamRef.callbacks.forEach((cb) => cb(snapshot));
      });
    } else if (stream.data) {
      setTimeout(() => onUpdate(stream!.data), 0);
    }

    stream.callbacks.set(uid, onUpdate);
    return `${streamId}::${uid}`;
  }

  unsubscribe(uid: string): void {
    const [streamId, callbackId] = uid.split("::");
    if (!streamId || !callbackId) return;
    const stream = this.streams.get(streamId);
    if (!stream) return;
    stream.callbacks.delete(callbackId);

    if (stream.callbacks.size === 0) {
      this.streams.delete(streamId);

      const colonIdx = streamId.indexOf(":");
      const prefix = streamId.slice(0, colonIdx);
      const market = streamId.slice(colonIdx + 1);

      if (prefix === "ob") {
        if (stream.proxyUid) {
          this.marketDataSocket.unsubscribe(stream.proxyUid);
        }
        this.cachedOrderbooks.delete(market);
      } else if (prefix === "ticker") {
        if (stream.proxyUid) {
          this.marketDataSocket.unsubscribe(stream.proxyUid);
        }
        this.cachedTickers.delete(market);
      } else if (prefix === "candle") {
        const obSubId = (stream as any)?._obSubId;
        const pollTimer = (stream as any)?._pollTimer;
        if (obSubId) this.unsubscribe(obSubId);
        if (pollTimer) clearInterval(pollTimer);
      }
    }
  }
}
