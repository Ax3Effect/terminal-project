import {
  Network,
  Crosshair,
  Briefcase,
  Activity,
  Lock,
  Cpu,
  TrendingUp,
  ArrowLeftRight,
  ShieldCheck,
  GitCompare,
  Magnet,
  Router,
  CandlestickChart
} from 'lucide-react';
import { NavItem, Strategy, InfraNode, ActivePosition, Tier, InviteCode, ExchangeAccount } from '../types/types';

export const NAV_ITEMS: NavItem[] = [
  { id: 'trade', label: 'Trade', icon: CandlestickChart },
  { id: 'funding', label: 'Funding', icon: TrendingUp },
  { id: 'factory', label: 'Execution', icon: Crosshair },
  { id: 'portfolio', label: 'Portfolio', icon: Briefcase },
  { id: 'agency', label: 'Agency', icon: Network },

];

export const INFRA_NODES: InfraNode[] = [
  {
    region: 'AWS ap-northeast-1',
    name: 'Tokyo Core',
    latency: 2,
    status: 'optimal',
    ip: '54.238.xxx.xxx'
  }
];

export const EXCHANGE_ACCOUNTS: ExchangeAccount[] = [
  {
    id: 'extended',
    name: 'Extended',
    status: 'connected',
    equity: 54200.5,
    uPnl: 1850.25,
    rPnl: 3200.0,
    pointsLabel: 'Extended Points',
    pointsValue: '1,450',
    color: 'text-emerald-400',
    balance: '$54,200.50',
    apiKey: 'ext_def9876543210xyz',
    bias: { side: 'SHORT', percentage: 42 },
    logoFile: '/exchanges/ExtendedTerminalLogoMini.png'
  },
  {
    id: 'variational-omni',
    name: 'Variational',
    status: 'connected',
    equity: 31850.75,
    uPnl: 640.1,
    rPnl: 980.0,
    pointsLabel: 'Omni Points',
    pointsValue: '820',
    color: 'text-sky-400',
    balance: '$31,850.75',
    apiKey: 'vox_main_72a9b01c',
    bias: { side: 'LONG', percentage: 58 },
    logoFile: '/exchanges/VariationalTerminalLogoMini.png'
  }
];

export const STRATEGIES: Strategy[] = [
  {
    id: 'grid',
    title: 'Grid Strategy',
    subtitle: 'Range-Bound Market Making',
    venues: ['Extended Exchange'],
    type: 'MARKET_MAKING',
    riskLevel: 'MED',
    minCapital: 50,
    estYield: 'Spread Capture',
    description: 'Places layered buy/sell orders inside a defined price range to capture micro-spreads while markets chop.',
    infraReq: 'Global'
  },
  {
    id: 'strat-01',
    title: 'Cross-Venue Basis',
    subtitle: 'Perp-Perp Arbitrage',
    venues: ['Extended Exchange', 'Variational Omni Exchange'],
    type: 'MARKET_MAKING',
    riskLevel: 'LOW',
    minCapital: 100,
    estYield: 'Variance Capture',
    description: 'Captures basis spread between identical assets on different venues. Long Venue A / Short Venue B to neutralize delta while farming points.',
    infraReq: 'Tokyo'
  },
  {
    id: 'strat-02',
    title: 'Omni Market Maker',
    subtitle: 'Latency-Optimized Quoting',
    venues: ['Extended Exchange', 'Variational Omni Exchange'],
    type: 'JIT',
    riskLevel: 'LOW',
    minCapital: 10,
    estYield: 'Maker Rebates + Points',
    description: 'Deploys adaptive quotes across both exchanges to optimize activity points while staying delta-neutral.',
    infraReq: 'Global'
  }
];

export const ACTIVE_POSITIONS: ActivePosition[] = [
  {
    id: 'pos-alpha',
    strategyId: 'strat-01',
    size: '$8,450',
    pnl: '+$124',
    delta: 0.02, // 0.02% deviation
    status: 'Running',
    venue: 'Variational Omni Exchange'
  },
  {
    id: 'pos-beta',
    strategyId: 'strat-01',
    size: '$8,442',
    pnl: '-$102',
    delta: -0.02,
    status: 'Running',
    venue: 'Extended Exchange'
  },
  {
    id: 'pos-gamma',
    strategyId: 'strat-02',
    size: '$2,500',
    pnl: '+$15',
    delta: 0.00,
    status: 'Rebalancing',
    venue: 'Extended Exchange'
  }
];

export const REFERRAL_TIERS: Tier[] = [
  { name: 'SQUAD I', minVol: '$0', kickback: 10, perks: ['Basic Routing'], color: 'text-text-secondary' },
  { name: 'SQUAD II', minVol: '$100k', kickback: 20, perks: ['Priority Execution', 'Zero Fees'], color: 'text-brand-400' },
  { name: 'SQUAD III', minVol: '$1M', kickback: 30, perks: ['Custom RPC', 'API Access'], color: 'text-yellow-400' }
];

export const MOCK_CODES: InviteCode[] = [
  { code: 'CENT-XM92-KL21', status: 'active', generatedAt: '2025-10-12' },
  { code: 'CENT-992A-MMX2', status: 'used', generatedAt: '2025-10-10' },
];

export interface TickerRow {
  pair: string;
  price: string;
  change: number;
  side: 'LONG' | 'SHORT';
  volume: string;
  funding: string;
  oi: string;
}

