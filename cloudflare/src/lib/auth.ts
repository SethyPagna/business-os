import type { Context } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getDb, type BindParams } from './db'
import type { Env } from '../index'
import { getPlanLimits } from './planTier'

// K8a: the device an audit row names is the device the REQUEST arrived on.
// lib/audit.ts used to take the user's most recently seen live session, and a
// session is only touched every five minutes, so an edit made on the Counter
// Tablet was recorded as made on the Owner Phone whenever the phone had been
// seen more recently. requireAuth already holds the exact session row the
// request authenticated with; it runs the rest of the request inside this
// scope, and buildAuditStatement reads it. audit.ts is loaded in isolation by
// many pure tests, so it reads the scope through this global hook instead of
// importing auth.ts (the same arrangement as lib/requestMetrics.ts); the key
// must stay identical in both files (scripts/test-request-device-audit-pure.cjs).
// Outside a request (cron, queue consumers) there is no scope, and audit rows
// keep the old freshest-session fallback.
export type RequestDevice = { userId: number; deviceName: string | null; deviceTz: string | null }
export const REQUEST_DEVICE_HOOK_KEY = 'business-os.request-device.v1'
const requestDeviceScope = new AsyncLocalStorage<RequestDevice>()
;(globalThis as unknown as Record<symbol, { current(): RequestDevice | undefined }>)[Symbol.for(REQUEST_DEVICE_HOOK_KEY)] = {
  current: () => requestDeviceScope.getStore(),
}
// The session's device, kept beside the user object rather than on it: the
// SessionUser shape is read by many surfaces and must not grow session fields.
const sessionDevices = new WeakMap<SessionUser, { deviceName: string | null; deviceTz: string | null }>()

