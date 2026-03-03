import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import { useExchangeConfigs } from './useExchangeConfigs';
import { showLiveFillToast } from '../utils/terminalToast';

type TradingStreamStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'unauthorized';
const RESYNC_IDLE_TIMEOUT_MS = 15000;

type TradingEvent = {
  type?: string;
  credential_id?: string;
  seq?: number;
  orders?: unknown[];
  positions?: unknown[];
  fill?: Record<string, unknown>;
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
  const { aliasToSlug, configs, getConfig, getDataProfile } = useExchangeConfigs();
  const exchangeConfig = getConfig(exchangeId);
  const exchangeDataProfile = getDataProfile(exchangeId);
  const supportsTerminalTradingStream = Boolean(
    exchangeConfig?.capabilities.supports_ws_account,
  );
  const exchangeNameBySlug = useMemo(() => {
    const map = new Map<string, string>();
    configs.forEach((config) => {
      map.set(config.slug, config.name);
    });
    return map;
  }, [configs]);
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<TradingStreamStatus>('idle');
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const lastSeqRef = useRef<number | null>(null);
  const lastEventAtRef = useRef<number>(Date.now());
  const lastHistoryRefreshAtRef = useRef<number>(0);
  const lastSnapshotRefreshAtRef = useRef<number>(0);
  const idleCheckRef = useRef<number | null>(null);
  const emptySnapshotStreakRef = useRef(0);
  const toastedFillIdsRef = useRef<string[]>([]);
  const shouldDebugStream = () =>
    typeof window !== 'undefined' &&
    window.localStorage.getItem('cent_debug_trading_stream') === '1';

  const rememberFilledToast = (toastId: string) => {
    if (toastedFillIdsRef.current.includes(toastId)) return false;
    toastedFillIdsRef.current.push(toastId);
    if (toastedFillIdsRef.current.length > 200) {
      toastedFillIdsRef.current.shift();
    }
    return true;
  };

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

  const refetchQueriesIfIdle = useMemo(
    () =>
      (queryKey: readonly unknown[], exact = false) => {
        const cache = queryClient.getQueryCache().findAll({
          predicate: (query) => {
            const key = query.queryKey as unknown[];
            if (exact) {
              return key.length === queryKey.length && queryKey.every((part, index) => key[index] === part);
            }
            return queryKey.every((part, index) => key[index] === part);
          },
        });
        cache.forEach((query) => {
          if (query.state.fetchStatus === 'fetching') return;
          void queryClient.refetchQueries({ queryKey: query.queryKey, exact: true });
        });
      },
    [queryClient],
  );

  const refreshHistoryIfIdle = useMemo(
    () =>
      (force = false) => {
        if (!credentialId) return;
        const now = Date.now();
        if (!force && now - lastHistoryRefreshAtRef.current < 1000) return;
        lastHistoryRefreshAtRef.current = now;
        refetchQueriesIfIdle(['terminal', 'trade-history', credentialId]);
        refetchQueriesIfIdle(['terminal', 'order-history', credentialId]);
      },
    [credentialId, refetchQueriesIfIdle],
  );

  const refreshSnapshotIfIdle = useMemo(
    () =>
      () => {
        if (!credentialId) return;
        const now = Date.now();
        if (now - lastSnapshotRefreshAtRef.current < 1000) return;
        lastSnapshotRefreshAtRef.current = now;
        refetchQueriesIfIdle(['terminal', 'account-snapshot', credentialId], true);
      },
    [credentialId, refetchQueriesIfIdle],
  );

  const upsertTradeHistory = useMemo(
    () =>
      (fill: Record<string, unknown>) => {
        const fillId = String(fill.id ?? '');
        if (!fillId) return;
        const fillMarket = String(fill.market ?? '');
        const cache = queryClient.getQueryCache().findAll({
          predicate: (query) => {
            const key = query.queryKey as unknown[];
            return (
              key[0] === 'terminal' &&
              key[1] === 'trade-history' &&
              key[2] === credentialId
            );
          },
        });
        cache.forEach((query) => {
          const key = query.queryKey as unknown[];
          const market = typeof key[3] === 'string' ? key[3] : undefined;
          if (market && fillMarket && market !== fillMarket) return;
          queryClient.setQueryData(key, (prev) => {
            const base =
              typeof prev === 'object' && prev !== null
                ? (prev as Record<string, unknown>)
                : {};
            const items = Array.isArray(base.items) ? [...base.items] : [];
            const nextItems = items.filter(
              (item) => String((item as Record<string, unknown>).id ?? '') !== fillId,
            );
            nextItems.unshift(fill);
            return { ...base, ok: true, items: nextItems };
          });
        });
      },
    [credentialId, queryClient],
  );

  useEffect(() => {
    if (
      !credentialId ||
      (!supportsTerminalTradingStream &&
        exchangeDataProfile.disable_trading_ws)
    ) {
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
        const hasOrders = Array.isArray(event.orders);
        const hasPositions = Array.isArray(event.positions);
        const nextOrders = normalizeOrders(event.orders);
        const nextPositions = normalizePositions(event.positions);
        // Ignore stale/replayed snapshots. We only want strictly newer snapshots
        // to mutate local caches.
        if (
          seq !== null &&
          lastSeqRef.current !== null &&
          seq <= lastSeqRef.current
        ) {
          if (shouldDebugStream()) {
            console.log(
              `[useTradingStream] ignore stale snapshot exchange=${exchangeId ?? 'unknown'} cred=${credentialId} seq=${seq} lastSeq=${lastSeqRef.current}`,
            );
          }
          return;
        }
        const key = ['terminal', 'account-snapshot', credentialId] as const;
        const prev = queryClient.getQueryData(key) as Record<string, unknown> | undefined;
        const prevPositions = Array.isArray(prev?.positions) ? (prev?.positions as unknown[]) : [];
        const debugStream = shouldDebugStream();
        if (debugStream) {
          console.log(
            `[useTradingStream] snapshot exchange=${exchangeId ?? 'unknown'} cred=${credentialId} seq=${seq ?? '-'} hasOrders=${hasOrders} orders=${nextOrders.length} hasPositions=${hasPositions} positions=${nextPositions.length} prevPositions=${prevPositions.length} streak=${emptySnapshotStreakRef.current}`,
          );
        }

        // Some exchanges intermittently emit empty snapshot positions during backend lag.
        // Require consecutive empty snapshots before we accept wiping non-empty positions.
        if (hasPositions && nextPositions.length === 0 && prevPositions.length > 0) {
          emptySnapshotStreakRef.current += 1;
          const emptySnapshotThreshold = Math.max(
            1,
            exchangeDataProfile.empty_snapshot_threshold || 2,
          );
          if (emptySnapshotStreakRef.current < emptySnapshotThreshold) {
            if (debugStream) {
              console.log(
                `[useTradingStream] ignore empty snapshot exchange=${exchangeId ?? 'unknown'} cred=${credentialId} streak=${emptySnapshotStreakRef.current}/${emptySnapshotThreshold} prevPositions=${prevPositions.length}`,
              );
            }
            if (hasOrders) {
              setOpenOrders(nextOrders);
            }
            lastSeqRef.current = seq ?? lastSeqRef.current;
            return;
          }
        } else if (hasPositions) {
          emptySnapshotStreakRef.current = 0;
        }

        if (hasOrders) {
          setOpenOrders(nextOrders);
        }
        if (hasPositions) {
          setPositions(nextPositions);
        }
        if (hasOrders || hasPositions) {
          refreshHistoryIfIdle();
        }
        if (debugStream) {
          console.log(
            `[useTradingStream] apply snapshot exchange=${exchangeId ?? 'unknown'} cred=${credentialId} ordersApplied=${hasOrders} positionsApplied=${hasPositions} positionsAfter=${hasPositions ? nextPositions.length : prevPositions.length}`,
          );
        }
        lastSeqRef.current = seq ?? lastSeqRef.current;
        return;
      }
      if (eventType === 'order.upsert' && event.order) {
        const order = event.order;
        const orderId = String((order as Record<string, unknown>).id ?? '');
        const orderStatus = String(
          (order as Record<string, unknown>).status ?? '',
        ).toLowerCase();
        const isTerminal =
          orderStatus === 'filled' ||
          orderStatus === 'canceled' ||
          orderStatus === 'rejected';
        if (orderStatus === 'filled' && orderId) {
          const toastId = `${credentialId}:${orderId}:filled`;
          if (rememberFilledToast(toastId)) {
            const exchangeSlug = String(
              (order as Record<string, unknown>).exchange_slug ?? exchangeId ?? '',
            );
            const normalizedExchangeSlug =
              aliasToSlug.get(exchangeSlug.toLowerCase()) ??
              aliasToSlug.get((exchangeId ?? '').toLowerCase()) ??
              exchangeSlug;
            const exchangeName =
              exchangeNameBySlug.get(normalizedExchangeSlug) ?? normalizedExchangeSlug;
            showLiveFillToast(order, { exchangeName, toastId });
          }
        }
        if (isTerminal) {
          refreshHistoryIfIdle(true);
          refreshSnapshotIfIdle();
        }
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
            const orderMarket = (order as Record<string, unknown>).market;
            const matchesMarket = !market || orderMarket === market;
            const nextItems = items.filter(
              (item) => String((item as Record<string, unknown>).id ?? '') !== orderId,
            );
            // Only add back if order is still active (not filled/canceled/rejected)
            if (matchesMarket && orderId && !isTerminal) {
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
      if (eventType === 'fill.upsert' && event.fill) {
        upsertTradeHistory(event.fill);
        refreshSnapshotIfIdle();
        refreshHistoryIfIdle(true);
        if (seq !== null) {
          lastSeqRef.current = seq;
        }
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
  }, [
    credentialId,
    exchangeDataProfile.disable_trading_ws,
    exchangeDataProfile.empty_snapshot_threshold,
    exchangeId,
    supportsTerminalTradingStream,
    aliasToSlug,
    exchangeNameBySlug,
    queryClient,
    refreshHistoryIfIdle,
    refreshSnapshotIfIdle,
    refetchQueriesIfIdle,
    setOpenOrders,
    setPositions,
    upsertTradeHistory,
  ]);

  return {
    status,
    isConnected: status === 'connected',
  };
};
