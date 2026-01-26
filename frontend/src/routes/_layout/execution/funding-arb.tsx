import { createFileRoute } from "@tanstack/react-router"

import useAuth from "@/hooks/useAuth"
import TerminalDashboard from "@/features/terminal/components/Dashboard"

export const Route = createFileRoute("/_layout/execution/funding-arb")({
  component: FundingArbPage,
  head: () => ({
    meta: [
      {
        title: "Funding Arb · terminal",
      },
    ],
  }),
})

function FundingArbPage() {
  const { user: currentUser, logout } = useAuth()
  const userLabel = currentUser?.full_name || currentUser?.email || undefined

  return <TerminalDashboard onLogout={logout} userLabel={userLabel} activeTab="funding-arb" />
}