const SESSION_COOKIE_NAME = 'bos_session'
// "Always stay signed in" -- the new default (see createSession below).
// Not literally infinite (nothing in this schema should store a row with
// no expiry at all), but 10 years is indistinguishable from "always" for a
// business app and gives a real upper bound.
const ALWAYS_SESSION_MS = 10 * 365 * 24 * 60 * 60 * 1000
// Fallback when no recognized sessionDuration is supplied at all (e.g. an
// older cached frontend build that predates the 'always' option). Used to
// be a hardcoded 1 day, which meant anyone who hadn't explicitly picked a
// duration got silently logged out every 24h -- now matches the new
// default so "haven't touched the setting" behaves the same as "picked
// Always stay signed in" instead of the shortest possible option.
const DEFAULT_SESSION_DURATION = 'always'
const BROWSER_SESSION_DURATION = 'session'
const SESSION_DURATIONS_MS: Record<string, number> = {
  always: ALWAYS_SESSION_MS,
  // Deliberately short -- "Until I close the browser" is the shared-device
  // security option, must stay the shortest choice, not get folded into
  // the new long default.
  [BROWSER_SESSION_DURATION]: 24 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '14d': 14 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

function isNamedDuration(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(SESSION_DURATIONS_MS, key)
}

export function resolveSessionDuration(requested: unknown): { key: string; ms: number } {
  const asked = String(requested ?? '').trim().toLowerCase()
  const key = isNamedDuration(asked) ? asked : DEFAULT_SESSION_DURATION
  return { key, ms: SESSION_DURATIONS_MS[key] }
}

// The chosen duration travels inside the token (`<random>.<duration>`). Only
// the token's hash is stored, so the suffix cannot be edited without
// producing a token that matches no session, and it needs no schema change.
// 'session' and '1d' last the same 24 hours, so the server-side window alone
// cannot tell them apart; the token can.
function durationOfToken(token: string): string | null {
  const dot = token.lastIndexOf('.')
  if (dot < 0) return null
  const key = token.slice(dot + 1)
  return isNamedDuration(key) ? key : null
}

const NAMED_DURATIONS_MS = [...new Set(Object.values(SESSION_DURATIONS_MS))].sort((a, b) => a - b)
// created_at is stored to the second after expires_at was computed in
// JavaScript, so a fresh window can read a moment under its duration.
const DURATION_INFERENCE_SLACK_MS = 60 * 1000

// Tokens issued before the suffix existed: the largest named duration the
// row's window covers. Exact only until the session is first renewed, after
// which the window may have grown past the original choice; the renewal
// length is still always a named duration, never the grown window itself.
function inferDurationMs(createdAt: string | null, expiresAt: string | null): number | null {
  if (!createdAt || !expiresAt) return null
  const windowMs = asUtc(expiresAt) - asUtc(createdAt)
  if (!Number.isFinite(windowMs)) return null
  let inferred: number | null = null
  for (const ms of NAMED_DURATIONS_MS) if (ms <= windowMs + DURATION_INFERENCE_SLACK_MS) inferred = ms
  return inferred
}

function sessionDurationMs(token: string, createdAt: string | null, expiresAt: string | null): number | null {
  const key = durationOfToken(token)
  return key ? SESSION_DURATIONS_MS[key] : inferDurationMs(createdAt, expiresAt)
}

// SHA-256 via Web Crypto (crypto.subtle) -- a Workers-native standard API,
// not the node:crypto compat shim. The original backend/src/sessionAuth.ts
// uses crypto.createHash('sha256'); this produces byte-identical hex output
// for the same input, it's just a different (more portable) API to get there.
async function hashToken(token: string): Promise<string> {
  const data = new TextEncoder().encode(token)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function randomToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  // base64url, matching the original's crypto.randomBytes(32).toString('base64url')
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export type SessionUser = {
  id: number
  username: string
  name: string
  organization_id: number | null
  role_id: number | null
  permissions: string | null
  is_active: number
  // Joined from roles (see getSessionUser below) so permission checks can
  // merge role-level defaults with user-level overrides, matching backend/
  // src/middleware.ts's getMergedPermissions(). Previously this Worker only
  // ever checked user.permissions and silently ignored role.permissions
  // entirely -- a role like "manager" granting `sales: true` had no effect
  // unless that same key also happened to be copied onto the user row.
  role_code?: string | null
  role_permissions?: string | null
  // Human-readable role label for display surfaces (Sidebar, UserProfileModal,
  // etc.) -- distinct from role_code, which is the machine-readable key used
  // for permission checks (isAdminControlUser, etc.). Previously missing from
  // this query entirely, so every one of those display surfaces always fell
  // back to "No role" even for a user with a real role_id, since role_code
  // isn't what they read. routes/users.ts's admin list query already selects
  // `r.name AS role_name` correctly -- this just brings the session user's
  // own query in line with that.
  role_name?: string | null
  // users.must_change_password (migration 0202): 1 once a sign-in used a
  // publicly known password (lib/passwordPolicy.ts). requireAuth then refuses
  // everything but the self password change; /bootstrap and /me carry it so
  // the client shows the forced change screen. Absent before 0202.
  must_change_password?: number | null
  // The signed-in account's own photo (users.avatar_path, "/uploads/NAME") and
  // the row revision the client appends as ?v= so a replaced photo is not
  // served from cache. /me and /bootstrap return this object, so the top bar
  // and the profile menu have a photo to show after every reload. Own row only.
  avatar_path?: string | null
  updated_at?: string | null
}

type SessionLookupRow = SessionUser & {
  session_created_at: string | null
  session_expires_at: string | null
  session_last_seen_at: string | null
  session_device_name?: string | null
  session_device_tz?: string | null
  session_device_adoptable?: number | null
  move_hold?: number | null
}

// The staff write lock lets /api/auth and the read-switch route through; during a database move they must not write either
// (lib/maintenance.ts 'database-move'). Their session lookup asks, so no other request pays for it. Sign-out writes only sessions,
// which are not copied, and stays open.
function writesPastTheWriteLock(method: unknown, path: unknown): boolean {
  const verb = String(method ?? '').toUpperCase()
  if (verb !== 'POST' && verb !== 'PUT' && verb !== 'PATCH' && verb !== 'DELETE') return false
  const route = String(path ?? '')
  return route === '/api/runtime/read-switches' || (route.startsWith('/api/auth/') && route !== '/api/auth/logout')
}
const heldByMove = new WeakSet<SessionUser>()

type SessionExpiryMetadata = {
  expires_at: string | null
  duration_ms: number | null
}

// Persisting last_seen_at on every authenticated request turns a read-heavy
// hot path into a D1 write hot path. The interval (getPlanLimits, 15 minutes)
// bounds routine touch writes to 4/hour per actively used session. The UPDATE
// below binds the same interval so concurrent requests cannot all write after
// making the same stale-read decision, and the code check and the SQL guard
// cannot drift. Only the idle limit (lib/sessionIdle.ts, a week at the least)
// reads last_seen_at to decide anything. The expiry slides on its own column,
// and records name the request's own device, not the freshest session.
const SHORTEST_SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000

function asUtc(value: string): number {
  const text = String(value).trim()
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text)
    ? text.replace(' ', 'T')
    : `${text.replace(' ', 'T')}Z`
  return Date.parse(normalized)
}

function isSessionTouchDue(lastSeenAt: string | null, nowMs: number, intervalMs: number): boolean {
  if (!lastSeenAt) return true
  const lastSeenMs = asUtc(lastSeenAt)
  return !Number.isFinite(lastSeenMs) || lastSeenMs < nowMs - intervalMs
}

type NewSessionOptions = {
  sessionDuration?: string
  deviceName?: string
  deviceTz?: string
  userAgent?: string
  ip?: string
  deviceId?: string | null
  limitFamilyId?: number | null
  shopDeviceId?: number | null
}

async function prepareSession(userId: number, options: NewSessionOptions) {
  const duration = resolveSessionDuration(options.sessionDuration)
  const token = `${randomToken()}.${duration.key}`
  const expiresAt = new Date(Date.now() + duration.ms).toISOString()
  const limitFamilyId = Number(options.limitFamilyId || 0)
  return {
    session: { token, expiresAt, sessionDuration: duration.key },
    limitFamilyId: Number.isSafeInteger(limitFamilyId) && limitFamilyId > 0 ? limitFamilyId : null,
    params: {
      user_id: userId,
      token_hash: await hashToken(token),
      device_name: options.deviceName || null,
      device_tz: options.deviceTz || null,
      user_agent: options.userAgent || null,
      ip: options.ip || null,
      device_id: options.deviceId || null,
      expires_at: expiresAt,
    },
  }
}

export async function createSession(
  env: Env,
  userId: number,
  // `deviceId` is the same client-persisted id the device-approval feature
  // uses (see lib/deviceTrust.ts). Threading it onto the session row is
  // what lets routes/devices.ts's revoke/reject actually kill a *live*
  // session for that device, not just block its *next* login -- see
  // revokeSessionsForDevice below and migrations/0006_session_device_link.sql.
  // Optional and best-effort: a caller that doesn't have a deviceId (e.g.
  // a very old cached frontend build) still gets a working session, just
  // one that a future device revoke can't immediately terminate.
  //
  // `limitFamilyId`: pass ONLY when this session is re-issued from an existing
  // one without a fresh sign-in (reissueSession). It is the id of
  // the sign-in's own session row, so the child shares that sign-in's
  // current-password allowance (see currentSessionLimitFamily below). A real
  // sign-in omits it: the column stays NULL and the row is its own family.
  options: NewSessionOptions = {},
): Promise<{ token: string; expiresAt: string; sessionDuration: string }> {
  const { session, limitFamilyId, params } = await prepareSession(userId, options)
  const db = getDb(env)
  const shopDeviceId = Number(options.shopDeviceId || 0)
  if (!limitFamilyId && Number.isSafeInteger(shopDeviceId) && shopDeviceId > 0) {
    // Only a sign-in let in by a shop device names shop_device_id (migration
    // 0304); unmarking the device revokes exactly these rows and their re-issues.
    await db.prepare(`
      INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, user_agent, last_ip, device_id, expires_at, shop_device_id)
      VALUES (@user_id, @token_hash, @device_name, @device_tz, @user_agent, @ip, @device_id, @expires_at, @shop_device_id)
    `).run({ ...params, shop_device_id: shopDeviceId })
  } else if (limitFamilyId) {
    // Only the re-issue path names limit_family_id (migration 0201), so the
    // sign-in INSERT below never depends on it.
    await db.prepare(`
      INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, user_agent, last_ip, device_id, expires_at, limit_family_id)
      VALUES (@user_id, @token_hash, @device_name, @device_tz, @user_agent, @ip, @device_id, @expires_at, @limit_family_id)
    `).run({ ...params, limit_family_id: limitFamilyId })
  } else {
    await db.prepare(`
      INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, user_agent, last_ip, device_id, expires_at)
      VALUES (@user_id, @token_hash, @device_name, @device_tz, @user_agent, @ip, @device_id, @expires_at)
    `).run(params)
  }

  return session
}

// POST /session-duration: replaces the request's session with a new one in the
// sign-in's family. Claiming the old session and inserting the new one are one
// D1 batch (one transaction), and the INSERT only selects a row while the
// claim changed exactly one, so of any number of calls made with the same
// cookie exactly one gets a session; the others get null and nothing is
// written. A failed insert rolls the claim back with it, so the old session
// is never revoked without a replacement. If the batch commits but its
// acknowledgement is lost, the transport's retry claims nothing; the caller is
// still answered with the session its first attempt wrote (the new token's row
// exists, in this user's sign-in family), never a conflict.
export async function reissueSession<E extends { Bindings: Env } = { Bindings: Env }>(
  c: Context<E>,
  userId: number,
  options: NewSessionOptions & { limitFamilyId: number },
): Promise<{ token: string; expiresAt: string; sessionDuration: string } | null> {
  const sourceToken = getCookie(c, SESSION_COOKIE_NAME)
  if (!sourceToken) return null
  const { session, limitFamilyId, params } = await prepareSession(userId, options)
  if (!limitFamilyId) throw new Error('A re-issued session needs the sign-in family it descends from')
  // A session let in by a shop device keeps that tag, so unmarking the till still reaches it after retention purges its revoked ancestors.
  const shopDeviceId = Number(options.shopDeviceId || 0)
  sessionLookupMemo.delete(c)
  const db = getDb(c.env)
  const [claim, insert] = await db.batch([
    {
      sql: 'UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE token_hash = @source_hash AND user_id = @user_id AND revoked_at IS NULL',
      params: { source_hash: await hashToken(sourceToken), user_id: userId },
    },
    {
      sql: `
        INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, user_agent, last_ip, device_id, expires_at, limit_family_id, shop_device_id)
        SELECT @user_id, @token_hash, @device_name, @device_tz, @user_agent, @ip, @device_id, @expires_at, @limit_family_id, @shop_device_id
        WHERE changes() = 1
      `,
      params: { ...params, limit_family_id: limitFamilyId, shop_device_id: shopDeviceId > 0 ? shopDeviceId : null },
    },
  ])
  if (Number(claim?.meta?.changes ?? 0) > 0 && Number(insert?.meta?.changes ?? 0) > 0) return session
  const written = await db.prepare(
    'SELECT 1 AS found FROM user_sessions WHERE token_hash = @token_hash AND user_id = @user_id AND limit_family_id = @limit_family_id AND revoked_at IS NULL',
  ).get<{ found: number }>({ token_hash: params.token_hash, user_id: userId, limit_family_id: limitFamilyId })
  return written ? session : null
}

type SaveStatement = { sql: string; params?: BindParams }

// The live connection of a page (GET /ws) was checked once, when it opened. Whoever ends a sign-in calls this, or the page
// would go on hearing what changes in the shop.
// `whose`: an account's id, a sign-in (sessionTag), or null for everybody.
export async function closeLiveConnections(env: Env, whose: number | string | null): Promise<void> {
  if (!env.BROADCAST_HUB) return
  const { endLiveConnections } = await import('../durable-objects/broadcastHub')
  await endLiveConnections(env, whose == null || String(whose).startsWith('session:') ? whose as string | null : userTag(whose))
}
const userTag = (userId: number | string): string => `user:${Number(userId)}`
const sessionTag = (tokenHash: string): string => `session:${tokenHash.slice(0, 32)}`

/** Whose live connection this is: the account, and the sign-in of this browser. */
export async function liveTags<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>, userId: number | string): Promise<string[]> {
  const token = getCookie(c, SESSION_COOKIE_NAME)
  return [userTag(userId), ...(token ? [sessionTag(await hashToken(token))] : [])]
}

