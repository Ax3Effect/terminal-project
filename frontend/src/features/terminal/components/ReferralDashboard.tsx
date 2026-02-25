import { useMemo, useState } from "react"
import { Check, Copy, Users } from "lucide-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import { fetchWithAuth } from "../utils/requestWithAuth"

interface ReferredUser {
  indicator: string
  referred_at: string | null
}

interface ReferralMeResponse {
  referral_code: string | null
  can_set_referral_code: boolean
  referred_users: ReferredUser[]
}

const REFERRAL_CODE_RE = /^[A-Z0-9_-]{4,24}$/

const normalizeCode = (value: string): string => value.trim().toUpperCase()

const formatDate = (iso: string | null): string => {
  if (!iso) return "N/A"
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return "N/A"
  return dt.toLocaleDateString()
}

const ReferralDashboard = () => {
  const queryClient = useQueryClient()
  const [copiedText, copy] = useCopyToClipboard()
  const [draftCode, setDraftCode] = useState("")
  const [formError, setFormError] = useState<string | null>(null)

  const referralQuery = useQuery({
    queryKey: ["referrals", "me"],
    queryFn: () => fetchWithAuth<ReferralMeResponse>("/api/v1/referrals/me"),
  })

  const setCodeMutation = useMutation({
    mutationFn: (code: string) =>
      fetchWithAuth<ReferralMeResponse>("/api/v1/referrals/code", {
        method: "POST",
        body: { code },
      }),
    onSuccess: (data) => {
      setFormError(null)
      setDraftCode(data.referral_code ?? "")
      queryClient.setQueryData(["referrals", "me"], data)
      queryClient.invalidateQueries({ queryKey: ["referrals", "me"] })
    },
    onError: (error: unknown) => {
      setFormError(
        error instanceof Error ? error.message : "Failed to save referral code",
      )
    },
  })

  const data = referralQuery.data
  const referralCode = data?.referral_code ?? null
  const canSetCode = Boolean(data?.can_set_referral_code)
  const referredUsers = data?.referred_users ?? []
  const origin =
    typeof window !== "undefined" ? window.location.origin : ""
  const referralLink = referralCode
    ? `${origin}/?via=${encodeURIComponent(referralCode)}`
    : null

  const totalReferrals = useMemo(() => referredUsers.length, [referredUsers])

  const onSubmitCode = () => {
    const normalized = normalizeCode(draftCode)
    if (!REFERRAL_CODE_RE.test(normalized)) {
      setFormError("Code must be 4-24 chars using letters, numbers, - or _")
      return
    }
    setCodeMutation.mutate(normalized)
  }

  return (
    <div className="page-container-padded">
      <div className="max-w-5xl mx-auto">
        <div className="mb-8">
          <h2 className="page-title">Referrals</h2>
          <p className="page-subtitle">
            Share your referral link and track who joined through your code.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-8">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm text-muted-foreground">
                Your Referral Code
              </CardTitle>
            </CardHeader>
            <CardContent>
              {referralCode ? (
                <span className="text-2xl font-mono font-semibold">{referralCode}</span>
              ) : (
                <span className="text-sm text-muted-foreground">
                  Set once to activate your referral link
                </span>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm text-muted-foreground">
                Referred Users
              </CardTitle>
            </CardHeader>
            <CardContent>
              <span className="text-2xl font-semibold">{totalReferrals}</span>
            </CardContent>
          </Card>
        </div>

        <Card className="mb-8">
          <CardHeader>
            <CardTitle>Referral Link</CardTitle>
            <CardDescription>
              {canSetCode
                ? "Choose a custom referral code. You can set it only once."
                : "Copy and share your referral link."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {referralQuery.isLoading ? (
              <div className="text-sm text-muted-foreground">Loading referral data...</div>
            ) : canSetCode ? (
              <div className="space-y-3">
                <Input
                  value={draftCode}
                  onChange={(event) => setDraftCode(event.target.value)}
                  placeholder="Enter referral code (e.g. CENT_001)"
                  maxLength={24}
                />
                {formError ? (
                  <div className="text-sm text-destructive">{formError}</div>
                ) : null}
                <Button onClick={onSubmitCode} disabled={setCodeMutation.isPending}>
                  Save Referral Code
                </Button>
              </div>
            ) : referralLink ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border px-4 py-3">
                <span className="text-sm font-mono truncate">{referralLink}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => copy(referralLink)}
                >
                  {copiedText === referralLink ? (
                    <Check className="h-3.5 w-3.5 mr-1 text-primary" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 mr-1" />
                  )}
                  Copy
                </Button>
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">No referral link available.</div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Your Referrals</CardTitle>
            <CardDescription>{totalReferrals} users referred</CardDescription>
          </CardHeader>
          <CardContent>
            {referredUsers.length === 0 ? (
              <div className="py-12 text-center">
                <Users className="h-10 w-10 mx-auto mb-3 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">
                  No referrals yet. Share your link to get started.
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead className="text-right">Joined</TableHead>
                    <TableHead className="text-right">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {referredUsers.map((user, idx) => (
                    <TableRow key={`${user.indicator}-${idx}`}>
                      <TableCell className="font-medium">
                        {user.indicator}
                      </TableCell>
                      <TableCell className="text-right">
                        {formatDate(user.referred_at)}
                      </TableCell>
                      <TableCell className="text-right">
                        <Badge>Active</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

export default ReferralDashboard
