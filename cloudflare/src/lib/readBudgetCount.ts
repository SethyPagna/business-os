// The daily allowance governor, counting half: every request's and background run's rows (D1's own meta.rows_read / rows_written, summed by
// lib/requestMetrics.ts) are added to this isolate's pending count and flushed to quota_usage in ONE upsert statement run in waitUntil.
// The mode is the read switch `governor` (lib/readSwitches.ts), learned from that switch's memo and never with a read of this file's own: off
// (the default) writes nothing; shadow and on count. A new isolate keeps what it meets until it has learned the switch, then writes it or drops it.
// A timed job has no waitUntil, so its flush is awaited by the job. The flush is never the call that breaks a request: it runs only when the invocation has already made a D1 call and has room under the plan's call
// budget, a failure is logged and swallowed, and its delta is kept for the next flush. No migration: quota_usage (0050) holds the rows.
import type { Env } from '../index'
import { getPlanLimits, type PlanLimits } from './planTier'
import { addSealListener, REQUEST_METRICS_HOOK_KEY, type RequestMetrics } from './requestMetrics'
import {
  governorDay, governorLimitsOf, governorMonth, MONTH_ALLOWANCE_KEY, monthAllowanceOf, readGovernor, readMonth,
  type GovernorMode, type GovernorReading, type GovernorUsage, type MonthAllowance, type MonthReading,
} from './readBudget'
import { readSwitchState, switchHeaderValue } from './readSwitches'

export const GOVERNOR_READ_RESOURCE = 'd1_rows_read'
export const GOVERNOR_WRITTEN_RESOURCE = 'd1_rows_written'
export const GOVERNOR_SWITCH = 'governor'

