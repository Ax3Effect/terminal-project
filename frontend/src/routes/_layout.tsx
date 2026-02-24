import { createFileRoute, Outlet, redirect } from "@tanstack/react-router"

import { isGuestMode, isLoggedIn } from "@/hooks/useAuth"

const defaultGuestRedirect = {
  to: "/trade/$exchange/$pair" as const,
  params: {
    exchange: "extended",
    pair: "BTC-USD",
  },
}

const isGuestAllowedPath = (pathname: string) => {
  const normalized = pathname.replace(/\/+$/, "").toLowerCase() || "/"
  return (
    normalized === "/" ||
    normalized.startsWith("/trade") ||
    normalized.startsWith("/funding")
  )
}

export const Route = createFileRoute("/_layout")({
  component: Layout,
  beforeLoad: async ({ location }) => {
    const loggedIn = await isLoggedIn()
    const guest = isGuestMode()

    if (!loggedIn && !guest) {
      throw redirect({
        to: "/login",
      })
    }

    if (guest && !isGuestAllowedPath(location.pathname)) {
      throw redirect(defaultGuestRedirect)
    }
  },
})

function Layout() {
  return (
    <main className="min-h-screen bg-card">
      <Outlet />
    </main>
  )
}

export default Layout
