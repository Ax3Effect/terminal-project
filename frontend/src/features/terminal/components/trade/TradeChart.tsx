import { TVChartContainer } from "../TVChartContainer"

interface TradeChartProps {
  activeExchange: { name: string }
  activeTicker: { pair: string; price: string }
}

const TradeChart = ({ activeExchange, activeTicker }: TradeChartProps) => {
  return (
    <div className="flex-1 bg-bg-primary border border-border rounded-xl overflow-hidden relative group flex flex-col">
      <div className="flex-1 relative w-full h-full">
        <TVChartContainer activeExchange={activeExchange} activeTicker={activeTicker} />
      </div>
    </div>
  )
}

export default TradeChart
