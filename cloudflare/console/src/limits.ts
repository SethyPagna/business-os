import { clearLoginLockout, getLoginLockoutState, perNetworkLockoutKey, recordFailedLogin } from '../../src/lib/loginLockout'
import { auditStatement } from './audit'
import { giveSlotBack, retryAfter, takeSlot, type Gate } from './counters'
import { getDb } from '../../src/lib/db'
import { shopEnv, type ConsoleEnv } from './env'

// A browser that has completed a full sign-in counts in its own buckets, so strangers who
// use up the network, account or global allowance never lock the owner out of it.
export const WINDOW_MS = 15 * 60 * 1000
export const NETWORK_MAX = 20
export const ACCOUNT_MAX = 30
export const DEVICE_MAX = 20
export const GLOBAL_MAX = 60
export const GLOBAL_WINDOW_MS = 60 * 60 * 1000
export const DAY_MAX = 100
export const DAY_WINDOW_MS = 24 * 60 * 60 * 1000
export const SETUP_RECORD_MAX = 50
export const RECOVERY_MAX = 5

export type Attempt = { lockoutKey: string; gates: Gate[] }

const networkGate = (from: { network: string }): Gate => ({ bucket: 'console:signin:network', key: from.network, max: NETWORK_MAX, windowMs: WINDOW_MS })

// For an unused recovery code only, once the shared limits are full: strangers cannot keep its
// holder out. The network's wait still applies, and each code has a few tries a day of its own.
export function recoveryAttempt(name: string, from: { ip: string; network: string }, codeHash: string): Attempt {
  return {
    lockoutKey: perNetworkLockoutKey(`signin:${name}`, from.ip),
    gates: [
      networkGate(from),
      { bucket: 'console:signin:recovery', key: codeHash, max: RECOVERY_MAX, windowMs: DAY_WINDOW_MS },
    ],
  }
}

export function attemptFor(name: string, from: { ip: string; network: string; deviceId: string | null }): Attempt {
  if (from.deviceId) {
    return {
      lockoutKey: `signin:${name}@dev:${from.deviceId}`,
      gates: [{ bucket: 'console:signin:device', key: from.deviceId, max: DEVICE_MAX, windowMs: WINDOW_MS }],
    }
  }
  return {
    lockoutKey: perNetworkLockoutKey(`signin:${name}`, from.ip),
    gates: [
      { bucket: 'console:signin:global', key: 'all', max: GLOBAL_MAX, windowMs: GLOBAL_WINDOW_MS },
      { bucket: 'console:signin:day', key: 'all', max: DAY_MAX, windowMs: DAY_WINDOW_MS },
      networkGate(from),
      { bucket: 'console:signin:account', key: name, max: ACCOUNT_MAX, windowMs: WINDOW_MS },
    ],
  }
}

export type Admission =
  | { ok: false; retryAfterSeconds: number }
  | { ok: true; fail: (network: string, detail?: string | null) => Promise<void>; succeed: () => Promise<void> }

// Refusals come from reads only, so a locked-out caller cannot spend the daily write allowance.
export async function admit(env: ConsoleEnv, attempt: Attempt): Promise<Admission> {
  const shop = shopEnv(env)
  const lock = await getLoginLockoutState(shop, attempt.lockoutKey)
  if (lock.locked) return { ok: false, retryAfterSeconds: lock.retryAfterSeconds }
  for (const gate of attempt.gates) {
    const wait = await retryAfter(env, gate)
    if (wait) return { ok: false, retryAfterSeconds: wait }
  }
  // Reserved before the check is made, so parallel guesses cannot all pass the last slot.
  const taken: Array<{ gate: Gate; slot: number }> = []
  const release = async () => {
    for (const { gate, slot } of taken) await giveSlotBack(env, gate, slot)
  }
  for (const gate of attempt.gates) {
    const slot = await takeSlot(env, gate)
    if (slot === null) {
      await release()
      return { ok: false, retryAfterSeconds: Math.ceil(gate.windowMs / 1000) }
    }
    taken.push({ gate, slot })
  }
  return {
    ok: true,
    fail: async (network, detail = null) => {
      const state = await recordFailedLogin(shop, attempt.lockoutKey)
      const statements = [
        auditStatement('signin_fail', network, detail),
        { sql: 'UPDATE owner_account SET failed_tries = failed_tries + 1 WHERE id = 1', params: {} },
      ]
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
  const budget = await takeSlot(env, { bucket: 'console:setup:global', key: 'all', max: SETUP_RECORD_MAX, windowMs: GLOBAL_WINDOW_MS })
  if (budget === null) return
  const state = await recordFailedLogin(shop, perNetworkLockoutKey('setup', ip))
  const statements = [auditStatement('setup_fail', network)]
  if (state.locked) statements.push(auditStatement('lockout', network))
  await getDb(env).batchOnce(statements)
}
