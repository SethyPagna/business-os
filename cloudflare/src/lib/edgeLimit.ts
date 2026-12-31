// Public tries counted outside the database: Cloudflare's rate limit bindings answer at the edge, so a flood of sign-ins or of website
// requests is refused before the session, the settings or any table is read. The exact counts behind them (wrong passwords per network and
// per account, lib/rateLimit.ts and lib/loginLockout.ts) stay as they are.
//
// Everything is counted per network (an IPv4 address, an IPv6 /64), and each kind of try on its own, so that nothing the public does stops a sale:
//   staff sign-in      the tries of all tills, which share one address
//   sign-in page       what that page reads before anyone has signed in; asked with a session cookie it is counted apart, because the cookie may be made up and these answers read before it is checked; only a program on the shop's own address can use that count up, and an open till goes on selling
//   customer sign-in   the website's own accounts
//   website            its pages, and the crash reports of any page, whatever cookie they carry
// Every other call that carries a session on the staff's host is never counted here (a staff call to the website's own addresses is): selling is not slowed by a neighbour, a visitor or an attacker on the same address. A phone network puts many visitors behind one address,
// so the website limit is far above what people do and only stops a program.
//
// The limits themselves are in wrangler.toml ([[ratelimits]]). A binding that is absent, or fails, admits: these are guards, not dependencies.
// The Worker secret PUBLIC_LIMIT_OFF takes the whole guard out within a minute and without a release: any text in it does, 0 and false too. Deleting it puts the guard back.
import type { Context, Next } from 'hono'
import { getCookie } from 'hono/cookie'
import type { Env } from '../index'
import { isStaffHostname } from './publicHostGate'
import { getClientNetworkKey } from './rateLimit'

export type EdgeLimitEnv = { SIGN_IN_LIMITER?: RateLimit; WEBSITE_LIMITER?: RateLimit; PUBLIC_LIMIT_OFF?: string }
type PublicTry = 'staff-sign-in' | 'customer-sign-in' | 'sign-in-page' | 'sign-in-page-with-cookie' | 'website'

const STAFF_SESSION_COOKIE = 'bos_session' // lib/auth.ts SESSION_COOKIE_NAME; pinned by scripts/test-edge-limit-pure.cjs

// Requests that try a password, a code or an account: the ones a program repeats.
const SIGN_IN_PATHS = new Map<string, PublicTry>([
  ...['login', 'otp/verify', 'oauth/start', 'password-reset/email', 'password-reset/admin-request', 'password-reset/complete'].map((path): [string, PublicTry] => [`/api/auth/${path}`, 'staff-sign-in']),
  ['/api/portal/auth/signin', 'customer-sign-in'], ['/api/portal/auth/signup', 'customer-sign-in'],
])
const SIGN_IN_PAGE = /^\/api\/(auth|organizations)(\/|$)/
const CRASH_REPORT = '/api/system/client-error' // answers without a session, on the website's host too

// Left open: on the staff's host a made-up session cookie is not counted, because a count there would count the tills. It costs an index seek or two, then the refusal.
/** What a request counts as, or null when it is not a stranger's: staff work with a session, a preflight, a page file. */
export function publicTryOf(method: string, path: string, staffSession: boolean): PublicTry | null {
  if (method === 'OPTIONS') return null
  const at = path.length > 1 ? path.replace(/\/+$/, '').toLowerCase() : path
  const signIn = method === 'POST' ? SIGN_IN_PATHS.get(at) : undefined
  if (signIn) return signIn
  if (!at.startsWith('/api/')) return null
  if (at.startsWith('/api/portal/') || at === CRASH_REPORT) return 'website'
  if (SIGN_IN_PAGE.test(at)) return staffSession ? 'sign-in-page-with-cookie' : 'sign-in-page'
  return staffSession ? null : 'website'
}

// The staff's pages restate it in Khmer by its code (api/http.ts); the website, and its editor, show this sentence or a general one of their own.
const REFUSAL = { error: 'Too many requests. Please wait a moment and try again.', code: 'request_rate_limited' }
const RETRY_AFTER_SECONDS = 60

async function admitted(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true
  try {
    return (await limiter.limit({ key })).success
  } catch (error) {
    console.error('[edge-limit] limiter unavailable', error instanceof Error ? error.message : String(error))
    return true
  }
}

/** Mounted on /api/* before anything that reads the database. */
export async function publicEdgeLimit(c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> {
  const { hostname } = new URL(c.req.url)
  // Nobody signs in as staff on the website's host, so a staff cookie means nothing there.
  const kind = publicTryOf(c.req.method, c.req.path, isStaffHostname(hostname) && Boolean(getCookie(c, STAFF_SESSION_COOKIE)))
  const env = c.env as Env & EdgeLimitEnv
  if (!kind || env.PUBLIC_LIMIT_OFF) return next()
  const signIn = kind === 'staff-sign-in' || kind === 'customer-sign-in'
  // The host is part of the key: two shops of one Cloudflare account that share a limiter number never share a count.
  const key = `${hostname}|${kind}|${getClientNetworkKey(c.req.raw)}`
  if (await admitted(signIn ? env.SIGN_IN_LIMITER : env.WEBSITE_LIMITER, key)) return next()
  c.header('Retry-After', String(RETRY_AFTER_SECONDS))
  return c.json({ success: false, ...REFUSAL, retryAfterSeconds: RETRY_AFTER_SECONDS }, 429)
}
