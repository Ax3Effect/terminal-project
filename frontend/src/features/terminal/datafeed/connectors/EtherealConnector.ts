import { BaseExchange } from "../BaseExchange";
import { BackendMarketDataSocket } from "../BackendMarketDataSocket";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

const API_BASE = import.meta.env.VITE_API_URL?.replace(/\/$/, "") || "";
const ETHEREAL_BACKEND_BASE = `${API_BASE}/api/v1/exchanges/ethereal`;
const ETHEREAL_WS_URL = "wss://ws.ethereal.trade/socket.io/?EIO=4&transport=websocket";

const SIO_NS = "/v1/stream";

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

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

interface EtherealStreamState {
  callbacks: Map<string, Function>;
  data: any;
  proxyUid?: string;
}

type OrderbookState = {
  bids: Map<string, number>;
  asks: Map<string, number>;
  isSynced: boolean;
};

export class EtherealConnector extends BaseExchange {
  private ws: WebSocket | null = null;
  private sioConnected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogMs = 45000; // pingInterval(25s) + pingTimeout(20s)

  private streams: Map<string, EtherealStreamState> = new Map();
  private static readonly sharedMarketDataSocket = new BackendMarketDataSocket(
    "ethereal",
    30,
  );
  private marketDataSocket = EtherealConnector.sharedMarketDataSocket;
  private obState: Map<string, OrderbookState> = new Map();
  private cachedOrderbooks: Map<string, Orderbook> = new Map();
  private cachedTickers: Map<string, Ticker> = new Map();

  /** canonical market ("BTC-USD") → Ethereal productId (UUID) */
  private marketToProductId: Map<string, string> = new Map();
  /** Ethereal productId (UUID) → canonical market ("BTC-USD") */
  private productIdToMarket: Map<string, string> = new Map();

  /** Tracks which WS subscription types are active per market */
  private activeWsSubs: Map<string, Set<string>> = new Map();

  private marketsPromise: Promise<void> | null = null;
  private marketAliasToCanonical: Map<string, string> = new Map();
  private defaultMarket = "BTC-USD";

  // Store market data for precision lookup
  private marketData: Map<string, BackendMarket> = new Map();

  // Symbol cache for fast resolveSymbol
  private symbolsCache: SymbolInfo[] | null = null;
  private symbolsCacheTime = 0;
  private static readonly SYMBOLS_CACHE_TTL = 60_000;
  private rawMarketsResponse: BackendMarketsResponse | null = null;

  protected mapResolutionToApi(resolution: string): string {
    return resolution;
  }

  // ─── Symbol helpers ───────────────────────────────────────────────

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
          this.rawMarketsResponse = response;
          const items = response.items || [];
          if (items.length > 0) {
            this.defaultMarket = this.canonicalFromSymbol(items[0].symbol);
          }
          for (const item of items) {
            if (!item?.symbol) continue;
            this.registerMarket(item);
            // Store full market data for precision lookup
            const canonical = this.canonicalFromSymbol(item.symbol);
            this.marketData.set(canonical, item);
            // Extract Ethereal product UUID from typed market metadata.
            const productId = item.exchange_market_id;
            if (productId) {
              this.marketToProductId.set(canonical, productId);
              this.productIdToMarket.set(productId, canonical);
            }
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

  // ─── Engine.IO / Socket.IO protocol ───────────────────────────────
  // EIO v4 packets: 0=open, 2=ping, 3=pong, 4=message
  // SIO packets (after "4"): 0=CONNECT, 2=EVENT
  // Events: 42["subscribe",{type,productId}]  42["BookDepth",{...}]

  private connectWs(): void {
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }

    console.log(`[${this.name}] Connecting WS (Socket.IO)`);
    const ws = new WebSocket(ETHEREAL_WS_URL);
    this.ws = ws;

    ws.onopen = () => {
      console.log(`[${this.name}] WS transport open`);
    };

    ws.onmessage = (event) => {
      const raw = String(event.data);
      if (!raw) return;
      this.resetWatchdog();
      const packetType = raw[0];

      if (packetType === "0") {
        // Engine.IO OPEN — parse ping config for watchdog
        this.reconnectAttempts = 0;
        try {
          const p = JSON.parse(raw.slice(1));
          this.watchdogMs = (p.pingInterval || 25000) + (p.pingTimeout || 20000);
        } catch { /* keep default */ }
        ws.send(`40${SIO_NS},`); // Connect to SIO namespace
        return;
      }
      if (packetType === "2") { ws.send("3"); return; } // PING→PONG
      if (packetType === "3") return; // PONG (ignore)
      if (packetType === "4") {
        this.handleSioPacket(raw.slice(1));
        return;
      }
    };

    ws.onerror = (error) => {
      console.error(`[${this.name}] WS error`, error);
    };

    ws.onclose = () => {
      console.log(`[${this.name}] WS closed`);
      this.clearWatchdog();
      this.sioConnected = false;
      this.ws = null;
      if (this.activeWsSubs.size > 0) {
        this.scheduleReconnect();
      }
    };
  }

