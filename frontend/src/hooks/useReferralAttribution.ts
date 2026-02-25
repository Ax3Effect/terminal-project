const REFERRAL_QUERY_PARAM = "via"
const REFERRAL_STORAGE_KEY = "cent_pending_referral_code"
const REFERRAL_CODE_RE = /^[A-Z0-9_-]{4,24}$/

const normalizeReferralCode = (value: string | null | undefined): string | null => {
  if (!value) return null
  const normalized = value.trim().toUpperCase()
  if (!REFERRAL_CODE_RE.test(normalized)) return null
  return normalized
}

export const getPendingReferralCode = (): string | null => {
  if (typeof window === "undefined") return null
  try {
    return normalizeReferralCode(window.localStorage.getItem(REFERRAL_STORAGE_KEY))
  } catch {
    return null
  }
}

export const clearPendingReferralCode = (): void => {
  if (typeof window === "undefined") return
  try {
    window.localStorage.removeItem(REFERRAL_STORAGE_KEY)
  } catch {
    // noop
  }
}

export const captureReferralCodeFromUrl = (): void => {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  const rawCode = url.searchParams.get(REFERRAL_QUERY_PARAM)
  if (rawCode === null) return

  const normalized = normalizeReferralCode(rawCode)
  if (normalized) {
    try {
      window.localStorage.setItem(REFERRAL_STORAGE_KEY, normalized)
    } catch {
      // noop
    }
  }

  url.searchParams.delete(REFERRAL_QUERY_PARAM)
  const nextUrl = `${url.pathname}${url.search}${url.hash}`
  window.history.replaceState({}, "", nextUrl || "/")
}
