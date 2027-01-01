import { Hono, type Context } from 'hono'
import { getDb } from '../lib/db'
import { hashPassword, spendFailedSignInFloor, upgradePasswordHash, verifyPassword, verifySignInPassword } from '../lib/passwordHash'
import { failedSignInFloor, noteLegacyBcryptSeen, noteLegacyBcryptUpgraded } from '../lib/failedSignInCost'
import { createSession, currentSessionReissueSource, lengthensSession, reissueSession, resolveSessionDuration, setSessionCookie, clearSessionCookie, getSessionUser, hasSessionCookie, settingsThroughSession, revokeSession, revokeUserSessions, requireAuth } from '../lib/auth'
import type { SessionUser } from '../lib/auth'
import { issuePasswordResetLink, consumePasswordResetLink, normalizeEmail, isEmailConfigured } from '../lib/verification'
import { audit } from '../lib/audit'
import { storedOrganizationStillOwns } from '../lib/offlineSaleOwnership'
import { encryptSecret, decryptSecret, upgradeLegacySecret, MissingEncryptionKeyError } from '../lib/secretCrypto'
import { generateTotpSecret, verifyTotpStep } from '../lib/totp'
import { isOtpStepReplayed, markOtpStepUsed } from '../lib/otpReplay'
import { isAdminControlUser } from '../lib/permissions'
import { resolvePlanTier } from '../lib/planTier'
import { productPlanSummary } from '../lib/productPlan'
import { checkRateLimit, clientNetworkKey, getClientIp, peekRateLimit, recordRateLimitEvent, releaseRateLimitSlot } from '../lib/rateLimit'
import { newPasswordProblem, newPasswordProblemError, passwordKnownLeaked, setPasswordMustChange, KNOWN_LEAKED_PASSWORD_CODE, KNOWN_LEAKED_PASSWORD_ERROR } from '../lib/passwordPolicy'
import { CURRENT_PASSWORD_RATE_LIMITED_ERROR, verifyCurrentPassword } from '../lib/currentPasswordGuard'
import { settingsVisibleTo } from '../lib/settingsVisibility'
import { requireJsonSameOriginCredentialPost } from '../lib/requestBodyGuard'
// The OTP login-challenge binding -- see lib/otpChallenge.ts's comment for
// the Part-77 finding it closes.
import { issueOtpChallenge, isLiveOtpChallenge, consumeOtpChallenge } from '../lib/otpChallenge'
import { recordFailedLogin, getLoginLockoutState, clearLoginLockout, otpLockoutKey, userIdLockoutKey, worstLockoutState, perNetworkLockoutKey, typedNameKey } from '../lib/loginLockout'
import { recordFailedSignIn, type FailedSignIn } from '../lib/signInFailureLog'
import { requiresDeviceApproval, checkDeviceTrust, type DeviceTrustWaitUntil } from '../lib/deviceTrust'
import { adoptSessionDeviceCookie, isCookieVerifiedDevice, issueDeviceTicket, pinDeviceAfterGate, readDeviceTicket, resolveDeviceId } from '../lib/deviceCookie'
import {
  buildGoogleOauthStartUrl,
  exchangeGoogleOauthCode,
  getGoogleLoginOrigins,
  getGoogleLoginPublicConfig,
  getGoogleLoginRedirectUris,
  getGoogleUserFromTokens,
  matchGooglePkceVerifier,
  normalizeReturnTarget,
  setGooglePkceCookie,
  takeGooglePkceCookie,
  verifyState,
} from '../lib/googleOauth'
import { epochTag, readDataEpoch } from '../lib/readSwitches'
import type { Env } from '../index'

// The request's waitUntil for work the response must not wait on; undefined where no ExecutionContext exists (tests).
function requestWaitUntil(c: { executionCtx: { waitUntil(work: Promise<unknown>): void } }): DeviceTrustWaitUntil | undefined {
  try { const ctx = c.executionCtx; return (work) => ctx.waitUntil(work) } catch { return undefined }
}

// One failed sign-in into the history (lib/signInFailureLog.ts), after the answer: its time never shows whether an account exists.
async function noteFailedSignIn(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, failure: Pick<FailedSignIn, 'step' | 'account' | 'deviceName' | 'deviceTz'>): Promise<void> {
  const work = recordFailedSignIn(c.env, {
    ...failure,
    ip: c.req.header('cf-connecting-ip'),
    country: c.req.header('cf-ipcountry'),
    userAgent: c.req.header('user-agent'),
  })
  const later = requestWaitUntil(c)
  if (later) later(work)
  else await work
}

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

const GENERIC_RESET_REQUEST_RESPONSE = { success: true, message: 'If this account can receive recovery email, reset instructions have been sent.' }
// MIN_PASSWORD_LENGTH now lives in lib/passwordPolicy.ts (shared with
// routes/users.ts) -- see that file's header for why.

// Same defaults as backend/src/routes/auth.ts's AUTH_OTP_MAX_ATTEMPTS/
// AUTH_OTP_IP_MAX_ATTEMPTS env vars (unset there in practice, so these ARE
// the effective production values, not just fallbacks).
const OTP_LIMIT_MAX = 10
const OTP_LIMIT_WINDOW_MS = 10 * 60 * 1000
const OTP_IP_LIMIT_MAX = 25
const OTP_IP_LIMIT_WINDOW_MS = OTP_LIMIT_WINDOW_MS
const OTP_RECOVERY_LIMIT_MAX = 5
const OTP_RECOVERY_LIMIT_WINDOW_MS = 15 * 60 * 1000
// Stable code of the retired /password-reset/otp route (security audit P2-a).
const PASSWORD_RESET_OTP_RETIRED_CODE = 'PASSWORD_RESET_OTP_RETIRED'
/** No new sign-in or credential change while the database is being moved (lib/maintenance.ts 'database-move'). */
const MOVE_REFUSAL = { error: 'Database is moving. Try again in a few minutes.', code: 'database_move_in_progress', maintenance: { mode: 'database-move' } } as const
const ADMIN_APP_NAME = 'Leang Cosmetics Admin'

// Brute-force / credential-stuffing protection on POST /login. Previously
// this endpoint had no rate limiting at all -- unlike /otp/verify and
// /password-reset/*, which both already used checkRateLimit. Two buckets:
// - a per-IP ceiling (catches distributed low-and-slow guessing across many
//   usernames from one source). Every attempt reserves a slot atomically
//   before any DB work (checkRateLimit), so a parallel burst cannot overrun
//   it; a verified password gives the slot back (releaseRateLimitSlot). Only
//   failures stay counted, because every till in a shop shares one public IP
//   and a whole shift signing in must never be refused as "this network".
// - a tighter per-account ceiling (catches focused guessing at one account,
//   even if the attacker rotates IPs), keyed on the typed identifier and,
//   once resolved, on the account id. It counts only FAILED attempts
//   (peekRateLimit before, recordRateLimitEvent in invalidCredentials), so
//   a till login shared by a whole shift can sign in any number of times.
const LOGIN_IP_LIMIT_MAX = 20
const LOGIN_IP_LIMIT_WINDOW_MS = 15 * 60 * 1000
const LOGIN_USER_LIMIT_MAX = 8
const LOGIN_USER_LIMIT_WINDOW_MS = 15 * 60 * 1000
// S-auth4d: the per-account limiter and the escalating lockout are scoped to
// the network (account + IP), so a stranger failing a username locks only
// their own network. What still spans networks is this account-wide FAILURE
// ceiling: guessing spread over many IPs stays bounded, and filling it takes
// 40 failures inside the window from at least two networks (the per-IP
// ceiling is 20), not six from anywhere. Successes never spend it.
const LOGIN_ACCOUNT_WIDE_MAX = 40
const LOGIN_ACCOUNT_WIDE_WINDOW_MS = 15 * 60 * 1000
// SEC1-02: a sign-in that resolves no usable account still spends password
// hash work, as lib/portalAccounts.ts does. Since RELEASE-20261006-VERIFY
// Exception 3, every failed sign-in -- unknown, ambiguous or inactive
// identifier, wrong password, unusable stored hash -- is topped up to the
// same work (lib/passwordHash.ts spendFailedSignInFloor): one PBKDF2 check,
// plus one bcrypt-10 compare while an active staff account still holds a
// legacy bcrypt hash on Paid (lib/failedSignInCost.ts). That closes the hash
// part of the gap. It does not close all of it: a resolved account also
// spends the per-account limiter and lockout D1 calls, and on PLAN_TIER=free
// bcrypt never runs as padding, so a bcrypt account left over there still
// answers slower than an unknown one.

type OtpTargetUser = {
  id: number
  username: string
  name: string
  password: string
  otp_enabled: number
  otp_secret: string | null
  otp_pending_secret: string | null
  permissions: string | null
  role_code: string | null
  role_permissions: string | null
}

async function getOtpTargetUser(env: Env, userId: number | string): Promise<OtpTargetUser | null> {
  const db = getDb(env)
  const row = await db.prepare(`
    SELECT u.id, u.username, u.name, u.password, u.otp_enabled, u.otp_secret, u.otp_pending_secret,
           u.permissions, r.code AS role_code, r.permissions AS role_permissions
    FROM users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.id = ? AND u.deleted_at IS NULL
    LIMIT 1
  `).get<OtpTargetUser>([userId])
  return row || null
}

// Ported from backend/src/authOtpGuards.ts. A user can always manage their
// own OTP; managing someone else's requires admin control over a
// non-admin target (an admin can't be OTP-disabled by another admin).
function canManageOtpTarget(actor: SessionUser | null | undefined, target: OtpTargetUser | null | undefined): boolean {
  const actorId = Number(actor?.id || 0)
  const targetId = Number(target?.id || 0)
  if (!actorId || !targetId) return false
  if (actorId === targetId) return true
  if (!isAdminControlUser(actor)) return false
  if (isAdminControlUser(target)) return false
  return true
}

// P1-4. Self-service /otp/setup and /otp/confirm used to need only a live
// session, so anyone holding a stolen or unattended session could enrol
// THEIR authenticator on the victim's account (or replace the victim's) and
// lock the owner out of their own second factor. A self-service change now
// re-proves the account: the current password on both steps, and -- when an
// authenticator is already active -- a valid, unspent code from it at setup.
// (Confirm then proves possession of the NEW secret with its own code; the
// pending secret it promotes was only ever minted behind that full check.)
// Admin-for-other-user management is unchanged: canManageOtpTarget still
// decides it, and it never asks for the target's password.
// Refusals answer 400, never 401: the frontend's apiFetch treats a 401 on an
// authenticated /api path as a dead session and signs the user out.
const OTP_SELF_REAUTH_LIMIT_MAX = 10
const OTP_SELF_REAUTH_LIMIT_WINDOW_MS = 15 * 60 * 1000

async function selfOtpReauthFailure(
  env: Env,
  actor: SessionUser,
  target: OtpTargetUser,
  body: { password?: unknown; currentToken?: unknown },
  options: { requireCurrentCode: boolean },
): Promise<{ status: 400 | 429; error: string; code: string } | null> {
  if (Number(actor?.id || 0) !== Number(target.id)) return null
  const limit = await checkRateLimit(env, 'auth:otp_self_reauth', `uid:${target.id}`, OTP_SELF_REAUTH_LIMIT_MAX, OTP_SELF_REAUTH_LIMIT_WINDOW_MS)
  if (!limit.allowed) return { status: 429, error: 'Too many attempts. Please try again later.', code: 'otp_reauth_rate_limited' }
  const password = String(body.password ?? '')
  if (!password.trim()) return { status: 400, error: 'Current password is required', code: 'current_password_required' }
  if (!(await verifyPassword(password, target.password, env)).ok) return { status: 400, error: 'Incorrect password', code: 'incorrect_password' }
  if (options.requireCurrentCode && target.otp_enabled && target.otp_secret) {
    const activeSecret = await decryptSecret(target.otp_secret, env.APP_ENCRYPTION_KEY)
    const step = activeSecret ? await verifyTotpStep(activeSecret, String(body.currentToken ?? '')) : null
    if (step === null || await isOtpStepReplayed(env, target.id, step)) {
      return { status: 400, error: 'Enter the current code from your existing authenticator app.', code: 'current_otp_required' }
    }
    await markOtpStepUsed(env, target.id, step)
  }
  return null
}

