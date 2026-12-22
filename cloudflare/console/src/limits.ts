import { checkRateLimit, peekRateLimit, releaseRateLimitSlot } from '../../src/lib/rateLimit'
import { clearLoginLockout, getLoginLockoutState, perNetworkLockoutKey, recordFailedLogin } from '../../src/lib/loginLockout'
import { auditStatement } from './audit'
import { getDb } from '../../src/lib/db'
import { shopEnv, type ConsoleEnv } from './env'

// A browser that has completed a full sign-in counts in its own buckets, so strangers who
// use up the network, account or global allowance never lock the owner out of it.
export const WINDOW_MS = 15 * 60 * 1000
export const NETWORK_MAX = 20
export const ACCOUNT_MAX = 30
export const DEVICE_MAX = 20
export const GLOBAL_MAX = 200
export const GLOBAL_WINDOW_MS = 60 * 60 * 1000
export const SETUP_RECORD_MAX = 50

type Gate = { bucket: string; key: string; max: number; windowMs: number }
export type Attempt = { lockoutKey: string; gates: Gate[] }

export function attemptFor(kind: 'signin' | 'code', name: string, from: { ip: string; network: string; deviceId: string | null }): Attempt {
  if (from.deviceId) {
    return {
      lockoutKey: `${kind}:${name}@dev:${from.deviceId}`,
      gates: [{ bucket: `console:${kind}:device`, key: from.deviceId, max: DEVICE_MAX, windowMs: WINDOW_MS }],
    }
  }
  return {
    lockoutKey: perNetworkLockoutKey(`${kind}:${name}`, from.ip),
    gates: [
      { bucket: `console:${kind}:global`, key: 'all', max: GLOBAL_MAX, windowMs: GLOBAL_WINDOW_MS },
      { bucket: `console:${kind}:network`, key: from.network, max: NETWORK_MAX, windowMs: WINDOW_MS },
      { bucket: `console:${kind}:account`, key: name, max: ACCOUNT_MAX, windowMs: WINDOW_MS },
    ],
  }
}

export type Admission =
  | { ok: false; retryAfterSeconds: number }
  | { ok: true; fail: (network: string) => Promise<void>; succeed: () => Promise<void> }

// Refusals come from reads only, so a locked-out caller cannot spend the daily write allowance.
export async function admit(env: ConsoleEnv, attempt: Attempt): Promise<Admission> {
  const shop = shopEnv(env)
  const lock = await getLoginLockoutState(shop, attempt.lockoutKey)
  if (lock.locked) return { ok: false, retryAfterSeconds: lock.retryAfterSeconds }
  for (const gate of attempt.gates) {
    const state = await peekRateLimit(shop, gate.bucket, gate.key, gate.max, gate.windowMs)
    if (!state.allowed) return { ok: false, retryAfterSeconds: state.retryAfterSeconds }
  }
  // Reserved before the check is made, so parallel guesses cannot all pass the last slot.
  const taken: Array<{ gate: Gate; slot?: string }> = []
  const release = async () => {
    for (const { gate, slot } of taken) await releaseRateLimitSlot(shop, gate.bucket, gate.key, slot)
  }
  for (const gate of attempt.gates) {
    const state = await checkRateLimit(shop, gate.bucket, gate.key, gate.max, gate.windowMs)
    if (!state.allowed) {
      await release()
      return { ok: false, retryAfterSeconds: state.retryAfterSeconds }
    }
    taken.push({ gate, slot: state.slot })
  }
  return {
    ok: true,
    fail: async (network) => {
      const state = await recordFailedLogin(shop, attempt.lockoutKey)
      const statements = [auditStatement(`${attempt.lockoutKey.split(':')[0]}_fail`, network)]
      if (state.locked) statements.push(auditStatement('lockout', network))
      await getDb(env).batchOnce(statements)
    },
    succeed: async () => {
      await release()
      await clearLoginLockout(shop, attempt.lockoutKey)
    },
  }
}

// Setup has no account ceiling: the right setup code must always be able to get in from
// a network that is not itself locked out. The global ceiling only stops further writes.
export async function setupLock(env: ConsoleEnv, ip: string): Promise<number> {
  const state = await getLoginLockoutState(shopEnv(env), perNetworkLockoutKey('setup', ip))
  return state.locked ? state.retryAfterSeconds : 0
}

export async function setupFailed(env: ConsoleEnv, ip: string, network: string): Promise<void> {
  const shop = shopEnv(env)
  const budget = await checkRateLimit(shop, 'console:setup:global', 'all', SETUP_RECORD_MAX, GLOBAL_WINDOW_MS)
  if (!budget.allowed) return
  const state = await recordFailedLogin(shop, perNetworkLockoutKey('setup', ip))
  const statements = [auditStatement('setup_fail', network)]
  if (state.locked) statements.push(auditStatement('lockout', network))
  await getDb(env).batchOnce(statements)
}
