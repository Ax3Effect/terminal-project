import {
  createFileRoute,
  redirect,
  useNavigate,
} from "@tanstack/react-router"
import { useEffect } from "react"
import { useLogin } from "@privy-io/react-auth"
import { AuthLayout } from "@/components/Common/AuthLayout"
import { Button } from "@/components/ui/button"
import { LoadingButton } from "@/components/ui/loading-button"
import useAuth, {
  clearGuestMode,
  isGuestMode,
  isLoggedIn,
  setGuestMode,
} from "@/hooks/useAuth"
import useCustomToast from "@/hooks/useCustomToast"

export const Route = createFileRoute("/login")({
  component: Login,
  beforeLoad: async () => {
    if ((await isLoggedIn()) || isGuestMode()) {
      throw redirect({
        to: "/",
      })
    }
  },
  head: () => ({
    meta: [
      {
        title: "Log In - terminal",
      },
    ],
  }),
})

function Login() {
  const navigate = useNavigate()
  const { showErrorToast } = useCustomToast()
  const { ready, authenticated } = useAuth()
  const { login } = useLogin({
    onComplete: () => {
      clearGuestMode()
      navigate({ to: "/" })
    },
    onError: (error) => {
      const message =
        typeof error === "object" && error !== null && "message" in error
          ? String((error as { message?: string }).message)
          : "Login failed"
      showErrorToast(message)
    },
  })

  useEffect(() => {
    if (ready && authenticated) {
      navigate({ to: "/" })
    }
  }, [ready, authenticated, navigate])

  const disableLogin = !ready || authenticated
  const disableGuest = authenticated

  const handleGuestMode = () => {
    setGuestMode(true)
    navigate({
      to: "/trade/$exchange/$pair",
      params: {
        exchange: "extended",
        pair: "BTC-USD",
      },
    })
  }

  return (
    <AuthLayout>
      <div className="flex flex-col gap-6 text-center">
        <div className="flex flex-col items-center gap-2 text-center">
          <h1 className="text-2xl font-bold">Log in to terminal</h1>
          <p className="text-sm text-muted-foreground">
            Continue with Privy to access the terminal.
          </p>
        </div>

        <LoadingButton
          type="button"
          onClick={login}
          loading={!ready}
          disabled={disableLogin}
        >
          Continue with Privy
        </LoadingButton>

        <Button type="button" variant="outline" onClick={handleGuestMode} disabled={disableGuest}>
          Continue as Guest
        </Button>
      </div>
    </AuthLayout>
  )
}