// Called from routes/devices.ts when an admin rejects a pending device or
// revokes a previously-approved one. Previously trust decisions here only
// affected the device's *next* login attempt -- a session already issued
// from that device (e.g. before the admin noticed it was stolen/lost, or
// during the window before rejection) stayed valid until it expired on
// its own. This immediately invalidates every live session tied to that
// user+device pair, the same way a password reset invalidates every
// session for a user (see revokeUserSessions above), just scoped to one
// device instead of the whole account.
//
// A session re-issued by POST /session-duration lives on the same browser as
// the sign-in it came from, so the whole sign-in family goes too. A re-issue
// minted before the route copied the device id (NULL there) is reached only
// while its sign-in row survives ephemeral retention; once that row is purged,
// ops/queries/session-device-unlinked.sql lists it as a_family_orphan.
// `change`: see revokeUserSessions.
export async function revokeSessionsForDevice(env: Env, userId: number, deviceId: string | null | undefined, change: SaveStatement[] = []): Promise<number> {
  const db = getDb(env)
  if (!deviceId || !deviceId.trim()) {
    if (change.length) await db.batch(change)
    return 0
  }
  const results = await db.batch([...change, { sql: `
    UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP
    WHERE user_id = @user_id AND revoked_at IS NULL
      AND (
        device_id = @device_id
        OR limit_family_id IN (SELECT id FROM user_sessions WHERE user_id = @user_id AND device_id = @device_id)
      )
  `, params: { user_id: userId, device_id: deviceId } }])
  const ended = Number(results.at(-1)?.meta?.changes || 0)
  if (ended) await closeLiveConnections(env, userId)
  return ended
}

