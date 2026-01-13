import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router"
import { useEffect } from "react"
import { useLogin } from "@privy-io/react-auth"
import { AuthLayout } from "@/components/Common/AuthLayout"
import { LoadingButton } from "@/components/ui/loading-button"
import useAuth, { isLoggedIn } from "@/hooks/useAuth"
import useCustomToast from "@/hooks/useCustomToast"

export const Route = createFileRoute("/recover-password")({
  component: RecoverPassword,
  beforeLoad: async () => {
    if (await isLoggedIn()) {
      throw redirect({
        to: "/",
      })
    }
  },
  head: () => ({
    meta: [
      {
        title: "Recover Password - terminal",
      },
    ],
  }),
})

function RecoverPassword() {
  const navigate = useNavigate()
  const { showErrorToast } = useCustomToast()
  const { ready, authenticated } = useAuth()
  const { login } = useLogin({
    onComplete: () => {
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

  return (
    <AuthLayout>
      <div className="flex flex-col gap-6 text-center">
        <div className="flex flex-col items-center gap-2 text-center">
          <h1 className="text-2xl font-bold">Password Recovery</h1>
          <p className="text-sm text-muted-foreground">
            Password management is handled by your Privy account.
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
      </div>
    </AuthLayout>
  )
}
