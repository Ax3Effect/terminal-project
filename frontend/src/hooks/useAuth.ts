import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { getAccessToken, usePrivy } from "@privy-io/react-auth"
import { useEffect, useState } from "react"

import { OpenAPI, type UserPublic } from "@/client"
import {
  clearPendingReferralCode,
  getPendingReferralCode,
} from "@/hooks/useReferralAttribution"

const GUEST_MODE_STORAGE_KEY = "cent_guest_mode"

const isGuestMode = () => {
  if (typeof window === "undefined") return false
  try {
    return window.localStorage.getItem(GUEST_MODE_STORAGE_KEY) === "true"
  } catch {
    return false
  }
}

const setGuestMode = (enabled: boolean) => {
  if (typeof window === "undefined") return
  try {
    if (enabled) {
      window.localStorage.setItem(GUEST_MODE_STORAGE_KEY, "true")
      return
    }
    window.localStorage.removeItem(GUEST_MODE_STORAGE_KEY)
  } catch {
    // noop
  }
}

const clearGuestMode = () => {
  setGuestMode(false)
}

const isLoggedIn = async () => {
  try {
    return Boolean(await getAccessToken())
  } catch {
    return false
  }
}

const useAuth = () => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { ready, authenticated, user: privyUser, logout: privyLogout } = usePrivy()
  const [isGuest, setIsGuest] = useState(() => isGuestMode())

  useEffect(() => {
    if (!authenticated || !isGuest) return
    clearGuestMode()
    setIsGuest(false)
  }, [authenticated, isGuest])

  const { data: user } = useQuery<UserPublic | null, Error>({
    queryKey: ["currentUser"],
    enabled: ready && authenticated && !isGuest,
    queryFn: async () => {
      const token = await getAccessToken()
      if (!token) return null
      const pendingReferralCode = getPendingReferralCode()
      const headers: HeadersInit = {
        Authorization: `Bearer ${token}`,
      }
      if (pendingReferralCode) {
        headers["X-Referral-Code"] = pendingReferralCode
      }
      const response = await fetch(`${OpenAPI.BASE}/api/v1/auth/me`, {
        headers,
      })
      if (!response.ok) {
        return null
      }
      if (pendingReferralCode) {
        clearPendingReferralCode()
      }
      return (await response.json()) as UserPublic
    },
  })

  const fallbackUser: UserPublic | null =
    (isGuest
      ? {
          id: "guest",
          email: "",
          full_name: "Guest",
          is_active: true,
          is_superuser: false,
        }
      : user) ??
    (privyUser
      ? {
          id: privyUser.id,
          email: privyUser.email?.address ?? privyUser.google?.email ?? "",
          full_name:
            privyUser.google?.name ??
            privyUser.email?.address ??
            privyUser.phone?.number ??
            privyUser.wallet?.address ??
            undefined,
          is_active: true,
          is_superuser: false,
        }
      : null)

  const logout = async () => {
    if (isGuest) {
      clearGuestMode()
      queryClient.clear()
      navigate({ to: "/login" })
      return
    }

    await privyLogout()
    clearGuestMode()
    queryClient.clear()
    navigate({ to: "/login" })
  }

  return {
    logout,
    user: fallbackUser,
    ready: isGuest ? true : ready,
    authenticated: isGuest ? true : authenticated,
    isGuest,
  }
}

export { isLoggedIn }
export { clearGuestMode, isGuestMode, setGuestMode }
export default useAuth
