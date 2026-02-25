import { useMemo } from "react"
import { useQuery } from "@tanstack/react-query"
import { TVChartContainer } from "../TVChartContainer"
import { fetchWithAuth } from "../../utils/requestWithAuth"

interface SnapshotPosition {
  market: string
  side?: string
  size: number | string
  entry_price?: number | string
  mark_price?: number | string
  unrealized_pnl?: number | string
}

interface AccountSnapshot {
  ok: boolean
  positions?: SnapshotPosition[]
  reason?: string
  is_temporary?: boolean
}

interface BackendOrder {
  id: string
  market: string
  side?: string
  price?: number | string | null
  size?: number | string | null
  reduce_only?: boolean | null
  reduceOnly?: boolean | null
}

interface OrdersResponse {
  ok: boolean
  items?: BackendOrder[]
  reason?: string
}

interface GridPreviewLine {
  id: string
  price: number
  label: string
  color: 'long' | 'short' | 'sl' | 'tp'
}

interface TradeChartProps {
  activeExchange: { name: string }
  activeTicker: { pair?: string | null; price: string }
  credentialId?: string | null
  gridPreviewLines?: GridPreviewLine[]
  onGridLineMove?: (id: string, newPrice: number) => void
  onVisibleRangeGetter?: (getter: (() => { min: number; max: number } | null) | null) => void
  activeTickerB?: { pair?: string | null }
  arbitrageMode?: boolean
  arbitrageExchanges?: { name: string }[]
}

const TradeChart = ({ activeExchange, activeTicker, credentialId, gridPreviewLines, onGridLineMove, onVisibleRangeGetter, activeTickerB, arbitrageMode, arbitrageExchanges }: TradeChartProps) => {
  const pair =
    typeof activeTicker.pair === 'string' && activeTicker.pair.trim()
      ? activeTicker.pair
      : 'BTC-USD'
  const marketParam = pair.replace('/', '-').replace('-PERP', '')

  const snapshotQuery = useQuery<AccountSnapshot, Error>({
    queryKey: ['terminal', 'account-snapshot', credentialId],
    queryFn: async () => {
      const data = await fetchWithAuth<AccountSnapshot>(
        `/api/v1/accounts/${credentialId}/snapshot`,
        { credentials: 'include' }
      )
      if (!data.ok && data.is_temporary) {
        throw new Error(data.reason || 'snapshot_unavailable')
      }
      return data
    },
    enabled: Boolean(credentialId),
  })

  const openOrdersQuery = useQuery<OrdersResponse, Error>({
    queryKey: ['terminal', 'open-orders', credentialId, marketParam],
    queryFn: () =>
      fetchWithAuth(
        `/api/v1/accounts/${credentialId}/orders/open${marketParam ? `?market=${marketParam}` : ''}`,
        { credentials: 'include' }
      ),
    enabled: Boolean(credentialId),
  })

  const chartPositions = useMemo(() => {
    if (!snapshotQuery.data?.ok) return []
    return (snapshotQuery.data.positions || [])
      .filter((pos) => pos.market === marketParam)
      .map((pos, idx) => ({
        id: `${pos.market}-${idx}`,
        market: pos.market,
        side: pos.side || '',
        size: pos.size,
        entryPrice: pos.entry_price,
        unrealizedPnl: pos.unrealized_pnl,
      }))
  }, [snapshotQuery.data, marketParam])

  const chartOpenOrders = useMemo(() => {
    if (!openOrdersQuery.data?.ok) return []
    return (openOrdersQuery.data.items || [])
      .filter((order): order is NonNullable<typeof order> => Boolean(order && typeof order === 'object'))
      .filter((order) => (typeof order.market === 'string' ? order.market : '') === marketParam)
      .map((order) => ({
        id: order.id || `${marketParam}-order`,
        market: typeof order.market === 'string' ? order.market : marketParam,
        side: order.side || '',
        price: order.price,
        size: order.size,
        reduceOnly: order.reduce_only ?? order.reduceOnly ?? false,
      }))
  }, [openOrdersQuery.data, marketParam])

  return (
    <div className="flex-1 bg-card border border-none rounded-xl overflow-hidden relative group flex flex-col">
      <div className="flex-1 relative w-full h-full">
        <TVChartContainer
          activeExchange={activeExchange}
          activeTicker={activeTicker}
          openOrders={chartOpenOrders}
          positions={chartPositions}
          credentialId={credentialId}
          gridPreviewLines={gridPreviewLines}
          onGridLineMove={onGridLineMove}
          onVisibleRangeGetter={onVisibleRangeGetter}
          activeTickerB={activeTickerB}
          arbitrageMode={arbitrageMode}
          arbitrageExchanges={arbitrageExchanges}
        />
      </div>
    </div>
  )
}

export default TradeChart
