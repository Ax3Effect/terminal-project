import { ReactQueryDevtools } from "@tanstack/react-query-devtools"
import { createRootRoute, HeadContent, Outlet } from "@tanstack/react-router"
import { TanStackRouterDevtools } from "@tanstack/react-router-devtools"
import { useEffect } from "react"
import ErrorComponent from "@/components/Common/ErrorComponent"
import NotFound from "@/components/Common/NotFound"
import { captureReferralCodeFromUrl } from "@/hooks/useReferralAttribution"

function RootComponent() {
  useEffect(() => {
    captureReferralCodeFromUrl()
  }, [])

  useEffect(() => {
    if (typeof window === "undefined") return
    const { pathname, search, hash } = window.location
    const match = pathname.match(/^\/trade\/([^/]+)\/?$/i)
    if (!match) return
    const pair = match[1]?.trim()
    if (!pair || pair.toLowerCase() === "trade") return
    const nextUrl = `/trade/extended/${pair}${search}${hash}`
    window.location.replace(nextUrl)
  }, [])

  return (
    <>
      <HeadContent />
      <Outlet />
      <TanStackRouterDevtools position="bottom-right" />
      <ReactQueryDevtools initialIsOpen={false} />
    </>
  )
}

export const Route = createRootRoute({
  component: RootComponent,
  notFoundComponent: () => <NotFound />,
  errorComponent: () => <ErrorComponent />,
})