// Cookies MUST NOT have an Expires more than 400 days out (RFC 6265bis;
// Hono's setCookie() throws rather than silently truncating -- see
// node_modules/hono/dist/utils/cookie.js). Session rows themselves can
// legitimately live up to ALWAYS_SESSION_MS (10 years, see above) so
// "Always stay signed in" can exceed the browser retention ceiling, but the
// *cookie* has to stay under the cap regardless of how long the
// server-side session is valid for. 399 days (not the full 400) leaves a
// day of margin against clock skew between this Worker and the browser.
const MAX_COOKIE_AGE_MS = 399 * 24 * 60 * 60 * 1000

export function setSessionCookie<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>, token: string, expiresAt: string): void {
  const attributes = { httpOnly: true, secure: true, sameSite: 'Lax', path: '/' } as const
  // "Until I close the browser" gets a browser-session cookie: no Expires and
  // no Max-Age, so it ends with the browser instead of outliving it.
  if (durationOfToken(token) === BROWSER_SESSION_DURATION) {
    setCookie(c, SESSION_COOKIE_NAME, token, attributes)
    return
  }
  const requested = new Date(expiresAt)
  // The cookie is only a transport for an opaque token; user_sessions expiry
  // remains the authentication authority. Keep it long enough for server-side
  // sliding renewal without rewriting identity on ordinary responses. Only
  // explicit login/OTP/OAuth/session-duration endpoints call this helper.
  // Previously issued short-lived cookies retain their original browser expiry
  // until one of those explicit auth operations replaces them.
  const cookieExpires = requested.getTime() > Date.now()
    ? new Date(Date.now() + MAX_COOKIE_AGE_MS)
    : requested
  setCookie(c, SESSION_COOKIE_NAME, token, { ...attributes, expires: cookieExpires })
}

export function clearSessionCookie<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): void {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' })
}

// One session lookup per request. Stacked routers each run requireAuth -- products + productCost,
// inventory + stockInCommit, system + compat -- and index.ts's staff body
// admission resolves the session before the route's own requireAuth. Every
// one of those used to be its own D1 round trip for the same cookie.
//
// The memo is keyed by the request's Hono Context object, which exists for
// exactly one request and is shared by every sub-app mounted with
// app.route(). It is a WeakMap entry, never a header, cookie or module-level
// value, so it cannot outlive the request or leak into another one. The
// in-flight promise is stored, so concurrent lookups share one query, and it
// is bound to the token it was computed for. A REJECTED lookup is kept for the
// rest of the request too: the phone-mask middleware looks the session up
// first and swallows a failure, then requireAuth asks again, and at the D1
// daily cap (or when D1 is overloaded) that was two failing calls for every
// signed-in request. Whoever asks next in this request gets the same outcome;
// the next request starts clean, and revokeSession() drops the entry.
const sessionLookupMemo = new WeakMap<object, { token: string; lookup: Promise<SessionUser | null> }>()

