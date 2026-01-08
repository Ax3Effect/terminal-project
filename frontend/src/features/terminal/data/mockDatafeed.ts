import { TICKER_DATA } from "./constants"
import type { Orderbook, Ticker } from "./marketTypes"

const subscribers = new Map<
  string,
  {
    intervalId: number
    type: "ticker" | "orderbook"
  }
>()

const basePrices = new Map(
  TICKER_DATA.map((ticker) => [
    ticker.pair,
    parseFloat(ticker.price.replace(/[$,]/g, "")),
  ]),
)

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max)

const randomBetween = (min: number, max: number) =>
  Math.random() * (max - min) + min

const getBasePrice = (pair: string) => {
  const base = basePrices.get(pair)
  if (base && !Number.isNaN(base)) {
    return base
  }

  return randomBetween(20, 90000)
}

const buildTicker = (symbol: string): Ticker => {
  const pair = symbol.replace("-", "/")
  const basePrice = getBasePrice(pair)
  const jitter = randomBetween(-0.004, 0.004)
  const lastPrice = basePrice * (1 + jitter)

  return {
    symbol,
    lastPrice,
    high24h: lastPrice * 1.015,
    low24h: lastPrice * 0.985,
    volume24h: randomBetween(120_000, 3_500_000),
    midPrice: lastPrice * (1 + randomBetween(-0.0005, 0.0005)),
  }
}

const buildOrderbook = (symbol: string): Orderbook => {
  const ticker = buildTicker(symbol)
  const mid = ticker.midPrice ?? ticker.lastPrice
  const asks = Array.from({ length: 20 }, (_, i) => {
    const price = mid + (i + 1) * randomBetween(0.5, 4)
    return {
      price,
      size: randomBetween(0.2, 3.8),
    }
  })
  const bids = Array.from({ length: 20 }, (_, i) => {
    const price = mid - (i + 1) * randomBetween(0.5, 4)
    return {
      price,
      size: randomBetween(0.2, 3.8),
    }
  })

  return {
    symbol,
    asks,
    bids,
    timestamp: Date.now(),
  }
}

const schedule = (id: string, type: "ticker" | "orderbook", fn: () => void) => {
  const intervalId = window.setInterval(fn, 1500)
  subscribers.set(id, { intervalId, type })
}

const unsubscribe = (_exchange: string, uid: string) => {
  const entry = subscribers.get(uid)
  if (!entry) {
    return
  }

  window.clearInterval(entry.intervalId)
  subscribers.delete(uid)
}

export const MockDatafeed = {
  subscribeTicker: (exchange: string, symbol: string, callback: (data: Ticker) => void) => {
    const uid = `${exchange}-${symbol}-ticker-${Math.random().toString(36).slice(2)}`
    schedule(uid, "ticker", () => callback(buildTicker(symbol)))
    callback(buildTicker(symbol))
    return uid
  },
  subscribeOrderbook: (
    exchange: string,
    symbol: string,
    callback: (data: Orderbook) => void,
  ) => {
    const uid = `${exchange}-${symbol}-orderbook-${Math.random().toString(36).slice(2)}`
    schedule(uid, "orderbook", () => callback(buildOrderbook(symbol)))
    callback(buildOrderbook(symbol))
    return uid
  },
  getMarketStats: async (_exchange: string, symbol: string) => {
    const ticker = buildTicker(symbol)
    const dailyChange = randomBetween(-0.8, 1.2)
    const fundingRate = clamp(randomBetween(-0.0004, 0.0007), -0.002, 0.002)

    return {
      marketStats: {
        dailyPriceChangePercentage: dailyChange,
        dailyVolume: ticker.volume24h ?? 0,
        openInterest: randomBetween(12_000_000, 185_000_000),
        fundingRate,
        indexPrice: ticker.lastPrice * (1 + randomBetween(-0.0002, 0.0002)),
        nextFundingRate: Date.now() + 60 * 60 * 1000,
      },
    }
  },
  unsubscribe,
}

export default MockDatafeed
