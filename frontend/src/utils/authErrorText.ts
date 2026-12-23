// I18N-4: the sign-in screen's refusals, in the operator's language.
//
// POST /api/auth/login and POST /api/auth/otp/verify send a stable `code`
// with every refusal, next to their English `error` (cloudflare/src/routes/
// auth.ts, pinned by cloudflare/scripts/test-auth-error-codes-pure.cjs). This
// maps each code to a language-pack key. An answer with no code or an unknown
// one (an older Worker, a network failure, a timeout) keeps the server's own
// sentence, and then the caller's fallback.
//
// The per-identifier and per-account limits share one code on purpose, and so
// do the typed and the resolved lockout: a code must never say which bucket
// tripped, or it would tell a stranger that an identifier is an account.

export type AuthErrorTranslate = (key: string, fallback: string) => string

// Every "too many" refusal says the wait. It carries retryAfterSeconds; one minute or less has its own sentence.
const TOO_MANY = ['auth_error_too_many_minutes', 'Too many tries. Try again in {minutes} minutes.'] as const
export const TOO_MANY_ONE_MINUTE = ['auth_error_too_many_minute', 'Too many tries. Try again in 1 minute.'] as const

export const AUTH_ERROR_KEYS = {
  credentials_required: ['auth_error_credentials_required', 'Username and password required'],
  invalid_credentials: ['auth_error_invalid_credentials', 'Wrong username or password'],
  login_rate_limited_network: TOO_MANY,
  login_rate_limited_account: TOO_MANY,
  device_status_rate_limited: TOO_MANY,
  login_locked: ['auth_error_login_locked', 'Locked. Wait {seconds}s.'],
  device_rejected: ['device_rejected', 'Device blocked by admin'],
  otp_unavailable: ['auth_error_otp_unavailable', 'Two-factor unavailable. Ask admin.'],
  otp_code_required: ['enter_6_digit_code', 'Enter the 6-digit code'],
  otp_rate_limited_network: TOO_MANY,
  otp_rate_limited_account: TOO_MANY,
  otp_challenge_expired: ['auth_error_otp_challenge_expired', 'Step expired. Enter password again.'],
  otp_invalid: ['auth_error_otp_invalid', 'Wrong code. Check phone time.'],
  oauth_failed: ['oauth_signin_failed', 'Sign-in with provider failed.'],
} as const satisfies Record<string, readonly [string, string]>

export type AuthErrorCode = keyof typeof AUTH_ERROR_KEYS

type AuthErrorSource = { code?: unknown; retryAfterSeconds?: unknown; error?: unknown; message?: unknown }

function asSource(value: unknown): AuthErrorSource {
  return value && typeof value === 'object' ? value as AuthErrorSource : {}
}

// The code and the wait a thrown API error (http.ts createApiError) or a
// returned result carries, for a caller that re-shapes the error (AppContext
// login()) to pass along.
export function authErrorDetail(value: unknown): { code?: string; retryAfterSeconds?: number } {
  const source = asSource(value)
  const detail: { code?: string; retryAfterSeconds?: number } = {}
  if (typeof source.code === 'string' && source.code.trim()) detail.code = source.code.trim()
  const seconds = Number(source.retryAfterSeconds)
  if (source.retryAfterSeconds !== null && source.retryAfterSeconds !== '' && Number.isFinite(seconds) && seconds > 0) {
    detail.retryAfterSeconds = Math.ceil(seconds)
  }
  return detail
}

export function localizeAuthError(value: unknown, tr: AuthErrorTranslate, fallback: string): string {
  const source = asSource(value)
  const serverText = String(source.error || source.message || '').trim()
  const { code, retryAfterSeconds } = authErrorDetail(value)
  const entry = code && Object.prototype.hasOwnProperty.call(AUTH_ERROR_KEYS, code)
    ? AUTH_ERROR_KEYS[code as AuthErrorCode]
    : null
  if (!entry) return serverText || fallback
  const [key, english] = entry
  const text = tr(key, english)
  const inMinutes = text.includes('{minutes}')
  if (!inMinutes && !text.includes('{seconds}')) return text
  // A limited answer always carries its wait; without one, the server's own
  // sentence beats a sentence with a hole in it.
  if (retryAfterSeconds === undefined) return serverText || fallback
  if (!inMinutes) return text.split('{seconds}').join(String(retryAfterSeconds))
  const minutes = Math.ceil(retryAfterSeconds / 60)
  if (minutes <= 1) return tr(...TOO_MANY_ONE_MINUTE)
  return text.split('{minutes}').join(String(minutes))
}
