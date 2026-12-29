// A staff sign-in ends when its browser has not used it for this many days.
//
// "Used" is user_sessions.last_seen_at, which lib/auth.ts writes at most every
// 15 minutes while a session makes requests, so a till in use is minutes away
// from "used", never days, and lowering the limit cannot sign out anybody who
// is working. A sign-in from before this rule keeps going until it reaches the
// limit itself. The shortest choice is a week for the same reason: a few days
// of failed last-seen writes must not look like an unused device.
//
// Customer sign-ins (portal_sessions) are another audience with their own
// published rule and are not touched here.
import type { getDb } from './db'

type Db = Pick<ReturnType<typeof getDb>, 'prepare'>

export const SESSION_IDLE_SETTING_KEY = 'session_idle_days'
export const SESSION_IDLE_CHOICES: readonly number[] = [7, 14, 30, 60, 90]
export const SESSION_IDLE_DEFAULT_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

// Strict: null for anything that is not one of the choices.
export function parseSessionIdleDays(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const days = Number(String(value).trim() || NaN)
  return SESSION_IDLE_CHOICES.includes(days) ? days : null
}

// A failed read throws: the caller then answers with an error, and nobody is
// signed out or let in on a guess.
export async function readSessionIdleDays(db: Db): Promise<number> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = @key').get<{ value: string | null }>({ key: SESSION_IDLE_SETTING_KEY })
  return parseSessionIdleDays(row?.value) ?? SESSION_IDLE_DEFAULT_DAYS
}

// "YYYY-MM-DD HH:MM:SS" in UTC, the form SQLite's datetime() answers in.
export function sessionIdleCutoff(days: number, nowMs = Date.now()): string {
  return new Date(nowMs - days * DAY_MS).toISOString().slice(0, 19).replace('T', ' ')
}

// When a live sign-in ends if nobody uses it again: its own expiry or the idle
// limit, whichever comes first.
export function sessionEndsAt(row: { expires_at: string; last_seen_at: string | null; created_at: string }, days: number): string {
  const lastUsed = Date.parse(`${String(row.last_seen_at || row.created_at).replace(' ', 'T').replace(/Z$/, '')}Z`)
  const idleEnd = lastUsed + days * DAY_MS
  return Number.isFinite(idleEnd) && !(Date.parse(row.expires_at) <= idleEnd) ? new Date(idleEnd).toISOString() : row.expires_at
}

// True when the sign-in reached the limit. Its row is then closed, so raising
// the limit later cannot bring it back. The close is a courtesy: the answer
// does not depend on it, and the daily clean-up removes unused rows as well.
export async function sessionReachedIdleLimit(
  db: Db,
  session: { tokenHash: string; lastUsedMs: number },
  nowMs: number,
  defer: (work: Promise<unknown>) => void,
): Promise<boolean> {
  const days = await readSessionIdleDays(db)
  if (nowMs - session.lastUsedMs < days * DAY_MS) return false
  defer(db.prepare(`
    UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP
    WHERE token_hash = @token_hash AND revoked_at IS NULL
      AND datetime(COALESCE(last_seen_at, created_at)) <= @idle_cutoff
  `).run({ token_hash: session.tokenHash, idle_cutoff: sessionIdleCutoff(days, nowMs) })
    .catch((error: unknown) => console.warn('[session-idle] close failed', (error as Error)?.message || error)))
  return true
}
