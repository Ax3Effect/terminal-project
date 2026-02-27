import { useCallback, useEffect, useRef, useState } from 'react';

const WS_URL = 'wss://api.hyperliquid.xyz/ws';
const PING_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const MAX_FILLS = 200;
const MAX_ORDER_UPDATES = 200;

// HL WS data types
export interface WsFill {
  coin: string;
  px: string;
  sz: string;
  side: string;
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  hash: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  feeToken: string;
  builderFee?: string;
}

export interface WsBasicOrder {
  coin: string;
  side: string;
  limitPx: string;
  sz: string;
  oid: number;
  timestamp: number;
  origSz: string;
  cloid?: string;
}

export interface WsOrder {
  order: WsBasicOrder;
  status: string;
  statusTimestamp: number;
}

// Mapped types matching backend format for TradeBottomPanel
export interface MappedFill {
  id: string;
  market: string;
  side: string;
  price: string;
  size: string;
  fee_paid: string;
  timestamp: string;
  order_id: string;
  exchange_slug: string;
}

export interface MappedOrder {
  id: string;
  market: string;
  side: string;
  order_type: string;
  status: string;
  price: string;
  size: string;
  filled_size: string;
  reduce_only: boolean;
  created_at: string;
  updated_at: string;
  exchange_slug: string;
}

const mapSide = (side: string): string =>
  side === 'B' ? 'buy' : side === 'A' ? 'sell' : side.toLowerCase();

const coinToMarket = (coin: string): string =>
  coin.includes('-') ? coin : `${coin}-USD`;

const msToIso = (ms: number): string => new Date(ms).toISOString();

const mapFill = (f: WsFill): MappedFill => ({
  id: `${f.time}-${f.coin}-${f.tid}`,
  market: coinToMarket(f.coin),
  side: mapSide(f.side),
  price: f.px,
  size: f.sz,
  fee_paid: f.fee,
  timestamp: msToIso(f.time),
  order_id: String(f.oid),
  exchange_slug: 'hyperliquid',
});

const mapOrder = (o: WsOrder): MappedOrder => ({
  id: String(o.order.oid),
  market: coinToMarket(o.order.coin),
  side: mapSide(o.order.side),
  order_type: 'LIMIT',
  status: o.status,
  price: o.order.limitPx,
  size: o.order.origSz,
  filled_size: String(Number(o.order.origSz) - Number(o.order.sz)),
  reduce_only: false,
  created_at: msToIso(o.order.timestamp),
  updated_at: msToIso(o.statusTimestamp),
  exchange_slug: 'hyperliquid',
});

/**
 * Direct WebSocket connection to Hyperliquid for userFills + orderUpdates.
 * Replaces REST polling of /trades and /orders/history for Hyperliquid.
 *
 * @param walletAddress - The user's HL wallet address (public, on-chain)
 */
export const useHyperliquidAccount = (walletAddress: string | null | undefined) => {
  const [fills, setFills] = useState<MappedFill[]>([]);
  const [orderUpdates, setOrderUpdates] = useState<MappedOrder[]>([]);
  const [isConnected, setIsConnected] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);

  const handleMessage = useCallback((event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data);
      const channel = msg.channel;

      if (channel === 'userFills') {
        const data = msg.data;
        const rawFills: WsFill[] = data?.fills ?? [];
        const mapped = rawFills.map(mapFill);
        if (data?.isSnapshot) {
          setFills(mapped.slice(0, MAX_FILLS));
        } else {
          setFills((prev) => [...mapped, ...prev].slice(0, MAX_FILLS));
        }
      }

      if (channel === 'orderUpdates') {
        const rawOrders: WsOrder[] = Array.isArray(msg.data) ? msg.data : [msg.data];
        const mapped = rawOrders.map(mapOrder);
        setOrderUpdates((prev) => [...mapped, ...prev].slice(0, MAX_ORDER_UPDATES));
      }
    } catch {
      // ignore parse errors
    }
  }, []);

  useEffect(() => {
    if (!walletAddress) {
      setFills([]);
      setOrderUpdates([]);
      setIsConnected(false);
      return;
    }

    let disposed = false;

    const cleanup = () => {
      disposed = true;
      if (pingTimerRef.current) { clearInterval(pingTimerRef.current); pingTimerRef.current = null; }
      if (reconnectTimerRef.current) { clearTimeout(reconnectTimerRef.current); reconnectTimerRef.current = null; }
      if (wsRef.current) { wsRef.current.onclose = null; wsRef.current.close(); wsRef.current = null; }
      setIsConnected(false);
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      const delay = Math.min(
        RECONNECT_MAX_MS,
        RECONNECT_BASE_MS * Math.pow(2, reconnectAttemptsRef.current),
      );
      reconnectAttemptsRef.current += 1;
      reconnectTimerRef.current = setTimeout(connect, delay);
    };

    const connect = () => {
      if (disposed) return;
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttemptsRef.current = 0;
        setIsConnected(true);

        // Subscribe to userFills (snapshot + streaming)
        ws.send(JSON.stringify({
          method: 'subscribe',
          subscription: { type: 'userFills', user: walletAddress },
        }));

        // Subscribe to orderUpdates (streaming)
        ws.send(JSON.stringify({
          method: 'subscribe',
          subscription: { type: 'orderUpdates', user: walletAddress },
        }));

        // Keepalive ping
        pingTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ method: 'ping' }));
          }
        }, PING_INTERVAL_MS);
      };

      ws.onmessage = handleMessage;

      ws.onerror = () => {
        // wait for onclose
      };

      ws.onclose = () => {
        setIsConnected(false);
        if (pingTimerRef.current) { clearInterval(pingTimerRef.current); pingTimerRef.current = null; }
        if (!disposed) scheduleReconnect();
      };
    };

    connect();
    return cleanup;
  }, [walletAddress, handleMessage]);

  return { fills, orderUpdates, isConnected };
};
