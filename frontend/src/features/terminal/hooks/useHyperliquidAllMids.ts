import { useEffect, useRef } from 'react';

const WS_URL = 'wss://api-ui.hyperliquid.xyz/ws';
const PING_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Subscribes to Hyperliquid's `allMids` WebSocket channel which pushes
 * mid-prices for every listed coin on every L1 block (~0.5 s).
 *
 * Returns a **ref** (never triggers re-renders). Consumers poll
 * `midsRef.current` when they need the latest data (e.g. inside a
 * react-query queryFn).
 */
export const useHyperliquidAllMids = ({ enabled = true }: { enabled?: boolean } = {}) => {
  const midsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!enabled) {
      midsRef.current = new Map();
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;

    const cleanup = () => {
      disposed = true;
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (ws) { ws.onclose = null; ws.close(); ws = null; }
    };

    const connect = () => {
      if (disposed) return;
      ws = new WebSocket(WS_URL);

      ws.onopen = () => {
        reconnectAttempts = 0;
        ws!.send(JSON.stringify({
          method: 'subscribe',
          subscription: { type: 'allMids' },
        }));
        pingTimer = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ method: 'ping' }));
          }
        }, PING_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.channel === 'allMids' && msg.data?.mids) {
            const rawMids: Record<string, string> = msg.data.mids;
            const newMap = new Map<string, number>();
            for (const [coin, priceStr] of Object.entries(rawMids)) {
              const price = Number(priceStr);
              if (Number.isFinite(price) && price > 0) {
                newMap.set(coin, price);
              }
            }
            midsRef.current = newMap;
          }
        } catch {
          // ignore parse errors
        }
      };

      ws.onerror = () => {};

      ws.onclose = () => {
        ws = null;
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        if (!disposed) {
          const delay = Math.min(
            RECONNECT_BASE_MS * 2 ** reconnectAttempts,
            RECONNECT_MAX_MS,
          );
          reconnectAttempts++;
          reconnectTimer = setTimeout(connect, delay);
        }
      };
    };

    connect();
    return cleanup;
  }, [enabled]);

  return { midsRef };
};