  /** Reset watchdog — connection is alive. If no message within watchdogMs, force reconnect. */
  private resetWatchdog(): void {
    this.clearWatchdog();
    this.watchdogTimer = setTimeout(() => {
      console.warn(`[${this.name}] Watchdog timeout — no data for ${this.watchdogMs}ms, reconnecting`);
      if (this.ws) {
        this.ws.onclose = null;
        this.ws.close();
        this.ws = null;
      }
      this.sioConnected = false;
      if (this.activeWsSubs.size > 0) {
        this.scheduleReconnect();
      }
    }, this.watchdogMs);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private handleSioPacket(sioData: string): void {
    if (!sioData) return;
    const sioType = sioData[0];
    // Strip namespace prefix: "0/v1/stream,{...}" → "{...}"
    const afterType = sioData.slice(1);
    const commaIdx = afterType.indexOf(",");
    const payload = commaIdx >= 0 ? afterType.slice(commaIdx + 1) : afterType;

    if (sioType === "0") {
      this.sioConnected = true;
      console.log(`[${this.name}] Socket.IO connected`);
      this.resubscribeAll();
      return;
    }
    if (sioType === "2") {
      try {
        const arr = JSON.parse(payload);
        if (Array.isArray(arr) && arr.length >= 2) {
          this.handleSioEvent(arr[0], arr[1]);
        }
      } catch (error) {
        console.error(`[${this.name}] SIO parse error`, error);
      }
    }
  }

  private handleSioEvent(eventName: string, data: any): void {
    if (eventName === "BookDepth") {
      this.handleBookDepth(data);
    } else if (eventName === "MarketPrice") {
      this.handleMarketPriceEvent(data);
    }
  }


  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts),
      RECONNECT_MAX_MS,
    );
    this.reconnectAttempts++;
    console.log(`[${this.name}] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWs();
    }, delay);
  }

  /** Send a Socket.IO event: 42["eventName", data] */
  private sioEmit(eventName: string, data: any): void {
    const payload = `42${SIO_NS},${JSON.stringify([eventName, data])}`;
    if (this.ws && this.sioConnected) {
      this.ws.send(payload);
    } else {
      this.connectWs();
    }
  }

  private resubscribeAll(): void {
    for (const [market, types] of this.activeWsSubs) {
      const productId = this.marketToProductId.get(market);
      if (!productId) continue;
      for (const type of types) {
        this.sioEmit("subscribe", { type, productId });
      }
    }
  }

  private removeWsSub(market: string, type: string): void {
    const types = this.activeWsSubs.get(market);
    if (!types) return;
    types.delete(type);
    const productId = this.marketToProductId.get(market);
    if (productId) {
      this.sioEmit("unsubscribe", { type, productId });
    }
    if (types.size === 0) {
      this.activeWsSubs.delete(market);
    }
    if (this.activeWsSubs.size === 0) {
      this.closeWs();
    }
  }

  private closeWs(): void {
    this.clearWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;

      this.sioConnected = false;
    }
  }

  // ─── WS message handling ──────────────────────────────────────────

  private handleBookDepth(data: any): void {
    const productId = data?.productId || data?.product_id;
    if (!productId) return;
    const market = this.productIdToMarket.get(productId);
    if (!market) return;

    let state = this.obState.get(market);
    if (!state) {
      state = { bids: new Map(), asks: new Map(), isSynced: false };
      this.obState.set(market, state);
    }

    const parseSide = (entries: any[]): Array<[string, number]> => {
      if (!Array.isArray(entries)) return [];
      return entries.map((e) => {
        if (Array.isArray(e)) return [String(e[0]), Number(e[1])] as [string, number];
        const px = String(e.px ?? e.price ?? e.p ?? "0");
        const qty = Number(e.qty ?? e.size ?? e.quantity ?? e.q ?? 0);
        return [px, qty] as [string, number];
      });
    };

    const bidEntries = parseSide(data.bids || data.b || []);
    const askEntries = parseSide(data.asks || data.a || []);

    if (!state.isSynced) {
      state.bids.clear();
      state.asks.clear();
      for (const [px, qty] of bidEntries) {
        if (qty > 0) state.bids.set(px, qty);
      }
      for (const [px, qty] of askEntries) {
        if (qty > 0) state.asks.set(px, qty);
      }
      state.isSynced = true;
    } else {
      for (const [px, qty] of bidEntries) {
        if (qty <= 0) state.bids.delete(px);
        else state.bids.set(px, qty);
      }
      for (const [px, qty] of askEntries) {
        if (qty <= 0) state.asks.delete(px);
        else state.asks.set(px, qty);
      }
    }

    const sortedBids = Array.from(state.bids.entries())
      .map(([px, qty]) => ({ price: Number(px), size: qty }))
      .sort((a, b) => b.price - a.price);

    const sortedAsks = Array.from(state.asks.entries())
      .map(([px, qty]) => ({ price: Number(px), size: qty }))
      .sort((a, b) => a.price - b.price);

    const orderbook: Orderbook = {
      symbol: market,
      timestamp: Date.now(),
      bids: sortedBids,
      asks: sortedAsks,
    };

    this.cachedOrderbooks.set(market, orderbook);

    const streamId = `ob:${market}`;
    const stream = this.streams.get(streamId);
    if (stream) {
      stream.data = orderbook;
      stream.callbacks.forEach((cb) => cb(orderbook));
    }
  }

  private handleMarketPriceEvent(data: any): void {
    const productId = data?.productId || data?.product_id;
    if (!productId) return;
    const market = this.productIdToMarket.get(productId);
    if (!market) return;

    const bidPx = Number(data.bidPx ?? data.bid ?? 0);
    const askPx = Number(data.askPx ?? data.ask ?? 0);
    const midPrice = bidPx > 0 && askPx > 0 ? (bidPx + askPx) / 2 : (bidPx || askPx || 0);

    const ticker: Ticker = {
      symbol: market,
      lastPrice: midPrice,
      midPrice: midPrice || undefined,
    };

    this.cachedTickers.set(market, ticker);

    const streamId = `ticker:${market}`;
    const stream = this.streams.get(streamId);
    if (stream) {
      stream.data = ticker;
      stream.callbacks.forEach((cb) => cb(ticker));
    }
  }

  // ─── Public API ───────────────────────────────────────────────────

  /** Returns the raw backend markets response, loading if needed (shared with getSymbols). */
  async getMarketsResponse(): Promise<BackendMarketsResponse> {
    await this.ensureMarketsLoaded();
    return this.rawMarketsResponse ?? { items: [] };
  }

  /** Returns a cached WS ticker synchronously, or null */
  override getCachedTicker(symbol: string): Ticker | null {
    const market = this.normalizeSymbol(symbol);
    return this.cachedTickers.get(market) ?? null;
  }

  /** Returns cached symbols synchronously, or null if cache is empty/stale */
  getCachedSymbols(): SymbolInfo[] | null {
    const now = Date.now();
    if (this.symbolsCache && now - this.symbolsCacheTime < EtherealConnector.SYMBOLS_CACHE_TTL) {
      return this.symbolsCache;
    }
    return null;
  }

  private tickSizeToPrecision(tick: string | number | undefined): number {
    if (tick === undefined) return 2;
    const text = String(tick);
    const dot = text.indexOf(".");
    if (dot < 0) return 0;
    return Math.max(0, text.length - dot - 1);
  }

  async getSymbols(): Promise<SymbolInfo[]> {
    // Return cached if fresh
    const now = Date.now();
    if (this.symbolsCache && now - this.symbolsCacheTime < EtherealConnector.SYMBOLS_CACHE_TTL) {
      return this.symbolsCache;
    }

    await this.ensureMarketsLoaded();

    // Build symbols from already loaded market data (no extra request!)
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

    // Fallback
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
    const mapped = this.toTradingViewSymbol(symbol);
    const res = this.mapResolutionToApi(resolution);
    const countBack = limit ?? 300;
    const url =
      `https://tradingview.ethereal.trade/v1/last-price/history` +
      `?symbol=${encodeURIComponent(mapped)}&resolution=${res}&from=${from}&to=${to}&countback=${countBack}`;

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

    // Return cached WS data if available
    const cached = this.cachedOrderbooks.get(market);
    if (cached) return cached;

    // Fallback to HTTP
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

    // Return cached WS ticker if available
    const cached = this.cachedTickers.get(market);
    if (cached) return cached;

    // Fallback: derive from orderbook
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

      // Seed with the latest historical bar
      const now = Math.floor(Date.now() / 1000);
      this.getBars(market, resolution, now - 300, now).then((bars) => {
        if (bars.length > 0) {
          currentBar = { ...bars[bars.length - 1] };
          const s = this.streams.get(streamId);
          if (s) { s.data = currentBar; s.callbacks.forEach((cb) => cb(currentBar!)); }
        }
      });

      // Use orderbook WS mid-price to update the current bar in real-time
      const obSubId = this.subscribeOrderbook(market, (ob) => {
        const bestBid = ob.bids[0]?.price ?? 0;
        const bestAsk = ob.asks[0]?.price ?? 0;
        const price = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : (bestBid || bestAsk);
        if (!price || price <= 0) return;
        const barTime = this.barStart(Date.now(), intervalMs);

        if (!currentBar || barTime > currentBar.time) {
          // New candle period
          currentBar = { time: barTime, open: price, high: price, low: price, close: price };
        } else {
          currentBar.close = price;
          if (price > currentBar.high) currentBar.high = price;
          if (price < currentBar.low) currentBar.low = price;
        }

        const s = this.streams.get(streamId);
        if (s) { s.data = currentBar; s.callbacks.forEach((cb) => cb(currentBar!)); }
      });

      // Poll for confirmed bars at each interval boundary
      const pollTimer = setInterval(() => {
        const nowSec = Math.floor(Date.now() / 1000);
        this.getBars(market, resolution, nowSec - Math.ceil(intervalMs / 1000) * 2, nowSec).then((bars) => {
          if (bars.length > 0) {
            const latest = bars[bars.length - 1];
            const barTime = this.barStart(Date.now(), intervalMs);
            // Emit confirmed bars (previous period)
            if (latest.time < barTime) {
              const s = this.streams.get(streamId);
              if (s) s.callbacks.forEach((cb) => cb(latest));
            }
          }
        });
      }, intervalMs);

      // Store cleanup refs on the stream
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
      stream.proxyUid = this.marketDataSocket.subscribeOrderbook(market, (orderbook) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        this.cachedOrderbooks.set(market, orderbook);
        streamRef.data = orderbook;
        streamRef.callbacks.forEach((cb) => cb(orderbook));
      }, 30);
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
      stream.proxyUid = this.marketDataSocket.subscribeTicker(market, (ticker) => {
        const streamRef = this.streams.get(streamId);
        if (!streamRef) return;
        this.cachedTickers.set(market, ticker);
        streamRef.data = ticker;
        streamRef.callbacks.forEach((cb) => cb(ticker));
      });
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

      // Determine the market and WS type from the streamId
      const colonIdx = streamId.indexOf(":");
      const prefix = streamId.slice(0, colonIdx);
      const market = streamId.slice(colonIdx + 1);

      if (prefix === "ob") {
        if (stream.proxyUid) {
          this.marketDataSocket.unsubscribe(stream.proxyUid);
        } else {
          this.removeWsSub(market, "BookDepth");
        }
        this.obState.delete(market);
        this.cachedOrderbooks.delete(market);
      } else if (prefix === "ticker") {
        if (stream.proxyUid) {
          this.marketDataSocket.unsubscribe(stream.proxyUid);
        } else {
          this.removeWsSub(market, "MarketPrice");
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