// True when the request carries a session cookie at all. Not authentication:
// only a cheap pre-filter so a route can skip speculative work for callers
// that cannot possibly have a session (see routes/auth.ts's /bootstrap).
export function hasSessionCookie<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): boolean {
  return !!getCookie(c, SESSION_COOKIE_NAME)
}

// The settings of the page start, reached through the row of the presented session, so that a made-up cookie reads none of them. Whether that session is
// still good is for getSessionUser to say; both run side by side.
export async function settingsThroughSession<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): Promise<Array<{ key: string; value: string | null }>> {
  const token = getCookie(c, SESSION_COOKIE_NAME)
  if (!token) return []
  return getDb(c.env).prepare('SELECT st.key, st.value FROM user_sessions s CROSS JOIN settings st WHERE s.token_hash = @token_hash').all<{ key: string; value: string | null }>({ token_hash: await hashToken(token) })
}

export async function getSessionUser<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): Promise<SessionUser | null> {
  const token = getCookie(c, SESSION_COOKIE_NAME)
  if (!token) return null
  const memo = sessionLookupMemo.get(c)
  if (memo && memo.token === token) return memo.lookup
  const lookup = lookupSessionUser(c, token)
  sessionLookupMemo.set(c, { token, lookup })
  lookup.catch(() => {}) // the rejection is delivered to every caller below; this only keeps it from being reported as unhandled
  return lookup
}

// Whether this request can still use the adoption UPDATE in lib/deviceCookie.ts (adoptSessionDeviceCookie): only /me and /bootstrap call it, and only a
// browser that sent no device cookie needs it. Everywhere else the lookup adds nothing. The answer rides the same statement as the session read, so a row
// that can never be adopted (already bound, refused because another account bound the id, or no row) costs no UPDATE. Both names are pinned against
// lib/deviceCookie.ts by test-session-adoption-probe-pure (check f).
const PROBE_DEVICE_COOKIE = '__Host-bos_dev'
const ADOPTABLE_CONTEXT_KEY = 'sessionDeviceAdoptable'
function wantsAdoptionProbe<E extends { Bindings: Env }>(c: Context<E>): boolean {
  return /^\/api\/auth\/(me|bootstrap)$/.test(String(c.req?.path ?? '')) && !getCookie(c, PROBE_DEVICE_COOKIE)
}
const ADOPTABLE_COLUMN = `,
           EXISTS (SELECT 1 FROM trusted_devices td
                    WHERE td.user_id = s.user_id AND td.status = 'approved' AND td.cookie_bound_at IS NULL AND td.device_id = s.device_id
                      AND NOT EXISTS (SELECT 1 FROM trusted_devices o WHERE o.device_id = td.device_id AND o.user_id <> td.user_id AND o.cookie_bound_at IS NOT NULL)) AS session_device_adoptable`

// Set once per isolate if users.must_change_password does not exist yet.
let mustChangeColumnMissing = false