function requiresSelfOtpDisablePassword(actor: SessionUser | null | undefined, target: OtpTargetUser | null | undefined, password: unknown): boolean {
  const actorId = Number(actor?.id || 0)
  const targetId = Number(target?.id || 0)
  if (!actorId || !targetId || actorId !== targetId) return false
  return !String(password || '').trim()
}

// Login CSRF (the staff twin of G38 E5). The global originGuard (F4) lets a
// write through when it carries NEITHER Origin nor Sec-Fetch-Site, and these
// handlers read c.req.json(), which parses a text/plain body. A cross-site
// form or no-preflight text/plain fetch could therefore sign a victim's
// browser into an attacker's staff account, or drive a reset, wherever a
// browser omits those headers. Every unauthenticated credential write must be
// a same-origin JSON request (lib/requestBodyGuard credentialPostRefusal):
// 415 credential_json_required / 403 credential_origin_refused. The admin app
// sends every call through apiFetch (frontend/src/api/http.ts) with
// Content-Type application/json from its own origin, so it passes.
// Registered before the handlers so Hono runs it first.
app.use('/login', requireJsonSameOriginCredentialPost)
app.use('/otp/verify', requireJsonSameOriginCredentialPost)
app.use('/password-reset/*', requireJsonSameOriginCredentialPost)
app.use('/oauth/start', requireJsonSameOriginCredentialPost)
app.use('/device-status', requireJsonSameOriginCredentialPost)

// The cookie of the new sign-in takes the place of the one this browser had. Nobody can sign that one out any more, so it ends
// here. The new sign-in never fails because of it.
async function endReplacedSignIn(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>): Promise<void> {
  try { await revokeSession(c) } catch (error) { console.warn('[auth] the replaced sign-in was not ended', error) }
}

app.post('/login', async (c) => {
  const body = await c.req.json<{ username: string; password: string; sessionDuration?: string; deviceName?: string; deviceId?: string; deviceTz?: string }>().catch(() => null)
  if (typeof body?.username !== 'string' || typeof body.password !== 'string' || !body.username || !body.password) {
    return c.json({ error: 'Username and password are required', code: 'credentials_required' }, 400)
  }

  const ip = getClientIp(c.req.raw)
  const network = clientNetworkKey(ip)

  // Checked before touching the DB for credentials so a saturated bucket
  // can't be worked around by varying the username -- the per-IP limit
  // below the username lookup would otherwise still let an attacker burn
  // through the per-user bucket for many different usernames in parallel.
  const ipLimit = await checkRateLimit(c.env, 'auth:login_ip', network, LOGIN_IP_LIMIT_MAX, LOGIN_IP_LIMIT_WINDOW_MS)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Too many login attempts from this network. Please try again later.', code: 'login_rate_limited_network' }, 429)
  }

  // Persistent, escalating per-username lockout (see lib/loginLockout.ts) --
  // separate from and checked ahead of the sliding-window userLimit below,
  // since that window resets on its own and doesn't escalate the wait.
  // Checked before the DB credential lookup for the same reason as the IP
  // limit above -- a locked account shouldn't get a password compare at all.
  const typedKey = await typedNameKey(c.env, body.username)
  const typedLockoutKey = perNetworkLockoutKey(typedKey, ip)
  const lockoutState = await getLoginLockoutState(c.env, typedLockoutKey)
  // Before any account is looked up or written: every identifier gets the same answer.
  if (lockoutState.moving) return c.json(MOVE_REFUSAL, 503)
  if (lockoutState.locked) {
    return c.json({
      error: `Too many failed login attempts. Please wait ${lockoutState.retryAfterSeconds} seconds and try again.`,
      code: 'login_locked',
      locked: true,
      retryAfterSeconds: lockoutState.retryAfterSeconds,
      failedAttempts: lockoutState.failedCount,
    }, 429)
  }

  const db = getDb(c.env)

  // The sign-in field is labelled "Username, name, email, or phone" and has
  // been for a long time, but this query only ever matched `u.username` --
  // so signing in with a name, an email address or a phone number failed
  // with "Invalid username or password", which reads as a wrong password
  // rather than an unsupported identifier. Real, confirmed mismatch between
  // what the UI promises and what the server accepts.
  //
  // Resolution order is deliberate. `username` is checked on its own first
  // and wins outright: it is the only column with a uniqueness constraint,
  // so an exact username match can never be ambiguous, and a person whose
  // username happens to equal someone else's *name* must still get their
  // own account.
  //
  // The other three are matched together, and only accepted when they
  // identify EXACTLY ONE account. `name` in particular is not unique in
  // this database (staff share display names), and logging somebody into
  // the wrong account because two people are both called "Dara" would be a
  // far worse failure than asking them to use their username. An ambiguous
  // identifier therefore falls through to the same generic failure below as
  // a non-existent one -- deliberately identical, so the response cannot be
  // used to discover which names or phone numbers are shared.
  const identifier = String(body.username ?? '').trim()
  const identifierLower = identifier.toLowerCase()
  const identifierPhone = identifier.replace(/[^\d+]/g, '')

  const SELECT_LOGIN_USER = `
    SELECT u.id, u.username, u.name, u.password, u.organization_id, u.role_id, u.permissions, u.is_active, u.otp_enabled, u.otp_secret,
           r.code AS role_code, r.permissions AS role_permissions
    FROM users u
    LEFT JOIN roles r ON r.id = u.role_id
  `
  type LoginUserRow = { id: number; username: string; name: string; password: string; organization_id: number | null; role_id: number | null; permissions: string; is_active: number; otp_enabled: number; otp_secret: string | null; role_code: string | null; role_permissions: string | null }

  let user = await db.prepare(`
    ${SELECT_LOGIN_USER}
    WHERE lower(u.username) = lower(@identifier) AND u.deleted_at IS NULL
    LIMIT 1
  `).get<LoginUserRow>({ identifier })

  if (!user) {
    // LIMIT 2, not 1: the second row is what tells us the identifier is
    // ambiguous. Fetching only one would silently pick an arbitrary account.
    const candidates = await db.prepare(`
      ${SELECT_LOGIN_USER}
      WHERE u.deleted_at IS NULL
        AND (
          lower(trim(COALESCE(u.email, ''))) = @identifierLower
          OR (@identifierPhone <> '' AND COALESCE(u.phone_lookup, '') = @identifierPhone)
          OR lower(trim(COALESCE(u.name, ''))) = @identifierLower
        )
      LIMIT 2
    `).all<LoginUserRow>({ identifierLower, identifierPhone })
    if (candidates && candidates.length === 1) user = candidates[0]
  }

  const userLimitKey = `user:${typedKey}@${network}`
  const userLimit = await peekRateLimit(c.env, 'auth:login_user', userLimitKey, LOGIN_USER_LIMIT_MAX, LOGIN_USER_LIMIT_WINDOW_MS)
  if (!userLimit.allowed) {
    return c.json({ error: 'Too many login attempts for this account. Please try again later.', code: 'login_rate_limited_account' }, 429)
  }

  // P2-1: the typed-identifier bucket and lockout above give every alias of
  // one account (username in any case, email, phone, display name) its own
  // allowance, so rotating aliases multiplied the guesses. Once the account
  // is resolved, the same limiter and lockout are ALSO keyed on its id,
  // which every alias shares. The answers are the same shapes as above.
  const resolvedLockoutKey = user ? perNetworkLockoutKey(userIdLockoutKey(user.id), ip) : null
  const accountLimitKey = user ? `uid:${user.id}@${network}` : null
  const accountWideKey = user ? `uid:${user.id}` : null
  if (user && resolvedLockoutKey && accountLimitKey && accountWideKey) {
    const accountWide = await peekRateLimit(c.env, 'auth:login_account', accountWideKey, LOGIN_ACCOUNT_WIDE_MAX, LOGIN_ACCOUNT_WIDE_WINDOW_MS)
    if (!accountWide.allowed) {
      return c.json({ error: 'Too many login attempts for this account. Please try again later.', code: 'login_rate_limited_account' }, 429)
    }
    const accountLimit = await peekRateLimit(c.env, 'auth:login_user', accountLimitKey, LOGIN_USER_LIMIT_MAX, LOGIN_USER_LIMIT_WINDOW_MS)
    if (!accountLimit.allowed) {
      return c.json({ error: 'Too many login attempts for this account. Please try again later.', code: 'login_rate_limited_account' }, 429)
    }
    const accountLockout = await getLoginLockoutState(c.env, resolvedLockoutKey)
    if (accountLockout.locked) {
      return c.json({
        error: `Too many failed login attempts. Please wait ${accountLockout.retryAfterSeconds} seconds and try again.`,
        code: 'login_locked',
        locked: true,
        retryAfterSeconds: accountLockout.retryAfterSeconds,
        failedAttempts: accountLockout.failedCount,
      }, 429)
    }
  }

  // Same response whether the user doesn't exist or the password is wrong --
  // ported deliberately from the original, which avoids confirming which
  // usernames exist via response differences (a real, if minor, security
  // property worth keeping even in this scoped-down port). Every failure
  // path here also feeds the escalating lockout counter above -- "if login
  // fails more than 5 times it lets you wait, tells you that, and
  // increments every time until successful" applies the same to a wrong
  // password and to a username that doesn't exist, so a probe against
  // unknown usernames can't dodge the counter either.
  const invalidCredentials = async () => {
    // Only a failure spends the per-account allowance (see LOGIN_USER_LIMIT_MAX).
    await recordRateLimitEvent(c.env, 'auth:login_user', userLimitKey)
    if (accountLimitKey) await recordRateLimitEvent(c.env, 'auth:login_user', accountLimitKey)
    if (accountWideKey) await recordRateLimitEvent(c.env, 'auth:login_account', accountWideKey)
    const typedFailure = await recordFailedLogin(c.env, typedLockoutKey)
    const failure = resolvedLockoutKey
      ? worstLockoutState(typedFailure, await recordFailedLogin(c.env, resolvedLockoutKey))
      : typedFailure
    await noteFailedSignIn(c, { step: 'password', account: user ?? null, deviceName: body.deviceName, deviceTz: body.deviceTz })
    if (failure.locked) {
      return c.json({
        error: `Too many failed login attempts. Please wait ${failure.retryAfterSeconds} seconds and try again.`,
        code: 'login_locked',
        locked: true,
        retryAfterSeconds: failure.retryAfterSeconds,
        failedAttempts: failure.failedCount,
      }, 429)
    }
    // The typed identifier's own count only (SEC1-02): the account-wide count
    // showed that two spellings of a phone, or an email and a username, are
    // one account.
    return c.json({ error: 'Invalid username or password', code: 'invalid_credentials', failedAttempts: typedFailure.failedCount }, 401)
  }

  // Resolved before branching on the account, so its (cached) lookup is spent
  // on every path alike. See SEC1-02 above.
  const failureFloor = await failedSignInFloor(c.env, db, 'users')
  if (!user || !user.is_active) {
    await spendFailedSignInFloor(body.password, c.env, null, failureFloor)
    return invalidCredentials()
  }
  const passwordCheck = await verifySignInPassword(body.password, user.password, c.env)
  if (passwordCheck.scheme === 'bcrypt') noteLegacyBcryptSeen('users')
  if (!passwordCheck.ok) {
    await spendFailedSignInFloor(body.password, c.env, passwordCheck.spent, failureFloor)
    return invalidCredentials()
  }
  // E6: a right password on a legacy bcrypt (or other-count) hash is
  // rewritten once in the current format, so every later sign-in costs one
  // PBKDF2 check -- what keeps sign-in inside the Workers Free CPU limit.
  // Compare-and-set; a failed rewrite never fails the sign-in.
  if (passwordCheck.needsRehash) {
    const upgraded = await upgradePasswordHash(db, 'users', user.id, body.password, user.password, c.env)
    if (upgraded && passwordCheck.scheme === 'bcrypt') noteLegacyBcryptUpgraded('users')
  }

  // S-auth4b: a right password that is publicly known (in git history) still
  // signs in -- refusing it would lock the owner out -- but the account is
  // marked must_change_password, and requireAuth then refuses everything but
  // the self password change. Checked here, the one place the plaintext
  // exists. The password itself is never logged or audited.
  const signedInWithLeakedPassword = await passwordKnownLeaked(body.password, c.env)
  if (signedInWithLeakedPassword) {
    await setPasswordMustChange(getDb(c.env), user.id, true)
    await audit(c.env, user.id, user.username, 'login_known_leaked_password', 'user', user.id, { mustChangePassword: true })
  }

  // A right password is not a guess: hand back the network slot reserved
  // above, so shared tills behind one IP never fill the per-IP ceiling.
  await releaseRateLimitSlot(c.env, 'auth:login_ip', network, ipLimit.slot)

  // Password matched -- clear the lockout counter here (not only at full
  // session creation further down) so an OTP-enabled account's counter
  // resets as soon as the *password* step succeeds, same as it would for
  // an account with no second factor. The OTP code itself has its own,
  // separate rate limiting (OTP_LIMIT_MAX/OTP_IP_LIMIT_MAX below).
  await clearLoginLockout(c.env, typedLockoutKey)
  if (resolvedLockoutKey) await clearLoginLockout(c.env, resolvedLockoutKey)

  // Device-approval gate -- every non-administrator role must be approved
  // once per device. Administrator-control accounts remain able to manage
  // approvals after a browser reset or device replacement.
  // The id the gate, the session and the response all use: the signed device
  // cookie's id when there is one, else the body's (see lib/deviceCookie.ts).
  let deviceId = body.deviceId
  let echoedDeviceId: string | undefined
  let shopDeviceId: number | undefined
  if (requiresDeviceApproval(user)) {
    deviceId = (await resolveDeviceId(c, user.id, body.deviceId)) || body.deviceId
    echoedDeviceId = deviceId
    const trustCheck = await checkDeviceTrust(c.env, user.id, deviceId, {
      userName: user.username,
      deviceName: body.deviceName,
      userAgent: c.req.header('user-agent'),
      ip,
      country: c.req.header('cf-ipcountry'),
      cookieVerified: isCookieVerifiedDevice(c, deviceId),
    }, requestWaitUntil(c))
    if (trustCheck.status === 'approved') shopDeviceId = trustCheck.shopDeviceId
    // The one place the device cookie is set: after the gate has answered, never for a refused id.
    deviceId = await pinDeviceAfterGate(c, deviceId, trustCheck)
    echoedDeviceId = deviceId
    if (trustCheck.status !== 'approved') {
      if (trustCheck.status === 'rejected') {
        await audit(c.env, user.id, user.username, 'login_device_rejected', 'user', user.id, { deviceId })
        return c.json({ error: 'This device was denied access by an administrator. Contact your admin if this is unexpected.', code: 'device_rejected', deviceStatus: 'rejected' }, 403)
      }
      await audit(c.env, user.id, user.username, 'login_device_pending', 'user', user.id, {
        deviceId,
        deviceName: body.deviceName || null,
        userAgent: c.req.header('user-agent') || null,
        ip: ip || null,
        country: c.req.header('cf-ipcountry') || null,
        status: trustCheck.status,
        roleCode: user.role_code,
        ...('claimedRowId' in trustCheck && trustCheck.claimedRowId ? { claimedTrustedDeviceRowId: trustCheck.claimedRowId } : {}),
      })
      return c.json({
        deviceApprovalRequired: true,
        deviceStatus: trustCheck.status === 'missing_device_id' ? 'pending' : trustCheck.status,
        ...(echoedDeviceId ? { deviceId: echoedDeviceId } : {}),
        ...(await pendingDeviceTicket(c.env, user.id, echoedDeviceId, trustCheck.status)),
        message: 'This device is awaiting administrator approval before you can sign in.',
      }, 200)
    }
  }

  // Login-time TOTP gate -- previously this Worker never checked
  // otp_enabled at all, so any account with 2FA turned on was fully
  // bypassed by hitting /login directly with just the password. Now
  // matches backend/src/routes/auth.ts: a password match on an OTP-enabled
  // account returns `otpRequired` instead of a session; the frontend
  // (Login.tsx) already handles this shape and prompts for the code, which
  // completes at POST /otp/verify below.
  if (user.otp_enabled) {
    const otpSecret = await decryptSecret(user.otp_secret, c.env.APP_ENCRYPTION_KEY)
    if (!otpSecret) {
      return c.json({ error: 'Two-factor authentication is unavailable for this account. Please contact an administrator.', code: 'otp_unavailable' }, 503)
    }
    // The challenge binds the upcoming /otp/verify to THIS successful
    // password (+ device) step -- see the challenge helpers above.
    return c.json({ otpRequired: true, userId: user.id, otpChallenge: await issueOtpChallenge(c.env, user.id), ...(echoedDeviceId ? { deviceId: echoedDeviceId } : {}) })
  }

  const session = await createSession(c.env, user.id, {
    sessionDuration: body.sessionDuration,
    deviceName: body.deviceName,
    deviceId,
    shopDeviceId,
    // deviceTz was sent by the frontend on every /login call but silently
    // dropped here -- /refresh and /session-duration already capture it
    // the same way, so login was the one place a device's timezone never
    // got recorded. Found via a frontend<->backend request-body contract
    // diff, not a live bug report.
    deviceTz: body.deviceTz,
    userAgent: c.req.header('user-agent'),
    ip: c.req.header('cf-connecting-ip') || undefined,
  })
  await endReplacedSignIn(c)
  setSessionCookie(c, session.token, session.expiresAt)

  return c.json({
    success: true,
    user: {
      // The one sign-in serializer, shared with the authenticator step and
      // Google sign-in; it carries the role half too (see buildUserPayload).
      ...buildUserPayload(user),
      // role_code / role_permissions were queried above but never returned
      // here, unlike GET /me and GET /bootstrap which both include them.
      //
      // Real, reproduced consequence: most users hold NO permissions of
      // their own -- `users.permissions` is `{}` and every grant comes from
      // their role (the built-in admin is exactly this: `{}` on the user,
      // `{"all":true}` on the role). The frontend merges the two
      // (AppContext's getMergedPermissionsRaw), so a user object missing
      // role_permissions resolves to NO permissions at all: the nav
      // collapses to the two unpermissioned pages, and every gated control
      // disappears.
      //
      // That was normally masked because the app re-fetches GET
      // /auth/bootstrap right after login and overwrites the user with the
      // complete row. It is NOT masked whenever that follow-up cannot run:
      // appBootstrapTransport falls back to a purely local bootstrap
      // (readStoredUser) when no sync-server URL resolves -- which is the
      // default on the Vite dev server, and also the offline path -- and
      // then the login payload IS the session user for the rest of it.
      // Reproduced live: signing in as `admin` against the dev server left
      // an app showing only Notes and Library, with the profile chip
      // reading "No role".
      //
      // Returning them here makes the login response self-sufficient and
      // consistent with /me and /bootstrap, so no caller depends on a
      // follow-up request to become correctly authorized.
      role_code: user.role_code,
      role_permissions: user.role_permissions,
      must_change_password: (signedInWithLeakedPassword || await accountMustChangePassword(c.env, user.id)) ? 1 : 0,
    },
    sessionExpiresAt: session.expiresAt,
    sharedDevice: await deviceUsedByAnotherAccount(c.env, user.id, deviceId),
    ...(echoedDeviceId ? { deviceId: echoedDeviceId } : {}),
  })
})

