import { BaseExchange, type SubscriptionCallback } from "../BaseExchange";
import type { Bar, Orderbook, SymbolInfo, Ticker } from "../types";

export class BinanceConnector extends BaseExchange {
  protected mapResolutionToApi(resolution: string): string {
    const map: Record<string, string> = {
      "1": "1m",
      "3": "3m",
      "5": "5m",
      "15": "15m",
      "30": "30m",
      "60": "1h",
      "120": "2h",
      "240": "4h",
      "1D": "1d",
      "1W": "1w",
      "1M": "1M",
    };
    return map[resolution] || "1h";
  }

  async getSymbols(): Promise<SymbolInfo[]> {
    return [
      {
        symbol: "BTCUSDT",
        full_name: "Binance:BTCUSDT",
        description: "Bitcoin / USDT",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 3,
      },
      {
        symbol: "ETHUSDT",
        full_name: "Binance:ETHUSDT",
        description: "Ethereum / USDT",
        pricePrecision: 2,
        minMove: 1,
        volumePrecision: 3,
      },
    ];
  }

  async getBars(
    symbol: string,
    resolution: string,
    from: number,
    to: number,
    limit?: number,
  ): Promise<Bar[]> {
    const interval = this.mapResolutionToApi(resolution);
    const startTime = from * 1000;
    const endTime = to * 1000;
    const barsLimit = limit ?? 1000;

    const binanceSymbol = symbol
      .replace("-", "")
      .replace(":", "")
      .replace(this.name, "");

    const url = `${this.config.apiUrl}/klines?symbol=${binanceSymbol}&interval=${interval}&startTime=${startTime}&endTime=${endTime}&limit=${barsLimit}`;

    try {
      const data = await this.fetchJson<any[]>(url);
      if (!Array.isArray(data)) return [];

      return data.map((k: any) => ({
        time: k[0],
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5]),
      }));
    } catch (error) {
      console.warn(`[${this.name}] Failed to fetch bars:`, error);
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
    symbol: string,
    resolution: string,
    onTick: SubscriptionCallback<Bar>,
  ): string {
    void symbol;
    void resolution;
    void onTick;
    return "mock_uid";
  }

  subscribeOrderbook(
    symbol: string,
    onUpdate: SubscriptionCallback<Orderbook>,
  ): string {
    void symbol;
    void onUpdate;
    return "mock_uid";
  }

  subscribeTicker(
    symbol: string,
    onUpdate: SubscriptionCallback<Ticker>,
  ): string {
    void symbol;
    void onUpdate;
    return "mock_uid";
  }

  unsubscribe(uid: string): void {
    void uid;
  }
}