export const GOVERNOR_FLUSH_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at)
VALUES (?1, ?3, ?4, CURRENT_TIMESTAMP), (?2, ?3, ?5, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET used = used + excluded.used, updated_at = CURRENT_TIMESTAMP
RETURNING resource, used`
/** The same upsert with `extra` more rows (?6,?7 and on: resource, value) of the same day: the per-route figures travel in the one statement. */
export function governorFlushSql(extra: number): string {
  if (!extra) return GOVERNOR_FLUSH_SQL
  const more = Array.from({ length: extra }, (_, i) => `, (?${6 + 2 * i}, ?3, ?${7 + 2 * i}, CURRENT_TIMESTAMP)`).join('')
  return GOVERNOR_FLUSH_SQL.replace('CURRENT_TIMESTAMP)\nON CONFLICT', `CURRENT_TIMESTAMP)${more}\nON CONFLICT`)
}
export const GOVERNOR_ROUTES_PER_FLUSH = 12
export const GOVERNOR_USAGE_SQL = 'SELECT resource, used FROM quota_usage WHERE window_key = ?1 AND resource IN (?2, ?3)'

/** Both counters, one row a day of this month, and the shop's own figures: one statement, at most 63 rows. */
export const GOVERNOR_MONTH_SQL = `SELECT resource, window_key, used FROM quota_usage WHERE resource IN (?2, ?3) AND window_key >= ?4 AND window_key <= ?1
UNION ALL SELECT '${MONTH_ALLOWANCE_KEY}', value, 0 FROM system_flags WHERE key = '${MONTH_ALLOWANCE_KEY}'`
const MONTH_REFRESH_MS = 60 * 60_000
/** Only a Turso database has a month to keep to; the counter's rows of the D1 days stay behind when a shop moves (lib/dbCopyCore.ts). */
export const hasMonthlyAllowance = (env: unknown): boolean => (env as { DB_BACKEND?: unknown } | null)?.DB_BACKEND === 'libsql'

type D1Result = { results?: unknown[]; meta?: { rows_read?: number; rows_written?: number } }
type D1Like = { prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<D1Result> } } }
export type FlushEnv = { DB: D1Like }

/**
 * The two things the counter asks of the read-switch store. fresh(): the store's memo is fresh, so a read answers from it with no D1 call. read(): the
 * store's own read, which costs its one shared statement only when the memo is stale, and which only an already-active governor may ask for.
 */
export type GovernorSwitches = {
  fresh(): boolean
  read(env: Env, name: string): Promise<{ state: string; epoch?: number; readable?: boolean }>
}
/**
 * No switch is read on every request (call_counting is lazy), so freshness is learned from the one signal the store gives without I/O: switchHeaderValue()
 * is non-null only while the memo is fresh and readable, and a read of a fresh memo makes no D1 call (readSwitches.ts load()). test-read-switches-pure.cjs
 * pins both halves; if the store stops behaving that way this answers "stale" and an isolate at off simply stays off.
 */
export const switchMemoIsFresh = (): boolean => switchHeaderValue() !== null
/**
 * The store answers a failed read as all off and never throws, so the state alone cannot tell "the owner set off" from "D1 failed". The store's memo
 * header is non-null only for a fresh AND readable memo, and a read that has just finished left a fresh one: a null header right after the read means
 * the answer was not readable (or a reset overtook the read), and the counter then keeps what it knows. No extra statement, and readSwitches.ts (a
 * module of the stored-sales-days kernel's fingerprint) stays as it is.
 */
const storeSwitches: GovernorSwitches = {
  fresh: switchMemoIsFresh,
  read: async (env, name) => {
    const reading = await readSwitchState(env, name)
    return { state: reading.state, epoch: reading.epoch, readable: switchHeaderValue() !== null }
  },
}

type CounterOptions = { now?: () => number; log?: (message: string, error: unknown) => void; switches?: GovernorSwitches; startMode?: GovernorMode }

type UsageMemo = { day: string; read: number; written: number; at: number }

const finite = (value: unknown): number => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0)
const asMode = (state: string): GovernorMode => (state === 'on' || state === 'shadow' ? state : 'off')

// The one extra call this module may make on a request's behalf is a D1 call of the invocation like any other: say so to the metrics hook.
function noteRawCall(): void {
  try { (globalThis as unknown as Record<symbol, { rawD1Start?(statements: number, calls?: number): void } | undefined>)[Symbol.for(REQUEST_METRICS_HOOK_KEY)]?.rawD1Start?.(1) } catch { /* an observer never fails a request */ }
}

/** One D1 call of the governor's own, added to the invocation a sealed request belonged to (its metrics store has ended, so the hook cannot find it); without one the hook registers it with the current run. */
function registerCall(sealed?: RequestMetrics): void {
  if (!sealed) { noteRawCall(); return }
  sealed.invocation.attemptedCalls += 1
  sealed.invocation.attemptedStatements += 1
}

export function createGovernorCounter(options: CounterOptions = {}) {
  const now = options.now || Date.now
  const log = options.log || ((message, error) => console.warn(message, error instanceof Error ? error.message : String(error)))
  const switches = options.switches || storeSwitches
  let pendingRead = 0
  let pendingWritten = 0
  let lastFlushAt = 0
  const pendingRoutes = new Map<string, { rows: number; heavy: number }>()
  // Start times, 0 = nothing running. A hold older than the plan's governorHoldSeconds is treated as gone: an invocation torn down mid-call never runs its finally.
  let flushingSince = 0
  let refreshingSince = 0
  let modeRefreshingSince = 0
  let flushes = 0
  let memo: UsageMemo | null = null
  // The month's days before today, and what they are compared with; today itself is `memo`.
  let monthMemo: { day: string; at: number; began: string; earlier: GovernorUsage; allowance: MonthAllowance } | null = null
  let mode: GovernorMode = options.startMode || 'off'
  let learned = options.startMode !== undefined

  /** The mode as this isolate last learned it (off until one has been): no statement, no await. The seal listener and the flush decisions use it. */
  const modeNow = (): GovernorMode => mode
  const learnedOff = (): boolean => learned && mode === 'off'

  const held = (since: number, plan: PlanLimits): boolean => since !== 0 && now() - since < plan.governorHoldSeconds * 1000
  const planOf = (env: unknown): PlanLimits => getPlanLimits(env as Env)

  /** The one place the mode changes. Learning off drops what is pending: off runs no further statement, so a rollback by switch ends the flushes. */
  function learnMode(next: GovernorMode): void {
    mode = next
    learned = true
    if (next === 'off') { pendingRead = 0; pendingWritten = 0; lastFlushAt = 0; pendingRoutes.clear() }
  }

  /**
   * Learns the mode, called by the admission middleware once per /api request, BEFORE the route: it never makes a D1 call. A fresh switch memo answers
   * from memory; a stale one leaves the mode last learned. An isolate that is counting refreshes the stale memo after the route, while the request is
   * still being answered (modeRefreshDue, refreshMode), and before any flush (settleThenFlush); an isolate at off never asks, so off stays
   * statement-for-statement today's and learns a flip when another feature's consult refreshes the memo (the bootstrap and every cached read do).
   * A failed read keeps the mode last learned.
   */
  async function followMode(env: Env): Promise<GovernorMode> {
    if (!switches.fresh()) return mode
    try { await learnFromStore(env) } catch { /* the mode last learned stands */ }
    return mode
  }

  /** The one read of the switch store the counter makes. The mode is learned only from a READABLE answer: the store answers an unreadable row as all off (and never throws), and that is no word of the owner's, so it keeps the mode last learned and what is pending. */
  async function learnFromStore(env: Env): Promise<void> {
    const reading = await switches.read(env, GOVERNOR_SWITCH)
    if (reading.readable === false) return
    // A Turso database filled from a backup has no switches stored at all (epoch 0). That is nobody's word to stop counting; a stored 'off' is.
    learnMode(hasMonthlyAllowance(env) && reading.epoch === 0 ? 'shadow' : asMode(reading.state))
  }

  /** The memo is stale and this isolate is already counting: the one refresh is due, after the route, on a request that already made D1 calls and has room. */
  function modeRefreshDue(plan: PlanLimits, attemptedCalls: number): boolean {
    return mode !== 'off' && !held(modeRefreshingSince, plan) && !switches.fresh() && attemptedCalls >= 1 && attemptedCalls <= plan.governorFlushMaxCalls
  }

  /** Learns the mode through the store (its one shared statement). Never throws: a failed or unreadable read keeps the mode last learned. */
  async function refreshMode(env: Env, own = false): Promise<void> {
    if (!own && held(modeRefreshingSince, planOf(env))) return
    modeRefreshingSince = now()
    try { await learnFromStore(env) } catch (error) { log('governor mode read failed; the mode last learned stands', error) } finally { modeRefreshingSince = 0 }
  }

  function note(rowsRead: number, rowsWritten: number): void {
    if (learnedOff()) return
    if (lastFlushAt === 0) lastFlushAt = now()
    pendingRead += finite(rowsRead)
    pendingWritten += finite(rowsWritten)
  }

  /** Due by rows or by time; never for a request that made no D1 call of its own, never above the plan's call room. */
  function flushDue(plan: PlanLimits, attemptedCalls: number): boolean {
    if (learnedOff() || held(flushingSince, plan)) return false
    if (pendingRead + pendingWritten <= 0) return false
    if (attemptedCalls < 1 || attemptedCalls > plan.governorFlushMaxCalls) return false
    return pendingRead + pendingWritten >= plan.governorFlushRows || now() - lastFlushAt >= plan.governorFlushSeconds * 1000
  }

  function learnUsage(result: D1Result | undefined, day: string): void {
    const used = new Map((result?.results || []).map((row) => [String((row as { resource: unknown }).resource), finite((row as { used: unknown }).used)]))
    memo = { day, read: used.get(GOVERNOR_READ_RESOURCE) ?? 0, written: used.get(GOVERNOR_WRITTEN_RESOURCE) ?? 0, at: now() }
    pendingRead += finite(result?.meta?.rows_read)
    pendingWritten += finite(result?.meta?.rows_written)
  }

  /**
   * One upsert. `sealed` is the accumulator of the request whose seal started this flush: that request's own store has ended, so the call is added to its
   * invocation directly. Without it (a direct call inside a run) the metrics hook registers it with the run that is current.
   */
  async function flush(env: FlushEnv, sealed?: RequestMetrics): Promise<void> {
    const readDelta = pendingRead
    const writtenDelta = pendingWritten
    if (held(flushingSince, planOf(env)) || readDelta + writtenDelta <= 0) return
    flushingSince = now()
    pendingRead = 0
    pendingWritten = 0
    lastFlushAt = now()
    const startedDay = governorDay(now())
    const routes = [...pendingRoutes].slice(0, GOVERNOR_ROUTES_PER_FLUSH)
    for (const [route] of routes) pendingRoutes.delete(route)
    const extra = routes.flatMap(([route, kept]) => [[`rows_route:${route}`, kept.rows], [`heavy_route:${route}`, kept.heavy]] as const).filter(([, value]) => value > 0)
    registerCall(sealed)
    try {
      const result = await env.DB.prepare(governorFlushSql(extra.length)).bind(GOVERNOR_READ_RESOURCE, GOVERNOR_WRITTEN_RESOURCE, startedDay, readDelta, writtenDelta, ...extra.flat()).all()
      flushes += 1
      learnUsage(result, startedDay)
    } catch (error) {
      // An isolate that learned off while this flush was in flight has dropped its counts: putting these back would write them into whatever day the switch next goes on.
      if (!learnedOff()) {
        pendingRead += readDelta
        pendingWritten += writtenDelta
        for (const [route, kept] of routes) {
          const added = pendingRoutes.get(route) || { rows: 0, heavy: 0 }
          pendingRoutes.set(route, { rows: kept.rows + added.rows, heavy: kept.heavy + added.heavy })
        }
      }
      log('governor flush failed; the count is kept for the next flush', error)
    } finally {
      flushingSince = 0
    }
  }

  /** The memory has no figure for today, or the one it has is older than the plan's refresh period. */
  function usageStale(plan: PlanLimits): boolean {
    return !memo || memo.day !== governorDay(now()) || now() - memo.at >= plan.governorZoneRefreshSeconds * 1000
  }

  /** Due on a request that already made a D1 call (the session lookup) and has room; one at a time, never awaited by another request. */
  function refreshDue(plan: PlanLimits, attemptedCalls: number, env?: unknown): boolean {
    return modeNow() !== 'off' && !held(refreshingSince, plan) && attemptedCalls >= 1 && attemptedCalls <= plan.governorFlushMaxCalls
      && (usageStale(plan) || (hasMonthlyAllowance(env) && (!monthMemo || monthMemo.day !== governorDay(now()) || now() - monthMemo.at >= MONTH_REFRESH_MS)))
  }

  /** The rows of GOVERNOR_MONTH_SQL: the days before today are summed here, today's two are handed on as the daily read would answer them. */
  function learnMonth(result: D1Result | undefined, day: string, plan: PlanLimits): D1Result {
    const rows = (result?.results || []) as { resource: string; window_key: string; used: number }[]
    const earlier = (resource: string): number => rows.reduce((sum, row) => (row.resource === resource && row.window_key < day ? sum + finite(row.used) : sum), 0)
    const allowance = monthAllowanceOf(rows.find((row) => row.resource === MONTH_ALLOWANCE_KEY)?.window_key, plan, day.slice(0, 7))
    const began = rows.reduce((first, row) => (row.resource === GOVERNOR_READ_RESOURCE && row.window_key < first ? row.window_key : first), day)
    monthMemo = { day, at: now(), began, earlier: { read: earlier(GOVERNOR_READ_RESOURCE), written: earlier(GOVERNOR_WRITTEN_RESOURCE) }, allowance }
    return { results: rows.filter((row) => row.window_key === day), meta: result?.meta }
  }

  /** One read of today's two counters. A flush that lands while it runs has newer figures: this read is dropped then. `own`: also while another request's read is running, whose promise may not be awaited here. */
  async function refreshUsage(env: FlushEnv, own = false): Promise<void> {
    if (!own && held(refreshingSince, planOf(env))) return
    refreshingSince = now()
    const before = flushes
    const day = governorDay(now())
    try {
      noteRawCall()
      const monthly = hasMonthlyAllowance(env)
      const read = await env.DB.prepare(monthly ? GOVERNOR_MONTH_SQL : GOVERNOR_USAGE_SQL).bind(day, GOVERNOR_READ_RESOURCE, GOVERNOR_WRITTEN_RESOURCE, ...(monthly ? [`${governorMonth(now())}-01`] : [])).all()
      const result = monthly ? learnMonth(read, day, planOf(env)) : read
      if (flushes === before) learnUsage(result, day)
    } catch (error) {
      log('governor usage read failed; the zone memory is kept', error)
    } finally {
      refreshingSince = 0
    }
  }

  /**
   * The flush a seal starts. A counting isolate learns the mode first and flushes only if it is still not off: from the memo when that is fresh (the
   * storefront's own reads keep it fresh and the admission middleware never sees those requests; no statement), else through the store's one shared
   * statement, added to the sealed request's call count only when that statement is really made. While another mode read is in flight the flush is skipped
   * (the rows stay pending for the next seal) rather than run on the mode last learned. A rollback by switch so ends the flushes of any isolate within one memo period.
   */
  async function settleThenFlush(env: Env, sealed: RequestMetrics): Promise<void> {
    try {
      await followMode(env)
      if (learnedOff()) return
      if (!switches.fresh()) {
        if (held(modeRefreshingSince, planOf(env))) return
        registerCall(sealed)
        await refreshMode(env)
      }
      if (modeNow() === 'off') return
      await flush(env as unknown as FlushEnv, sealed)
    } catch (error) {
      log('governor settle failed; the count is kept for the next flush', error)
    }
  }

  /** A job's own flush: the isolate may end with it, so it does not wait for the size or time rules; a small job that wrote nothing leaves its rows to the next one. */
  function jobFlushDue(acc: RequestMetrics, plan: PlanLimits): boolean {
    if (learnedOff() || held(flushingSince, plan) || pendingRead + pendingWritten <= 0) return false
    if (acc.rowsRead < plan.governorJobFlushRows && acc.rowsWritten <= 0) return false
    return acc.invocation.attemptedCalls >= 1 && acc.invocation.attemptedCalls <= plan.governorFlushMaxCalls
  }

  /** A route's own figures, under its registered template only: an unmatched address or a catch-all adds no row. A job is never heavy: the nightly backup reads everything by design. */
  function noteRoute(acc: RequestMetrics, plan: PlanLimits): void {
    const route = acc.route || ''
    const rows = finite(acc.rowsRead)
    if (learnedOff() || rows < plan.governorRouteRows || !route || route.endsWith('*') || route.endsWith('(unmatched)')) return
    const kept = pendingRoutes.get(route) || { rows: 0, heavy: 0 }
    pendingRoutes.set(route, { rows: kept.rows + rows, heavy: kept.heavy + Number(acc.kind !== 'bg' && rows > plan.heavyRequestRows) })
  }

  function onSealed(acc: RequestMetrics, env: Env | undefined, waitUntil?: (promise: Promise<unknown>) => void): void {
    note(acc.rowsRead, acc.rowsWritten)
    if (!env) return
    const plan = getPlanLimits(env)
    noteRoute(acc, plan)
    if (!waitUntil) return
    if (!(acc.kind === 'bg' ? jobFlushDue(acc, plan) : flushDue(plan, acc.invocation.attemptedCalls))) return
    waitUntil(settleThenFlush(env, acc))
  }

  /** Today's usage as this isolate last learned it, with what it has counted since; null when it has not learned today's yet. */
  function usage(): GovernorUsage | null {
    if (!memo || memo.day !== governorDay(now())) return null
    return { read: memo.read + pendingRead, written: memo.written + pendingWritten }
  }

  /** The month as this isolate last learned it; null without a monthly allowance, with the switch off, or before it was learned today. */
  function monthReading(env: unknown): MonthReading | null {
    const today = usage()
    if (!hasMonthlyAllowance(env) || modeNow() === 'off' || !monthMemo || monthMemo.day !== governorDay(now()) || !today) return null
    return readMonth({ read: monthMemo.earlier.read + today.read, written: monthMemo.earlier.written + today.written }, monthMemo.allowance, monthMemo.began)
  }

  /** The month, asked of the database when this isolate does not know it (`fresh`: always): a job, and a request that would be paused, wait for it. Never throws. */
  async function learnedMonth(env: Env, fresh = false): Promise<MonthReading | null> {
    if (!hasMonthlyAllowance(env)) return null
    if (fresh || !learned) await refreshMode(env, true)
    if (mode !== 'off' && (fresh || !monthReading(env))) await refreshUsage(env as unknown as FlushEnv, true)
    return monthReading(env)
  }

  function reading(env: Env): GovernorReading | null {
    const current = usage()
    return current ? readGovernor(current, governorLimitsOf(getPlanLimits(env))) : null
  }

  return {
    note, flushDue, flush, settleThenFlush, onSealed, usage, reading, modeNow, followMode, modeRefreshDue, refreshMode, refreshDue, refreshUsage, monthReading, learnedMonth, learnedOff,
    memoFresh: (): boolean => switches.fresh(),
    mode: (): GovernorMode => mode,
    pending: (): GovernorUsage => ({ read: pendingRead, written: pendingWritten }),
    reset(): void { pendingRead = 0; pendingWritten = 0; lastFlushAt = 0; flushingSince = 0; refreshingSince = 0; modeRefreshingSince = 0; flushes = 0; memo = null; monthMemo = null; mode = 'off'; learned = false; pendingRoutes.clear() },
  }
}

export const governorCounter = createGovernorCounter()
addSealListener(governorCounter.onSealed)