// POST /api/auth/device-status { ticket } -- has the admin decided on the device this
// ticket names? One indexed read, no session, no cookie: it answers a status and
// nothing else, so the waiting sign-in screen can continue by itself.
const DEVICE_STATUS_LIMIT_MAX = 20
const DEVICE_STATUS_LIMIT_WINDOW_MS = 60 * 1000

app.post('/device-status', async (c) => {
  const body = await c.req.json<{ ticket?: unknown }>().catch(() => ({} as { ticket?: unknown }))
  const ticket = await readDeviceTicket(c.env, body.ticket)
  if (!ticket) return c.json({ status: 'expired' })
  // The waiting screen asks every 10 s (6 a minute); only a valid ticket reaches the limiter, so a bad one still costs no D1 call.
  const limit = await checkRateLimit(c.env, 'auth:device_status', `${ticket.userId}:${ticket.deviceId}`, DEVICE_STATUS_LIMIT_MAX, DEVICE_STATUS_LIMIT_WINDOW_MS)
  if (!limit.allowed) {
    c.header('Retry-After', String(limit.retryAfterSeconds))
    return c.json({ error: 'Too many status checks. Please wait a moment.', code: 'device_status_rate_limited', retryAfterSeconds: limit.retryAfterSeconds }, 429)
  }
  const row = await getDb(c.env).prepare('SELECT status FROM trusted_devices WHERE user_id = @user_id AND device_id = @device_id LIMIT 1')
    .get<{ status: string }>({ user_id: ticket.userId, device_id: ticket.deviceId })
  return c.json({ status: row?.status || 'missing' })
})

// Empties the browser's HTTP cache for this origin so no /api body outlives the sign-out on a shared till. Only
// "cache": "storage" would also wipe the PWA's app-code cache and the drafts the owner keeps.
const CLEAR_HTTP_CACHE = '"cache"'

app.post('/logout', async (c) => {
  const body: unknown = await c.req.json().catch(() => null)
  if (body && typeof body === 'object' && ('expected_actor_id' in body || 'expected_organization_id' in body)) {
    const expectedActor = 'expected_actor_id' in body ? body.expected_actor_id : undefined
    const expectedOrg = 'expected_organization_id' in body ? body.expected_organization_id : undefined
    if (typeof expectedActor !== 'number' || !Number.isSafeInteger(expectedActor) || expectedActor <= 0
      || !(expectedOrg === null || (typeof expectedOrg === 'number' && Number.isSafeInteger(expectedOrg) && expectedOrg > 0))) {
      return c.json({ error: 'The original sign-out account is required.', code: 'invalid_signout_owner' }, 400)
    }
    const user = await getSessionUser(c)
    if (!user) {
      c.header('Clear-Site-Data', CLEAR_HTTP_CACHE)
      return c.json({ error: 'Not authenticated', code: 'invalid_session' }, 401)
    }
    if (user.id !== expectedActor || !storedOrganizationStillOwns(expectedOrg, user.organization_id ?? null)) {
      return c.json({ error: 'The signed-in account changed. This sign-out did not change it.', code: 'signout_actor_changed' }, 409)
    }
  }
  // Legacy explicit logout remains compatible. Guarded retries target the
  // original account, including a newer session of that same account, never B.
  await revokeSession(c)
  clearSessionCookie(c)
  c.header('Clear-Site-Data', CLEAR_HTTP_CACHE)
  return c.json({ ok: true })
})

app.get('/me', async (c) => {
  const user = await getSessionUser(c)
  // Same `code: 'invalid_session'` fix as lib/auth.ts's requireAuth -- this
  // route does its own inline getSessionUser check rather than going
  // through that shared middleware, so it needed the identical fix
  // applied separately.
  if (!user) return c.json({ error: 'Not authenticated', code: 'invalid_session' }, 401)
  if (requiresDeviceApproval(user)) await adoptSessionDeviceCookie(c, user.id)
  return c.json({ user })
})

app.get('/bootstrap', async (c) => {
  // Perf F5: read settings alongside the session lookup, not after it.
  // No user: discarded unread (the catch keeps a failed read off the 401).
  // No cookie: no read, so anonymous callers cost zero statements.
  const settingsRead = hasSessionCookie(c) ? settingsThroughSession(c) : null
  settingsRead?.catch(() => {})
  const user = await getSessionUser(c)
  if (!user) {
    return c.json({ error: 'Not authenticated', code: 'invalid_session' }, 401)
  }
  if (requiresDeviceApproval(user)) await adoptSessionDeviceCookie(c, user.id)
  // The data epoch rides the same per-isolate read as the read switches (planTier.ts readSwitchMemoSeconds), and is asked for only once there is a session: a 401 never
  // starts a read it would not wait for. Its tag is the runtime's dataEpoch: a client that sees a different one than it stored (a restore,
  // a cutover) drops its caches and keeps its drafts and carts (api/epochReset.ts). It is deliberately not the runtime's dataRootKey:
  // that key resets ALL local state, including every unsent draft and cart.
  const epochRead = readDataEpoch(c.env)

  // Read again when the session's row changed between the two reads: a page never starts with no settings at all.
  const readAhead = await settingsRead
  const settingsRows = readAhead?.length ? readAhead : await getDb(c.env).prepare('SELECT key, value FROM settings').all<{ key: string; value: string | null }>()
  // Same visibility rule as GET /api/settings, through the same function: this
  // payload reaches every logged-in account, so Drive OAuth tokens and system
  // rows are stripped, and the Settings-only rows (Telegram routing, Drive sync,
  // audit retention) go to accounts with Settings access alone.
  const settings = settingsVisibleTo(
    user,
    Object.fromEntries(settingsRows.map((row) => [row.key, row.value])),
  )

  const dataEpoch = await epochTag(await epochRead)
  return c.json({
    user,
    settings,
    organization: null,
    group: null,
    system: {
      runtime: {
        ...(dataEpoch ? { dataEpoch } : {}),
        runtime: 'cloudflare-workers',
        database: 'd1',
        objectStorage: 'r2',
        cache: 'kv',
        // 'free' | 'paid'. The bootstrap is the one payload every client
        // already reads on login, so the app knows which ceilings apply
        // without a second round trip. See lib/planTier.ts.
        plan: resolvePlanTier(c.env),
      },
      plan: productPlanSummary(c.env),
    },
  })
})