async function lookupSessionUser<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>, token: string): Promise<SessionUser | null> {
  const tokenHash = await hashToken(token)
  const nowIso = new Date().toISOString()

  const db = getDb(c.env)
  let probeAdoption = wantsAdoptionProbe(c)
  // Only a deployment that can run a move (lib/maintenance.ts) can hold one.
  const askMoveHold = Boolean(c.env.DATABASE_COPY_OPERATOR_TOKEN || c.env.DB_BACKEND) && writesPastTheWriteLock(c.req?.method, c.req?.path)
  const lookupSql = (mustChangeColumn: string) => `
    SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, u.is_active,
           u.avatar_path, u.updated_at,${askMoveHold ? " EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move') AS move_hold," : ''}
           r.code AS role_code, r.permissions AS role_permissions, r.name AS role_name,${mustChangeColumn}
           s.created_at AS session_created_at, s.expires_at AS session_expires_at,
           s.last_seen_at AS session_last_seen_at,
           s.device_name AS session_device_name, s.device_tz AS session_device_tz${probeAdoption ? ADOPTABLE_COLUMN : ''}
    FROM user_sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE s.token_hash = @token_hash
      AND (s.revoked_at IS NULL)
      AND s.expires_at > @now
      AND u.is_active = 1
      AND u.deleted_at IS NULL
    LIMIT 1
  `
  const lookupParams = { token_hash: tokenHash, now: nowIso }
  let row: SessionLookupRow | undefined
  // A column that does not exist yet is read around, never guessed at: each missing column is recognised by NAME, so one migration being absent can never
  // switch off the handling of another (a D1 without 0304 once lost forced password change for the whole isolate through a broad "no such column" match).
  let adoptionColumnMissing = false
  for (let attempt = 0; ; attempt += 1) {
    try {
      row = await db.prepare(lookupSql(mustChangeColumnMissing ? '' : ' u.must_change_password,')).get<SessionLookupRow>(lookupParams)
      break
    } catch (error) {
      const message = String((error as Error)?.message || error)
      if (attempt < 2 && probeAdoption && /no such column:\s*(td|o)\.cookie_bound_at/i.test(message)) {
        // Worker deployed before migration 0304: read without the adoption question, for this request only. No row can be bound without that column, so
        // adoption has nothing to do either (it is told so below).
        probeAdoption = false
        adoptionColumnMissing = true
      } else if (attempt < 2 && !mustChangeColumnMissing && /no such column:\s*(u\.)?must_change_password\b/i.test(message)) {
        // Worker deployed before migration 0202: every request would 500 on the missing column. Remember it for this isolate and read without it.
        mustChangeColumnMissing = true
      } else throw error
    }
  }

  if (!row) return null
  if (adoptionColumnMissing) (c as unknown as { set(key: string, value: unknown): void }).set(ADOPTABLE_CONTEXT_KEY, false)

  const {
    session_created_at: createdAt,
    session_expires_at: expiresAt,
    session_last_seen_at: lastSeenAt,
    session_device_name: sessionDeviceName,
    session_device_tz: sessionDeviceTz,
    session_device_adoptable: sessionDeviceAdoptable,
    move_hold: moveHold,
    ...user
  } = row

  // Not used for the shop's idle limit (lib/sessionIdle.ts): the sign-in has
  // ended. Only a gap of a week or more, the shortest choice, can reach any
  // limit, so a sign-in in use never pays for reading the setting. A time that
  // cannot be read is NaN and never counts as unused.
  const nowMs = Date.parse(nowIso)
  const lastUsedMs = asUtc(lastSeenAt || createdAt || '')
  if (nowMs - lastUsedMs >= SHORTEST_SESSION_IDLE_MS) {
    const { sessionReachedIdleLimit } = await import('./sessionIdle')
    if (await sessionReachedIdleLimit(db, { tokenHash, lastUsedMs }, nowMs, (work) => c.executionCtx.waitUntil(work))) return null
  }

  if (Number(moveHold) === 1) heldByMove.add(user)
  if (probeAdoption) (c as unknown as { set(key: string, value: unknown): void }).set(ADOPTABLE_CONTEXT_KEY, Number(sessionDeviceAdoptable) === 1)
  sessionDevices.set(user, { deviceName: sessionDeviceName ?? null, deviceTz: sessionDeviceTz ?? null })

  const touchSeconds = getPlanLimits(c.env).sessionTouchIntervalSeconds
  if (isSessionTouchDue(lastSeenAt, Date.parse(nowIso), touchSeconds * 1000)) {
    c.executionCtx.waitUntil(
      db.prepare(`
        UPDATE user_sessions
        SET last_seen_at = CURRENT_TIMESTAMP
        WHERE token_hash = @token_hash
          AND revoked_at IS NULL
          AND expires_at > @observed_at
          AND (
            last_seen_at IS NULL
            OR datetime(last_seen_at) < datetime(@observed_at, @touch_window)
          )
      `).run({ token_hash: tokenHash, observed_at: nowIso, touch_window: `-${touchSeconds} seconds` }),
    )
  }

  c.executionCtx.waitUntil(slideSessionExpiry(c, tokenHash, {
    expires_at: expiresAt,
    duration_ms: sessionDurationMs(token, createdAt, expiresAt),
  }))

  return user
}

// How much of a session's life has to be gone before it is renewed. Half is
// a deliberate middle: renewing on every request would mean an UPDATE on
// every single call, and renewing only near the very end
// leaves almost no margin for a client that is briefly offline.
const SESSION_SLIDE_AFTER_FRACTION = 0.5

/**
 * Extend a live session that is past halfway through its life.
 *
 * Sessions were issued with a FIXED expiry and never renewed, so a session
 * died at a wall-clock moment decided at login regardless of whether the
 * person was in the middle of using the app. That is the reported
 * "'Not authenticated' shows up randomly after leaving it idle, and
 * sometimes I have to log in again": nothing had gone wrong, the window had
 * simply ended.
 *
 * The chosen duration now means "stay signed in for N days OF INACTIVITY"
 * rather than "N days from login", which is what people already assume it
 * means and what the wording ("Keep me signed in for 30 days") implies.
 *
 * The renewal length is the duration chosen at sign-in (sessionDurationMs),
 * not `expires_at - created_at`: created_at never moves, so that interval only
 * equals the chosen duration until the first renewal. A session whose
 * duration cannot be determined is not renewed.
 * The browser retains newly issued transport cookies for at most 399 days;
 * longer/"always" sessions still need an explicit auth operation by that cap.
 *
 * Runs inside waitUntil, so it never adds latency to the request that
 * triggered it, and failure is harmless -- the session simply keeps its
 * current expiry and gets another chance on the next request.
 */
