import { getDb } from '../../src/lib/db'
import { spendDummyPasswordVerify, verifySignInPassword } from '../../src/lib/passwordHash'
import { decryptSecret } from '../../src/lib/secretCrypto'
import { verifyTotpStep } from '../../src/lib/totp'
import { auditStatement } from './audit'
import { normalizeRecoveryCode, recoveryCodeHash, sha256Hex } from './crypto'
import { admit, attemptFor, recoveryAttempt } from './limits'
import { clientIp, network, refuse, type ConsoleContext } from './env'
import {
  TOTP_WINDOW, csrfToken, knownDevice, newSessionToken, pinDevice, readSessionToken, setSessionCookie, SESSION_MAX_MS,
} from './session'

type Owner = { username: string; password_hash: string; totp_secret: string; last_totp_step: number; browser_generation: number }

const text = (value: unknown, max: number): string => (typeof value === 'string' && value.length <= max ? value : '')

// Stands in for the secret while no account exists, so that case costs the same work.
// Fixed: Workers refuses random values at module scope.
const DUMMY_TOTP_SECRET = 'A'.repeat(32)

export async function signIn(c: ConsoleContext, body: Record<string, unknown>) {
  const username = text(body.username, 64).trim().toLowerCase()
  const password = text(body.password, 200)
  const code = text(body.code, 12).replace(/\s/g, '')
  const recovery = normalizeRecoveryCode(text(body.recoveryCode, 40))
  const useRecovery = body.recoveryCode !== undefined && body.recoveryCode !== ''
  if (!username || !password || (useRecovery ? !recovery || code !== '' : !/^\d{6}$/.test(code))) {
    return refuse(c, 400, 'bad_request')
  }

  const from = { ip: clientIp(c), network: network(c), deviceId: await knownDevice(c) }
  const db = getDb(c.env)
  const recoveryHash = useRecovery ? await recoveryCodeHash(recovery!) : ''
  const unusedRecovery = () => db.prepare('SELECT id FROM recovery_codes WHERE code_hash = @hash AND used_at IS NULL').get({ hash: recoveryHash })
  let admission = await admit(c.env, attemptFor(username, from))
  // Set when an unused recovery code gets past full shared limits. A wrong try is then still told
  // to wait, so the answer does not say whether the code was right.
  let heldFor = 0
  if (!admission.ok && useRecovery && !from.deviceId && (await unusedRecovery())) {
    const own = await admit(c.env, recoveryAttempt(username, from, recoveryHash))
    if (own.ok) {
      heldFor = admission.retryAfterSeconds
      admission = own
    }
  }
  if (!admission.ok) return refuse(c, 429, 'too_many_attempts', { retryAfterSeconds: admission.retryAfterSeconds })
  const { fail, succeed } = admission
  const refuseSignIn = async () => {
    await fail(from.network, useRecovery ? 'recovery' : null)
    if (heldFor) return refuse(c, 429, 'too_many_attempts', { retryAfterSeconds: heldFor })
    return refuse(c, 401, 'signin_failed')
  }

  const owner = await db.prepare('SELECT username, password_hash, totp_secret, last_totp_step, browser_generation FROM owner_account WHERE id = 1').get<Owner>()

  // Every check runs whether or not the name matches: same work, same answer, same timing.
  let passwordOk = false
  if (owner) passwordOk = (await verifySignInPassword(password, owner.password_hash, c.env)).ok
  else await spendDummyPasswordVerify(password, c.env)

  let step: number | null = null
  let secondOk = false
  if (useRecovery) {
    secondOk = !!(await unusedRecovery())
  } else {
    const secret = owner ? await decryptSecret(owner.totp_secret, c.env.APP_ENCRYPTION_KEY) : DUMMY_TOTP_SECRET
    step = await verifyTotpStep(secret, code, TOTP_WINDOW)
    secondOk = step !== null && !!owner && step > owner.last_totp_step
  }

  if (!owner || owner.username.toLowerCase() !== username || !passwordOk || !secondOk) return refuseSignIn()

  const token = newSessionToken()
  const now = Date.now()
  const old = readSessionToken(c)
  // True only while the code is still unspent, so a second use racing this one changes nothing,
  // and while the account is the one checked above: a setup finishing in between gets a new hash.
  const proof = useRecovery
    ? { sql: 'EXISTS (SELECT 1 FROM recovery_codes WHERE code_hash = @proof AND used_at IS NULL)', params: { proof: recoveryHash } }
    : { sql: 'EXISTS (SELECT 1 FROM owner_account WHERE id = 1 AND last_totp_step < @proof)', params: { proof: step } }
  const unspent = {
    sql: `${proof.sql} AND EXISTS (SELECT 1 FROM owner_account WHERE id = 1 AND password_hash = @seen)`,
    params: { ...proof.params, seen: owner.password_hash },
  }
  const results = await db.batchOnce([
    {
      sql: `INSERT INTO sessions (token_hash, created_at, last_used_at, failed_before) SELECT @hash, @now, @now, (SELECT failed_tries FROM owner_account WHERE id = 1) WHERE ${unspent.sql}`,
      params: { hash: await sha256Hex(token), now, ...unspent.params },
    },
    { sql: 'UPDATE owner_account SET failed_tries = 0 WHERE id = 1 AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = @hash)', params: { hash: await sha256Hex(token) } },
    auditStatement('signin_ok', from.network, useRecovery ? 'recovery' : 'code', unspent),
    ...(useRecovery ? [auditStatement('recovery_used', from.network, null, unspent)] : []),
    useRecovery
      ? { sql: 'UPDATE recovery_codes SET used_at = @at WHERE code_hash = @proof AND used_at IS NULL', params: { at: new Date(now).toISOString(), proof: recoveryHash } }
      : { sql: 'UPDATE owner_account SET last_totp_step = @proof WHERE id = 1 AND last_totp_step < @proof AND password_hash = @seen', params: { proof: step, seen: owner.password_hash } },
    { sql: 'DELETE FROM sessions WHERE token_hash = @old OR created_at < @dead', params: { old: old ? await sha256Hex(old) : '', dead: now - SESSION_MAX_MS } },
    { sql: 'DELETE FROM rate_counters WHERE window_start < @dead', params: { dead: now - 24 * 60 * 60 * 1000 } },
    { sql: "DELETE FROM login_lockouts WHERE updated_at < datetime('now', '-1 day')" },
  ])
  if (!Number(results[0]?.meta?.changes)) return refuseSignIn()

  await succeed()
  setSessionCookie(c, token)
  await pinDevice(c, from.deviceId, owner.browser_generation)
  return c.json({ ok: true, token: await csrfToken(token) })
}