// ---- Password reset via email (real implementation, see lib/verification.ts) ----
//
// Matches the flow already built into the frontend (Login.tsx +
// api/authTransport.ts): /password-reset/email sends a magic link (the
// client passes redirectTo = its own current URL; the emailed link is that
// URL with #access_token=...&type=recovery appended). The client parses
// that token off the URL when it lands back on the page and POSTs it to
// /password-reset/complete along with the new password.
//
// /email deliberately returns the exact same response whether the
// identifier matched a real account, had no email on file, was
// rate-limited, or the email provider isn't configured -- anything else
// would let a caller enumerate valid usernames/emails or probe account
// state.
app.post('/password-reset/email', async (c) => {
  const body = await c.req.json<{ identifier?: string; redirectTo?: string }>().catch(() => ({} as { identifier?: string; redirectTo?: string }))
  const identifier = String(body.identifier || '').trim()
  if (!identifier) return c.json(GENERIC_RESET_REQUEST_RESPONSE)

  const db = getDb(c.env)
  const found = await db.prepare(c.env.DATABASE_COPY_OPERATOR_TOKEN || c.env.DB_BACKEND ? `
    SELECT * FROM (SELECT id, email, 0 AS moving FROM users
    WHERE (lower(username) = lower(@identifier) OR lower(email) = lower(@identifier))
      AND deleted_at IS NULL AND is_active = 1
    LIMIT 1)
    UNION ALL SELECT NULL, NULL, 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move'
  ` : `
    SELECT id, email FROM users
    WHERE (lower(username) = lower(@identifier) OR lower(email) = lower(@identifier))
      AND deleted_at IS NULL AND is_active = 1
    LIMIT 1
  `).all<{ id: number; email: string | null; moving?: number }>({ identifier })
  if (found.some((row) => Number(row.moving) === 1)) return c.json(MOVE_REFUSAL, 503)
  const user = found[0]

  const connectingIp = c.req.header('cf-connecting-ip')
  const requesterIp = connectingIp ? clientNetworkKey(connectingIp) : null
  if (user?.email) {
    // Not branching on { issued, sent } -- see above -- and not waited for either: only a real account
    // has an email to send, so an answer that waits for it tells by its time that the account exists.
    const sending = issuePasswordResetLink(c.env, user.id, normalizeEmail(user.email), String(body.redirectTo || ''), requesterIp)
      .then(() => {}, (error) => { console.error('[auth] the reset link could not be made', (error as Error)?.name || 'error') })
    const waitUntil = requestWaitUntil(c)
    if (waitUntil) waitUntil(sending)
    else await sending
  }

  return c.json(GENERIC_RESET_REQUEST_RESPONSE)
})

// ---- Password reset by administrator approval (S-auth4c) ----
//
// The third recovery method, next to the emailed link (/password-reset/email)
// and the authenticator code (/password-reset/otp): someone who has neither
// asks an administrator. This records a pending request that administrators
// see in Users (GET /api/users/password-reset-requests); the administrator
// resolves it with the existing admin reset-password action, which marks the
// request resolved, or dismisses it. Nothing about the account changes here.
//
// Same no-enumeration rule as /email: one identical answer whether the
// identifier matched one active account, none, several, or was rate-limited.
// Limits: per network and per typed identifier, so the admin list cannot be
// flooded and one account cannot be spammed; a repeat while a request is
// already pending adds nothing (partial unique index, migration 0203).
const ADMIN_RESET_REQUEST_RESPONSE = {
  success: true,
  message: 'If this account exists, an administrator has been asked to reset its password.',
}
const ADMIN_RESET_REQUEST_IP_MAX = 5
const ADMIN_RESET_REQUEST_IDENTIFIER_MAX = 3
const ADMIN_RESET_REQUEST_WINDOW_MS = 60 * 60 * 1000

app.post('/password-reset/admin-request', async (c) => {
  const body = await c.req.json<{ identifier?: string; deviceName?: string }>().catch(() => ({} as { identifier?: string; deviceName?: string }))
  const identifier = String(body.identifier || '').trim()
  if (!identifier || identifier.length > 200) return c.json(ADMIN_RESET_REQUEST_RESPONSE)

  const ip = getClientIp(c.req.raw)
  const ipLimit = await checkRateLimit(c.env, 'auth:password_reset_admin_ip', clientNetworkKey(ip), ADMIN_RESET_REQUEST_IP_MAX, ADMIN_RESET_REQUEST_WINDOW_MS)
  if (!ipLimit.allowed) return c.json(ADMIN_RESET_REQUEST_RESPONSE)
  const identifierLimit = await checkRateLimit(c.env, 'auth:password_reset_admin_identifier', await typedNameKey(c.env, identifier), ADMIN_RESET_REQUEST_IDENTIFIER_MAX, ADMIN_RESET_REQUEST_WINDOW_MS)
  if (!identifierLimit.allowed) return c.json(ADMIN_RESET_REQUEST_RESPONSE)

  const db = getDb(c.env)
  // LIMIT 2: an identifier naming two accounts (a shared email) is ambiguous
  // and records nothing, rather than asking about an arbitrary one.
  const found = await db.prepare(c.env.DATABASE_COPY_OPERATOR_TOKEN || c.env.DB_BACKEND ? `
    SELECT * FROM (SELECT id, username, 0 AS moving FROM users
    WHERE (lower(username) = lower(@identifier) OR lower(email) = lower(@identifier))
      AND deleted_at IS NULL AND is_active = 1
    LIMIT 2)
    UNION ALL SELECT NULL, NULL, 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move'
  ` : `
    SELECT id, username FROM users
    WHERE (lower(username) = lower(@identifier) OR lower(email) = lower(@identifier))
      AND deleted_at IS NULL AND is_active = 1
    LIMIT 2
  `).all<{ id: number; username: string; moving?: number }>({ identifier })
  if (found.some((row) => Number(row.moving) === 1)) return c.json(MOVE_REFUSAL, 503)
  const rows = found
  if (rows.length !== 1) return c.json(ADMIN_RESET_REQUEST_RESPONSE)
  const user = rows[0]
  try {
    const inserted = await db.prepare(`
      INSERT OR IGNORE INTO password_reset_requests (user_id, request_ip, device_name, status)
      VALUES (@user_id, @ip, @device_name, 'pending')
    `).run({ user_id: user.id, ip: ip || null, device_name: String(body.deviceName || '').trim().slice(0, 120) || null })
    const changes = Number((inserted as { changes?: number; meta?: { changes?: number } })?.changes ?? (inserted as { meta?: { changes?: number } })?.meta?.changes ?? 0)
    if (changes > 0) {
      await audit(c.env, user.id, user.username, 'password_reset_admin_requested', 'user', user.id, { ip: ip || null })
    }
  } catch (error) {
    // Before migration 0203: nothing to record into. Same answer regardless.
    if (!/no such table/i.test(String((error as Error)?.message || error))) throw error
  }
  return c.json(ADMIN_RESET_REQUEST_RESPONSE)
})

