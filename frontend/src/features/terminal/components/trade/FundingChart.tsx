import { useState, useEffect, useMemo } from 'react';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from 'recharts';
import { colors } from '../../styles/theme';

const EXTENDED_API = '/api/proxy/extended';
const ETHEREAL_BACKEND_BASE = `${(import.meta.env.VITE_API_URL?.replace(/\/$/, '') || '')}/api/v1/exchanges/ethereal`;

/** Cached product-id map with TTL (5 minutes) */
let _etherealProductCache: Record<string, string> | null = null;
let _etherealProductCacheTime = 0;
const PRODUCT_CACHE_TTL = 5 * 60 * 1000;

async function getEtherealProductId(market: string): Promise<string | null> {
  const now = Date.now();
  if (_etherealProductCache && now - _etherealProductCacheTime < PRODUCT_CACHE_TTL) {
    return _etherealProductCache[market] ?? null;
  }
  try {
    const res = await fetch(`${ETHEREAL_BACKEND_BASE}/markets`);
    const json = await res.json();
    const map: Record<string, string> = {};
    if (Array.isArray(json.items)) {
      for (const item of json.items) {
        const base = (item.base_asset ?? '').toUpperCase();
        const quote = (item.quote_asset ?? 'USD').toUpperCase();
        const canonical = `${base}-${quote}`;
        const pid = item.raw?.id;
        if (pid) map[canonical] = pid;
      }
    }
    _etherealProductCache = map;
    _etherealProductCacheTime = Date.now();
    return map[market] ?? null;
  } catch {
    return null;
  }
}

type RangeDays = 1 | 7 | 30;

const ETHEREAL_RANGE_MAP: Record<RangeDays, string> = {
  1: 'DAY',
  7: 'WEEK',
  30: 'MONTH',
};

interface FundingPoint {
  time: number;
  label: string;
  exchangeA?: number;
  exchangeB?: number;
}

interface FundingChartProps {
  market: string;
  exchangeA: { id: string; name: string };
  exchangeB: { id: string; name: string };
}

async function fetchExtendedFunding(market: string, start: number, end: number) {
  const url = `${EXTENDED_API}/info/${market}/funding?startTime=${start}&endTime=${end}`;
  const res = await fetch(url);
  const json = await res.json();
  if (json.status !== 'OK' || !Array.isArray(json.data)) return [];
  return json.data.map((d: { T: number; f: string }) => ({
    time: d.T,
    rate: parseFloat(d.f),
  }));
}

async function fetchEtherealFunding(productId: string, range: string) {
  const all: { time: number; rate: number }[] = [];
  let cursor: string | null = null;

  for (;;) {
    let url = `https://api.ethereal.trade/v1/funding?productId=${productId}&range=${range}&orderBy=createdAt&order=asc&limit=200`;
    if (cursor) url += `&cursor=${cursor}`;

    const res = await fetch(url);
    const json = await res.json();
    if (!Array.isArray(json.data)) break;

    for (const d of json.data) {
      all.push({ time: d.createdAt, rate: parseFloat(d.fundingRate1h) });
    }

    if (json.hasNext && json.nextCursor) {
      cursor = json.nextCursor;
    } else {
      break;
    }
  }

  return all;
}

// --- Stats helpers ---
function calcStats(data: { rate: number }[]) {
  if (!data.length) return { avg1h: 0, apr: 0, totalAccrued: 0 };
  const sum = data.reduce((s, d) => s + d.rate, 0);
  const avg1h = sum / data.length; // average hourly rate (raw, e.g. 0.00001)
  const apr = avg1h * 24 * 365 * 100; // annualized %
  const totalAccrued = sum; // sum of all hourly rates over the period (raw)
  return { avg1h, apr, totalAccrued };
}

