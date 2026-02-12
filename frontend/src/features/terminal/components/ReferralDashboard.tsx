import { useState, useMemo } from 'react';
import { Copy, Check, Users, Plus } from 'lucide-react';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardAction,
  CardContent,
} from '@/components/ui/card';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import type { InviteCode } from '../types/types';

// ── Mock data (replace with API calls when backend is ready) ────────────────

const EARNINGS_RATE = 20;

const MOCK_INVITE_CODES: InviteCode[] = [
  { code: 'CENT-A1B2C3', status: 'active', generatedAt: '2025-12-01' },
  { code: 'CENT-D4E5F6', status: 'active', generatedAt: '2026-01-15' },
  { code: 'CENT-G7H8I9', status: 'used', generatedAt: '2025-11-10' },
];

interface Referral {
  id: string;
  username: string;
  joinedAt: string;
  volume30d: number;
  status: 'active' | 'inactive';
}

const MOCK_REFERRALS: Referral[] = [
  { id: '1', username: 'trader_alpha', joinedAt: '2025-12-05', volume30d: 2_340_000, status: 'active' },
  { id: '2', username: 'degen_mike', joinedAt: '2026-01-02', volume30d: 870_000, status: 'active' },
  { id: '3', username: 'whale_99', joinedAt: '2026-01-20', volume30d: 1_020_000, status: 'active' },
  { id: '4', username: 'paper_hands', joinedAt: '2025-11-18', volume30d: 0, status: 'inactive' },
];

// ── Helpers ─────────────────────────────────────────────────────────────────

const formatVolume = (v: number): string => {
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
};

// ── Component ───────────────────────────────────────────────────────────────

const ReferralDashboard = () => {
  const [copiedText, copy] = useCopyToClipboard();
  const [inviteCodes] = useState<InviteCode[]>(MOCK_INVITE_CODES);
  const [referrals] = useState<Referral[]>(MOCK_REFERRALS);

  const totalVolume = useMemo(
    () => referrals.reduce((sum, r) => sum + r.volume30d, 0),
    [referrals],
  );

  return (
    <div className="page-container-padded">
      <div className="max-w-5xl mx-auto">
        {/* Header */}
        <div className="mb-8">
          <h2 className="page-title">Referrals</h2>
          <p className="page-subtitle">
            Invite traders and earn 20% of the protocol fees they generate.
          </p>
        </div>

        {/* Stats Row */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-8">
          {/* Earnings Rate */}
          <Card>
            <CardHeader>
              <CardTitle className="text-sm text-muted-foreground">Your Earnings Rate</CardTitle>
            </CardHeader>
            <CardContent>
              <span className="text-2xl font-bold text-primary">{EARNINGS_RATE}%</span>
              <span className="ml-2 text-sm text-muted-foreground">of referral fees</span>
            </CardContent>
          </Card>

          {/* Total Volume */}
          <Card>
            <CardHeader>
              <CardTitle className="text-sm text-muted-foreground">Total Referral Volume</CardTitle>
            </CardHeader>
            <CardContent>
              <span className="text-2xl font-bold">{formatVolume(totalVolume)}</span>
            </CardContent>
          </Card>
        </div>

        {/* Invite Codes */}
        <Card className="mb-8">
          <CardHeader>
            <CardTitle>Invite Codes</CardTitle>
            <CardAction>
              <Button variant="outline" size="sm">
                <Plus className="h-4 w-4 mr-1" />
                Generate
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {inviteCodes.length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">
                No invite codes yet. Generate one to get started.
              </div>
            ) : (
              <div className="space-y-3">
                {inviteCodes
                  .filter((invite) => invite.status === 'active')
                  .map((invite) => (
                    <div
                      key={invite.code}
                      className="flex items-center justify-between rounded-lg border px-4 py-3"
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="text-sm font-mono">
                          {invite.code}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          Generated {invite.generatedAt}
                        </span>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => copy(invite.code)}
                      >
                        {copiedText === invite.code ? (
                          <Check className="h-3.5 w-3.5 mr-1 text-primary" />
                        ) : (
                          <Copy className="h-3.5 w-3.5 mr-1" />
                        )}
                        Copy
                      </Button>
                    </div>
                  ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Referrals Table */}
        <Card>
          <CardHeader>
            <CardTitle>Your Referrals</CardTitle>
            <CardDescription>{referrals.length} traders referred</CardDescription>
          </CardHeader>
          <CardContent>
            {referrals.length === 0 ? (
              <div className="py-12 text-center">
                <Users className="h-10 w-10 mx-auto mb-3 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">
                  No referrals yet. Share your invite codes to start earning.
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Trader</TableHead>
                    <TableHead>Joined</TableHead>
                    <TableHead className="text-right">30d Volume</TableHead>
                    <TableHead className="text-right">Your Earnings</TableHead>
                    <TableHead className="text-right">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {referrals.map((r) => {
                    const earnings = r.volume30d * 0.0005 * (EARNINGS_RATE / 100);
                    return (
                      <TableRow key={r.id}>
                        <TableCell className="font-medium">{r.username}</TableCell>
                        <TableCell className="text-muted-foreground">{r.joinedAt}</TableCell>
                        <TableCell className="text-right">{formatVolume(r.volume30d)}</TableCell>
                        <TableCell className="text-right">{formatVolume(earnings)}</TableCell>
                        <TableCell className="text-right">
                          {r.status === 'active' ? (
                            <Badge>Active</Badge>
                          ) : (
                            <Badge variant="secondary">Inactive</Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default ReferralDashboard;
