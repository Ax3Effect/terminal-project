import { useState, useEffect, useMemo } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  ReferenceLine,
} from 'recharts';
import { colors } from '../../styles/theme';
import { ExtendedDatafeed } from '../../datafeed/Datafeed';

interface SpreadChartProps {
  market: string;         // e.g. "HYPE-USD"
  exchangeA: { id: string; name: string };
  exchangeB: { id: string; name: string };
}

interface SpreadPoint {
  time: number;
  label: string;
  spread: number;
}

const SpreadChart = ({ market, exchangeA, exchangeB }: SpreadChartProps) => {
  const [data, setData] = useState<SpreadPoint[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchBars = async () => {
      const now = Math.floor(Date.now() / 1000);
      const from = now - 24 * 60 * 60; // 24h
      const resolution = '60';

      try {
        const [barsA, barsB] = await Promise.all([
          ExtendedDatafeed.getBarsForExchange(exchangeA.id, market, resolution, from, now),
          ExtendedDatafeed.getBarsForExchange(exchangeB.id, market, resolution, from, now),
        ]);

        if (cancelled) return;

        // Index B bars by time (rounded to minute)
        const bMap = new Map<number, number>();
        for (const b of barsB) {
          bMap.set(Math.round(b.time / 60000) * 60000, b.close);
        }

        const points: SpreadPoint[] = [];
        for (const a of barsA) {
          const key = Math.round(a.time / 60000) * 60000;
          const closeB = bMap.get(key);
          if (closeB !== undefined) {
            points.push({
              time: key,
              label: new Date(key).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              spread: a.close - closeB,
            });
          }
        }

        setData(points.sort((a, b) => a.time - b.time));
      } catch (e) {
        console.error('[SpreadChart] Failed to fetch bars', e);
      }
      if (!cancelled) setLoading(false);
    };

    fetchBars();
    return () => { cancelled = true; };
  }, [market, exchangeA.id, exchangeB.id]);

  const { avgSpread, minSpread, maxSpread } = useMemo(() => {
    if (!data.length) return { avgSpread: 0, minSpread: 0, maxSpread: 0 };
    const spreads = data.map(d => d.spread);
    const sum = spreads.reduce((s, v) => s + v, 0);
    return {
      avgSpread: sum / spreads.length,
      minSpread: Math.min(...spreads),
      maxSpread: Math.max(...spreads),
    };
  }, [data]);

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-3xs">
        Loading spread...
      </div>
    );
  }

  if (!data.length) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-3xs">
        No spread data
      </div>
    );
  }

  return (
    <div className="h-full flex">
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-center gap-2 px-3 pt-1.5 pb-0.5 shrink-0">
          <span className="text-3xs font-semibold text-text-muted">PRICE SPREAD</span>
          <span className="text-3xs text-text-muted">{exchangeA.name} - {exchangeB.name}</span>
        </div>
        <div className="flex-1 min-h-0">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data} margin={{ top: 4, right: 12, bottom: 4, left: 0 }}>
              <defs>
                <linearGradient id="spreadPos" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={colors.long.DEFAULT} stopOpacity={0.3} />
                  <stop offset="100%" stopColor={colors.long.DEFAULT} stopOpacity={0} />
                </linearGradient>
                <linearGradient id="spreadNeg" x1="0" y1="1" x2="0" y2="0">
                  <stop offset="0%" stopColor={colors.short.DEFAULT} stopOpacity={0.3} />
                  <stop offset="100%" stopColor={colors.short.DEFAULT} stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 9, fill: colors.text.muted }}
                tickLine={false}
                axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                interval="preserveStartEnd"
              />
              <YAxis
                tick={{ fontSize: 9, fill: colors.text.muted }}
                tickLine={false}
                axisLine={false}
                tickFormatter={(v: number) => `$${v.toFixed(2)}`}
                width={55}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: colors.bg.dropdown,
                  border: `1px solid ${colors.border.DEFAULT}`,
                  borderRadius: 8,
                  fontSize: 10,
                  fontFamily: 'Inter, sans-serif',
                }}
                labelStyle={{ color: colors.text.muted, marginBottom: 2 }}
                formatter={(value: number) => [`$${value.toFixed(4)}`, 'Spread']}
              />
              <ReferenceLine y={0} stroke="rgba(255,255,255,0.15)" strokeDasharray="3 3" />
              <Area
                type="monotone"
                dataKey="spread"
                stroke={colors.accent.yellow}
                strokeWidth={1}
                fill="url(#spreadPos)"
                fillOpacity={1}
                baseLine={0}
                connectNulls
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Stats */}
      <div className="w-[120px] shrink-0 border-l border-border flex flex-col px-2.5 py-1.5 gap-1 justify-center">
        <div className="flex justify-between text-3xs leading-tight">
          <span className="text-text-muted">Avg</span>
          <span className={`font-semibold tabular-nums ${avgSpread >= 0 ? 'text-long' : 'text-short'}`}>
            ${avgSpread.toFixed(4)}
          </span>
        </div>
        <div className="flex justify-between text-3xs leading-tight">
          <span className="text-text-muted">Min</span>
          <span className="text-text-primary font-medium tabular-nums">${minSpread.toFixed(4)}</span>
        </div>
        <div className="flex justify-between text-3xs leading-tight">
          <span className="text-text-muted">Max</span>
          <span className="text-text-primary font-medium tabular-nums">${maxSpread.toFixed(4)}</span>
        </div>
      </div>
    </div>
  );
};

export default SpreadChart;
