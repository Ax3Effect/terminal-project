import { useMemo } from "react"
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

interface TVChartContainerProps {
  activeExchange: { name: string }
  activeTicker: { pair: string; price: string }
}

const buildSeries = (price: number) => {
  const base = price || 1000
  return Array.from({ length: 48 }, (_, i) => {
    const drift = Math.sin(i / 4) * base * 0.002
    const noise = (Math.random() - 0.5) * base * 0.004
    return {
      time: `${String(i).padStart(2, "0")}:00`,
      price: base + drift + noise,
    }
  })
}

export const TVChartContainer = ({ activeExchange, activeTicker }: TVChartContainerProps) => {
  const series = useMemo(() => {
    const numericPrice = parseFloat(activeTicker.price.replace(/[$,]/g, ""))
    return buildSeries(Number.isFinite(numericPrice) ? numericPrice : 1000)
  }, [activeTicker.price, activeExchange.name])

  return (
    <div className="h-full w-full">
      <div className="flex items-center justify-between border-b border-border px-4 py-2 text-xs text-text-muted">
        <div className="font-mono">{activeExchange.name}</div>
        <div className="font-mono">{activeTicker.pair} synthetic feed</div>
      </div>
      <div className="h-[calc(100%-40px)]">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={series} margin={{ left: 0, right: 12, top: 10, bottom: 0 }}>
            <defs>
              <linearGradient id="terminalPrice" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#22c55e" stopOpacity={0.35} />
                <stop offset="100%" stopColor="#22c55e" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="rgba(255,255,255,0.05)" vertical={false} />
            <XAxis
              dataKey="time"
              tick={{ fontSize: 10, fill: "#6b7280" }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              tick={{ fontSize: 10, fill: "#6b7280" }}
              axisLine={false}
              tickLine={false}
              domain={[(min: number) => min * 0.995, (max: number) => max * 1.005]}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: "rgba(12,12,12,0.95)",
                border: "1px solid rgba(255,255,255,0.1)",
                fontSize: "12px",
              }}
              labelStyle={{ color: "#6b7280" }}
            />
            <Area
              type="monotone"
              dataKey="price"
              stroke="#22c55e"
              strokeWidth={2}
              fill="url(#terminalPrice)"
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
