import { createFileRoute, redirect } from "@tanstack/react-router"

export const Route = createFileRoute("/_layout/")({
  beforeLoad: () => {
    throw redirect({
      to: "/trade/$exchange/$pair",
      params: {
        exchange: "extended",
        pair: "BTC-USD",
      },
    })
  },
  head: () => ({
    meta: [
      {
        title: "Terminal - terminal",
      },
    ],
  }),
})
