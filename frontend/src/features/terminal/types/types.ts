import { LucideIcon } from 'lucide-react';

export interface NavItem {
  id: string;
  label: string;
  icon: LucideIcon;
}

export interface InfraNode {
  region: string;
  name: string;
  latency: number; // ms
  status: 'optimal' | 'degraded' | 'critical';
  ip?: string;
}

export interface ExchangeAccount {
  id: string;
  name: string;
  status: 'connected' | 'disconnected';
  equity: number;
  uPnl: number; // Unrealized
  rPnl: number; // Realized
  pointsLabel: string; // e.g. "HL Points" or "Blast Gold"
  pointsValue: string;
  color: string;
  balance?: string; // Formatted balance display
  apiKey?: string | null; // API key for the exchange
  bias?: { side: 'LONG' | 'SHORT'; percentage: number }; // Position bias
  logoFile?: string; // Public path to logo
}

export interface Strategy {
  id: string;
  title: string;
  subtitle: string;
  venues: string[];
  type: 'BASIS' | 'FUNDING' | 'MARKET_MAKING' | 'JIT';
  riskLevel: 'LOW' | 'MED' | 'HIGH';
  minCapital: number;
  estYield: string; // e.g. "25% APR + Points"
  description: string;
  infraReq: 'Tokyo' | 'Virginia' | 'Global';
}

export interface ActivePosition {
  id: string;
  strategyId: string;
  size: string;
  pnl: string;
  delta: number; // Deviation from 0
  status: 'Running' | 'Rebalancing' | 'Halted';
  venue: string;
}

export interface Tier {
  name: string;
  minVol: string;
  kickback: number;
  perks: string[];
  color: string;
}

export interface InviteCode {
  code: string;
  status: 'active' | 'used';
  generatedAt: string;
}

export interface TerminalTab {
  id: string;
  exchangeId: string;
  credentialId: string | null;
  label: string;
}

export interface ExchangeCredential {
  id: string;
  exchange_slug: string;
  label: string | null;
  api_key_hint: string | null;
  wallet_address?: string | null;
}
