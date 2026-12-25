// The one way a route refuses something a plan does not include. Call it after
// sign-in and permission. Jobs and configuration ask planHasFeature instead.

import type { Context } from 'hono'
import type { Env } from '../index'
import { planEnforcement, planHasFeature, planIncludes, planLimit, planRefusalBody, type ProductFeatureKey } from './productPlan'

// What "watch" would have refused in this isolate, by feature or limit key.
const watched = new Map<string, number>()
const note = (key: string) => watched.set(key, (watched.get(key) || 0) + 1)
export const watchedPlanRefusals = (): Record<string, number> => Object.fromEntries(watched)

export function planGate<E extends { Bindings: Env }>(c: Context<E, any, any>, key: ProductFeatureKey) {
  if (!planHasFeature(c.env, key)) return c.json(planRefusalBody(key), 403)
  if (!planIncludes(c.env, key) && planEnforcement(c.env, key) === 'watch') note(key)
  return null
}

// `used` is counted only when the plan sets a number that can refuse.
export async function limitGate<E extends { Bindings: Env }>(c: Context<E, any, any>, key: string, adding: number, used: () => Promise<number>) {
  const limit = planLimit(c.env, key)
  if (!limit || limit.max === null || limit.mode === 'tell' || limit.enforcement === 'off') return null
  const count = await used()
  if (count + adding <= limit.max) return null
  if (limit.enforcement === 'watch') { note(key); return null }
  return c.json({
    success: false as const,
    error: 'You have reached the limit of your plan.',
    code: 'plan_limit_reached' as const,
    limit: key,
    used: count,
    max: limit.max,
  }, 403)
}