export const TICKER_DATA: TickerRow[] = [
  { pair: 'BTC/USD', price: '86,420.50', change: 2.4, side: 'LONG', volume: '2.8B', funding: '0.0089%', oi: '142M' },
  { pair: 'ETH/USD', price: '3,150.20', change: -1.2, side: 'SHORT', volume: '1.2B', funding: '0.0043%', oi: '68M' },
  { pair: 'SOL/USD', price: '145.80', change: 5.6, side: 'LONG', volume: '890M', funding: '0.0125%', oi: '34M' },
  { pair: 'HYPE/USD', price: '12.40', change: 12.4, side: 'LONG', volume: '420M', funding: '0.0201%', oi: '18M' },
  { pair: 'AVAX/USD', price: '35.60', change: -0.8, side: 'SHORT', volume: '340M', funding: '-0.0012%', oi: '22M' },
  { pair: 'SUI/USD', price: '1.85', change: 8.2, side: 'LONG', volume: '620M', funding: '0.0156%', oi: '28M' }
];

// Updated Value Props with Tech Icons
export const FEATURES = [
  {
    icon: GitCompare,
    title: 'Rate Arbitrage',
    description: 'Capture yield from funding rate differentials between venues without directional risk. The algorithm opens offsetting Long/Short positions to neutralize delta while collecting pure Cash & Carry returns.',
    highlight: 'FUNDING'
  },
  {
    icon: Magnet,
    title: 'Ecosystem Incentives',
    description: 'Maximize capture of native tokens and points. Our engine maintains optimized capital turnover to qualify you as an active liquidity provider across supported protocols.',
    highlight: 'YIELD'
  },
  {
    icon: Router,
    title: 'HFT Execution',
    description: 'Proprietary node infrastructure and optimized routing paths allow you to capture micro-spreads before the general market, minimizing slippage and maximizing ROI per trade.',
    highlight: 'LATENCY'
  }
];

export const WORKFLOW_STEPS = [
  {
    title: 'Scan',
    description: 'System monitors 10+ Perp DEXs in real-time, identifying spreads and arbitrage opportunities.',
    icon: Activity
  },
  {
    title: 'Execute (TWAP)',
    description: 'Large orders are split into micro-transactions via Time-Weighted Average Price algorithms to minimize impact.',
    icon: Cpu
  },
  {
    title: 'Hedge',
    description: 'Instant opening of counter-positions on secondary venues (e.g., Extended Exchange or Variational Omni Exchange) to maintain neutrality.',
    icon: ShieldCheck
  },
  {
    title: 'Rebalance',
    description: 'Automatic margin management to protect against liquidation risks during high volatility.',
    icon: ArrowLeftRight
  }
];

export const FAQ_ITEMS = [
  {
    question: "How safe is this architecture?",
    answer: "We utilize a Market Neutral strategy. Your portfolio is not exposed to the price direction of Bitcoin or Ethereum. Returns are generated strictly from market inefficiencies and protocol rewards."
  },
  {
    question: "Which exchanges are supported?",
    answer: "We currently support Extended Exchange and Variational Omni Exchange, with additional venues planned after stability milestones."
  },
  {
    question: "What is the expected yield?",
    answer: "Yield consists of three components: Funding APR (10-30%) + Spread Arbitrage + Ecosystem Allocations (Points/Airdrops). Historically, this creates an asymmetric upside for early adopters."
  }
];

export const PLATFORMS = [
  {
    name: 'Extended Exchange',
    logoColor: 'text-emerald-400',
    description: 'Core perp venue with deep liquidity incentives.',
    points: 'Extended Points',
    fee: 'Maker Rebates'
  },
  {
    name: 'Variational Omni Exchange',
    logoColor: 'text-sky-400',
    description: 'Omni-venue routing with native activity points.',
    points: 'Omni Points',
    fee: 'Tiered Maker'
  },
  {
    name: 'Unified Execution',
    logoColor: 'text-white',
    description: 'Cross-venue execution layer for smart order routing.',
    points: 'Activity Multipliers',
    fee: 'Dynamic'
  }
];

export const STATS = [
  { value: '$0.00B', label: 'Volume Total', sub: 'Cumulative' },
  { value: '15ms', label: 'Avg Latency', sub: 'Global Execution' },
  { value: 'TBD', label: 'Incentives Captured', sub: 'Live Tracking' }
];

export const CAPABILITIES = [
  {
    icon: Activity,
    title: 'Smart Routing',
    description: 'Algorithmically find the best price across all connected liquidity sources.'
  },
  {
    icon: Network,
    title: 'Funding Arbitrage',
    description: 'Automatically shift positions to venues paying the highest funding rates.'
  },
  {
    icon: Lock,
    title: 'Self-Custody',
    description: 'Funds never leave your control. We just route the transactions.'
  }
];

export const RESEARCH_DATA = [
  {
    id: 'R-2025-001',
    category: 'ALPHA',
    date: 'Oct 15, 2025',
    title: 'Cross-Venue Liquidity Analysis',
    readTime: '6 min',
    author: 'Research Team',
    content: (
      <>
        <p className="mb-4">
          Analysis of slippage impact on retail orders &gt;$10k across Extended Exchange and Variational Omni Exchange.
        </p>
        <p>
          Our findings suggest splitting orders reduces net cost basis by an average of 12bps.
        </p>
      </>
    )
  },
  {
    id: 'R-2025-002',
    category: 'MACRO',
    date: 'Oct 10, 2025',
    title: 'Funding Rate Cycles',
    readTime: '8 min',
    author: 'Macro Desk',
    content: (
      <>
        <p className="mb-4">
          Optimizing entry timing based on 8-hour funding epochs.
        </p>
      </>
    )
  }
];
