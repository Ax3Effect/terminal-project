import { BaseExchange } from "../BaseExchange";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

const SYMBOL_MAP: Record<string, string> = {
  "BTC-USD": "BTCUSD-Perp",
  "ETH-USD": "ETHUSD-Perp",
  "HYPE-USD": "HYPEUSD-Perp",
};

interface UdfResponse {
  s: string;
  t: number[];
  c: number[];
  o: number[];
  h: number[];
  l: number[];
  v: number[];
}

export class EtherealConnector extends BaseExchange {
  protected mapResolutionToApi(resolution: string): string {
    return resolution;
  }

  async getSymbols(): Promise<SymbolInfo[]> {
    return [
      {
        symbol: "BTC-USD",
        full_name: `${this.name}:BTC-USD`,
        description: "Bitcoin / USD",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 2,
      },
      {
        symbol: "ETH-USD",
        full_name: `${this.name}:ETH-USD`,
        description: "Ethereum / USD",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 2,
      },
      {
        symbol: "HYPE-USD",
        full_name: `${this.name}:HYPE-USD`,
        description: "Hyperliquid / USD",
        pricePrecision: 4,
        minMove: 0.01,
        volumePrecision: 2,
      },
    ];
  }

  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
  ): Promise<Bar[]> {
    const mapped = SYMBOL_MAP[symbol] || symbol;
    const res = this.mapResolutionToApi(resolution);
    const url =
      `https://tradingview.ethereal.trade/v1/last-price/history` +
      `?symbol=${encodeURIComponent(mapped)}&resolution=${res}&from=${from}&to=${to}&countback=300`;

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
    return { symbol, asks: [], bids: [] };
  }

  async getTicker(symbol: string): Promise<Ticker> {
    return { symbol, lastPrice: 0 };
  }

  subscribeCandles(
    _symbol: string,
    _resolution: string,
    _onTick: (data: Bar) => void,
  ): string {
    return "ethereal-candle-stub";
  }

  subscribeOrderbook(
    _symbol: string,
    _onUpdate: (data: Orderbook) => void,
  ): string {
    return "ethereal-ob-stub";
  }

  subscribeTicker(
    _symbol: string,
    _onUpdate: (data: Ticker) => void,
  ): string {
    return "ethereal-ticker-stub";
  }

  unsubscribe(_uid: string): void {}
}
