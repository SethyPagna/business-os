// Single source of truth for the app's minimum password length. Every path
// that sets a password (create, change, admin reset, e-mailed link reset,
// authenticator-code reset, storefront sign-up) takes it from here. The
// minimum is 10 (owner, 14 Oct 2026); a shorter password set earlier keeps
// signing in until it is next changed, because sign-in never checks length.
export const MIN_PASSWORD_LENGTH = 10

export function passwordTooShort(password: unknown): boolean {
  return String(password ?? '').length < MIN_PASSWORD_LENGTH
}

export function passwordMinLengthError(): string {
  return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`
}

// bcrypt hashes only the first 72 bytes; a longer password would silently
// match any password sharing those bytes.
export const MAX_PASSWORD_BYTES = 72

export type NewPasswordProblem = 'password_too_short' | 'password_edge_whitespace' | 'password_too_long'

// Every NEW password (create, change, reset). Edge whitespace is refused, not
// trimmed: a password manager saves exactly what was typed. Sign-in keeps
// comparing the raw value, so existing passwords are unaffected.
// Mirrored by frontend/src/utils/passwordRules.ts.
export function newPasswordProblem(password: unknown): NewPasswordProblem | null {
  const value = String(password ?? '')
  if (value.length < MIN_PASSWORD_LENGTH) return 'password_too_short'
  if (value !== value.trim()) return 'password_edge_whitespace'
  if (new TextEncoder().encode(value).length > MAX_PASSWORD_BYTES) return 'password_too_long'
  return null
}

const NEW_PASSWORD_PROBLEM_ERRORS: Record<NewPasswordProblem, string> = {
  password_too_short: passwordMinLengthError(),
  password_edge_whitespace: 'Password cannot start or end with a space',
  password_too_long: `Password is too long: at most ${MAX_PASSWORD_BYTES} bytes (a Khmer letter counts as 3)`,
}

export function newPasswordProblemError(problem: NewPasswordProblem): string {
  return NEW_PASSWORD_PROBLEM_ERRORS[problem]
}

// Passwords that are public because they sit in this repository's git
// history (S-auth4b, 27 Sep 2026): the Worker's old seed fallback, and the
// local-dev demo seed (lib/coreDataInvariants.ts LOCAL_DEV_ADMIN_PASSWORD),
// which is only tolerated in local development. History cannot be
// rewritten, so the server refuses to SET either one and forces a change when
// someone signs in with one.
//
// Held as SHA-256 hex digests, not literals: the old seed literal must appear
// nowhere in cloudflare/src (test-admin-reseed-never-default-password-pure.cjs),
// so it can never be pasted back in as a default. Exact match on the value as
// typed and as trimmed (passwords set before newPasswordProblem may carry edge
// spaces). The plaintext is only ever hashed here; never log it.
const KNOWN_LEAKED_PASSWORD_SHA256: readonly string[] = [
  'db735458867474ed3163fd668a7324d4c03853bec77d1ab3dc2f070ad92d80dc', // old seed fallback (12 chars)
  '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9', // local-dev demo seed
]
const LOCAL_DEV_ONLY_PASSWORD_SHA256: readonly string[] = [
  '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9',
]

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const KNOWN_LEAKED_PASSWORD_CODE = 'password_known_leaked'
export const KNOWN_LEAKED_PASSWORD_ERROR = 'This password is publicly known. Choose a different password.'

// Same two signals lib/coreDataInvariants.ts resolveSeedAdminPassword() uses
// for local development: BUSINESS_OS_LOCAL_DEV=1/true (only `wrangler dev`
// reads .dev.vars) AND an unstamped build (scripts/deploy.cjs stamps every
// production deploy). Either alone is not local dev.
declare const __WORKER_BUILD_REVISION__: string | undefined
function isLocalDevRuntime(env: unknown): boolean {
  const flag = String((env as { BUSINESS_OS_LOCAL_DEV?: string } | null)?.BUSINESS_OS_LOCAL_DEV ?? '').trim().toLowerCase()
  if (flag !== '1' && flag !== 'true') return false
  const revision = typeof __WORKER_BUILD_REVISION__ !== 'undefined' ? String(__WORKER_BUILD_REVISION__ ?? '').trim() : ''
  return !revision || revision === 'dev'
}

// The first guesses of any attacker, long enough to pass the length rule. Refused when a password is chosen; someone who
// already has one is not forced to change it at sign-in.
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  'password123', 'password1234', 'password12', 'passw0rd123', 'password!!', '1234567890', '12345678910', '123456789012',
  '0123456789', '1234567891', '9876543210', '123123123123', '1111111111', '0000000000', 'qwertyuiop', 'qwerty12345',
  'qwerty123456', '1q2w3e4r5t', '1qaz2wsx3edc', 'iloveyou123', 'welcome123', 'letmein1234', 'changeme123',
  'administrator', 'football123', 'sunshine123', 'princess123', 'cambodia123', 'khmer123456',
])

export async function passwordKnownLeaked(password: unknown, env: unknown, use: 'new' | 'sign-in' = 'new'): Promise<boolean> {
  const raw = String(password ?? '')
  if (use === 'new' && COMMON_PASSWORDS.has(raw.trim().toLowerCase())) return true
  // Every known entry is 8-12 characters; skip hashing anything else.
  const candidates = (raw === raw.trim() ? [raw] : [raw, raw.trim()]).filter((value) => value.length >= 8 && value.length <= 12)
  if (!candidates.length) return false
  const localDev = isLocalDevRuntime(env)
  for (const value of candidates) {
    const digest = await sha256Hex(value)
    if (KNOWN_LEAKED_PASSWORD_SHA256.includes(digest) && !(localDev && LOCAL_DEV_ONLY_PASSWORD_SHA256.includes(digest))) return true
  }
  return false
}

// users.must_change_password (migration 0202). Set when a sign-in used a
// known-leaked password; cleared by every path that writes a new password.
// Tolerates the column being absent (Worker deployed before 0202 applied):
// the flag is then simply not recorded, and nothing else fails.
type RunnableDb = { prepare(sql: string): { run(params?: unknown): Promise<unknown> } }
export async function setPasswordMustChange(db: RunnableDb, userId: number | string, mustChange: boolean): Promise<void> {
  try {
    await db.prepare('UPDATE users SET must_change_password = @flag WHERE id = @id').run({ flag: mustChange ? 1 : 0, id: Number(userId) })
  } catch (error) {
    if (/no such column/i.test(String((error as Error)?.message || error))) return
    throw error
  }
}
