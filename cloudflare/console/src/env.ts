import type { Context } from 'hono'
import type { Env as ShopEnv } from '../../src/index'
import { clientNetworkKey, getClientIp } from '../../src/lib/rateLimit'

export type ConsoleEnv = {
  DB: D1Database
  ASSETS: Fetcher
  CONSOLE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> }
  APP_ENCRYPTION_KEY?: string
  PASSWORD_PEPPER?: string
  SETUP_CODE?: string
  // Only the exact value "on" lets a request for a shop be stored.
  SHOP_REQUESTS?: string
}

export type Session = { id: number; token: string; failedBefore: number }

export type ConsoleContext = Context<{ Bindings: ConsoleEnv; Variables: { requestId: string; session: Session } }>

// The shared shop modules are typed against the shop's Env; they only read DB and APP_ENCRYPTION_KEY.
export const shopEnv = (env: ConsoleEnv): ShopEnv => env as unknown as ShopEnv

export const clientIp = (c: ConsoleContext): string => getClientIp(c.req.raw)
export const network = (c: ConsoleContext): string => clientNetworkKey(clientIp(c))

// An error answer is a short code and a request id, never exception text.
export function refuse(c: ConsoleContext, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 503, code: string, extra: Record<string, unknown> = {}) {
  return c.json({ code, requestId: c.get('requestId'), ...extra }, status)
}
