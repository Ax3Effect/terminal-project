import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { getAccessToken, usePrivy } from "@privy-io/react-auth"

import { OpenAPI, type UserPublic } from "@/client"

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

  const { data: user } = useQuery<UserPublic | null, Error>({
    queryKey: ["currentUser"],
    enabled: ready && authenticated,
    queryFn: async () => {
      const token = await getAccessToken()
      if (!token) return null
      const response = await fetch(`${OpenAPI.BASE}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })
      if (!response.ok) {
        return null
      }
      return (await response.json()) as UserPublic
    },
  })

  const fallbackUser: UserPublic | null =
    user ??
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
    await privyLogout()
    queryClient.clear()
    navigate({ to: "/login" })
  }

  return {
    logout,
    user: fallbackUser,
    ready,
    authenticated,
  }
}

export { isLoggedIn }
export default useAuth
