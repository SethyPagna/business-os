import { getDb } from '../../src/lib/db'
import { hashPassword } from '../../src/lib/passwordHash'
import { newPasswordProblem, passwordKnownLeaked } from '../../src/lib/passwordPolicy'
import { decryptSecret, encryptSecret } from '../../src/lib/secretCrypto'
import { generateTotpSecret, verifyTotpStep } from '../../src/lib/totp'
import { auditStatement } from './audit'
import { constantTimeEqual, newRecoveryCode, normalizeRecoveryCode, recoveryCodeHash, sha256Hex } from './crypto'
import { setupFailed, setupLock } from './limits'
import { consolePasswordProblem } from './passwordRules'
import { clientIp, network, refuse, type ConsoleContext, type ConsoleEnv } from './env'
import { pinDevice, TOTP_WINDOW } from './session'

export const SETUP_CODE_MIN_LENGTH = 32
export const SETUP_CODE_MIN_DISTINCT = 10

const repeatsOneBlock = (value: string): boolean => {
  for (let size = 1; size <= value.length / 2; size += 1) {
    if ([...value].every((char, i) => i < size || char === value[i - size])) return true
  }
  return false
}

// Eight or more in a row, as in 01234567 or fedcba98. Chance in random hex is negligible.
const countsUpOrDown = (value: string): boolean => {
  let up = 1
  let down = 1
  for (let i = 1; i < value.length; i += 1) {
    const step = value.charCodeAt(i) - value.charCodeAt(i - 1)
    up = step === 1 ? up + 1 : 1
    down = step === -1 ? down + 1 : 1
    if (up >= 8 || down >= 8) return true
  }
  return false
}

// The write budget leaves setup guesses without a per-network lock once it is spent, so only a
// code that looks generated opens setup: 32 or more hex characters, neither repeated nor counted.
export const usableSetupCode = (secret: string): boolean =>
  secret.length >= SETUP_CODE_MIN_LENGTH && /^[0-9a-f]+$/i.test(secret) && new Set(secret).size >= SETUP_CODE_MIN_DISTINCT && !repeatsOneBlock(secret) && !countsUpOrDown(secret)
const PENDING_MS = 15 * 60 * 1000
const RECOVERY_CODES = 8

const text = (value: unknown, max: number): string => (typeof value === 'string' && value.length <= max ? value : '')

// The hash of the setup code while setup is open, otherwise null: no secret, a secret too
// easy to guess to accept, or one that has already made an account.
export async function openSetupHash(env: ConsoleEnv): Promise<string | null> {
  const secret = String(env.SETUP_CODE || '').trim()
  if (!usableSetupCode(secret)) return null
  const hash = await sha256Hex(`setup:${secret}`)
  const used = await getDb(env).prepare('SELECT id FROM setup_marks WHERE code_hash = @hash').get({ hash })
  return used ? null : hash
}

// Passes only the holder of the code; answers for everyone else.
async function setupGate(c: ConsoleContext, body: Record<string, unknown>): Promise<{ hash: string } | { response: Response }> {
  const hash = await openSetupHash(c.env)
  if (!hash) return { response: refuse(c, 404, 'setup_closed') }
  const wait = await setupLock(c.env, clientIp(c))
  if (wait) return { response: refuse(c, 429, 'too_many_attempts', { retryAfterSeconds: wait }) }
  if (!constantTimeEqual(await sha256Hex(`setup:${text(body.setupCode, 200).trim()}`), hash)) {
    await setupFailed(c.env, clientIp(c), network(c))
    return { response: refuse(c, 401, 'setup_code_wrong') }
  }
  return { hash }
}

export async function setupStart(c: ConsoleContext, body: Record<string, unknown>) {
  const gate = await setupGate(c, body)
  if ('response' in gate) return gate.response
  const username = text(body.username, 64).trim()
  const password = text(body.password, 200)
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) return refuse(c, 400, 'username_invalid')
  const problem = newPasswordProblem(password)
  if (problem) return refuse(c, 400, problem)
  const weak = consolePasswordProblem(password, username)
  if (weak) return refuse(c, 400, weak)
  if (password === text(body.setupCode, 200).trim()) return refuse(c, 400, 'password_known_leaked')
  if (await passwordKnownLeaked(password, c.env)) return refuse(c, 400, 'password_known_leaked')

  // Nothing is stored until the authenticator is proven: the browser carries this sealed copy.
  const totp = generateTotpSecret(username, 'FlexOS Plans')
  const pending = await encryptSecret(JSON.stringify({
    username, passwordHash: await hashPassword(password, c.env), secret: totp.base32, setup: gate.hash, until: Date.now() + PENDING_MS,
  }), c.env.APP_ENCRYPTION_KEY)
  return c.json({ pending, secret: totp.base32, otpauthUrl: totp.otpauthUrl })
}

export async function setupConfirm(c: ConsoleContext, body: Record<string, unknown>) {
  const gate = await setupGate(c, body)
  if ('response' in gate) return gate.response
  const sealed = text(body.pending, 2000)
  const opened = sealed.startsWith('enc:v1:') ? await decryptSecret(sealed, c.env.APP_ENCRYPTION_KEY) : ''
  const pending = opened ? JSON.parse(opened) as { username: string; passwordHash: string; secret: string; setup: string; until: number } : null
  if (!pending || pending.setup !== gate.hash || pending.until < Date.now()) return refuse(c, 400, 'setup_expired')
  const step = await verifyTotpStep(pending.secret, text(body.code, 12), TOTP_WINDOW)
  if (step === null) {
    await setupFailed(c.env, clientIp(c), network(c))
    return refuse(c, 401, 'code_wrong')
  }

  const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode)
  const hashes = await Promise.all(codes.map((code) => recoveryCodeHash(normalizeRecoveryCode(code)!)))
  const at = new Date().toISOString()
  try {
    // The unique mark comes first: a second run with the same code rolls the whole batch back.
    await getDb(c.env).batchOnce([
      { sql: 'INSERT INTO setup_marks (code_hash, used_at) VALUES (@hash, @at)', params: { hash: gate.hash, at } },
      {
        sql: `INSERT INTO owner_account (id, username, password_hash, totp_secret, last_totp_step, updated_at)
          VALUES (1, @username, @passwordHash, @secret, @step, @at)
          ON CONFLICT(id) DO UPDATE SET username = @username, password_hash = @passwordHash, totp_secret = @secret, last_totp_step = @step, failed_tries = 0, browser_generation = browser_generation + 1, updated_at = @at`,
        params: { username: pending.username, passwordHash: pending.passwordHash, secret: await encryptSecret(pending.secret, c.env.APP_ENCRYPTION_KEY), step, at },
      },
      { sql: 'DELETE FROM recovery_codes' },
      ...hashes.map((hash) => ({ sql: 'INSERT INTO recovery_codes (code_hash) VALUES (@hash)', params: { hash } })),
      { sql: 'DELETE FROM sessions' },
      { sql: 'DELETE FROM login_lockouts' },
      { sql: 'DELETE FROM rate_counters' },
      auditStatement('setup', network(c)),
    ])
  } catch (error) {
    if (/UNIQUE constraint/i.test(String((error as Error)?.message))) return refuse(c, 404, 'setup_closed')
    throw error
  }
  const owner = await getDb(c.env).prepare('SELECT browser_generation FROM owner_account WHERE id = 1').get<{ browser_generation: number }>()
  await pinDevice(c, null, owner!.browser_generation)
  return c.json({ recoveryCodes: codes })
}
