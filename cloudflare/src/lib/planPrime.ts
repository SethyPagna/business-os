// Loads a connected shop's grant before the code that asks about its plan,
// which asks synchronously. A shop with no console address runs nothing here.
// Not part of the read-switch statement: lib/readSwitches.ts is in the stored
// daily totals' kernel, where any change re-computes every stored day.

import type { Context, Next } from 'hono'
import { getDb } from './db'
import { getPlanLimits } from './planTier'
import { shareWork } from './buildShare'
import { acceptPlanGrant, currentPlanGrant, PLAN_GRANT_KEY, planConnected, planGrantKnown, planRowMissing } from './planGrant'
import type { Env } from '../index'

export const PLAN_GRANT_SQL = 'SELECT key, value FROM system_flags WHERE key = @key'

let readAt: number | null = null
let reading: number | null = null
let answered = 0

// The row is read once per memo period of this isolate, by one request. No request awaits another's promise, which
// could hang it (lib/buildShare.ts): with a grant in hand the others go on with it, and in a cold isolate they wait,
// for a bounded time, until that read has answered or failed.
export async function loadPlanGrant(env: Env, now: number = Date.now()): Promise<void> {
  if (!planConnected(env)) return
  const limits = getPlanLimits(env)
  if (readAt !== null && now - readAt >= 0 && now - readAt < limits.readSwitchMemoSeconds * 1000) return
  if (planGrantKnown() && reading !== null && now - reading < limits.buildShareStaleMs) return
  const seen = answered
  await shareWork<unknown>(env, 'plan-grant', () => readGrant(env, now), () => (answered > seen ? true : undefined))
}

async function readGrant(env: Env, now: number): Promise<void> {
  reading = now
  let read = false
  try {
    const rows = await getDb(env).prepare(PLAN_GRANT_SQL).all<{ key: string; value: string }>({ key: PLAN_GRANT_KEY })
    acceptPlanGrant(rows[0] ? String(rows[0].value ?? '') : null, String(env.PLAN_SHOP_ID ?? '').trim())
    read = true
  } catch (error) {
    // The grant this isolate already holds stays.
    console.error('[plan] grant read failed', (error as Error)?.message || error)
  }
  // A read that answered is remembered, also when its row is unusable. After a failed one, only a grant in hand or a
  // known empty row waits for the next period; otherwise the next request reads again.
  if (read || currentPlanGrant() || planRowMissing()) readAt = now
  reading = null
  answered += 1
}

export async function primePlan(c: Context, next: Next): Promise<void> {
  await loadPlanGrant(c.env as Env)
  await next()
}
