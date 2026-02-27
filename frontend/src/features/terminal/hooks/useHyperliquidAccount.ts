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

export interface MappedPosition {
  market: string;
  side: string;
  size: string;
  entry_price: string;
  unrealized_pnl: string;
  leverage?: string;
}

export interface MappedBalance {
  asset: string;
  total: string;
  available: string;
}

// ClearinghouseState WS types
interface WsMarginSummary {
  accountValue: string;
  totalNtlPos: string;
  totalRawUsd: string;
  totalMarginUsed: string;
}

interface WsAssetPosition {
  type: string;
  position: {
    coin: string;
    szi: string;
    entryPx: string;
    leverage: { type: string; value: number };
    unrealizedPnl: string;
    returnOnEquity: string;
    liquidationPx?: string | null;
  };
}

interface WsClearinghouseState {
  assetPositions: WsAssetPosition[];
  marginSummary: WsMarginSummary;
  crossMarginSummary: WsMarginSummary;
  withdrawable: string;
}

// OpenOrders WS types
interface WsOpenOrder {
  coin: string;
  side: string;
  limitPx: string;
  sz: string;
  oid: number;
  timestamp: number;
  origSz: string;
  cloid?: string;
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

const mapOrderUpdate = (o: WsOrder): MappedOrder => ({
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

const mapOpenOrder = (o: WsOpenOrder): MappedOrder => ({
  id: String(o.oid),
  market: coinToMarket(o.coin),
  side: mapSide(o.side),
  order_type: 'LIMIT',
  status: 'open',
  price: o.limitPx,
  size: o.origSz,
  filled_size: String(Number(o.origSz) - Number(o.sz)),
  reduce_only: false,
  created_at: msToIso(o.timestamp),
  updated_at: msToIso(o.timestamp),
  exchange_slug: 'hyperliquid',
});

const mapPosition = (p: WsAssetPosition): MappedPosition | null => {
  const pos = p.position;
  const size = Number(pos.szi);
  if (size === 0) return null;
  return {
    market: coinToMarket(pos.coin),
    side: size > 0 ? 'long' : 'short',
    size: String(Math.abs(size)),
    entry_price: pos.entryPx,
    unrealized_pnl: pos.unrealizedPnl,
    leverage: pos.leverage ? String(pos.leverage.value) : undefined,
  };
};

const mapBalances = (state: WsClearinghouseState): MappedBalance[] => {
  const margin = state.marginSummary;
  return [{
    asset: 'USD',
    total: margin.accountValue,
    available: state.withdrawable,
  }];
};

/**
 * Direct WebSocket connection to Hyperliquid for full account data.
 * Replaces ALL REST polling to backend for Hyperliquid accounts:
 * - userFills → trade history
 * - orderUpdates → order history (filled/canceled)
 * - clearinghouseState → positions + balances
 * - openOrders → current open orders
 */
export const useHyperliquidAccount = (
  walletAddress: string | null | undefined,
  dexNames: string[] = [],
) => {
  const [fills, setFills] = useState<MappedFill[]>([]);
  const [orderUpdates, setOrderUpdates] = useState<MappedOrder[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const [positionsReady, setPositionsReady] = useState(false);
  const [ordersReady, setOrdersReady] = useState(false);

  // Per-scope caches to merge across base perps + HIP-3 DEXes
  const positionsByScopeRef = useRef<Map<string, MappedPosition[]>>(new Map());
  const ordersByScopeRef = useRef<Map<string, MappedOrder[]>>(new Map());
  const balancesByScopeRef = useRef<Map<string, MappedBalance[]>>(new Map());

  // Merged views (derived from refs, updated via setState)
  const [positions, setPositions] = useState<MappedPosition[]>([]);
  const [openOrders, setOpenOrders] = useState<MappedOrder[]>([]);
  const [balances, setBalances] = useState<MappedBalance[]>([]);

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
        const mapped = rawOrders.map(mapOrderUpdate);
        setOrderUpdates((prev) => [...mapped, ...prev].slice(0, MAX_ORDER_UPDATES));
        // Also remove filled/canceled from openOrders
        for (const o of mapped) {
          const s = o.status.toLowerCase();
          if (s === 'filled' || s === 'canceled' || s === 'rejected') {
            setOpenOrders((prev) => prev.filter((oo) => oo.id !== o.id));
          }
        }
      }

      if (channel === 'openOrders') {
        const data = msg.data;
        const scope = String(data?.dex ?? msg.subscription?.dex ?? '');
        const rawOrders: WsOpenOrder[] = data?.orders ?? (Array.isArray(data) ? data : []);
        ordersByScopeRef.current.set(scope, rawOrders.map(mapOpenOrder));
        // Merge all scopes
        const merged: MappedOrder[] = [];
        ordersByScopeRef.current.forEach((v) => merged.push(...v));
        setOpenOrders(merged);
        setOrdersReady(true);
      }

      if (channel === 'clearinghouseState') {
        const raw = msg.data;
        // HL nests the actual state under data.clearinghouseState (or data directly)
        const data = (raw?.clearinghouseState ?? raw) as WsClearinghouseState & { dex?: string };
        const scope = String(raw?.dex ?? msg.subscription?.dex ?? '');
        setPositionsReady(true);
        if (data?.assetPositions && data.assetPositions.length > 0) {
          const mapped = data.assetPositions
            .map(mapPosition)
            .filter((p): p is MappedPosition => p !== null);
          positionsByScopeRef.current.set(scope, mapped);
          const mergedPos: MappedPosition[] = [];
          positionsByScopeRef.current.forEach((v) => mergedPos.push(...v));
          setPositions(mergedPos);
        }
        if (data?.marginSummary) {
          balancesByScopeRef.current.set(scope, mapBalances(data));
          const mergedBal: MappedBalance[] = [];
          balancesByScopeRef.current.forEach((v) => mergedBal.push(...v));
          setBalances(mergedBal);
        }
      }
    } catch {
      // ignore parse errors
    }
  }, []);

  useEffect(() => {
    if (!walletAddress) {
      setFills([]);
      setOrderUpdates([]);
      setOpenOrders([]);
      setPositions([]);
      setBalances([]);
      setIsConnected(false);
      setPositionsReady(false);
      setOrdersReady(false);
      positionsByScopeRef.current.clear();
      ordersByScopeRef.current.clear();
      balancesByScopeRef.current.clear();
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

        // Subscribe to all account channels (base perps + each HIP-3 DEX)
        const subs: Record<string, unknown>[] = [
          { type: 'userFills', user: walletAddress },
          { type: 'orderUpdates', user: walletAddress },
          { type: 'clearinghouseState', user: walletAddress, dex: '' },
          { type: 'openOrders', user: walletAddress, dex: '' },
        ];
        for (const dex of dexNames) {
          subs.push({ type: 'clearinghouseState', user: walletAddress, dex });
          subs.push({ type: 'openOrders', user: walletAddress, dex });
        }
        for (const sub of subs) {
          ws.send(JSON.stringify({ method: 'subscribe', subscription: sub }));
        }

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress, dexNames.join(','), handleMessage]);

  return { fills, orderUpdates, openOrders, positions, balances, isConnected, positionsReady, ordersReady };
};
