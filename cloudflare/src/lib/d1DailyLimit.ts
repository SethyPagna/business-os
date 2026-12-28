// D1's free-tier daily caps (Cloudflare D1 changelog, 1 Sep 2026). Once the account reaches 5M rows read or 100k rows
// written in a UTC day, every D1 call fails until 00:00 UTC with
//   "Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow
//    (midnight UTC) to continue."   (or "... daily row write limit ...").
// index.ts app.onError turns that into one stable 503 the app can show a single banner for, and never echoes the raw
// message. lib/db.ts already refuses to retry it (D1_QUOTA_EXCEEDED_ERROR_PATTERN), so a request fails on its first call.

export type D1DailyLimit = 'read' | 'write'
export type D1DailyLimitBody = { success: false; code: 'd1_daily_limit'; limit: D1DailyLimit; resetsAt: string }

const DAILY_LIMIT_MESSAGE = /exceeded D1.s free tier daily row (read|write) limit/i

/** Which daily cap an error reports, looking through wrapped causes; null for any other error. */
export function d1DailyLimitOf(error: unknown): D1DailyLimit | null {
  for (let depth = 0, current: unknown = error; current != null && depth < 4; depth += 1) {
    const message = current instanceof Error ? current.message : typeof current === 'string' ? current : String((current as { message?: unknown })?.message ?? '')
    const match = DAILY_LIMIT_MESSAGE.exec(message)
    if (match) return match[1].toLowerCase() === 'write' ? 'write' : 'read'
    current = (current as { cause?: unknown } | null)?.cause
  }
  return null
}

/** The next 00:00 UTC after `now`, as an ISO string. */
export function nextUtcMidnight(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString()
}

export type DatabaseBlockedBody = { success: false; code: 'database_usage_limit'; error: string }

/** Turso stops a database at its monthly allowance (the libSQL driver's `quota_blocked`, through wrapped causes). No reset time: the month's end or an upgrade lifts it. */
export function databaseBlockedBody(error: unknown): DatabaseBlockedBody | null {
  for (let depth = 0, current: unknown = error; current != null && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === 'quota_blocked') {
      return { success: false, code: 'database_usage_limit', error: 'Database limit reached. Nothing can be saved.' }
    }
    current = (current as { cause?: unknown }).cause
  }
  return null
}

export type DatabaseUnreachableBody = { success: false; code: 'database_unreachable'; error: string }

// D1's own words for "I could not be reached or was restarted". The D1_ERROR prefix is required: a picture store or a chat
// service that drops a connection says "Network connection lost" too.
const D1_UNREACHABLE = /^D1_ERROR:\s*(?:Network connection lost|Cannot resolve D1 due to transient issue|Internal error while starting up D1|Internal error in D1 DB storage|D1 DB storage operation exceeded timeout)/i

/**
 * The database did not answer. Only for a request that reads: after a write nothing is known, so the caller keeps its own
 * answer. An SqlError speaks by its code alone ('network' is a read without an answer, 'outcome_unknown' a write).
 */
export function databaseUnreachableBody(error: unknown, method: string): DatabaseUnreachableBody | null {
  if (method !== 'GET' && method !== 'HEAD') return null
  for (let depth = 0, current: unknown = error; current != null && depth < 4; depth += 1) {
    const { name, code, message, cause } = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
    const sql = name === 'SqlError'
    if (sql ? code === 'network' : D1_UNREACHABLE.test(String(message ?? ''))) {
      return { success: false, code: 'database_unreachable', error: "The shop's database does not answer, so nothing can be saved." }
    }
    if (sql) return null
    current = cause
  }
  return null
}

export function d1DailyLimitBody(error: unknown, now: Date = new Date()): D1DailyLimitBody | null {
  const limit = d1DailyLimitOf(error)
  return limit ? { success: false, code: 'd1_daily_limit', limit, resetsAt: nextUtcMidnight(now) } : null
}