const FundingChart = ({ market, exchangeA, exchangeB }: FundingChartProps) => {
  const [dataA, setDataA] = useState<{ time: number; rate: number }[]>([]);
  const [dataB, setDataB] = useState<{ time: number; rate: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [rangeDays, setRangeDays] = useState<RangeDays>(1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchAll = async () => {
      const now = Date.now();
      const start = now - rangeDays * 24 * 60 * 60 * 1000;
      const etherealRange = ETHEREAL_RANGE_MAP[rangeDays];

      const promises: Promise<void>[] = [];

      if (exchangeA.id === 'extended') {
        promises.push(
          fetchExtendedFunding(market, start, now).then((d) => { if (!cancelled) setDataA(d); })
        );
      } else if (exchangeA.id === 'ethereal') {
        promises.push(
          getEtherealProductId(market).then((pid) => {
            if (pid) return fetchEtherealFunding(pid, etherealRange).then((d) => { if (!cancelled) setDataA(d); });
          })
        );
      }

      if (exchangeB.id === 'extended') {
        promises.push(
          fetchExtendedFunding(market, start, now).then((d) => { if (!cancelled) setDataB(d); })
        );
      } else if (exchangeB.id === 'ethereal') {
        promises.push(
          getEtherealProductId(market).then((pid) => {
            if (pid) return fetchEtherealFunding(pid, etherealRange).then((d) => { if (!cancelled) setDataB(d); });
          })
        );
      }

      await Promise.allSettled(promises);
      if (!cancelled) setLoading(false);
    };

    fetchAll();
    return () => { cancelled = true; };
  }, [market, exchangeA.id, exchangeB.id, rangeDays]);

  const merged = useMemo(() => {
    const roundHour = (ms: number) => Math.round(ms / 3600000) * 3600000;
    const map = new Map<number, FundingPoint>();

    const formatLabel = (ms: number) => {
      if (rangeDays === 1) {
        return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }
      return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    };

    for (const d of dataA) {
      const key = roundHour(d.time);
      const existing = map.get(key) || { time: key, label: formatLabel(key) };
      existing.exchangeA = d.rate * 100;
      map.set(key, existing);
    }

    for (const d of dataB) {
      const key = roundHour(d.time);
      const existing = map.get(key) || { time: key, label: formatLabel(key) };
      existing.exchangeB = d.rate * 100;
      map.set(key, existing);
    }

    return [...map.values()].sort((a, b) => a.time - b.time);
  }, [dataA, dataB, rangeDays]);

  const statsA = useMemo(() => calcStats(dataA), [dataA]);
  const statsB = useMemo(() => calcStats(dataB), [dataB]);

  // Backtest: long on cheaper funding exchange, short on expensive one
  // Net earned = sum(rateHigh - rateLow) per hour * notional
  const backtest = useMemo(() => {
    const notional = 1000;
    // Total funding earned/paid = sum of rates * notional per side
    // Arb strategy: short on exchange with higher avg rate (collect), long on lower (pay)
    // Net per hour = |avgA - avgB| but actually use total accrued for precision
    const earnedA = statsA.totalAccrued * notional; // funding collected if short on A
    const earnedB = statsB.totalAccrued * notional;
    // Best arb: short on whichever has higher total, long on the other
    const netPnl = Math.abs(earnedA - earnedB);
    const netApr = Math.abs(statsA.apr - statsB.apr);
    return { notional, netPnl, netApr };
  }, [statsA, statsB]);

  const rangeButtons: { label: string; value: RangeDays }[] = [
    { label: '1D', value: 1 },
    { label: '7D', value: 7 },
    { label: '30D', value: 30 },
  ];

  const fmtApr = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  const fmtUsd = (v: number) => (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toFixed(2);

  return (
    <div className="h-full flex">
      {/* Left: Chart */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Header row */}
        <div className="flex items-center gap-1 px-3 pt-2 pb-1 shrink-0">
          <span className="text-2xs font-semibold text-muted-foreground mr-2">FUNDING RATE</span>
          {rangeButtons.map((btn) => (
            <button
              key={btn.value}
              onClick={() => setRangeDays(btn.value)}
              className={`px-2 py-0.5 rounded text-2xs font-semibold transition-colors ${
                rangeDays === btn.value
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {btn.label}
            </button>
          ))}
        </div>

        {/* Chart */}
        <div className="flex-1 min-h-0">
          {loading ? (
            <div className="h-full flex items-center justify-center text-muted-foreground text-xs">
              Loading funding data...
            </div>
          ) : !merged.length ? (
            <div className="h-full flex items-center justify-center text-muted-foreground text-xs">
              No funding data available
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={merged} margin={{ top: 4, right: 12, bottom: 4, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 10, fill: colors.text.muted }}
                  tickLine={false}
                  axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                  interval="preserveStartEnd"
                />
                <YAxis
                  tick={{ fontSize: 10, fill: colors.text.muted }}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(v: number) => `${v.toFixed(4)}%`}
                  width={70}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: colors.bg.dropdown,
                    border: `1px solid ${colors.border.DEFAULT}`,
                    borderRadius: 8,
                    fontSize: 11,
                    fontFamily: 'Inter, sans-serif',
                  }}
                  labelStyle={{ color: colors.text.muted, marginBottom: 4 }}
                  formatter={(value: number, name: string) => [
                    `${value.toFixed(6)}% (${(value * 24 * 365).toFixed(2)}% APR)`,
                    name,
                  ]}
                />
                <Legend
                  wrapperStyle={{ fontSize: 11, fontFamily: 'Inter, sans-serif' }}
                />
                <Line
                  type="monotone"
                  dataKey="exchangeA"
                  name={exchangeA.name}
                  stroke={colors.long.DEFAULT}
                  dot={false}
                  strokeWidth={1.5}
                  connectNulls
                />
                <Line
                  type="monotone"
                  dataKey="exchangeB"
                  name={exchangeB.name}
                  stroke={colors.accent.yellow}
                  dot={false}
                  strokeWidth={1.5}
                  connectNulls
                />
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      {/* Right: Stats & Backtester */}
      <div className="w-[170px] shrink-0 border-l border-border flex flex-col px-2.5 py-1.5 gap-1.5 overflow-y-auto">
        {[
          { name: exchangeA.name, color: colors.long.DEFAULT, stats: statsA },
          { name: exchangeB.name, color: colors.accent.yellow, stats: statsB },
        ].map((ex) => (
          <div key={ex.name}>
            <div className="text-3xs font-semibold text-muted-foreground mb-0.5 flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: ex.color }} />
              {ex.name}
            </div>
            <div className="flex justify-between text-3xs leading-tight">
              <span className="text-muted-foreground">Avg APR</span>
              <span className={`font-semibold tabular-nums ${ex.stats.apr >= 0 ? 'text-long' : 'text-short'}`}>{fmtApr(ex.stats.apr)}</span>
            </div>
          </div>
        ))}

        <div className="h-px bg-border" />

        <div>
          <div className="text-3xs font-bold text-muted-foreground mb-0.5">BACKTEST ${backtest.notional}</div>
          <div className="flex justify-between text-3xs leading-tight">
            <span className="text-muted-foreground">Net PnL</span>
            <span className={`font-semibold tabular-nums ${backtest.netPnl >= 0 ? 'text-long' : 'text-short'}`}>{fmtUsd(backtest.netPnl)}</span>
          </div>
          <div className="flex justify-between text-3xs leading-tight">
            <span className="text-muted-foreground">Net APR</span>
            <span className={`font-semibold tabular-nums ${backtest.netApr >= 0 ? 'text-long' : 'text-short'}`}>{fmtApr(backtest.netApr)}</span>
          </div>
          <div className="text-3xs text-muted-foreground mt-0.5 leading-tight">Short high, long low</div>
        </div>
      </div>
    </div>
  );
};

export default FundingChart;
