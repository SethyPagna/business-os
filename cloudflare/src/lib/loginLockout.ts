import { getDb } from './db'
import { clientNetworkKey } from './rateLimit'
import type { Env } from '../index'

// checkRateLimit (lib/rateLimit.ts) already guards /login with a sliding
// window (8 failures / 15 min per username) -- but a sliding window resets
// itself once the window rolls past, and it doesn't escalate: attempt 6
// and attempt 60 get the same flat "try again later". The ask here is
// different: after 5 failures, tell the person to wait, and make every
// further failure wait *longer*, with the count only clearing on a
// successful login -- so this tracks its own persistent per-username
// counter in a dedicated table rather than reusing rate_limit_events.
//
// Free attempts: 5 (matches "if login fails more than 5 times").
// From the 6th failure on, wait = LOCKOUT_BASE_SECONDS * 2^(failures-6),
// capped at LOCKOUT_MAX_SECONDS -- so 6th=30s, 7th=60s, 8th=120s, ...
// up to the 30-minute cap, and it keeps re-arming the same escalating
// wait on every failure while still locked, per "increments every time
// until successful".
const FREE_ATTEMPTS = 5
const LOCKOUT_BASE_SECONDS = 30
const LOCKOUT_MAX_SECONDS = 30 * 60

function lockoutKey(username: string): string {
  return String(username || '').trim().toLowerCase()
}

// A person can type the password into the name box by mistake, so no table keeps what was typed: the key is its fingerprint, made
// with this deployment's own secret (a plain one of a short password could be guessed back).
export async function typedNameKey(env: Env, typed: string): Promise<string> {
  const text = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', text.encode(`typed-name:${env.APP_ENCRYPTION_KEY || ''}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, text.encode(lockoutKey(typed))))
  return `~${[...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

// The typed-identifier key above gives every alias of one account (its
// username in any case, its email, its phone, its display name) a bucket of
// its own, so an attacker rotating aliases got 5 free guesses per alias. Once
// a route has RESOLVED the account it also keys on this id-based value, which
// every alias shares.
export function userIdLockoutKey(userId: number | string): OwnLockoutKey {
  return new OwnLockoutKey('uid', userId)
}

// The server's own rows ('#uid:5', '#otp:5') stand in the same column as typed names. An account named "#otp:5" that signed in cleared the wrong codes
// of account 5, and six wrong tries under that name made account 5 wait. So an own key is a class (nothing that arrives in a request is one), and a
// typed name of that shape gets one more '#' (sign-in and code pass a fingerprint, typedNameKey, which never has it).
const OWN_KINDS = ['uid', 'otp'] as const
class OwnLockoutKey {
  readonly text: string
  constructor(kind: typeof OWN_KINDS[number], id: number | string) { this.text = `#${kind}:${Number(id)}` }
}
const LOOKS_OWN = new RegExp(`^#+(?:${OWN_KINDS.join('|')}):`)
function typedLockoutKey(name: string): string {
  const key = lockoutKey(name)
  return LOOKS_OWN.test(key) ? `#${key}` : key
}

// S-auth4d: every lockout key is ALSO scoped to the network it came from.
// Keyed on the account alone, anyone who knew a username could fail it six
// times from anywhere and lock the owner out at the shop -- and one failure
// every 30 minutes kept the wait armed. Scoped, the failing network waits
// and the owner's does not. Guessing spread across many networks is bounded
// separately by the routes' account-wide failure ceiling. The '@' suffix is
// applied after the lowercasing above, so every alias still shares one key
// per network (P2-1). A network is an IPv4 address or an IPv6 /64
// (rateLimit.ts clientNetworkKey): one IPv6 subscriber holds 2^64 addresses
// and would otherwise start every guess on a fresh key.
export function perNetworkLockoutKey(key: string | OwnLockoutKey, ip: string | null | undefined): string {
  return `${key instanceof OwnLockoutKey ? key.text : typedLockoutKey(key)}@${ip ? clientNetworkKey(String(ip)) : 'unknown'}`
}

// Wrong sign-in codes, counted on their own. The two keys above are cleared by a right password, so typing the password again between codes would
// start the wait anew; this one is cleared by a finished sign-in only.
export function otpLockoutKey(userId: number | string): OwnLockoutKey {
  return new OwnLockoutKey('otp', userId)
}

function computeWaitSeconds(failedCount: number): number {
  if (failedCount <= FREE_ATTEMPTS) return 0
  const doublings = failedCount - FREE_ATTEMPTS - 1
  const wait = LOCKOUT_BASE_SECONDS * Math.pow(2, Math.max(0, doublings))
  return Math.min(wait, LOCKOUT_MAX_SECONDS)
}

