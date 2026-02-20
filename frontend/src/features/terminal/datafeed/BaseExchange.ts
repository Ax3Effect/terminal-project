import type { Bar, ExchangeConfig, Orderbook, SymbolInfo, Ticker } from "./types";

export type SubscriptionCallback<T> = (data: T) => void;

// Dedup in-flight GET requests by URL (shared across all connectors)
const inflightRequests = new Map<string, Promise<unknown>>();

export abstract class BaseExchange {
  protected config: ExchangeConfig;

  constructor(config: ExchangeConfig) {
    this.config = config;
  }

  public get name(): string {
    return this.config.name;
  }

  abstract getSymbols(): Promise<SymbolInfo[]>;
  abstract getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
    limit?: number,
  ): Promise<Bar[]>;
  abstract getOrderbook(symbol: string): Promise<Orderbook>;
  abstract getTicker(symbol: string): Promise<Ticker>;

  abstract subscribeCandles(
    symbol: string,
    resolution: string,
    onTick: SubscriptionCallback<Bar>,
  ): string;
  abstract subscribeOrderbook(
    symbol: string,
    onUpdate: SubscriptionCallback<Orderbook>,
  ): string;
  abstract subscribeTicker(
    symbol: string,
    onUpdate: SubscriptionCallback<Ticker>,
  ): string;
  abstract unsubscribe(uid: string): void;

  /** Returns a cached ticker synchronously if available from WS, or null */
  getCachedTicker(_symbol: string): Ticker | null {
    return null;
  }

  protected abstract mapResolutionToApi(resolution: string): string;

  protected async fetchJson<T>(url: string): Promise<T> {
    const inflight = inflightRequests.get(url);
    if (inflight) return inflight as Promise<T>;

    const promise = (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`HTTP Error: ${response.status} ${response.statusText}`);
        }
        return (await response.json()) as T;
      } catch (error) {
        console.error(`[${this.name}] Fetch Error:`, error);
        throw error;
      } finally {
        inflightRequests.delete(url);
      }
    })();

    inflightRequests.set(url, promise);
    return promise;
  }
}
