import { useQuery } from "@tanstack/react-query";
import { OpenAPI } from "@/client";
import {
  ACTIVE_POSITIONS,
  EXCHANGE_ACCOUNTS,
  STRATEGIES,
} from "../data/constants";
import type { ActivePosition, ExchangeAccount, Strategy } from "../types/types";

const toNumber = (value: unknown): number => {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/[$,]/g, "");
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

const normalizeExchangeAccounts = (items: unknown): ExchangeAccount[] => {
  if (!Array.isArray(items)) return [];
  return items.map((item, index) => {
    const record = item as Record<string, unknown>;
    const id =
      (record.id as string | undefined) ||
      (record.exchange_slug as string | undefined) ||
      `exchange-${index}`;
    const name =
      (record.name as string | undefined) ||
      (record.exchange_name as string | undefined) ||
      id;
    return {
      id,
      name,
      status: (record.status as ExchangeAccount["status"]) ?? "disconnected",
      equity: toNumber(record.equity),
      uPnl: toNumber(record.uPnl ?? record.u_pnl),
      rPnl: toNumber(record.rPnl ?? record.r_pnl),
      pointsLabel: String(record.pointsLabel ?? record.points_label ?? ""),
      pointsValue: String(record.pointsValue ?? record.points_value ?? "0"),
      color: (record.color as string | undefined) ?? "text-text-muted",
      balance: String(record.balance ?? "$0.00"),
      apiKey: (record.apiKey as string | null | undefined) ?? (record.api_key as string | null | undefined),
      bias: (record.bias as ExchangeAccount["bias"]) ?? undefined,
      logoFile: (record.logoFile as string | undefined) ?? (record.logo_file as string | undefined),
    };
  });
};

const normalizeActivePositions = (items: unknown): ActivePosition[] => {
  if (!Array.isArray(items)) return [];
  return items.map((item, index) => {
    const record = item as Record<string, unknown>;
    return {
      id: String(record.id ?? `pos-${index}`),
      strategyId: String(record.strategyId ?? record.strategy_id ?? ""),
      size: String(record.size ?? "$0"),
      pnl: String(record.pnl ?? "$0"),
      delta: toNumber(record.delta),
      status: (record.status as ActivePosition["status"]) ?? "Running",
      venue: String(record.venue ?? ""),
    };
  });
};

const normalizeStrategies = (items: unknown): Strategy[] => {
  if (!Array.isArray(items)) return [];
  return items.map((item, index) => {
    const record = item as Record<string, unknown>;
    return {
      id: String(record.id ?? `strat-${index}`),
      title: String(record.title ?? ""),
      subtitle: String(record.subtitle ?? ""),
      venues: Array.isArray(record.venues) ? (record.venues as string[]) : [],
      type: (record.type as Strategy["type"]) ?? "MARKET_MAKING",
      riskLevel: (record.riskLevel as Strategy["riskLevel"]) ?? (record.risk_level as Strategy["riskLevel"]) ?? "LOW",
      minCapital: toNumber(record.minCapital ?? record.min_capital),
      estYield: String(record.estYield ?? record.est_yield ?? ""),
      description: String(record.description ?? ""),
      infraReq: (record.infraReq as Strategy["infraReq"]) ?? (record.infra_req as Strategy["infraReq"]) ?? "Global",
    };
  });
};

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
  const token =
    typeof OpenAPI.TOKEN === "function"
      ? await OpenAPI.TOKEN({ method: "GET", url: path })
      : OpenAPI.TOKEN;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
  if (!response.ok) {
    throw new Error(`Request failed with ${response.status}`);
  }
  return response.json() as Promise<T>;
};

export const useTerminalData = () => {
  const accountsQuery = useQuery<ExchangeAccount[], Error>({
    queryKey: ["terminal", "exchange-accounts"],
    queryFn: () => fetchWithAuth("/api/v1/exchanges/linked"),
    staleTime: 30_000,
  });

  const positionsQuery = useQuery<ActivePosition[], Error>({
    queryKey: ["terminal", "active-positions"],
    queryFn: () => fetchWithAuth("/api/v1/positions/active"),
    staleTime: 15_000,
  });

  const strategiesQuery = useQuery<Strategy[], Error>({
    queryKey: ["terminal", "strategy-templates"],
    queryFn: () => fetchWithAuth("/api/v1/strategy-templates"),
    staleTime: 60_000,
  });

  const normalizedAccounts = normalizeExchangeAccounts(accountsQuery.data);
  const normalizedPositions = normalizeActivePositions(positionsQuery.data);
  const normalizedStrategies = normalizeStrategies(strategiesQuery.data);

  return {
    exchangeAccounts:
      normalizedAccounts.length > 0 ? normalizedAccounts : EXCHANGE_ACCOUNTS,
    activePositions:
      normalizedPositions.length > 0 ? normalizedPositions : ACTIVE_POSITIONS,
    strategies:
      normalizedStrategies.length > 0 ? normalizedStrategies : STRATEGIES,
    isLoading:
      accountsQuery.isLoading ||
      positionsQuery.isLoading ||
      strategiesQuery.isLoading,
    errors: {
      accounts: accountsQuery.error,
      positions: positionsQuery.error,
      strategies: strategiesQuery.error,
    },
  };
};
