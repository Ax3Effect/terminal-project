import { createFileRoute, Outlet, redirect } from "@tanstack/react-router"

import { isLoggedIn } from "@/hooks/useAuth"

export const Route = createFileRoute("/_layout")({
  component: Layout,
  beforeLoad: async () => {
    if (!(await isLoggedIn())) {
      throw redirect({
        to: "/login",
      })
    }
  },
})

function Layout() {
  return (
    <main className="min-h-screen bg-bg-primary">
      <Outlet />
    </main>
  )
}

export default Layout
