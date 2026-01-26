import { createFileRoute } from "@tanstack/react-router"

import useAuth from "@/hooks/useAuth"
import TerminalDashboard from "@/features/terminal/components/Dashboard"

export const Route = createFileRoute("/_layout/trade")({
  component: TradePage,
  head: () => ({
    meta: [
      {
        title: "Trade · terminal",
      },
    ],
  }),
})

function TradePage() {
  const { user: currentUser, logout } = useAuth()
  const userLabel = currentUser?.full_name || currentUser?.email || undefined

  return <TerminalDashboard onLogout={logout} userLabel={userLabel} activeTab="trade" />
}
