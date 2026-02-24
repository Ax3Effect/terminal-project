import { OpenAPI } from "@/client";
import type { Orderbook, Ticker } from "./types";

type MarketChannel = "ticker" | "orderbook";
type StreamCallback = (data: Orderbook | Ticker) => void;

type MarketTopic = {
  exchange: string;
  symbol: string;
  channel: MarketChannel;
  depth?: number;
};

type SocketStatus = "idle" | "connecting" | "connected";

type WsPayload = {
  type?: string;
  exchange?: string;
  symbol?: string;
  channel?: string;
  depth?: number;
  data?: Record<string, unknown>;
  message?: string;
};

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const SOCKET_STALE_MS = 35_000;
const ORDERBOOK_STALE_RESUBSCRIBE_MS = 5_000;
const GUEST_MODE_STORAGE_KEY = "cent_guest_mode";
const GUEST_MARKET_DATA_TOKEN = "guest";

const buildWsUrl = (token: string) => {
  const base = OpenAPI.BASE || window.location.origin;
  const wsBase = base.replace(/^http/, "ws");
  return `${wsBase}/api/v1/ws/market-data?token=${encodeURIComponent(token)}`;
};

const topicKey = (topic: MarketTopic) =>
  `${topic.exchange}|${topic.symbol}|${topic.channel}`;

const EXCHANGE_PREFIXES = new Set([
  "HYPERLIQUID", "HL", "EXTENDED", "ETHEREAL", "VARIATIONAL", "VARIATIONAL-OMNI",
]);