app.post('/password-reset/complete', async (c) => {
  const body = await c.req.json<{ accessToken?: string; newPassword?: string }>().catch(() => ({} as { accessToken?: string; newPassword?: string }))
  const accessToken = String(body.accessToken || '').trim()
  const newPassword = String(body.newPassword || '')

  if (!accessToken || !newPassword) {
    return c.json({ success: false, error: 'Recovery link and new password are required' }, 400)
  }
  const passwordProblem = newPasswordProblem(newPassword)
  if (passwordProblem) {
    return c.json({ success: false, error: newPasswordProblemError(passwordProblem), code: passwordProblem }, 400)
  }
  if (await passwordKnownLeaked(newPassword, c.env)) {
    return c.json({ success: false, error: KNOWN_LEAKED_PASSWORD_ERROR, code: KNOWN_LEAKED_PASSWORD_CODE }, 400)
  }

  const result = await consumePasswordResetLink(c.env, accessToken)
  if (!result.ok) {
    if (result.reason === 'moving') return c.json({ success: false, ...MOVE_REFUSAL }, 503)
    return c.json({ success: false, error: result.reason === 'expired' ? 'Recovery link has expired. Please request a new one.' : 'Recovery link is invalid or already used.' }, 400)
  }

  const db = getDb(c.env)
  const user = await db.prepare('SELECT id, username, name FROM users WHERE id = ? AND deleted_at IS NULL AND is_active = 1').get<{ id: number; username: string; name: string }>([result.userId])
  if (!user) return c.json({ success: false, error: 'Account no longer available' }, 400)

  const passwordHash = await hashPassword(newPassword, c.env)
  // Reset means "I may have lost control of this account" -- every
  // existing session (including any an attacker holds) should stop working.
  await revokeUserSessions(c.env, user.id, { change: [{ sql: 'UPDATE users SET password = @password, updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { password: passwordHash, id: user.id } }] })
  await setPasswordMustChange(db, user.id, false)
  await audit(c.env, user.id, user.name, 'password_reset', 'user', user.id, { via: 'email_link' })

  return c.json({ success: true, username: user.username, name: user.name })
})

// Field names here matter: Login.tsx and UserProfileModal.tsx read
// `google_oauth`, `google_email_auth`, and `google_login.enabled` off this
// response (see PORTING_STATUS.md checkpoint 7's "found, not fixed" note --
// every prior version of this endpoint, legacy and Cloudflare, returned
// `otp`/`email`/`google`/`passwordReset` instead, so the Google-sign-in
// button on both screens had always evaluated to "disabled" regardless of
// server state). Fixed here alongside the actual OAuth port below.
app.get('/verification-capabilities', (c) => {
  const googleLogin = getGoogleLoginPublicConfig(c.env)
  return c.json({
    otp: true,
    email: isEmailConfigured(c.env),
    google_oauth: googleLogin.enabled,
    google_login: googleLogin,
    facebook_oauth: false,
    google_email_auth: false,
    passwordReset: isEmailConfigured(c.env),
  })
})

// GET /api/auth/otp/status/:userId -- matches legacy shape ({ otpEnabled })
// wrapped by requireAuth + the same manage-target permission check as the
// setup/confirm/disable routes below (self, or admin-over-non-admin).
app.get('/otp/status/:id', requireAuth, async (c) => {
  const actor = c.get('user')
  const target = await getOtpTargetUser(c.env, c.req.param('id') || '')
  if (!target) return c.json({ error: 'User not found' }, 404)
  if (!canManageOtpTarget(actor, target)) return c.json({ error: 'No permission' }, 403)
  return c.json({ otpEnabled: !!target.otp_enabled })
})

// A two-step secret stored before the shop had its encryption key is readable in the database. The first right code encrypts it;
// the sign-in never waits on that or fails with it.
async function lockLegacyOtpSecret(env: Env, userId: number, stored: string): Promise<void> {
  try {
    const locked = await upgradeLegacySecret(stored, env.APP_ENCRYPTION_KEY)
    if (locked) await getDb(env).prepare('UPDATE users SET otp_secret = @locked WHERE id = @id AND otp_secret = @stored').run({ locked, id: userId, stored })
  } catch (error) { console.warn('[auth] a two-step secret stays as it was', String((error as Error)?.message || error).slice(0, 160)) }
}

// POST /api/auth/otp/verify -- second step of login for OTP-enabled
// accounts. Public (no session yet), so it's rate-limited both per-IP and
// per-target-user, same two-bucket shape as backend/src/routes/auth.ts.
//
// Part-77 (auth audit) hardening -- this endpoint used to be a standalone
// 6-digit login: reachable with just a guessable numeric userId, feeding no
// escalating lockout, and re-running no device-approval check. Now it
// (1) demands a live challenge minted by the first factor (see the
// challenge helpers above /login), (2) checks and feeds the SAME escalating
// per-username lockout /login uses, and (3) re-runs the device-approval
// gate, so the second factor can never hand out what the first factor's
// gates would have refused.
app.post('/otp/verify', async (c) => {
  const body = await c.req.json<{ userId?: number; token?: string; otpChallenge?: string; sessionDuration?: string; deviceName?: string; deviceId?: string; deviceTz?: string; clientTime?: string }>().catch(() => ({} as { userId?: number; token?: string; otpChallenge?: string; sessionDuration?: string; deviceName?: string; deviceId?: string; deviceTz?: string; clientTime?: string }))
  if (!body.userId || !body.token) return c.json({ error: 'userId and token required', code: 'otp_code_required' }, 400)

  const ip = getClientIp(c.req.raw)
  const ipLimit = await checkRateLimit(c.env, 'auth:otp_ip', clientNetworkKey(ip), OTP_IP_LIMIT_MAX, OTP_IP_LIMIT_WINDOW_MS)
  if (!ipLimit.allowed) return c.json({ error: 'Too many OTP attempts from this network.', code: 'otp_rate_limited_network' }, 429)

  // The first factor must have run, recently, for THIS user -- checked
  // before any DB read so an unbound caller learns nothing (same generic
  // shape as an unknown userId).
  if (!(await isLiveOtpChallenge(c.env, body.otpChallenge, body.userId))) {
    return c.json({ error: 'Your sign-in step expired. Please enter your password again.', code: 'otp_challenge_expired' }, 401)
  }
  // S-auth4d: the per-user allowance is spent only by a caller holding a live
  // challenge (one who passed the password step). Spent before the challenge
  // check, ten forged calls naming a user id blocked that user's second factor.
  const userLimit = await checkRateLimit(c.env, 'auth:otp', `user:${body.userId}`, OTP_LIMIT_MAX, OTP_LIMIT_WINDOW_MS)
  if (!userLimit.allowed) return c.json({ error: 'Too many OTP attempts.', code: 'otp_rate_limited_account' }, 429)

  const db = getDb(c.env)
  const user = await db.prepare(`
    SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, u.otp_secret,
           r.code AS role_code, r.permissions AS role_permissions
    FROM users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.id = ? AND u.is_active = 1 AND u.deleted_at IS NULL AND u.otp_enabled = 1 AND u.otp_secret IS NOT NULL
  `).get<{ id: number; username: string; name: string; organization_id: number | null; role_id: number | null; permissions: string; otp_secret: string; role_code: string | null; role_permissions: string | null }>([body.userId])
  if (!user) return c.json({ error: 'Invalid request', code: 'otp_unavailable' }, 401)

  // Same escalating per-username lockout as /login -- a wrong second factor
  // counts like a wrong password, and a locked account waits here too. Also
  // keyed on the account id (P2-1), the key every sign-in alias shares. Both
  // are scoped to this network like /login (S-auth4d).
  const usernameLockoutKey = perNetworkLockoutKey(await typedNameKey(c.env, user.username), ip)
  const accountLockoutKey = perNetworkLockoutKey(userIdLockoutKey(user.id), ip)
  // A right password clears the two above; the codes keep a count that only a finished sign-in clears.
  const codeLockoutKey = perNetworkLockoutKey(otpLockoutKey(user.id), ip)
  const typedState = await getLoginLockoutState(c.env, usernameLockoutKey)
  if (typedState.moving) return c.json(MOVE_REFUSAL, 503)
  const lockoutState = worstLockoutState(
    typedState,
    await getLoginLockoutState(c.env, accountLockoutKey),
    await getLoginLockoutState(c.env, codeLockoutKey),
  )
  if (lockoutState.locked) {
    return c.json({
      error: `Too many failed login attempts. Please wait ${lockoutState.retryAfterSeconds} seconds and try again.`,
      code: 'login_locked',
      locked: true,
      retryAfterSeconds: lockoutState.retryAfterSeconds,
    }, 429)
  }

  const otpSecret = await decryptSecret(user.otp_secret, c.env.APP_ENCRYPTION_KEY)
  if (!otpSecret) return c.json({ error: 'OTP secret is unavailable. Please set up OTP again.', code: 'otp_unavailable' }, 400)
  // A code already spent (here or at /password-reset/otp) is refused for
  // the rest of its validity window -- see lib/otpReplay.ts.
  const matchedStep = await verifyTotpStep(otpSecret, String(body.token || ''))
  const verified = matchedStep !== null && !(await isOtpStepReplayed(c.env, user.id, matchedStep))
  if (!verified) {
    const failure = worstLockoutState(
      await recordFailedLogin(c.env, usernameLockoutKey),
      await recordFailedLogin(c.env, accountLockoutKey),
      await recordFailedLogin(c.env, codeLockoutKey),
    )
    await noteFailedSignIn(c, { step: 'code', account: user, deviceName: body.deviceName, deviceTz: body.deviceTz })
    if (failure.locked) {
      return c.json({
        error: `Too many failed login attempts. Please wait ${failure.retryAfterSeconds} seconds and try again.`,
        code: 'login_locked',
        locked: true,
        retryAfterSeconds: failure.retryAfterSeconds,
      }, 429)
    }
    return c.json({ error: 'Invalid OTP code. Enter the current code and make sure your authenticator device uses automatic date and time.', code: 'otp_invalid', failedAttempts: failure.failedCount }, 401)
  }

  // Device-approval gate, re-run HERE with the deviceId this request
  // carries -- the /login check ran against the login call's deviceId, and
  // nothing forced the two to match. Same responses as /login's gate.
  let deviceId = body.deviceId
  let echoedDeviceId: string | undefined
  let shopDeviceId: number | undefined
  if (requiresDeviceApproval(user)) {
    deviceId = (await resolveDeviceId(c, user.id, body.deviceId)) || body.deviceId
    echoedDeviceId = deviceId
    const trustCheck = await checkDeviceTrust(c.env, user.id, deviceId, {
      userName: user.username,
      deviceName: body.deviceName,
      userAgent: c.req.header('user-agent'),
      ip,
      country: c.req.header('cf-ipcountry'),
      cookieVerified: isCookieVerifiedDevice(c, deviceId),
    }, requestWaitUntil(c))
    if (trustCheck.status === 'approved') shopDeviceId = trustCheck.shopDeviceId
    // The one place the device cookie is set: after the gate has answered, never for a refused id.
    deviceId = await pinDeviceAfterGate(c, deviceId, trustCheck)
    echoedDeviceId = deviceId
    if (trustCheck.status !== 'approved') {
      if (trustCheck.status === 'rejected') {
        await audit(c.env, user.id, user.username, 'login_device_rejected', 'user', user.id, { deviceId, via: 'otp_verify' })
        return c.json({ error: 'This device was denied access by an administrator. Contact your admin if this is unexpected.', code: 'device_rejected', deviceStatus: 'rejected' }, 403)
      }
      await audit(c.env, user.id, user.username, 'login_device_pending', 'user', user.id, { deviceId, via: 'otp_verify', status: trustCheck.status, ...('claimedRowId' in trustCheck && trustCheck.claimedRowId ? { claimedTrustedDeviceRowId: trustCheck.claimedRowId } : {}) })
      return c.json({
        deviceApprovalRequired: true,
        deviceStatus: trustCheck.status === 'missing_device_id' ? 'pending' : trustCheck.status,
        ...(echoedDeviceId ? { deviceId: echoedDeviceId } : {}),
        ...(await pendingDeviceTicket(c.env, user.id, echoedDeviceId, trustCheck.status)),
        message: 'This device is awaiting administrator approval before you can sign in.',
      }, 200)
    }
  }

  await clearLoginLockout(c.env, usernameLockoutKey)
  await clearLoginLockout(c.env, accountLockoutKey)
  await clearLoginLockout(c.env, codeLockoutKey)
  await markOtpStepUsed(c.env, user.id, matchedStep as number)
  await consumeOtpChallenge(c.env, body.otpChallenge)
  await lockLegacyOtpSecret(c.env, user.id, user.otp_secret)
  await audit(c.env, user.id, user.username, 'login', 'user', user.id, { username: user.username, method: 'otp' })

  const session = await createSession(c.env, user.id, {
    sessionDuration: body.sessionDuration,
    deviceName: body.deviceName,
    deviceId,
    shopDeviceId,
    deviceTz: body.deviceTz,
    userAgent: c.req.header('user-agent'),
    ip: c.req.header('cf-connecting-ip') || undefined,
  })
  await endReplacedSignIn(c)
  setSessionCookie(c, session.token, session.expiresAt)
  // role_code/role_permissions ride along for the same self-sufficiency
  // reason POST /login returns them (see its comment): most accounts hold
  // their grants on the ROLE, and a login payload without them resolves to
  // no permissions whenever the bootstrap re-fetch can't run.
  return c.json({
    success: true,
    user: { ...buildUserPayload(user), role_code: user.role_code, role_permissions: user.role_permissions, must_change_password: (await accountMustChangePassword(c.env, user.id)) ? 1 : 0 },
    sessionExpiresAt: session.expiresAt,
    authMode: 'cookie',
    sharedDevice: await deviceUsedByAnotherAccount(c.env, user.id, deviceId),
    ...(echoedDeviceId ? { deviceId: echoedDeviceId } : {}),
  })
})

// POST /api/auth/session-duration -- re-issues the current session's
// cookie with a new expiry/remember-me duration. The old session is claimed
// and the new one inserted in one batch (lib/auth.ts reissueSession), so of
// any number of parallel calls with one cookie exactly one succeeds. A loser
// that reaches the claim after the winner's batch is answered 409
// session_duration_conflict; one that arrives at requireAuth after the batch
// committed finds its cookie revoked and is answered 401 invalid_session, with
// no Set-Cookie either way (the app answers that 401 with a recovery
// bootstrap on the shared cookie jar, not a sign-out). A call replaces the
// session and never adds a second live one.
// Asking for a longer duration than the current session was signed in for
// (lib/auth.ts lengthensSession) needs the current password: a stolen or
// unattended session must not be able to promote itself to "Always"; a shorter
// or equal choice needs nothing.
//
// The app fences the requests it dispatches while a cookie-changing request is
// pending (frontend api/actorReadScope.ts beginActorCookieMutation). A request
// another tab already has in flight when the old token is revoked is answered
// 401 and applies nothing.
//
// The new session inherits the caller's sign-in family (lib/auth.ts
// currentSessionLimitFamily) so it shares, not renews, that sign-in's
// current-password allowance (S-auth4), and the route itself is capped per
// family as defence in depth. The frontend calls it only when someone saves
// the "Default login duration" setting.
//
// The new session also keeps the caller's device id and name, read from the
// session row and never from the body (SEC1-01): the app sends no device id
// here, and a session with none escaped Devices -> Revoke / Reject.
const SESSION_DURATION_LIMIT_BUCKET = 'auth:session_duration'
const SESSION_DURATION_LIMIT_MAX = 10
const SESSION_DURATION_LIMIT_WINDOW_MS = 15 * 60 * 1000
app.post('/session-duration', requireAuth, async (c) => {
  const body = await c.req.json<{ sessionDuration?: string; currentPassword?: string; deviceTz?: string; clientTime?: string }>().catch(() => ({} as { sessionDuration?: string; currentPassword?: string; deviceTz?: string; clientTime?: string }))
  const user = c.get('user')
  if (!user?.id) return c.json({ error: 'Please sign in again to continue.' }, 401)

  // Deliberately not caught: without migration 0201 this throws, and a 500
  // is better than minting a session that escapes its family's allowance.
  const source = await currentSessionReissueSource(c)
  if (!source) return c.json({ error: 'Please sign in again to continue.' }, 401)
  const limitFamilyId = source.limitFamilyId
  const cap = await checkRateLimit(c.env, SESSION_DURATION_LIMIT_BUCKET, `family:${limitFamilyId}`, SESSION_DURATION_LIMIT_MAX, SESSION_DURATION_LIMIT_WINDOW_MS)
  if (!cap.allowed) {
    return c.json({ error: 'Too many login duration changes. Please try again later.', code: 'session_duration_rate_limited', retryAfterSeconds: cap.retryAfterSeconds }, 429)
  }

  if (lengthensSession(source.duration, resolveSessionDuration(body.sessionDuration))) {
    const currentPassword = String(body.currentPassword ?? '')
    if (!currentPassword.trim()) {
      return c.json({ error: 'Enter your current password to stay signed in for longer.', code: 'session_duration_password_required' }, 400)
    }
    const account = await getDb(c.env).prepare('SELECT password FROM users WHERE id = ?').get<{ password: string }>([user.id])
    const verdict = await verifyCurrentPassword(c, { actorId: user.id, targetId: user.id }, currentPassword, account?.password || '')
    if (!verdict.ok && verdict.rateLimited) {
      return c.json({ error: CURRENT_PASSWORD_RATE_LIMITED_ERROR, code: 'current_password_rate_limited', retryAfterSeconds: verdict.retryAfterSeconds }, 429)
    }
    if (!verdict.ok) return c.json({ error: 'Your current password is incorrect.', code: 'incorrect_password' }, 400)
  }

  const session = await reissueSession(c, user.id, {
    sessionDuration: body.sessionDuration,
    deviceName: source.deviceName || undefined,
    deviceId: source.deviceId,
    shopDeviceId: source.shopDeviceId,
    deviceTz: body.deviceTz,
    userAgent: c.req.header('user-agent'),
    ip: c.req.header('cf-connecting-ip') || undefined,
    limitFamilyId,
  })
  if (!session) {
    return c.json({ error: 'The login duration was just changed from another window. Reload and check it before changing it again.', code: 'session_duration_conflict' }, 409)
  }
  setSessionCookie(c, session.token, session.expiresAt)

  await audit(c.env, user.id, user.username, 'session_duration_updated', 'user', user.id, {
    sessionDuration: session.sessionDuration,
  })

  return c.json({ sessionExpiresAt: session.expiresAt, authMode: 'cookie' })
})

// POST /api/auth/otp/setup -- generates a new pending secret (not active
// until /otp/confirm). The browser generates its QR image locally from the
// standard otpauth URI, so this route never has to persist or serve a raster
// image containing the enrollment secret.
app.post('/otp/setup', requireAuth, async (c) => {
  const actor = c.get('user')
  const body = await c.req.json<{ userId?: number; password?: string; currentToken?: string }>().catch(() => ({} as { userId?: number; password?: string; currentToken?: string }))
  const target = await getOtpTargetUser(c.env, body.userId || actor.id)
  if (!target) return c.json({ error: 'User not found' }, 404)
  if (!canManageOtpTarget(actor, target)) return c.json({ error: 'No permission' }, 403)
  const reauthFailure = await selfOtpReauthFailure(c.env, actor, target, body, { requireCurrentCode: true })
  if (reauthFailure) return c.json({ error: reauthFailure.error, code: reauthFailure.code }, reauthFailure.status)

  // The issuer is only an authenticator-app label; it does not affect the
  // generated codes. Use the staff app name for newly enrolled devices so
  // people do not select an old BusinessOS or Leang Beauty entry.
  const { base32, otpauthUrl } = generateTotpSecret(target.username, ADMIN_APP_NAME)
  // Without a usable APP_ENCRYPTION_KEY the TOTP secret is refused rather
  // than stored in plaintext; nothing is written and enrollment does not start.
  let encrypted: string
  try {
    encrypted = await encryptSecret(base32, c.env.APP_ENCRYPTION_KEY)
  } catch (error) {
    if (error instanceof MissingEncryptionKeyError) return c.json({ error: error.message, code: error.code }, 400)
    throw error
  }
  const db = getDb(c.env)
  await db.prepare(`
    UPDATE users SET otp_pending_secret = ?, otp_pending_created_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run([encrypted, target.id])

  return c.json({ success: true, secret: base32, qrDataUrl: null, otpAuthUrl: otpauthUrl })
})

// POST /api/auth/otp/confirm -- verifies the setup code against the
// pending secret and, if it matches, promotes it to the active secret.
app.post('/otp/confirm', requireAuth, async (c) => {
  const actor = c.get('user')
  const body = await c.req.json<{ userId?: number; token?: string; password?: string }>().catch(() => ({} as { userId?: number; token?: string; password?: string }))
  if (!body.userId || !body.token) return c.json({ error: 'userId and token required' }, 400)
  const target = await getOtpTargetUser(c.env, body.userId)
  if (!target || !target.otp_pending_secret) return c.json({ error: 'OTP not set up' }, 400)
  if (!canManageOtpTarget(actor, target)) return c.json({ error: 'No permission' }, 403)
  const reauthFailure = await selfOtpReauthFailure(c.env, actor, target, body, { requireCurrentCode: false })
  if (reauthFailure) return c.json({ error: reauthFailure.error, code: reauthFailure.code }, reauthFailure.status)

  const pendingSecret = await decryptSecret(target.otp_pending_secret, c.env.APP_ENCRYPTION_KEY)
  if (!pendingSecret) return c.json({ error: 'OTP setup secret is unavailable. Please start setup again.' }, 400)
  // Same per-user replay store as /otp/verify, /password-reset/otp and the
  // self re-auth currentToken: the pending secret becomes the active one
  // below, so an unspent confirm code would otherwise still be good as the
  // next login code or as currentToken for another re-enrolment.
  const confirmStep = await verifyTotpStep(pendingSecret, String(body.token || ''))
  if (confirmStep === null || await isOtpStepReplayed(c.env, target.id, confirmStep)) {
    return c.json({ error: 'Invalid code. Check your authenticator app time sync.' }, 400)
  }
  await markOtpStepUsed(c.env, target.id, confirmStep)

  const db = getDb(c.env)
  await db.prepare(`
    UPDATE users SET otp_secret = otp_pending_secret, otp_pending_secret = NULL, otp_pending_created_at = NULL, otp_enabled = 1
    WHERE id = ?
  `).run([target.id])
  await audit(c.env, actor.id, actor.username, 'update', 'user', target.id, { action: 'otp_enabled', target_user: target.username })
  return c.json({ success: true })
})

// POST /api/auth/otp/disable -- self-disable requires the current
// password (extra check on top of an already-authenticated session);
// admin-disabling someone else's OTP doesn't need that account's password.
app.post('/otp/disable', requireAuth, async (c) => {
  const actor = c.get('user')
  const body = await c.req.json<{ userId?: number; password?: string }>().catch(() => ({} as { userId?: number; password?: string }))
  if (!body.userId) return c.json({ error: 'userId required' }, 400)
  const target = await getOtpTargetUser(c.env, body.userId)
  if (!target) return c.json({ error: 'User not found' }, 404)
  if (!canManageOtpTarget(actor, target)) return c.json({ error: 'No permission' }, 403)
  if (requiresSelfOtpDisablePassword(actor, target, body.password)) return c.json({ error: 'Password required' }, 400)
  if (Number(actor.id) === Number(target.id)) {
    // The same allowance as the other self 2FA re-auth steps, so a stolen
    // session is not an unlimited password-guessing oracle; 400, not 401, as
    // a 401 on an authenticated path signs the frontend out.
    const limit = await checkRateLimit(c.env, 'auth:otp_self_reauth', `uid:${target.id}`, OTP_SELF_REAUTH_LIMIT_MAX, OTP_SELF_REAUTH_LIMIT_WINDOW_MS)
    if (!limit.allowed) return c.json({ error: 'Too many attempts. Please try again later.', code: 'otp_reauth_rate_limited' }, 429)
    if (!(await verifyPassword(String(body.password || ''), target.password, c.env)).ok) {
      return c.json({ error: 'Incorrect password', code: 'incorrect_password' }, 400)
    }
  }

  const db = getDb(c.env)
  await db.prepare(`
    UPDATE users SET otp_enabled = 0, otp_secret = NULL, otp_pending_secret = NULL, otp_pending_created_at = NULL WHERE id = ?
  `).run([target.id])
  await audit(c.env, actor.id, actor.username, 'update', 'user', target.id, { action: 'otp_disabled', target_user: target.username })
  return c.json({ success: true })
})

// POST /api/auth/otp/recover -- a deliberate administrator break-glass path
// for a *different* administrator who has lost their authenticator and has
// no email recovery configured. It is intentionally separate from /disable:
// the acting administrator must re-enter their own password and type the
// confirmation phrase, the target loses every existing session, and the
// event is auditable. It never grants an unauthenticated recovery path.
app.post('/otp/recover', requireAuth, async (c) => {
  const actor = c.get('user')
  const body = await c.req.json<{ userId?: number; password?: string; confirmation?: string }>().catch(() => ({} as { userId?: number; password?: string; confirmation?: string }))
  const targetId = Number(body.userId || 0)
  if (!targetId) return c.json({ error: 'userId required' }, 400)
  if (Number(actor?.id || 0) === targetId) return c.json({ error: 'Use the normal 2FA disable flow for your own account.' }, 400)
  if (!isAdminControlUser(actor)) return c.json({ error: 'Administrator access required.' }, 403)
  if (String(body.confirmation || '').trim().toUpperCase() !== 'RESET 2FA') {
    return c.json({ error: 'Type RESET 2FA to confirm this recovery action.' }, 400)
  }

  const recoveryLimit = await checkRateLimit(c.env, 'auth:otp_recovery', `actor:${actor.id}`, OTP_RECOVERY_LIMIT_MAX, OTP_RECOVERY_LIMIT_WINDOW_MS)
  if (!recoveryLimit.allowed) return c.json({ error: 'Too many 2FA recovery attempts. Please try again later.' }, 429)

  const actorRecord = await getOtpTargetUser(c.env, actor.id)
  if (!actorRecord || !(await verifyPassword(String(body.password || ''), actorRecord.password, c.env)).ok) {
    return c.json({ error: 'Your current password is incorrect.', code: 'incorrect_password' }, 400)
  }
  const target = await getOtpTargetUser(c.env, targetId)
  if (!target) return c.json({ error: 'User not found' }, 404)

  // Revoke ALL, no keep: the target is always another user (self is refused
  // above), and a lost second factor makes every open session suspect.
  await revokeUserSessions(c.env, target.id, { change: [{
    sql: `UPDATE users
    SET otp_enabled = 0, otp_secret = NULL, otp_pending_secret = NULL, otp_pending_created_at = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE id = @id`,
    params: { id: target.id },
  }] })
  await audit(c.env, actor.id, actor.username, 'otp_recovery_reset', 'user', target.id, {
    target_user: target.username,
    target_was_otp_enabled: !!target.otp_enabled,
    recovery: 'peer_admin_password_confirmed',
  })
  return c.json({ success: true, otpEnabled: false })
})

// POST /api/auth/password-reset/otp is retired (security audit P2-a): an
// identifier plus one authenticator code must not set a password. Recovery is
// the emailed link or a new password set by an administrator (/password-reset/admin-request).
app.post('/password-reset/otp', (c) => c.json({
  success: false,
  error: 'Resetting a password with an authenticator code is no longer available. Ask an administrator to set a new password.',
  code: PASSWORD_RESET_OTP_RETIRED_CODE,
}, 410))

// Google can only FINISH on the host its callback is registered on
// (GOOGLE_LOGIN_REDIRECT_URI, admin.leangbeauty.com). The PKCE cookie that
// /oauth/start sets and the session cookie are both host-only, so a flow
// started on the storefront host (leangbeauty.com/login serves the same
// admin app) reached the admin-host callback with neither: "This browser did
// not start this Google sign-in", every time. On an allowed origin that is
// not the callback's, start therefore hands back the same page on the
// callback host instead of a consent URL -- the client already navigates to
// whatever `url` it gets -- and sets no cookie; Google starts from there.
// Any other origin (local dev) is left as it was.
function googleStartHostHandoff(env: Env, requestUrl: string, redirectTo: unknown, mode: 'login' | 'link'): string | null {
  let callbackOrigin: string
  let requestOrigin: string
  try {
    callbackOrigin = new URL(getGoogleLoginRedirectUris(env)[0] || '').origin
    requestOrigin = new URL(requestUrl).origin
  } catch (_) {
    return null
  }
  if (requestOrigin === callbackOrigin) return null
  const allowed = new Set(getGoogleLoginOrigins(env).map((origin) => { try { return new URL(origin).origin } catch (_) { return '' } }))
  if (!allowed.has(requestOrigin)) return null
  const target = normalizeReturnTarget(env, trim(redirectTo) || undefined, mode)
  let pathname = '/'
  try { pathname = new URL(target.path, callbackOrigin).pathname || '/' } catch (_) {}
  return `${callbackOrigin}${pathname}`
}

function normalizeOauthMode(mode: unknown): 'login' | 'link' {
  return trim(mode).toLowerCase() === 'link' ? 'link' : 'login'
}

function trim(value: unknown): string {
  return String(value ?? '').trim()
}

// S-auth4b: every sign-in payload carries the account's must_change_password
// flag, which the app reads to show its forced change screen instead of
// mounting behind 403s. POST /login set it from this sign-in only; the
// authenticator step (/otp/verify) and Google sign-in did not carry it.
// Before migration 0202 there is no column and nothing is forced.
async function accountMustChangePassword(env: Env, userId: number): Promise<boolean> {
  try {
    const row = await getDb(env).prepare('SELECT must_change_password AS flag FROM users WHERE id = ?').get<{ flag: number | null }>([userId])
    return Number(row?.flag || 0) === 1
  } catch (error) {
    if (/no such column/i.test(String((error as Error)?.message || error))) return false
    throw error
  }
}

// AUTH-P1 (shared tills): the app asks the browser to save the password after
// a sign-in unless another account has been seen on this browser's device id.
// Administrators have no trusted_devices rows, so any other row means shared.
// Advisory only: a failed lookup answers "shared" (no save offer) rather than
// failing a sign-in whose password was already verified.
// The waiting screen's proof for POST /device-status (see lib/deviceCookie.ts).
async function pendingDeviceTicket(env: Env, userId: number, deviceId: string | null | undefined, status: string): Promise<{ deviceTicket?: string }> {
  if (status !== 'pending' || !deviceId) return {}
  const deviceTicket = await issueDeviceTicket(env, userId, deviceId)
  return deviceTicket ? { deviceTicket } : {}
}

async function deviceUsedByAnotherAccount(env: Env, userId: number, deviceId: unknown): Promise<boolean> {
  const device = trim(deviceId)
  if (!device) return false
  try {
    const row = await getDb(env).prepare('SELECT 1 AS seen FROM trusted_devices WHERE device_id = ? AND user_id != ? LIMIT 1').get<{ seen: number }>([device, userId])
    return Boolean(row)
  } catch {
    return true
  }
}

function buildUserPayload(user: {
  id: number; username: string; name: string; organization_id: number | null; role_id: number | null; permissions: string | null
  role_code: string | null; role_permissions: string | null
}) {
  // The user every sign-in answer carries: POST /login, POST /otp/verify and
  // Google sign-in alike. The role half is not optional. Most accounts hold
  // every grant on the role (the seeded admin is `{}` on the user and
  // `{"all":true}` on the role), and administrator control is read from
  // role_code or an effective `all` grant, so a user without it is signed in
  // with no permissions whenever the app cannot re-fetch its bootstrap.
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    organizationId: user.organization_id,
    roleId: user.role_id,
    permissions: user.permissions,
    role_code: user.role_code,
    role_permissions: user.role_permissions,
  }
}

type LocalUserRow = {
  id: number
  username: string
  name: string
  email: string | null
  organization_id: number | null
  role_id: number | null
  permissions: string | null
  is_active: number
  google_subject: string | null
  role_code: string | null
  role_permissions: string | null
}

async function updateLocalUserGoogleIdentity(env: Env, userId: number, googleUser: { sub: string; email: string; emailVerified: boolean }): Promise<LocalUserRow> {
  const db = getDb(env)
  const googleSubject = trim(googleUser.sub) || null
  const email = normalizeEmail(googleUser.email || '') || null
  const emailVerified = googleUser.emailVerified ? 1 : 0
  const existing = await db.prepare('SELECT email FROM users WHERE id = ?').get<{ email: string | null }>([userId])
  const localEmail = normalizeEmail(existing?.email || '')
  const emailConflict = email
    ? await db.prepare('SELECT id FROM users WHERE id != ? AND lower(trim(email)) = ? LIMIT 1').get([userId, email])
    : null
  const shouldReplaceEmail = !emailConflict && (!localEmail || (!!email && localEmail === email))
  await db.prepare(`
    UPDATE users
    SET google_subject = COALESCE(NULLIF(?, ''), google_subject),
        google_email = COALESCE(?, google_email),
        google_email_verified = CASE WHEN ? = 1 THEN 1 ELSE google_email_verified END,
        google_linked_at = CURRENT_TIMESTAMP,
        email = CASE WHEN ? = 1 THEN COALESCE(?, email) ELSE email END,
        email_verified = CASE WHEN ? = 1 AND ? = 1 THEN 1 ELSE email_verified END
    WHERE id = ?
  `).run([googleSubject, email, emailVerified, shouldReplaceEmail ? 1 : 0, shouldReplaceEmail ? email : null, shouldReplaceEmail ? 1 : 0, emailVerified, userId])
  const updated = await db.prepare(`
    SELECT u.id, u.username, u.name, u.email, u.organization_id, u.role_id, u.permissions, u.is_active, u.google_subject,
           r.code AS role_code, r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ?
  `).get<LocalUserRow>([userId])
  if (!updated) throw new Error('User not found after Google identity update')
  return updated
}

// POST /api/auth/oauth/start -- builds the Google consent URL the client
// redirects the browser to (or opens in a popup). `mode: 'link'` requires
// an existing session (linking Google to the already-logged-in account);
// `mode: 'login'` (default) is the sign-in flow.
//
// S-auth4e: linking also re-checks the current password (the same guarded,
// rate-limited re-check as unlink and change password). A linked Google
// identity is a lasting way in that survives a password change, so a
// borrowed, stolen or left-open session must not be enough to attach one.
// An account that must first replace a publicly known password (S-auth4b)
// cannot link at all -- this route is not behind requireAuth, so that gate
// is repeated here and at the callback.
app.post('/oauth/start', async (c) => {
  const body = await c.req.json<{ provider?: string; mode?: string; organization?: string; redirectTo?: string; deviceId?: string; deviceName?: string; sessionDuration?: string; currentPassword?: string }>().catch(() => ({} as Record<string, string>))
  if (trim(body.provider || 'google').toLowerCase() !== 'google') {
    return c.json({ error: 'Only Google login is supported.' }, 400)
  }
  const oauthMode = normalizeOauthMode(body.mode)
  const handoffUrl = googleStartHostHandoff(c.env, c.req.url, body.redirectTo, oauthMode)
  if (handoffUrl) return c.json({ url: handoffUrl, mode: oauthMode, handoff: true })
  let currentUserId = 0
  if (oauthMode === 'link') {
    const sessionUser = await getSessionUser(c)
    if (!sessionUser?.id) return c.json({ error: 'Please sign in before linking Google.' }, 401)
    currentUserId = Number(sessionUser.id || 0) || 0
    if (Number(sessionUser.must_change_password || 0) === 1) {
      return c.json({ error: 'Change your password before connecting Google.', code: 'password_change_required' }, 403)
    }
    const currentPassword = String(body.currentPassword || '')
    if (!currentPassword) {
      return c.json({ error: 'Current password is required to connect Google.', code: 'current_password_required' }, 403)
    }
    const account = await getDb(c.env).prepare('SELECT password FROM users WHERE id = ? AND deleted_at IS NULL').get<{ password: string }>([currentUserId])
    if (!account) return c.json({ error: 'Please sign in before linking Google.' }, 401)
    const verdict = await verifyCurrentPassword(c, { actorId: currentUserId, targetId: currentUserId }, currentPassword, account.password)
    if (!verdict.ok && verdict.rateLimited) {
      return c.json({ error: CURRENT_PASSWORD_RATE_LIMITED_ERROR, code: 'current_password_rate_limited', retryAfterSeconds: verdict.retryAfterSeconds }, 429)
    }
    if (!verdict.ok) {
      return c.json({ error: 'Current password is required to connect Google.', code: 'current_password_required' }, 403)
    }
  }
  const result = await buildGoogleOauthStartUrl(c.env, {
    mode: oauthMode,
    organization: body.organization,
    currentUserId,
    returnTo: body.redirectTo,
    // Carried through the redirect round-trip (see OauthStatePayload) so
    // the callback below can run the same admin device-approval gate that
    // POST /login runs -- previously Google sign-in never checked device
    // trust at all, letting an approved admin's Google identity sign in
    // from any unrecognized device/browser with no approval step.
    deviceId: body.deviceId,
    deviceName: body.deviceName,
    sessionDuration: body.sessionDuration,
  })
  if (!result.success) return c.json({ error: result.error || 'Failed to start OAuth flow' }, 400)
  // The PKCE verifier stays with this browser (HttpOnly cookie), never in `state`.
  setGooglePkceCookie(c, result.pkceBinding || '')
  return c.json({ url: result.url, mode: oauthMode })
})

function buildOauthCallbackHtml(opts: { payload: Record<string, unknown>; targetUrl: string; title: string; message: string }): string {
  const targetOrigin = new URL(opts.targetUrl).origin
  const safeJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${opts.title}</title>
    <style>
      body{margin:0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
      .card{max-width:460px;width:100%;background:#111827;border:1px solid rgba(148,163,184,.24);border-radius:18px;padding:24px;box-shadow:0 18px 60px rgba(15,23,42,.28)}
      h1{font-size:20px;line-height:1.25;margin:0 0 10px}
      p{margin:0;color:#cbd5e1;font-size:14px;line-height:1.55}
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${opts.title}</h1>
      <p id="message"></p>
    </div>
    <script>
      (function () {
        const payload = ${safeJson(opts.payload)};
        const targetUrl = ${safeJson(opts.targetUrl)};
        const targetOrigin = ${safeJson(targetOrigin)};
        document.getElementById('message').textContent = ${safeJson(opts.message)};
        try { localStorage.setItem('businessos_oauth_callback_result', JSON.stringify(payload)); } catch (_) {}
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage({ type: 'business-os-oauth', payload }, targetOrigin);
            window.close();
            return;
          }
        } catch (_) {}
        window.location.replace(targetUrl);
      })();
    </script>
  </body>
</html>`
}

// GET /api/auth/oauth/callback -- Google redirects here with ?code&state.
// Exchanges the code, resolves/links the local user, and returns a small
// HTML page that posts the result back to the opener window (popup flow)
// or falls back to a full-page redirect, matching Login.tsx's listener.
app.get('/oauth/callback', async (c) => {
  // Read and clear the PKCE cookie before anything can return: it is spent
  // on every outcome, success or failure.
  const pkceCookie = takeGooglePkceCookie(c)
  const code = c.req.query('code')
  const stateParam = c.req.query('state')
  const stateResult = await verifyState(c.env, stateParam)
  const oauthMode = normalizeOauthMode(stateResult.payload?.mode)
  const returnTarget = normalizeReturnTarget(
    c.env,
    `${trim(stateResult.payload?.returnOrigin).replace(/\/$/, '')}${trim(stateResult.payload?.returnPath)}`,
    oauthMode,
  )
  const basePayload: Record<string, unknown> = { type: 'business-os-oauth', provider: 'google', mode: oauthMode, ts: Date.now() }

  const fail = (status: 400 | 401 | 500 | 503, error: string, title = 'Google sign-in failed') =>
    c.html(buildOauthCallbackHtml({
      payload: { ...basePayload, status: 'error', error },
      targetUrl: returnTarget.url,
      title,
      message: error || `Please return to ${ADMIN_APP_NAME} and try again.`,
    }), status)

  if (!stateResult.success) return fail(400, stateResult.error || 'Google sign-in failed.')
  // Only the browser that started the flow can finish it: no cookie, or a
  // cookie from another flow, and the code is never redeemed.
  const pkce = matchGooglePkceVerifier(pkceCookie, stateResult.payload?.nonce)
  if (!pkce.success) return fail(400, pkce.error || 'Google sign-in failed.')

  const tokenResult = await exchangeGoogleOauthCode(c.env, code, { codeVerifier: pkce.codeVerifier })
  if (!tokenResult.success) return fail(401, tokenResult.error || 'Google sign-in failed.')

  const userResult = await getGoogleUserFromTokens(tokenResult.tokens || {})
  if (!userResult.success || !userResult.user) return fail(401, userResult.error || 'Google profile lookup failed.')

  try {
    const db = getDb(c.env)
    const googleUser = userResult.user
    const googleSubject = googleUser.sub
    const statePayload = stateResult.payload!

    const linkedRows = await db.prepare(c.env.DATABASE_COPY_OPERATOR_TOKEN || c.env.DB_BACKEND ? `
      SELECT * FROM (SELECT id, 0 AS moving FROM users WHERE google_subject = ? AND (? = 0 OR id != ?) AND deleted_at IS NULL LIMIT 1)
      UNION ALL SELECT NULL, 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move'
    ` : `
      SELECT id FROM users WHERE google_subject = ? AND (? = 0 OR id != ?) AND deleted_at IS NULL LIMIT 1
    `).all<{ id: number; moving?: number }>([googleSubject, Number(statePayload.currentUserId || 0), Number(statePayload.currentUserId || 0)])
    // A Google sign-in or link is a GET that writes, so it is refused here.
    if (linkedRows.some((row) => Number(row.moving) === 1)) return fail(503, MOVE_REFUSAL.error)
    const linkedToOtherUser = linkedRows[0]

    let callbackPayload: Record<string, unknown>

    if (oauthMode === 'link') {
      const actorId = Number(statePayload.currentUserId || 0)
      // The signed state names who STARTED the link; the browser finishing it
      // must still be signed in as that same user. Without this, anyone could
      // start a link on their own account and hand the Google consent URL to
      // somebody else -- whose Google identity would then be recorded on the
      // first person's account, so their later "Sign in with Google" would
      // silently land in an account someone else controls. The
      // callback is a top-level GET on the app origin, so the Lax session
      // cookie is present here.
      const finishingUser = actorId ? await getSessionUser(c) : null
      if (!actorId) { callbackPayload = { success: false, error: 'A local user session is required to link Google.' } }
      else if (!finishingUser || Number(finishingUser.id) !== actorId) {
        callbackPayload = { success: false, error: `Sign in to ${ADMIN_APP_NAME} in this browser as the account you are linking, then connect Google again.` }
      }
      // S-auth4e: same gate as /oauth/start -- a session that must first
      // replace a publicly known password cannot attach a lasting way in.
      else if (Number(finishingUser.must_change_password || 0) === 1) {
        callbackPayload = { success: false, error: 'Change your password before connecting Google.' }
      }
      else if (linkedToOtherUser) { callbackPayload = { success: false, error: 'This Google account is already linked to another user.' } }
      else {
        const localUser = await db.prepare('SELECT id, username, name FROM users WHERE id = ? AND is_active = 1 AND deleted_at IS NULL').get<{ id: number; username: string; name: string }>([actorId])
        if (!localUser) { callbackPayload = { success: false, error: 'Local account is not available.' } }
        else {
          const synced = await updateLocalUserGoogleIdentity(c.env, localUser.id, googleUser)
          await audit(c.env, localUser.id, localUser.username, 'identity_linked', 'user', localUser.id, { provider: 'google', email: googleUser.email, google_subject: googleSubject })
          callbackPayload = { success: true, mode: oauthMode, provider: 'google', user: buildUserPayload(synced) }
        }
      }
    } else {
      // Read with its role, as POST /login reads: the device gate below
      // decides administrator control from the role half.
      const localUser = await db.prepare(`
        SELECT u.id, u.username, u.name, u.email, u.organization_id, u.role_id, u.permissions, u.is_active, u.google_subject,
               u.otp_enabled, u.otp_secret, r.code AS role_code, r.permissions AS role_permissions
        FROM users u LEFT JOIN roles r ON r.id = u.role_id
        WHERE u.google_subject = ? AND u.is_active = 1 AND u.deleted_at IS NULL LIMIT 1
      `).get<LocalUserRow & { otp_enabled: number; otp_secret: string | null }>([googleSubject])
      // Device-approval gate -- the same non-admin check POST /login runs,
      // resolved before the OTP branch below so Google sign-in cannot bypass
      // it. Previously this callback never called checkDeviceTrust at all:
      // Google sign-in was a second, fully separate login path that could
      // bypass device approval. deviceId comes
      // from the signed state (set at /oauth/start from the browser's
      // persisted device id, see lib/googleOauth.ts), not from anything
      // Google returns, so it can't be spoofed via the OAuth redirect.
      let oauthDeviceId = statePayload.deviceId
      let deviceGate: { blocked: false } | { blocked: true; payload: Record<string, unknown> } = { blocked: false }
      let oauthShopDeviceId: number | undefined
      if (localUser && requiresDeviceApproval(localUser)) {
        oauthDeviceId = (await resolveDeviceId(c, localUser.id, statePayload.deviceId)) || statePayload.deviceId
        const trustCheck = await checkDeviceTrust(c.env, localUser.id, oauthDeviceId, {
          userName: localUser.username,
          deviceName: statePayload.deviceName || 'Google OAuth',
          userAgent: c.req.header('user-agent'),
          ip: c.req.header('cf-connecting-ip') || undefined,
          country: c.req.header('cf-ipcountry'),
          cookieVerified: isCookieVerifiedDevice(c, oauthDeviceId),
        }, requestWaitUntil(c))
        if (trustCheck.status === 'approved') oauthShopDeviceId = trustCheck.shopDeviceId
        oauthDeviceId = await pinDeviceAfterGate(c, oauthDeviceId, trustCheck)
        if (trustCheck.status === 'rejected') {
          await audit(c.env, localUser.id, localUser.username, 'login_device_rejected', 'user', localUser.id, { deviceId: oauthDeviceId, method: 'google' })
          deviceGate = { blocked: true, payload: {
            success: true,
            deviceApprovalRequired: true,
            deviceStatus: 'rejected',
            deviceId: oauthDeviceId,
            error: 'This device was denied access by an administrator. Contact your admin if this is unexpected.',
          } }
        } else if (trustCheck.status !== 'approved') {
          await audit(c.env, localUser.id, localUser.username, 'login_device_pending', 'user', localUser.id, {
            deviceId: oauthDeviceId,
            deviceName: statePayload.deviceName || 'Google OAuth',
            userAgent: c.req.header('user-agent') || null,
            ip: c.req.header('cf-connecting-ip') || null,
            country: c.req.header('cf-ipcountry') || null,
            status: trustCheck.status,
            method: 'google',
            ...('claimedRowId' in trustCheck && trustCheck.claimedRowId ? { claimedTrustedDeviceRowId: trustCheck.claimedRowId } : {}),
          })
          deviceGate = { blocked: true, payload: {
            success: true,
            deviceApprovalRequired: true,
            deviceStatus: 'pending',
            deviceId: oauthDeviceId,
            ...(await pendingDeviceTicket(c.env, localUser.id, oauthDeviceId, trustCheck.status)),
            message: 'This device is awaiting administrator approval before you can sign in.',
          } }
        }
      }

      if (!localUser) {
        await noteFailedSignIn(c, { step: 'google', account: null, deviceName: statePayload.deviceName })
        callbackPayload = { success: false, error: 'No active local account is linked to this Google account yet. Sign in with your password first, then link Google from My Profile.' }
      } else if (deviceGate.blocked) {
        callbackPayload = deviceGate.payload
      } else if (localUser.otp_enabled) {
        // Same login-time TOTP gate as POST /login below: an OTP-enabled
        // account never gets a session straight off a successful identity
        // check (password there, Google identity here) -- it gets routed
        // through POST /otp/verify first. Previously this branch always
        // called createSession() regardless of otp_enabled, so a Google
        // sign-in fully bypassed 2FA for any account that had it turned
        // on -- the second, still-open entry point named in
        // PORTING_STATUS.md. The frontend (Login.tsx) already handles
        // this exact { otpRequired, userId } shape from the OAuth
        // callback, so no frontend change was needed.
        const otpSecret = await decryptSecret(localUser.otp_secret, c.env.APP_ENCRYPTION_KEY)
        if (!otpSecret) {
          callbackPayload = { success: false, error: 'OTP secret is unavailable for this account. Please contact an administrator.' }
        } else {
          // Same challenge binding as POST /login's otpRequired branch --
          // the Google identity check is this flow's first factor.
          callbackPayload = { success: true, otpRequired: true, userId: localUser.id, provider: 'google', otpChallenge: await issueOtpChallenge(c.env, localUser.id), ...(requiresDeviceApproval(localUser) ? { deviceId: oauthDeviceId } : {}) }
        }
      } else {
        const synced = await updateLocalUserGoogleIdentity(c.env, localUser.id, googleUser)
        await audit(c.env, synced.id, synced.username, 'login', 'user', synced.id, { method: 'google', email: googleUser.email, google_subject: googleSubject })
        const session = await createSession(c.env, synced.id, { sessionDuration: statePayload.sessionDuration || undefined, deviceName: statePayload.deviceName || 'Google OAuth', deviceId: oauthDeviceId, shopDeviceId: oauthShopDeviceId, userAgent: c.req.header('user-agent') || undefined, ip: c.req.header('cf-connecting-ip') || undefined })
        await endReplacedSignIn(c)
        setSessionCookie(c, session.token, session.expiresAt)
        callbackPayload = { success: true, provider: 'google', user: { ...buildUserPayload(synced), must_change_password: (await accountMustChangePassword(c.env, synced.id)) ? 1 : 0 }, sessionExpiresAt: session.expiresAt, authMode: 'cookie', ...(requiresDeviceApproval(localUser) ? { deviceId: oauthDeviceId } : {}) }
      }
    }

    const status = callbackPayload.success === false ? 400 : 200
    const successPayload: Record<string, unknown> = { ...basePayload, status: callbackPayload.success === false ? 'error' : 'success', ...callbackPayload }
    const title = successPayload.status === 'success' ? (oauthMode === 'link' ? 'Google account connected' : 'Google sign-in complete') : 'Google sign-in failed'
    const message = successPayload.status === 'success'
      ? (oauthMode === 'link' ? 'Returning to your profile now.' : `Returning to ${ADMIN_APP_NAME} now.`)
      : String(successPayload.error || `Please return to ${ADMIN_APP_NAME} and try again.`)
    return c.html(buildOauthCallbackHtml({ payload: successPayload, targetUrl: returnTarget.url, title, message }), status)
  } catch (error) {
    // The detail stays in the Worker log; the page the browser renders is generic.
    console.error('[auth] Google callback failed', error)
    return fail(500, 'Google sign-in failed. Please try again.')
  }
})

app.post('/oauth/complete', (c) => c.json({ error: 'Use the Google OAuth callback to complete sign-in.' }, 400))

// POST /api/auth/oauth/unlink -- removes the Google identity from the
// currently signed-in account. Requires the current password since it's a
// security-sensitive change to how the account can be accessed.
app.post('/oauth/unlink', requireAuth, async (c) => {
  const body = await c.req.json<{ currentPassword?: string }>().catch(() => ({} as { currentPassword?: string }))
  const actorId = Number(c.get('user')?.id || 0)
  if (!actorId) return c.json({ error: 'Please sign in again to continue.' }, 401)
  const db = getDb(c.env)
  const user = await db.prepare('SELECT id, username, name, password FROM users WHERE id = ?').get<{ id: number; username: string; name: string; password: string }>([actorId])
  if (!user) return c.json({ error: 'User not found.' }, 404)
  if (!body.currentPassword) return c.json({ error: 'Current password is required to unlink Google.' }, 403)
  // The one current-password re-check (lib/currentPasswordGuard.ts): the
  // same atomic, failure-only, per-session allowance as change password and
  // the profile save in routes/users.ts.
  const verdict = await verifyCurrentPassword(c, { actorId, targetId: actorId }, String(body.currentPassword), user.password)
  if (!verdict.ok && verdict.rateLimited) {
    return c.json({ error: CURRENT_PASSWORD_RATE_LIMITED_ERROR, code: 'current_password_rate_limited', retryAfterSeconds: verdict.retryAfterSeconds }, 429)
  }
  if (!verdict.ok) {
    return c.json({ error: 'Current password is required to unlink Google.' }, 403)
  }
  await db.prepare(`
    UPDATE users SET google_subject = NULL, google_email = NULL, google_email_verified = 0, google_linked_at = NULL WHERE id = ?
  `).run([actorId])
  await audit(c.env, actorId, user.username, 'identity_unlinked', 'user', actorId, { provider: 'google' })
  const updated = await db.prepare(`
    SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, r.code AS role_code, r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ?
  `).get<LocalUserRow>([actorId])
  return c.json({ user: updated ? buildUserPayload(updated) : null })
})

export default app
