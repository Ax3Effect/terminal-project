import { createFileRoute, redirect } from "@tanstack/react-router"

export const Route = createFileRoute("/_layout/trade")({
  beforeLoad: ({ location }) => {
    const normalizedPath = location.pathname.replace(/\/+$/, "").toLowerCase()
    if (normalizedPath !== "/trade") return

    throw redirect({
      to: "/trade/$exchange/$pair",
      params: {
        exchange: "extended",
        pair: "BTC-USD",
      },
    })
  },
})