async function slideSessionExpiry<E extends { Bindings: Env } = { Bindings: Env }>(
  c: Context<E>,
  tokenHash: string,
  session: SessionExpiryMetadata,
): Promise<void> {
  try {
    const db = getDb(c.env)
    if (!session?.expires_at) return

    // SQLite's CURRENT_TIMESTAMP writes "YYYY-MM-DD HH:MM:SS" (UTC, no
    // zone marker). Date.parse treats that as LOCAL time in some runtimes,
    // which would skew every comparison here, so the marker is added when
    // it is missing rather than trusting the default parse.
    const expiresAt = asUtc(session.expires_at)
    if (!Number.isFinite(expiresAt)) return

    const ttlMs = session.duration_ms
    if (!ttlMs || ttlMs <= 0) return

    const now = Date.now()
    const remaining = expiresAt - now
    if (remaining <= 0) return
    if (remaining > ttlMs * (1 - SESSION_SLIDE_AFTER_FRACTION)) return

    // Never shorten, and never push past the cookie's own ceiling.
    const nextExpiry = Math.min(now + ttlMs, now + MAX_COOKIE_AGE_MS)
    if (nextExpiry <= expiresAt) return
    const nextExpiryIso = new Date(nextExpiry).toISOString()

    await db.prepare(
      `UPDATE user_sessions SET expires_at = @expires_at
       WHERE token_hash = @token_hash AND revoked_at IS NULL
         AND expires_at = @observed_expiry
         AND julianday(expires_at) > julianday('now')
         AND julianday(@expires_at) > julianday(expires_at)`,
    ).run({ expires_at: nextExpiryIso, token_hash: tokenHash, observed_expiry: session.expires_at })

    // NEVER attach Set-Cookie to ordinary authenticated responses. This
    // request may finish after an explicit login established another actor;
    // an old request cookie must not overwrite the browser's new identity.
  } catch (_) {
    // Best effort by design: see this function's own comment.
  }
}

// The sign-in the request's session descends from: the id of the session
// row a password/OTP/Google sign-in created, shared by every session later
// re-issued from it without the password (POST /session-duration copies it
// into limit_family_id). NULL there means the row IS a sign-in, so the family
// is its own id -- which also covers every row created before migration 0201.
//
// Allowances that must not multiply by minting sessions key on this, not on
// the cookie (lib/currentPasswordGuard.ts, /session-duration's own cap).
// Returns null when the request has no cookie or no matching row. Throws if
// the column is missing (migration 0201 not applied); callers decide.
export async function currentSessionLimitFamily<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): Promise<number | null> {
  return (await currentSessionReissueSource(c))?.limitFamilyId ?? null
}

// What a session re-issued from the request's session inherits: its sign-in
// family and its device. The device comes from the row, never the request
// body, so Devices -> Revoke / Reject still reaches the new session.
// `duration` is what the session was signed in for; null when it cannot be
// determined (a token from before the duration suffix, with a window shorter
// than every named duration).
export type SessionReissueSource = {
  limitFamilyId: number
  deviceId: string | null
  deviceName: string | null
  shopDeviceId: number | null
  duration: { key: string | null; ms: number } | null
}

export async function currentSessionReissueSource<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): Promise<SessionReissueSource | null> {
  const token = getCookie(c, SESSION_COOKIE_NAME)
  if (!token) return null
  const tokenHash = await hashToken(token)
  const row = await getDb(c.env).prepare(
    'SELECT COALESCE(limit_family_id, id) AS family, device_id, device_name, shop_device_id, created_at, expires_at FROM user_sessions WHERE token_hash = @token_hash LIMIT 1',
  ).get<{ family: number | null; device_id: string | null; device_name: string | null; shop_device_id: number | null; created_at: string | null; expires_at: string | null }>({ token_hash: tokenHash })
  const family = Number(row?.family || 0)
  if (!row || !Number.isSafeInteger(family) || family <= 0) return null
  const ms = sessionDurationMs(token, row.created_at, row.expires_at)
  return {
    limitFamilyId: family,
    deviceId: row.device_id || null,
    deviceName: row.device_name || null,
    shopDeviceId: Number(row.shop_device_id) > 0 ? Number(row.shop_device_id) : null,
    duration: ms === null ? null : { key: durationOfToken(token), ms },
  }
}

// "Until I close the browser" reaches less than '1d' although both last 24
// hours on the server: it ends with the browser, '1d' survives a restart.
const durationReach = (key: string | null, ms: number): number => (key === BROWSER_SESSION_DURATION ? ms - 1 : ms)

// True when `requested` keeps someone signed in for longer than the session it
// is chosen from. An unknown current duration counts as shorter, so asking
// for more is never waved through.
export function lengthensSession(current: SessionReissueSource['duration'], requested: { key: string; ms: number }): boolean {
  return !current || durationReach(requested.key, requested.ms) > durationReach(current.key, current.ms)
}

export async function revokeSession<E extends { Bindings: Env } = { Bindings: Env }>(c: Context<E>): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE_NAME)
  if (!token) return
  // A revoked session must never be answered from this request's memo.
  sessionLookupMemo.delete(c)
  const tokenHash = await hashToken(token)
  const db = getDb(c.env)
  await db.prepare("UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE token_hash = ?").run([tokenHash])
  await closeLiveConnections(c.env, sessionTag(tokenHash))
}

