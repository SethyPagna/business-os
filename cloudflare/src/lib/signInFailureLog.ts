import { getDb } from './db'
import { clientNetworkKey } from './rateLimit'
import type { Env } from '../index'

// Failed sign-ins in the history: who was tried, when, from which device and network.
//
// One line per account per window, so a flood cannot fill audit_logs: a repeat updates the line (count, last time,
// places) instead of adding one. Every try that names no single account shares ONE line per window, whatever name was
// typed, and a line stops being written at SIGN_IN_FAILURE_MAX_TRIES, so names or networks made up by the thousand cost
// one row and a bounded number of updates.
//
// Never stored: the password, the code, and the name typed when it matches no account. People type their password into the
// name box, so an unmatched name may BE a password. The line says "no account" and nothing about the text.
//
// The actor columns stay empty: whoever typed this has not proved to be that person. entity_id names the account tried.
// Tries refused before a password is compared (a lockout or a rate limit) are not counted here; they tested nothing.

export const SIGN_IN_FAILURE_ACTION = 'login_failed'
export const SIGN_IN_FAILURE_WINDOW_MINUTES = 60
export const SIGN_IN_FAILURE_MAX_TRIES = 200
export const SIGN_IN_FAILURE_MAX_PLACES = 5
const MAX_TEXT = 120
const MAX_ROUNDS = 4

export type FailedSignInStep = 'password' | 'code' | 'google'

export type FailedSignIn = {
  step: FailedSignInStep
  /** The one account the sign-in resolved to; null for an unknown, ambiguous or deleted name. */
  account: { id: number; username: string; is_active?: number } | null
  ip?: string | null
  country?: string | null
  deviceName?: string | null
  deviceTz?: string | null
  userAgent?: string | null
}

type Place = { network: string | null; country: string | null; device: string | null; tries: number; last_try_at: string }
type FailureDetails = {
  username: string | null
  account: 'active' | 'off' | 'none'
  tries: number
  wrong_password: number
  wrong_code: number
  google_not_linked: number
  first_try_at: string
  last_try_at: string
  places: Place[]
}

const STEP_COUNT = { password: 'wrong_password', code: 'wrong_code', google: 'google_not_linked' } as const

// Device text comes from the caller's browser: control characters out, length bounded.
function cleanText(value: unknown): string | null {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
  return text ? text.slice(0, MAX_TEXT) : null
}

function addTry(prior: FailureDetails | null, failure: FailedSignIn, now: string): FailureDetails {
  const next: FailureDetails = prior ? { ...prior, places: [...(prior.places || [])] } : {
    username: failure.account?.username ?? null,
    account: failure.account ? (failure.account.is_active === 0 ? 'off' : 'active') : 'none',
    tries: 0, wrong_password: 0, wrong_code: 0, google_not_linked: 0,
    first_try_at: now, last_try_at: now, places: [],
  }
  next.tries += 1
  next[STEP_COUNT[failure.step]] = (next[STEP_COUNT[failure.step]] || 0) + 1
  next.last_try_at = now
  const network = failure.ip ? clientNetworkKey(String(failure.ip)) : null
  const device = cleanText(failure.deviceName) || cleanText(failure.userAgent)
  // One place per network: the device name is whatever the caller says, so it must not fill the list. The last place is
  // always the newest network; the tries of the one it replaces stay in the total ("Other places" on the page).
  const at = next.places.findIndex((place) => place.network === network)
  if (at >= 0) next.places[at] = { ...next.places[at], device, tries: next.places[at].tries + 1, last_try_at: now }
  else {
    next.places.splice(SIGN_IN_FAILURE_MAX_PLACES - 1, 1)
    next.places.push({ network, country: cleanText(failure.country), device, tries: 1, last_try_at: now })
  }
  return next
}

function parseDetails(text: string): FailureDetails | null {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.tries)) ? parsed as FailureDetails : null
  } catch { return null }
}

// Read through idx_audit_logs_action_created: at most one row per account inside the window.
const OPEN_LINE_SQL = `
  FROM audit_logs
  WHERE action = '${SIGN_IN_FAILURE_ACTION}' AND created_at >= datetime('now', '-${SIGN_IN_FAILURE_WINDOW_MINUTES} minutes')
    AND entity_id IS @account_id`

/**
 * Adds one failed try to the history. Never throws and never changes the answer the caller sends. It runs the same
 * statements for a known account and for an unknown name; the routes hand it to waitUntil, after the answer.
 */
export async function recordFailedSignIn(env: Env, failure: FailedSignIn): Promise<void> {
  try {
    const db = getDb(env)
    const accountId = failure.account ? String(failure.account.id) : null
    const deviceName = cleanText(failure.deviceName) || cleanText(failure.userAgent)
    const deviceTz = cleanText(failure.deviceTz)
    const now = new Date().toISOString()
    let lineId = 0
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const open = await db.prepare(`SELECT id, details ${OPEN_LINE_SQL} ORDER BY created_at DESC LIMIT 1`)
        .get<{ id: number; details: string }>({ account_id: accountId })
      if (!open) {
        // The guard is inside the INSERT, so two first tries at once still make one line.
        const inserted = await db.prepare(`
          INSERT INTO audit_logs (action, entity, entity_id, table_name, record_id, details, device_name, device_tz)
          SELECT 'login_failed', 'user', @account_id, 'user', @account_id, @details, @device_name, @device_tz
          WHERE NOT EXISTS (SELECT 1 ${OPEN_LINE_SQL})
        `).run({ account_id: accountId, details: JSON.stringify(addTry(null, failure, now)), device_name: deviceName, device_tz: deviceTz })
        if (Number(inserted.changes) > 0) return
        continue
      }
      lineId = open.id
      const prior = parseDetails(open.details)
      if (prior && prior.tries >= SIGN_IN_FAILURE_MAX_TRIES) return
      const updated = await db.prepare(`
        UPDATE audit_logs SET details = @next, device_name = @device_name, device_tz = @device_tz WHERE id = @id AND details IS @prior
      `).run({ id: open.id, prior: open.details, next: JSON.stringify(addTry(prior, failure, now)), device_name: deviceName, device_tz: deviceTz })
      if (Number(updated.changes) > 0) return
    }
    // Other tries kept winning the race: count this one anyway, without its place.
    const step = STEP_COUNT[failure.step]
    await db.prepare(`
      UPDATE audit_logs SET details = json_set(details,
        '$.tries', COALESCE(json_extract(details, '$.tries'), 0) + 1,
        '$.${step}', COALESCE(json_extract(details, '$.${step}'), 0) + 1,
        '$.last_try_at', @now)
      WHERE id = @id
    `).run({ id: lineId, now })
  } catch (error) {
    // Like audit(): a record that cannot be written never changes the sign-in answer.
    console.warn('[sign-in failure log] not written', String((error as Error)?.message || error).slice(0, 200))
  }
}
