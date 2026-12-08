// The daily allowance governor's admission half (owner 2 Nov 2026). One /api middleware after the maintenance gate: with the read switch `governor` off it is
// `return next()` and nothing else. In shadow it records what it would have done (request-metrics flags, the X-BOS-Budget header on authenticated responses);
// in on, on the Free plan, a request whose class the day's stage pauses is answered 429 before any D1 call beyond the session lookup. The zone is the
// isolate's memory (lib/readBudgetCount.ts); the one read that refreshes it runs in waitUntil after the response, on a request that already made D1 calls.
import type { Context, Next } from 'hono'
import type { Env } from '../index'
import { getSessionUser } from './auth'
import { getPlanLimits, type PlanLimits } from './planTier'
import { alertDetailOf, governorAlerter } from './readBudgetAlert'
import { nextUtcMidnight } from './d1DailyLimit'
import { governorCounter, type FlushEnv } from './readBudgetCount'
import type { GovernorReading } from './readBudget'
import { admissionOf, DAILY_LIMIT_REPORTS_PAUSED, DAILY_LIMIT_SALES_ONLY, routeClassOf } from './readBudgetRoutes'
import { requestMetricsOf } from './requestMetrics'

export const BUDGET_HEADER = 'X-BOS-Budget'

const REFUSAL_TEXT: Record<string, string> = {
  [DAILY_LIMIT_REPORTS_PAUSED]: "Big reports, long date ranges and exports are paused until 07:00 (Cambodia time) because today's database allowance is nearly used.",
  [DAILY_LIMIT_SALES_ONLY]: "Only selling, payments, returns, shifts, sign-in, receipts and receiving stock work until 07:00 (Cambodia time) because today's database allowance is nearly used.",
}

export function budgetHeaderValue(reading: GovernorReading | null, would: string): string {
  return reading ? `zone=${reading.zone};read=${reading.readPercent};written=${reading.writtenPercent};would=${would}` : `zone=unknown;would=${would}`
}

function setHeader(c: Context, name: string, value: string): void {
  try { c.res.headers.set(name, value) } catch { c.res = new Response(c.res.body, c.res); c.res.headers.set(name, value) }
}

function flag(c: Context, name: string, state: 'on' | 'shadow'): void {
  const acc = requestMetricsOf(c)
  if (acc && !acc.sealed) acc.flags[name] = state
}

export async function readBudgetAdmission(c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> {
  const env = c.env
  if (c.req.method === 'OPTIONS' || c.req.path.startsWith('/api/portal/')) return next()
  const mode = await governorCounter.followMode(env)
  if (mode === 'off') return next()
  const plan = getPlanLimits(env)
  const routeClass = routeClassOf(c.req.method, c.req.path, c.req.query(), plan)
  if (routeClass !== 'P' && !(await getSessionUser(c))) return next()
  const reading = governorCounter.reading(env)
  const decision = reading ? admissionOf(routeClass, reading.zone) : { serve: true as const }
  const would = decision.serve ? 'serve' : decision.code
  flag(c, 'governor', mode === 'on' ? 'on' : 'shadow')
  if (!decision.serve) flag(c, 'governor_would_pause', 'on')
  if (!decision.serve && mode === 'on' && plan.governorEnforces) {
    flag(c, 'governor_refused', 'on')
    const resetsAt = nextUtcMidnight()
    c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(resetsAt) - Date.now()) / 1000))))
    c.header(BUDGET_HEADER, budgetHeaderValue(reading, would))
    return c.json({ success: false, code: decision.code, error: REFUSAL_TEXT[decision.code], resetsAt }, 429)
  }
  await next()
  if ((c as unknown as { get(key: string): unknown }).get('user')) {
    setHeader(c, BUDGET_HEADER, budgetHeaderValue(reading, would))
    const attempted = requestMetricsOf(c)?.invocation.attemptedCalls ?? 0
    if (governorCounter.refreshDue(plan, attempted)) {
      try { c.executionCtx.waitUntil(governorCounter.refreshUsage(env as unknown as FlushEnv)) } catch { /* no ExecutionContext: the next request refreshes */ }
    }
    announceZone(c, env, plan, reading, mode === 'on' && plan.governorEnforces, attempted)
  }
}

/** The Telegram alert of a zone the day has entered: after the response, in waitUntil, on a request that has call room; never on a refused request (it makes no D1 call). */
function announceZone(c: Context, env: Env, plan: PlanLimits, reading: GovernorReading | null, enforcing: boolean, attemptedCalls: number): void {
  if (!governorAlerter.due(reading) || attemptedCalls < 1 || attemptedCalls > plan.governorFlushMaxCalls) return
  const detail = reading ? alertDetailOf(reading, enforcing) : null
  if (!detail) return
  try { c.executionCtx.waitUntil(governorAlerter.announce(env, detail)) } catch { /* no ExecutionContext: the next request tries */ }
}

/**
 * For the scheduled jobs the business does not need to sell (the 70% stage: background extras stop). False only in `on` mode, on the Free plan, once the
 * day is past green. An isolate that has not learned the mode (a cold cron isolate, never asked by a request) answers true: off never pays a statement.
 */
export async function governorAllowsBackground(env: Env): Promise<boolean> {
  const plan = getPlanLimits(env)
  if ((await governorCounter.followMode(env)) !== 'on' || !plan.governorEnforces) return true
  if (!governorCounter.reading(env) && governorCounter.refreshDue(plan, 1)) await governorCounter.refreshUsage(env as unknown as FlushEnv)
  const reading = governorCounter.reading(env)
  return !reading || reading.zone === 'green'
}
