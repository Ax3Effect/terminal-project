interface LoginPageProps {
  onLoginSuccess?: () => void
}

const LoginPage = ({ onLoginSuccess }: LoginPageProps) => {
  return (
    <div className="min-h-screen bg-bg-primary flex items-center justify-center">
      <div className="bg-bg-primary border border-border rounded-2xl p-8 max-w-md text-center">
        <h1 className="text-2xl font-bold text-white mb-2">terminal</h1>
        <p className="text-sm text-text-muted mb-6">
          Authentication now lives in the main terminal app. Use the login
          screen to access the terminal.
        </p>
        <button
          onClick={() => onLoginSuccess?.()}
          className="px-4 py-2 bg-brand-500 text-black font-bold rounded-xl"
        >
          Continue
        </button>
      </div>
    </div>
  )
}

export default LoginPage