// Ported from backend/src/sessionAuth.ts's revokeUserSessions(). Unlike
// revokeSession above (single current cookie), this revokes every live
// session row for the given user id.
//
// `keepCurrentSessionOf`: pass the request context when the person acting IS
// the account owner and has just re-proved who they are (self-service
// password change). Their own session -- the cookie on this request -- is
// kept; every OTHER device is signed out. Without it, changing your own
// password revoked the session that made the change, and the very next
// request bounced you to the login screen. The keep is ignored unless the
// cookie's session belongs to `userId`, so passing it on an admin action
// against somebody else can never spare that person's sessions. With no
// cookie at all it falls back to revoking everything.
//
// `change`: what the sign-ins end for (a new password, an account switched off), saved in the same batch. As two saves, a
// lost second one left a stolen phone signed in behind the new password.
export async function revokeUserSessions<E extends { Bindings: Env } = { Bindings: Env }>(
  env: Env,
  userId: number | string,
  options: { keepCurrentSessionOf?: Context<E> | null; change?: SaveStatement[] } = {},
): Promise<void> {
  const db = getDb(env)
  const token = options.keepCurrentSessionOf ? getCookie(options.keepCurrentSessionOf, SESSION_COOKIE_NAME) : undefined
  const keepTokenHash = token ? await hashToken(token) : null
  await db.batch([...(options.change || []), {
    sql: `UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP
     WHERE user_id = @user_id AND revoked_at IS NULL
       AND (@keep_token_hash IS NULL OR token_hash != @keep_token_hash)`,
    params: { user_id: userId, keep_token_hash: keepTokenHash },
  }])
  await closeLiveConnections(env, userId)
}

// Hono middleware -- equivalent to the original's `authToken` Express
// middleware. Usage: app.use('/protected/*', requireAuth) or per-route:
// app.get('/x', requireAuth, handler). Stores the resolved user on
// c.set('user', ...) for handlers to read via c.get('user').
// What a must-change account may use through requireAuth:
//   - POST .../users/<own id>/change-password (routes/users.ts; it re-checks
//     the current password and that the target is the caller);
//   - GET /api/sync/owner, the app's sign-out probe (frontend/src/api/http.ts
//     recoverUnresolvedSignout). The app believes a sign-out only once this
//     probe reads 401; answered 403 it never sent the logout, so Sign out on
//     the change screen could not finish. It returns who owns the cookie,
//     which /me already tells this session.
const SIGNOUT_PROBE_PATH = /^\/api\/sync\/owner\/?$/
export function allowedWhilePasswordMustChange(method: string, path: string, userId: number | string): boolean {
  const verb = String(method).toUpperCase()
  if (verb === 'GET') return SIGNOUT_PROBE_PATH.test(String(path || ''))
  if (verb !== 'POST') return false
  const match = /\/users\/([^/]+)\/change-password\/?$/.exec(String(path || ''))
  return !!match && Number(match[1]) === Number(userId)
}

export async function requireAuth(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, next: () => Promise<void>) {
  // A router stacked behind another one that already authenticated this
  // request (see getSessionUser's memo note) has nothing left to check.
  // `user` is only ever set below, from a real session lookup.
  if (c.get('user')) return next()
  const user = await getSessionUser(c)
  // `code: 'invalid_session'` matters, not just the message text: the
  // frontend's isInvalidSessionError() (api/http.ts) checks this field
  // first, and only falls back to a regex match against `message` that
  // looks for the phrases "sign in again"/"invalid session"/"cloudflare
  // access" -- none of which appear in the plain "Not authenticated" text
  // this middleware used to send alone. Real, confirmed gap: routes/
  // auth.ts's own /bootstrap handler already sets this code on its 401,
  // but this shared middleware (gating the large majority of other
  // authenticated routes -- organizations, notifications, products,
  // inventory, import-jobs, etc, confirmed by grep across routes/*.ts)
  // did not, so a 401 from any of THOSE routes was invisible to
  // isInvalidSessionError() and anything downstream that relies on it
  // (e.g. isConnectivityError's early "this isn't a connectivity problem,
  // don't retry it like one" check) -- it fell through as an
  // unrecognized generic error instead of the recoverable "your session
  // needs to be re-established" case, which is consistent with the raw
  // "Not authenticated" text still surfacing on-screen even once the
  // shared auth-recovery flow (AppContext.tsx's authRecoveryRef check)
  // had already re-confirmed the session was fine.
  if (!user) return c.json({ error: 'Not authenticated', code: 'invalid_session' }, 401)
  if (heldByMove.has(user)) return c.json({ error: 'Database is moving. Try again in a few minutes.', code: 'database_move_in_progress', maintenance: { mode: 'database-move' } }, 503)
  // Signed in with a publicly known password (S-auth4b): nothing but the
  // self password change and the sign-out probe until it is changed. Logout,
  // /me and /bootstrap do not pass through here. 403 with its own code, never 401 or the
  // "sign in again" wording, so the client does not treat it as a lost session.
  if (Number(user.must_change_password || 0) === 1 && !allowedWhilePasswordMustChange(c.req.method, c.req.path, user.id)) {
    return c.json({ error: 'Your password is publicly known. Change it before continuing.', code: 'password_change_required' }, 403)
  }
  c.set('user', user)
  const device = sessionDevices.get(user)
  const userId = Number(user.id)
  if (device && Number.isSafeInteger(userId)) {
    await requestDeviceScope.run({ userId, ...device }, () => next())
    return
  }
  await next()
}
