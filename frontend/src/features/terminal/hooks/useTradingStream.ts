import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { OpenAPI } from '@/client';

type TradingStreamStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'unauthorized';
const RESYNC_IDLE_TIMEOUT_MS = 15000;

type TradingEvent = {
  type?: string;
  credential_id?: string;
  seq?: number;
  orders?: unknown[];
  positions?: unknown[];
  order?: Record<string, unknown>;
  order_id?: string;
  position?: Record<string, unknown>;
  position_id?: string;
};

const buildWsUrl = (token: string) => {
  const base = OpenAPI.BASE || window.location.origin;
  const wsBase = base.replace(/^http/, 'ws');
  const encodedToken = encodeURIComponent(token);
  return `${wsBase}/api/v1/ws/trading?token=${encodedToken}`;
};

const normalizeOrders = (orders: unknown[] | undefined) =>
  Array.isArray(orders) ? orders : [];

const normalizePositions = (positions: unknown[] | undefined) =>
  Array.isArray(positions) ? positions : [];

export const useTradingStream = (
  credentialId?: string | null,
  exchangeId?: string | null,
) => {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<TradingStreamStatus>('idle');
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const lastSeqRef = useRef<number | null>(null);
  const lastEventAtRef = useRef<number>(Date.now());
  const idleCheckRef = useRef<number | null>(null);
  const emptySnapshotStreakRef = useRef(0);
  // Keep these logs very targeted and opt-in.
  const debugEthereal =
    typeof window !== 'undefined' &&
    window.localStorage.getItem('cent_debug_ethereal') === '1' &&
    exchangeId === 'ethereal';

  const setOpenOrders = useMemo(
    () => (orders: unknown[]) => {
      const cache = queryClient.getQueryCache().findAll({
        predicate: (query) => {
          const key = query.queryKey as unknown[];
          return (
            key[0] === 'terminal' &&
            key[1] === 'open-orders' &&
            key[2] === credentialId
          );
        },
      });
      cache.forEach((query) => {
        const key = query.queryKey as unknown[];
        const market = typeof key[3] === 'string' ? key[3] : undefined;
        const filtered = market
          ? orders.filter(
              (order) =>
                typeof order === 'object' &&
                order !== null &&
                (order as Record<string, unknown>).market === market,
            )
          : orders;
        queryClient.setQueryData(key, (prev) => ({
          ...(typeof prev === 'object' && prev !== null ? prev : {}),
          ok: true,
          items: filtered,
        }));
      });
    },
    [credentialId, queryClient],
  );

  const setPositions = useMemo(
    () => (positions: unknown[]) => {
      if (!credentialId) return;
      const key = ['terminal', 'account-snapshot', credentialId];
      queryClient.setQueryData(key, (prev) => ({
        ...(typeof prev === 'object' && prev !== null ? prev : {}),
        ok: true,
        positions,
      }));
    },
    [credentialId, queryClient],
  );

  useEffect(() => {
    // Ethereal account data is currently polled via REST; the trading WS snapshot stream
    // is not reliable (it intermittently reports empty positions), and since it writes
    // into the same React Query cache key it causes positions to flicker 2 -> 0 -> 2.
    // Disable WS consumption for Ethereal until the upstream stream is made consistent.
    if (!credentialId || exchangeId === 'ethereal') {
      setStatus('idle');
      return;
    }

    let cancelled = false;

    const clearReconnect = () => {
      if (reconnectRef.current !== null) {
        window.clearTimeout(reconnectRef.current);
        reconnectRef.current = null;
      }
    };

    const clearIdleCheck = () => {
      if (idleCheckRef.current !== null) {
        window.clearInterval(idleCheckRef.current);
        idleCheckRef.current = null;
      }
    };

    const scheduleReconnect = () => {
      clearReconnect();
      if (cancelled) return;
      const attempt = reconnectAttemptRef.current;
      const delay = Math.min(30000, 1000 * Math.pow(2, attempt));
      reconnectAttemptRef.current += 1;
      reconnectRef.current = window.setTimeout(() => {
        connect();
      }, delay);
    };

    const handleEvent = (event: TradingEvent) => {
      if (!event || event.credential_id !== credentialId) return;
      lastEventAtRef.current = Date.now();
      const eventType = String(event.type || '');
      const seq = typeof event.seq === 'number' ? event.seq : null;
      if (seq !== null && eventType !== 'snapshot') {
        if (lastSeqRef.current !== null && seq !== lastSeqRef.current + 1) {
          if (socketRef.current?.readyState === WebSocket.OPEN) {
            socketRef.current.send(
              JSON.stringify({ type: 'resync', credential_id: credentialId }),
            );
          }
          return;
        }
      }
      if (eventType === 'snapshot') {
        const nextOrders = normalizeOrders(event.orders);
        const nextPositions = normalizePositions(event.positions);
        // Ethereal snapshots are currently flaky: we sometimes see intermittent empty snapshots
        // which causes UI flicker (positions go 2 -> 0 -> 2). Treat a single empty snapshot as
        // suspicious if we already have positions, and only accept empty after 2 consecutive ones.
        if (debugEthereal) {
          // eslint-disable-next-line no-console
          console.log(
            `[useTradingStream] snapshot cred=${credentialId} seq=${seq ?? 'null'} orders=${nextOrders.length} positions=${nextPositions.length}`,
          );
        }
        if (exchangeId === 'ethereal') {
          const key = ['terminal', 'account-snapshot', credentialId] as const;
          const prev = queryClient.getQueryData(key) as Record<string, unknown> | undefined;
          const prevPositions = Array.isArray(prev?.positions) ? (prev?.positions as unknown[]) : [];
          if (nextPositions.length === 0 && prevPositions.length > 0) {
            emptySnapshotStreakRef.current += 1;
            if (debugEthereal) {
              // eslint-disable-next-line no-console
              console.log(
                `[useTradingStream] ignoring empty snapshot cred=${credentialId} streak=${emptySnapshotStreakRef.current} prev=${prevPositions.length}`,
              );
            }
            if (emptySnapshotStreakRef.current < 2) {
              setOpenOrders(nextOrders);
              lastSeqRef.current = seq ?? lastSeqRef.current;
              return;
            }
          } else {
            emptySnapshotStreakRef.current = 0;
          }
        } else {
          emptySnapshotStreakRef.current = 0;
        }
        setOpenOrders(nextOrders);
        setPositions(nextPositions);
        lastSeqRef.current = seq ?? lastSeqRef.current;
        return;
      }
      if (eventType === 'order.upsert' && event.order) {
        const order = event.order;
        const cache = queryClient.getQueryCache().findAll({
          predicate: (query) => {
            const key = query.queryKey as unknown[];
            return (
              key[0] === 'terminal' &&
              key[1] === 'open-orders' &&
              key[2] === credentialId
            );
          },
        });
        cache.forEach((query) => {
          const key = query.queryKey as unknown[];
          const market = typeof key[3] === 'string' ? key[3] : undefined;
          queryClient.setQueryData(key, (prev) => {
            const base =
              typeof prev === 'object' && prev !== null
                ? (prev as Record<string, unknown>)
                : {};
            const items = Array.isArray(base.items)
              ? [...base.items]
              : [];
            const orderId = String((order as Record<string, unknown>).id ?? '');
            const orderMarket = (order as Record<string, unknown>).market;
            const matchesMarket = !market || orderMarket === market;
            const nextItems = items.filter(
              (item) => String((item as Record<string, unknown>).id ?? '') !== orderId,
            );
            if (matchesMarket && orderId) {
              nextItems.push(order);
            }
            return { ...base, ok: true, items: nextItems };
          });
        });
        return;
      }
      if (eventType === 'order.cancel') {
        const orderId = String(event.order_id ?? '');
        if (!orderId) return;
        const cache = queryClient.getQueryCache().findAll({
          predicate: (query) => {
            const key = query.queryKey as unknown[];
            return (
              key[0] === 'terminal' &&
              key[1] === 'open-orders' &&
              key[2] === credentialId
            );
          },
        });
        cache.forEach((query) => {
          const key = query.queryKey as unknown[];
          queryClient.setQueryData(key, (prev) => {
            const base =
              typeof prev === 'object' && prev !== null
                ? (prev as Record<string, unknown>)
                : {};
            const items = Array.isArray(base.items)
              ? base.items.filter(
                  (item) =>
                    String((item as Record<string, unknown>).id ?? '') !== orderId,
                )
              : [];
            return { ...base, ok: true, items };
          });
        });
        return;
      }
      if (eventType === 'position.upsert' && event.position) {
        const position = event.position;
        const positionId = String(position.id ?? '');
        if (!positionId) return;
        emptySnapshotStreakRef.current = 0;
        const key = ['terminal', 'account-snapshot', credentialId];
        queryClient.setQueryData(key, (prev) => {
          const base =
            typeof prev === 'object' && prev !== null
              ? (prev as Record<string, unknown>)
              : {};
          const items = Array.isArray(base.positions)
            ? [...base.positions]
            : [];
          const nextItems = items.filter(
            (item) =>
              String((item as Record<string, unknown>).id ?? '') !== positionId,
          );
          nextItems.push(position);
          return { ...base, ok: true, positions: nextItems };
        });
        return;
      }
      if (eventType === 'position.close') {
        const positionId = String(event.position_id ?? '');
        if (!positionId) return;
        emptySnapshotStreakRef.current = 0;
        const key = ['terminal', 'account-snapshot', credentialId];
        queryClient.setQueryData(key, (prev) => {
          const base =
            typeof prev === 'object' && prev !== null
              ? (prev as Record<string, unknown>)
              : {};
          const items = Array.isArray(base.positions)
            ? base.positions.filter(
                (item) =>
                  String((item as Record<string, unknown>).id ?? '') !==
                  positionId,
              )
            : [];
          return { ...base, ok: true, positions: items };
        });
      }
      if (seq !== null) {
        lastSeqRef.current = seq;
      }
    };

    const connect = async () => {
      if (!credentialId) return;
      const token =
        typeof OpenAPI.TOKEN === 'function'
          ? await OpenAPI.TOKEN({ method: 'GET', url: '/api/v1/ws/trading' })
          : OpenAPI.TOKEN;
      if (cancelled) return;
      if (!token) {
        setStatus('unauthorized');
        return;
      }
      const url = buildWsUrl(token);
      const socket = new WebSocket(url);
      socketRef.current = socket;
      setStatus('connecting');

      socket.onopen = () => {
        reconnectAttemptRef.current = 0;
        lastSeqRef.current = null;
        lastEventAtRef.current = Date.now();
        clearIdleCheck();
        idleCheckRef.current = window.setInterval(() => {
          if (socketRef.current?.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastEventAtRef.current < RESYNC_IDLE_TIMEOUT_MS) return;
          lastEventAtRef.current = Date.now();
          socketRef.current.send(
            JSON.stringify({ type: 'resync', credential_id: credentialId }),
          );
        }, RESYNC_IDLE_TIMEOUT_MS);
        setStatus('connected');
        socket.send(
          JSON.stringify({ type: 'subscribe', credential_id: credentialId }),
        );
      };

      socket.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          handleEvent(payload);
        } catch {
          // ignore invalid payloads
        }
      };

      socket.onerror = () => {
        // wait for close to schedule reconnect
      };

      socket.onclose = () => {
        if (cancelled) return;
        setStatus('disconnected');
        clearIdleCheck();
        scheduleReconnect();
      };
    };

    connect();

    return () => {
      cancelled = true;
      clearReconnect();
      clearIdleCheck();
      if (socketRef.current) {
        socketRef.current.close();
        socketRef.current = null;
      }
    };
  }, [credentialId, exchangeId, queryClient, setOpenOrders, setPositions]);

  return {
    status,
    isConnected: status === 'connected',
  };
};