const normalizeSymbol = (symbol: string) => {
  let raw = String(symbol || "").trim();
  if (!raw) return "";
  // Strip exchange prefix (e.g. "HYPERLIQUID:BTC-USD") but keep
  // HIP-3 DEX prefix with lowercase (e.g. "xyz:AAPL-USD").
  if (raw.includes(":")) {
    const [prefix, ...rest] = raw.split(":");
    const upperPrefix = prefix.toUpperCase();
    if (EXCHANGE_PREFIXES.has(upperPrefix)) {
      raw = rest.join(":").toUpperCase();
    } else {
      // HIP-3 DEX prefix — lowercase prefix (API convention), uppercase asset
      raw = prefix.toLowerCase() + ":" + rest.join(":").toUpperCase();
    }
  } else {
    raw = raw.toUpperCase();
  }
  return raw
    .replace(/[/_]/g, "-")
    .replace(/-PERP$/i, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
};

const isGuestSession = () => {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(GUEST_MODE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
};

const parseOrderbookPayload = (
  symbol: string,
  payload: Record<string, unknown> | undefined,
): Orderbook => {
  const bids = Array.isArray(payload?.bids) ? payload.bids : [];
  const asks = Array.isArray(payload?.asks) ? payload.asks : [];

  return {
    symbol,
    bids: bids
      .map((entry) => {
        if (!entry || typeof entry !== "object") return null;
        const price = Number((entry as Record<string, unknown>).price ?? 0);
        const size = Number((entry as Record<string, unknown>).size ?? 0);
        if (!Number.isFinite(price) || !Number.isFinite(size)) return null;
        return { price, size };
      })
      .filter((entry): entry is { price: number; size: number } => Boolean(entry)),
    asks: asks
      .map((entry) => {
        if (!entry || typeof entry !== "object") return null;
        const price = Number((entry as Record<string, unknown>).price ?? 0);
        const size = Number((entry as Record<string, unknown>).size ?? 0);
        if (!Number.isFinite(price) || !Number.isFinite(size)) return null;
        return { price, size };
      })
      .filter((entry): entry is { price: number; size: number } => Boolean(entry)),
    timestamp: Date.now(),
  };
};

const parseTickerPayload = (
  symbol: string,
  payload: Record<string, unknown> | undefined,
): Ticker => {
  const lastPrice = Number(payload?.last_price ?? 0);
  const bid = Number(payload?.bid ?? 0);
  const ask = Number(payload?.ask ?? 0);

  const normalizedLastPrice = Number.isFinite(lastPrice) ? lastPrice : 0;
  const normalizedBid = Number.isFinite(bid) ? bid : 0;
  const normalizedAsk = Number.isFinite(ask) ? ask : 0;
  const midPrice =
    normalizedBid > 0 && normalizedAsk > 0
      ? (normalizedBid + normalizedAsk) / 2
      : normalizedLastPrice || normalizedBid || normalizedAsk || 0;

  return {
    symbol,
    lastPrice: normalizedLastPrice || midPrice,
    midPrice: midPrice || undefined,
    volume24h: Number.isFinite(Number(payload?.volume_24h))
      ? Number(payload?.volume_24h)
      : undefined,
  };
};

export class BackendMarketDataSocket {
  private readonly exchange: string;
  private readonly defaultDepth: number;
  private status: SocketStatus = "idle";
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastSocketMessageAt = 0;
  private topics = new Map<string, MarketTopic>();
  private callbacks = new Map<string, Map<string, StreamCallback>>();
  private lastTopicMessageAt = new Map<string, number>();
  private topicByUid = new Map<string, string>();
  private pendingSubscriptions = new Set<string>();
  private requestId = 0;

  constructor(exchange: string, defaultDepth = 30) {
    this.exchange = exchange;
    this.defaultDepth = defaultDepth;
  }

  subscribeTicker(symbol: string, callback: (data: Ticker) => void): string {
    const topic: MarketTopic = {
      exchange: this.exchange,
      symbol: normalizeSymbol(symbol),
      channel: "ticker",
    };
    return this.subscribe(topic, callback as StreamCallback);
  }

  subscribeOrderbook(symbol: string, callback: (data: Orderbook) => void, depth?: number): string {
    const topic: MarketTopic = {
      exchange: this.exchange,
      symbol: normalizeSymbol(symbol),
      channel: "orderbook",
      depth: depth ?? this.defaultDepth,
    };
    return this.subscribe(topic, callback as StreamCallback);
  }

  unsubscribe(uid: string): void {
    const key = this.topicByUid.get(uid);
    if (!key) return;
    this.topicByUid.delete(uid);

    const callbacks = this.callbacks.get(key);
    if (!callbacks) return;
    callbacks.delete(uid);
    if (callbacks.size > 0) return;

    this.callbacks.delete(key);
    const topic = this.topics.get(key);
    this.topics.delete(key);
    this.pendingSubscriptions.delete(key);
    this.lastTopicMessageAt.delete(key);

    if (topic && this.isSocketOpen()) {
      this.send({
        type: "unsubscribe",
        topics: [
          {
            exchange: topic.exchange,
            symbol: topic.symbol,
            channels: [topic.channel],
            depth: topic.depth,
          },
        ],
      });
    }

    if (this.topics.size === 0) {
      this.disconnect();
    }
  }

  close(): void {
    this.callbacks.clear();
    this.topics.clear();
    this.lastTopicMessageAt.clear();
    this.topicByUid.clear();
    this.pendingSubscriptions.clear();
    this.disconnect();
  }

  private subscribe(topic: MarketTopic, callback: StreamCallback): string {
    const key = topicKey(topic);
    this.topics.set(key, topic);

    const callbacks = this.callbacks.get(key) ?? new Map<string, StreamCallback>();
    const uid = `${key}::${this.requestId++}`;
    callbacks.set(uid, callback);
    this.callbacks.set(key, callbacks);
    this.topicByUid.set(uid, key);

    if (this.isSocketOpen()) {
      this.subscribeTopic(topic);
    } else {
      this.pendingSubscriptions.add(key);
      this.ensureConnected();
    }

    return uid;
  }

  private async ensureConnected(): Promise<void> {
    if (this.status === "connecting" || this.isSocketOpen()) return;
    if (this.topics.size === 0) return;

    this.status = "connecting";
    const tokenFromAuth =
      typeof OpenAPI.TOKEN === "function"
        ? await OpenAPI.TOKEN({ method: "GET", url: "/api/v1/ws/market-data" })
        : OpenAPI.TOKEN;
    const token =
      String(tokenFromAuth || "").trim() ||
      (isGuestSession() ? GUEST_MARKET_DATA_TOKEN : "");

    if (!token) {
      this.status = "idle";
      this.scheduleReconnect();
      return;
    }

    const socket = new WebSocket(buildWsUrl(token));
    this.socket = socket;

    socket.onopen = () => {
      this.status = "connected";
      this.reconnectAttempts = 0;
      this.lastSocketMessageAt = Date.now();
      this.startHeartbeat();
      this.flushPendingSubscriptions();
      this.send({ type: "ping" });
    };

    socket.onmessage = (event) => {
      this.lastSocketMessageAt = Date.now();
      let payload: WsPayload | null = null;
      try {
        payload = JSON.parse(String(event.data)) as WsPayload;
      } catch {
        return;
      }
      if (!payload) return;
      if (payload.type === "market_data") {
        this.handleMarketData(payload);
      } else if (payload.type === "market_data_error" && payload.message) {
        console.warn(`[market-data:${this.exchange}] ${payload.message}`);
      }
    };

    socket.onerror = () => {
      // onclose handles reconnect
    };

    socket.onclose = () => {
      this.status = "idle";
      this.socket = null;
      this.stopHeartbeat();
      if (this.topics.size > 0) {
        for (const key of this.topics.keys()) {
          this.pendingSubscriptions.add(key);
        }
        this.scheduleReconnect();
      }
    };
  }

  private disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.status = "idle";
    this.stopHeartbeat();
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.topics.size === 0) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts),
      RECONNECT_MAX_MS,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected().catch(() => {
        this.scheduleReconnect();
      });
    }, delay);
  }

  private isSocketOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.isSocketOpen() || !this.socket) return;
    this.socket.send(JSON.stringify(payload));
  }

  private subscribeTopic(topic: MarketTopic): void {
    const key = topicKey(topic);
    this.lastTopicMessageAt.set(key, Date.now());
    this.send({
      type: "subscribe",
      topics: [
        {
          exchange: topic.exchange,
          symbol: topic.symbol,
          channels: [topic.channel],
          depth: topic.depth,
        },
      ],
    });
  }

  private flushPendingSubscriptions(): void {
    for (const key of this.pendingSubscriptions) {
      const topic = this.topics.get(key);
      if (!topic) continue;
      this.subscribeTopic(topic);
    }
    this.pendingSubscriptions.clear();
  }

  private handleMarketData(payload: WsPayload): void {
    const symbol = normalizeSymbol(String(payload.symbol || ""));
    const channel = String(payload.channel || "") as MarketChannel;
    if (!symbol || (channel !== "ticker" && channel !== "orderbook")) {
      return;
    }

    const key = topicKey({
      exchange: this.exchange,
      symbol,
      channel,
      depth: payload.depth ?? this.defaultDepth,
    });
    const callbacks = this.callbacks.get(key);
    if (!callbacks || callbacks.size === 0) return;

    const parsed =
      channel === "orderbook"
        ? parseOrderbookPayload(symbol, payload.data)
        : parseTickerPayload(symbol, payload.data);
    callbacks.forEach((cb) => cb(parsed));
    this.lastTopicMessageAt.set(key, Date.now());
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isSocketOpen()) return;
      const now = Date.now();
      if (this.lastSocketMessageAt && now - this.lastSocketMessageAt > SOCKET_STALE_MS) {
        this.socket?.close();
        return;
      }

      this.send({ type: "ping" });

      for (const [key, topic] of this.topics.entries()) {
        if (topic.channel !== "orderbook") continue;
        const lastTopicAt = this.lastTopicMessageAt.get(key) ?? 0;
        if (now - lastTopicAt <= ORDERBOOK_STALE_RESUBSCRIBE_MS) continue;
        this.subscribeTopic(topic);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}
