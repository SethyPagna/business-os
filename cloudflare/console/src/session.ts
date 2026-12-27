import type { Next } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { getDb } from '../../src/lib/db'
import { signDeviceCookieValue, verifyDeviceCookieValue } from '../../src/lib/deviceCookie'
import { decryptSecret } from '../../src/lib/secretCrypto'
import { verifyTotpStep } from '../../src/lib/totp'
import { auditStatement } from './audit'
import { constantTimeEqual, randomHex, sha256Hex } from './crypto'
import { network, refuse, shopEnv, type ConsoleContext } from './env'

export const SESSION_COOKIE = '__Host-flexos_console'
export const DEVICE_COOKIE = '__Host-flexos_console_dev'
export const SESSION_MAX_MS = 12 * 60 * 60 * 1000
export const SESSION_IDLE_MS = 60 * 60 * 1000
export const TOKEN_HEADER = 'X-Console-Token'
export const CODE_HEADER = 'X-Console-Code'
export const TOTP_WINDOW = 1
export const WRONG_CODES_PER_SESSION = 5
export const DEVICE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60

const COOKIE_FLAGS = { httpOnly: true, secure: true, sameSite: 'Strict', path: '/' } as const

export function readSessionToken(c: ConsoleContext): string | null {
  const token = getCookie(c, SESSION_COOKIE)
  return token && /^[a-f0-9]{64}$/.test(token) ? token : null
}

// The token header's value follows from the session token, which page script cannot read.
export const csrfToken = (token: string): Promise<string> => sha256Hex(`csrf:${token}`)

export function newSessionToken(): string {
  return randomHex(32)
}

export function setSessionCookie(c: ConsoleContext, token: string): void {
  setCookie(c, SESSION_COOKIE, token, { ...COOKIE_FLAGS, maxAge: SESSION_MAX_MS / 1000 })
}

export function clearSessionCookie(c: ConsoleContext): void {
  deleteCookie(c, SESSION_COOKIE, COOKIE_FLAGS)
}

// The signed value carries the owner's browser generation; "sign out everywhere" and a new setup
// raise it, so every cookie given out before them stops counting.
export async function knownDevice(c: ConsoleContext): Promise<string | null> {
  const signed = await verifyDeviceCookieValue(shopEnv(c.env), getCookie(c, DEVICE_COOKIE))
  const match = signed ? /^g(\d+)-([a-f0-9]{32})$/.exec(signed) : null
  if (!match) return null
  const owner = await getDb(c.env).prepare('SELECT browser_generation FROM owner_account WHERE id = 1').get<{ browser_generation: number }>()
  if (!owner || Number(match[1]) !== owner.browser_generation) return null
  return match[2]
}

// Only moves the browser to its own guessing allowance. Password and code are still asked every time.
export async function pinDevice(c: ConsoleContext, deviceId: string | null, generation: number): Promise<void> {
  const value = await signDeviceCookieValue(shopEnv(c.env), `g${generation}-${deviceId || randomHex(16)}`)
  if (value) setCookie(c, DEVICE_COOKIE, value, { ...COOKIE_FLAGS, maxAge: DEVICE_MAX_AGE_SECONDS })
}

async function loadSession(c: ConsoleContext) {
  const token = readSessionToken(c)
  if (!token) return null
  const row = await getDb(c.env).prepare('SELECT id, created_at, last_used_at, failed_before FROM sessions WHERE token_hash = @hash')
    .get<{ id: number; created_at: number; last_used_at: number; failed_before: number }>({ hash: await sha256Hex(token) })
  if (!row) return null
  const now = Date.now()
  if (now - row.created_at >= SESSION_MAX_MS || now - row.last_used_at >= SESSION_IDLE_MS) return null
  return { id: row.id, token, failedBefore: row.failed_before }
}

// A POST must also carry the session's own token header; a GET need not. The one write behind a GET,
// GET /api/shops erasing refused requests over 90 days old, goes by age alone.
export async function requireSession(c: ConsoleContext, next: Next) {
  const session = await loadSession(c)
  if (!session) return refuse(c, 401, 'signed_out')
  if (c.req.method !== 'GET') {
    const sent = c.req.header(TOKEN_HEADER) || ''
    if (!constantTimeEqual(sent, await csrfToken(session.token))) return refuse(c, 403, 'token_refused')
  }
  c.set('session', session)
  return next()
}

// For a route that must ask for the six-digit code again (publish, assign, link). Returns the
// refusal to answer with, or null once a fresh code has been accepted and spent.
export async function requireRecentCode(c: ConsoleContext): Promise<Response | null> {
  const code = (c.req.header(CODE_HEADER) || '').trim()
  if (!/^\d{6}$/.test(code)) return refuse(c, 403, 'code_required')
  const db = getDb(c.env)
  const owner = await db.prepare('SELECT totp_secret FROM owner_account WHERE id = 1').get<{ totp_secret: string }>()
  if (!owner) return refuse(c, 403, 'code_required')
  // Counted against the session, whatever the browser or network sends, and before the check, so
  // parallel guesses cannot pass the last one.
  const { id } = c.get('session')
  const counted = await db.prepare('UPDATE sessions SET wrong_codes = wrong_codes + 1 WHERE id = @id AND wrong_codes < @max RETURNING wrong_codes')
    .get<{ wrong_codes: number }>({ id, max: WRONG_CODES_PER_SESSION })
  if (!counted) return refuse(c, 401, 'signed_out')
  const step = await verifyTotpStep(await decryptSecret(owner.totp_secret, c.env.APP_ENCRYPTION_KEY), code, TOTP_WINDOW)
  // The compare-and-set spends the code: of two requests carrying it, one changes no row. It also
  // changes none if a setup has replaced the key since it was read.
  const spent = step === null ? 0 : (await db.prepare('UPDATE owner_account SET last_totp_step = @step WHERE id = 1 AND last_totp_step < @step AND totp_secret = @seen').run({ step, seen: owner.totp_secret })).changes
  if (!spent) {
    const ended = counted.wrong_codes >= WRONG_CODES_PER_SESSION
    await db.batchOnce([
      auditStatement('code_fail', network(c)),
      ...(ended ? [{ sql: 'DELETE FROM sessions WHERE id = @id', params: { id } }, auditStatement('session_ended_wrong_codes', network(c))] : []),
    ])
    if (!ended) return refuse(c, 403, 'code_wrong')
    clearSessionCookie(c)
    return refuse(c, 401, 'signed_out')
  }
  await db.prepare('UPDATE sessions SET wrong_codes = wrong_codes - 1 WHERE id = @id').run({ id })
  return null
}

export async function endSession(c: ConsoleContext, everywhere: boolean): Promise<void> {
  const { id } = c.get('session')
  await getDb(c.env).batchOnce([
    everywhere ? { sql: 'DELETE FROM sessions' } : { sql: 'DELETE FROM sessions WHERE id = @id', params: { id } },
    ...(everywhere ? [{ sql: 'UPDATE owner_account SET browser_generation = browser_generation + 1 WHERE id = 1' }] : []),
    auditStatement(everywhere ? 'signout_everywhere' : 'signout', network(c)),
  ])
  clearSessionCookie(c)
  if (everywhere) deleteCookie(c, DEVICE_COOKIE, COOKIE_FLAGS)
}
