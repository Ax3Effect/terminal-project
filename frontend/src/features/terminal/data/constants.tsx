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
import { NavItem, InfraNode, Tier, ExchangeAccount } from '../types/types';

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
  },
  {
    id: 'ethereal',
    name: 'Ethereal',
    status: 'connected',
    equity: 0,
    uPnl: 0,
    rPnl: 0,
    pointsLabel: 'Ethereal Points',
    pointsValue: '0',
    color: 'text-purple-400',
    balance: '$0.00',
    apiKey: null,
    bias: { side: 'LONG', percentage: 50 },
    logoFile: '/exchanges/etherealTerminalLogoMini.jpg'
  },
  {
    id: 'hype',
    name: 'Hype',
    status: 'connected',
    equity: 0,
    uPnl: 0,
    rPnl: 0,
    pointsLabel: 'Hype Points',
    pointsValue: '0',
    color: 'text-green-400',
    balance: '$0.00',
    apiKey: null,
    bias: { side: 'LONG', percentage: 50 },
    logoFile: '/exchanges/hypeTerminalLogoMini.png'
  }
];

export const REFERRAL_TIERS: Tier[] = [
  { name: 'SQUAD I', minVol: '$0', kickback: 10, perks: ['Basic Routing'], color: 'text-text-secondary' },
  { name: 'SQUAD II', minVol: '$100k', kickback: 20, perks: ['Priority Execution', 'Zero Fees'], color: 'text-brand-400' },
  { name: 'SQUAD III', minVol: '$1M', kickback: 30, perks: ['Custom RPC', 'API Access'], color: 'text-yellow-400' }
];

export interface TickerRow {
  pair: string;
  price: string;
  change: number;
  side: 'LONG' | 'SHORT';
  volume: string;
  funding: string;
  oi: string;
  leverage?: number;
}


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
    description: 'Instant opening of counter-positions on secondary venues (e.g., Extended or Variational) to maintain neutrality.',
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
    answer: "We currently support Extended and Variational, with additional venues planned after stability milestones."
  },
  {
    question: "What is the expected yield?",
    answer: "Yield consists of three components: Funding APR (10-30%) + Spread Arbitrage + Ecosystem Allocations (Points/Airdrops). Historically, this creates an asymmetric upside for early adopters."
  }
];

export const PLATFORMS = [
  {
    name: 'Extended',
    logoColor: 'text-emerald-400',
    description: 'Core perp venue with deep liquidity incentives.',
    points: 'Extended Points',
    fee: 'Maker Rebates'
  },
  {
    name: 'Variational',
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
          Analysis of slippage impact on retail orders &gt;$10k across Extended and Variational.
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
