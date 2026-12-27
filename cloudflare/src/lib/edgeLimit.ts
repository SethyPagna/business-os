// Public tries counted outside the database: Cloudflare's rate limit bindings answer at the edge, so a flood of sign-ins or of website
// requests is refused before the session, the settings or any table is read. The exact counts behind them (wrong passwords per network and
// per account, lib/rateLimit.ts and lib/loginLockout.ts) stay as they are.
//
// Everything is counted per network (an IPv4 address, an IPv6 /64). A shop's tills share one address, so the sign-in limit leaves room for
// all of them to sign in within the same minute, and staff work that carries a session is never counted here at all: selling is not slowed
// by a neighbour, a visitor or an attacker on the same address. The website's own requests count whatever cookie they carry. A phone network puts many visitors behind one address too, so the
// website limit is far above what people do and only stops a program.
//
// The limits themselves are in wrangler.toml ([[ratelimits]]). A binding that is absent, or fails, admits: these are guards, not dependencies.
import type { Context, Next } from 'hono'
import { getCookie } from 'hono/cookie'
import type { Env } from '../index'
import { getClientNetworkKey } from './rateLimit'

export type EdgeLimitEnv = { SIGN_IN_LIMITER?: RateLimit; WEBSITE_LIMITER?: RateLimit }
type PublicTry = 'sign-in' | 'website'

const STAFF_SESSION_COOKIE = 'bos_session' // lib/auth.ts SESSION_COOKIE_NAME; pinned by scripts/test-edge-limit-pure.cjs

// Requests that try a password, a code or an account: the ones a program repeats.
const SIGN_IN_PATHS = new Set([
  '/api/auth/login', '/api/auth/otp/verify', '/api/auth/oauth/start',
  '/api/auth/password-reset/email', '/api/auth/password-reset/admin-request', '/api/auth/password-reset/complete',
  '/api/portal/auth/signin', '/api/portal/auth/signup',
])

/** What a request counts as, or null when it is not a stranger's: staff work with a session, a preflight, a page file. */
export function publicTryOf(method: string, path: string, staffSession: boolean): PublicTry | null {
  if (method === 'OPTIONS') return null
  const at = path.length > 1 ? path.replace(/\/+$/, '').toLowerCase() : path
  if (method === 'POST' && SIGN_IN_PATHS.has(at)) return 'sign-in'
  if (!at.startsWith('/api/')) return null
  return staffSession && !at.startsWith('/api/portal/') ? null : 'website'
}

const REFUSALS: Record<PublicTry, { error: string; code: string }> = {
  'sign-in': { error: 'Too many login attempts from this network. Please try again later.', code: 'login_rate_limited_network' },
  website: { error: 'Too many requests from this network. Try again in a minute.', code: 'rate_limited' },
}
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
  const kind = publicTryOf(c.req.method, c.req.path, Boolean(getCookie(c, STAFF_SESSION_COOKIE)))
  if (!kind) return next()
  const env = c.env as Env & EdgeLimitEnv
  const limiter = kind === 'sign-in' ? env.SIGN_IN_LIMITER : env.WEBSITE_LIMITER
  if (await admitted(limiter, getClientNetworkKey(c.req.raw))) return next()
  c.header('Retry-After', String(RETRY_AFTER_SECONDS))
  return c.json({ success: false, ...REFUSALS[kind], retryAfterSeconds: RETRY_AFTER_SECONDS }, 429)
}
