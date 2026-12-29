// The daily allowance governor's admission half (owner 2 Nov 2026). One /api middleware after the maintenance gate: with the read switch `governor` off it is
// `return next()` and nothing else. In shadow it records what it would have done (request-metrics flags, the X-BOS-Budget header on authenticated responses);
// in on, on the Free plan, a request whose class the day's stage pauses is answered 429 before any D1 call beyond the session lookup. The zone is the
// isolate's memory (lib/readBudgetCount.ts); the one read that refreshes it is started in waitUntil after the route (not awaited: the answer is never delayed), on a request that already made D1 calls.
import type { Context, Next } from 'hono'
import type { Env } from '../index'
import { getSessionUser } from './auth'
import { getPlanLimits, type PlanLimits } from './planTier'
import { alertDetailOf, governorAlerter } from './readBudgetAlert'
import { nextUtcMidnight } from './d1DailyLimit'
import { governorCounter, hasMonthlyAllowance, type FlushEnv } from './readBudgetCount'
import { nextMonthStart, type GovernorMode, type GovernorReading } from './readBudget'
import { admissionOf, DAILY_LIMIT_REPORTS_PAUSED, DAILY_LIMIT_SALES_ONLY, routeClassOf, type RouteReadClass } from './readBudgetRoutes'
import { requestMetricsOf } from './requestMetrics'

export const BUDGET_HEADER = 'X-BOS-Budget'

const REFUSAL_TEXT: Record<string, string> = {
  [DAILY_LIMIT_REPORTS_PAUSED]: "Big reports, long date ranges and exports are paused until 07:00 (Cambodia time) because today's database allowance is nearly used.",
  [DAILY_LIMIT_SALES_ONLY]: "Only selling, payments, returns, shifts, sign-in, receipts and Stock In work until 07:00 (Cambodia time) because today's database allowance is nearly used.",
}

const MONTH_TEXT: Record<string, string> = {
  [DAILY_LIMIT_REPORTS_PAUSED]: "Big reports, long date ranges and exports are paused until the 1st because this month's database allowance is nearly used.",
  [DAILY_LIMIT_SALES_ONLY]: "Only selling, payments, returns, shifts, sign-in, receipts and Stock In work until the 1st because this month's database allowance is nearly used.",
}
const DAY_SECONDS = 86_400

/** The month of a Turso database pauses whatever the plan and with the switch at shadow too: at its limit nothing works, selling included. Null: go on. */
async function monthRefusal(c: Context<{ Bindings: Env }>, routeClass: RouteReadClass): Promise<Response | null> {
  // A new isolate asks before a big report; for anything else it learns the month after the answer.
  const reading = routeClass === 'H' ? await governorCounter.learnedMonth(c.env) : governorCounter.monthReading(c.env)
  const decision = reading ? admissionOf(routeClass, reading.zone) : { serve: true as const }
  if (!reading || decision.serve || !(await getSessionUser(c))) return null
  flag(c, 'governor_refused', 'on')
  const resetsAt = nextMonthStart()
  c.header('Retry-After', String(Math.min(DAY_SECONDS, Math.max(1, Math.ceil((Date.parse(resetsAt) - Date.now()) / 1000)))))
  c.header(BUDGET_HEADER, budgetHeaderValue(reading, decision.code))
  return c.json({ success: false, code: decision.code, error: MONTH_TEXT[decision.code], resetsAt }, 429)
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
  // Everything the governor does that main would not is guarded to fail closed: an error here serves the request exactly as the switch off does.
  let mode: GovernorMode = 'off'
  let plan: PlanLimits | null = null
  let reading: GovernorReading | null = null
  let would = 'serve'
  let routeClass: RouteReadClass = 'N'
  try {
    mode = await governorCounter.followMode(env)
    if (hasMonthlyAllowance(env)) {
      const refusal = await monthRefusal(c, routeClassOf(c.req.method, c.req.path, c.req.query(), getPlanLimits(env)))
      if (refusal) return refusal
    }
    if (mode === 'off') return next()
    plan = getPlanLimits(env)
    routeClass = routeClassOf(c.req.method, c.req.path, c.req.query(), plan)
    reading = governorCounter.reading(env)
    const decision = reading ? admissionOf(routeClass, reading.zone) : { serve: true as const }
    would = decision.serve ? 'serve' : decision.code
    // Only a refusal needs to know who is asking (an anonymous request is never refused), so only an enforcing refusal looks the session up before the route.
    if (!decision.serve && mode === 'on' && plan.governorEnforces && (await getSessionUser(c))) {
      flag(c, 'governor', 'on')
      flag(c, 'governor_would_pause', 'on')
      flag(c, 'governor_refused', 'on')
      const resetsAt = nextUtcMidnight()
      c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(resetsAt) - Date.now()) / 1000))))
      c.header(BUDGET_HEADER, budgetHeaderValue(reading, would))
      return c.json({ success: false, code: decision.code, error: REFUSAL_TEXT[decision.code], resetsAt }, 429)
    }
  } catch (error) {
    console.warn('governor admission failed; the request is served as it would be with the switch off', error instanceof Error ? error.message : String(error))
    return next()
  }
  await next()
  try {
    const user = (c as unknown as { get(key: string): unknown }).get('user')
    if (!user && routeClass !== 'P') return
    flag(c, 'governor', mode === 'on' ? 'on' : 'shadow')
    if (would !== 'serve') flag(c, 'governor_would_pause', 'on')
    if (!user) return
    setHeader(c, BUDGET_HEADER, budgetHeaderValue(reading, would))
    const attempted = requestMetricsOf(c)?.invocation.attemptedCalls ?? 0
    afterResponse(c, governorCounter.modeRefreshDue(plan, attempted), () => governorCounter.refreshMode(env))
    afterResponse(c, governorCounter.refreshDue(plan, attempted, env), () => governorCounter.refreshUsage(env as unknown as FlushEnv))
    announceZone(c, env, plan, reading, mode === 'on' && plan.governorEnforces, attempted)
  } catch (error) {
    console.warn('governor after-response work failed; the response stands', error instanceof Error ? error.message : String(error))
  }
}

/** Hands one governor read or write to waitUntil when it is due; a missing ExecutionContext just means the next request does it. */
function afterResponse(c: Context, due: boolean, work: () => Promise<unknown>): void {
  if (!due) return
  try { c.executionCtx.waitUntil(work()) } catch { /* no ExecutionContext: the next request does it */ }
}

/** The Telegram alert of a zone the day has entered: started in waitUntil after the route (not awaited, so it never delays the answer), on a request that has call room; never on a refused request (it makes no D1 call) and never on a plan that does not enforce (Paid has no daily wall). */
function announceZone(c: Context, env: Env, plan: PlanLimits, reading: GovernorReading | null, enforcing: boolean, attemptedCalls: number): void {
  if (!plan.governorEnforces || !governorAlerter.due(reading) || attemptedCalls < 1 || attemptedCalls > plan.governorFlushMaxCalls) return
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
  const month = await governorCounter.learnedMonth(env, true)
  if (month && (month.zone === 'red' || month.zone === 'black')) return false
  await governorCounter.followMode(env)
  if (governorCounter.modeRefreshDue(plan, 1)) await governorCounter.refreshMode(env)
  if (governorCounter.modeNow() !== 'on' || !plan.governorEnforces) return true
  if (!governorCounter.reading(env) && governorCounter.refreshDue(plan, 1)) await governorCounter.refreshUsage(env as unknown as FlushEnv)
  const reading = governorCounter.reading(env)
  return !reading || reading.zone === 'green'
}