export type LoginLockoutState = {
  locked: boolean
  failedCount: number
  retryAfterSeconds: number
  /** Set by getLoginLockoutState only, while the database is being moved: every sign-in step refuses. */
  moving?: true
}

// A route that checks or feeds more than one key (the typed identifier AND
// the resolved account id) answers with the most restrictive of them, so the
// caller builds one message and never reveals which key tripped.
export function worstLockoutState(...states: LoginLockoutState[]): LoginLockoutState {
  return states.reduce<LoginLockoutState>((worst, state) => ({
    locked: worst.locked || state.locked,
    failedCount: Math.max(worst.failedCount, state.failedCount),
    retryAfterSeconds: Math.max(worst.retryAfterSeconds, state.retryAfterSeconds),
  }), { locked: false, failedCount: 0, retryAfterSeconds: 0 })
}

// Read-only check -- call before verifying credentials so a still-locked
// account never even reaches the password compare.
export async function getLoginLockoutState(env: Env, username: string): Promise<LoginLockoutState> {
  const db = getDb(env)
  // A database can be moving only where a move can be run (lib/maintenance.ts). There the read always answers one row, so an
  // unknown account is refused exactly as a known one is; everywhere else it is the statement it always was.
  const row = await db.prepare(env.DATABASE_COPY_OPERATOR_TOKEN || env.DB_BACKEND ? `
    SELECT l.failed_count, l.locked_until,
      EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move') AS moving
    FROM (SELECT 1) LEFT JOIN login_lockouts l ON l.username = ?
  ` : `
    SELECT failed_count, locked_until FROM login_lockouts WHERE username = ?
  `).get<{ failed_count: number | null; locked_until: string | null; moving?: number }>([lockoutKey(username)])
  const failedCount = Number(row?.failed_count || 0)
  const moving = Number(row?.moving) === 1 ? { moving: true as const } : {}
  const remainingMs = row?.locked_until ? new Date(row.locked_until).getTime() - Date.now() : 0
  if (remainingMs <= 0) return { locked: false, failedCount, retryAfterSeconds: 0, ...moving }
  return { locked: true, failedCount, retryAfterSeconds: Math.ceil(remainingMs / 1000), ...moving }
}

// Call on every failed login (bad password or unknown username -- unknown
// username is still keyed by the typed value, same as the existing
// per-username rate-limit bucket, so a nonexistent-username probe can't
// dodge the counter either). Returns the resulting state so the route can
// build one consistent error message from it.
export async function recordFailedLogin(env: Env, username: string): Promise<LoginLockoutState> {
  const db = getDb(env)
  const key = lockoutKey(username)
  // One atomic statement: the increment, the escalated lock time (computed in
  // SQL from the NEW count -- the right-hand sides of an upsert's SET see the
  // old row, so "failed_count + 1" is the new count) and the answer all come
  // from the same row write. A read-then-write here let concurrent failures
  // read the same count and each write back count+1, losing attempts. The SQL
  // wait mirrors computeWaitSeconds (30s * 2^(n-6), capped at 1800s; 2^6*30
  // already exceeds the cap so the shift stops at 6); a pure test pins them
  // equal for every count.
  const row = await db.prepare(`
    INSERT INTO login_lockouts (username, failed_count, locked_until) VALUES (?, 1, NULL)
    ON CONFLICT(username) DO UPDATE SET
      failed_count = failed_count + 1,
      locked_until = CASE WHEN failed_count + 1 > ${FREE_ATTEMPTS}
        THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || MIN(${LOCKOUT_MAX_SECONDS}, ${LOCKOUT_BASE_SECONDS} * (1 << MIN(failed_count + 1 - ${FREE_ATTEMPTS + 1}, 6))) || ' seconds')
        ELSE NULL END,
      updated_at = CURRENT_TIMESTAMP
    RETURNING failed_count
  `).get<{ failed_count: number }>([key])
  const failedCount = Number(row?.failed_count) || 1
  const waitSeconds = computeWaitSeconds(failedCount)

  return { locked: waitSeconds > 0, failedCount, retryAfterSeconds: waitSeconds }
}

// Call on every successful login -- clears the counter back to zero, per
// "increments every time until successful". A row with 0 failures and no
// lock is left alone rather than deleted-then-reinserted on the next
// failure; either is fine correctness-wise, this just avoids a write on
// the common case (successful login, no prior failures).
export async function clearLoginLockout(env: Env, username: string): Promise<void> {
  const db = getDb(env)
  await db.prepare(`DELETE FROM login_lockouts WHERE username = ?`).run([lockoutKey(username)])
}
