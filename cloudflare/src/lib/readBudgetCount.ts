// The daily allowance governor, counting half: every request's and background run's rows (D1's own meta.rows_read / rows_written, summed by
// lib/requestMetrics.ts) are added to this isolate's pending count and flushed to quota_usage in ONE upsert statement run in waitUntil.
// The mode is the read switch `governor` (lib/readSwitches.ts), learned from that switch's memo and never with a read of this file's own: off
// (the default) counts nothing and runs no statement; shadow and on count. Rows an isolate meets while the switch reads off are not counted.
// The flush is never the call that breaks a request: it runs only when the invocation has already made a D1 call and has room under the plan's call
// budget, a failure is logged and swallowed, and its delta is kept for the next flush. No migration: quota_usage (0050) holds the rows.
import type { Env } from '../index'
import { getPlanLimits, type PlanLimits } from './planTier'
import { addSealListener, REQUEST_METRICS_HOOK_KEY, type RequestMetrics } from './requestMetrics'
import { governorDay, governorLimitsOf, readGovernor, type GovernorMode, type GovernorReading, type GovernorUsage } from './readBudget'
import { readSwitchState, switchHeaderValue } from './readSwitches'

export const GOVERNOR_READ_RESOURCE = 'd1_rows_read'
export const GOVERNOR_WRITTEN_RESOURCE = 'd1_rows_written'
export const GOVERNOR_SWITCH = 'governor'

export const GOVERNOR_FLUSH_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at)
VALUES (?1, ?3, ?4, CURRENT_TIMESTAMP), (?2, ?3, ?5, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET used = used + excluded.used, updated_at = CURRENT_TIMESTAMP
RETURNING resource, used`
export const GOVERNOR_USAGE_SQL = 'SELECT resource, used FROM quota_usage WHERE window_key = ?1 AND resource IN (?2, ?3)'

type D1Result = { results?: unknown[]; meta?: { rows_read?: number; rows_written?: number } }
type D1Like = { prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<D1Result> } } }
export type FlushEnv = { DB: D1Like }

/**
 * The two things the counter asks of the read-switch store. fresh(): the store's memo is fresh, so a read answers from it with no D1 call. read(): the
 * store's own read, which costs its one shared statement only when the memo is stale, and which only an already-active governor may ask for.
 */
export type GovernorSwitches = {
  fresh(): boolean
  read(env: Env, name: string): Promise<{ state: string }>
}
/**
 * No switch is read on every request (call_counting is lazy), so freshness is learned from the one signal the store gives without I/O: switchHeaderValue()
 * is non-null only while the memo is fresh and readable, and a read of a fresh memo makes no D1 call (readSwitches.ts load()). test-read-switches-pure.cjs
 * pins both halves; if the store stops behaving that way this answers "stale" and an isolate at off simply stays off.
 */
export const switchMemoIsFresh = (): boolean => switchHeaderValue() !== null
const storeSwitches: GovernorSwitches = { fresh: switchMemoIsFresh, read: readSwitchState }

type CounterOptions = { now?: () => number; log?: (message: string, error: unknown) => void; switches?: GovernorSwitches; startMode?: GovernorMode }

type UsageMemo = { day: string; read: number; written: number; at: number }

const finite = (value: unknown): number => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0)
const asMode = (state: string): GovernorMode => (state === 'on' || state === 'shadow' ? state : 'off')

// The one extra call this module may make on a request's behalf is a D1 call of the invocation like any other: say so to the metrics hook.
function noteRawCall(): void {
  try { (globalThis as unknown as Record<symbol, { rawD1Start?(statements: number, calls?: number): void } | undefined>)[Symbol.for(REQUEST_METRICS_HOOK_KEY)]?.rawD1Start?.(1) } catch { /* an observer never fails a request */ }
}

export function createGovernorCounter(options: CounterOptions = {}) {
  const now = options.now || Date.now
  const log = options.log || ((message, error) => console.warn(message, error instanceof Error ? error.message : String(error)))
  const switches = options.switches || storeSwitches
  let pendingRead = 0
  let pendingWritten = 0
  let lastFlushAt = 0
  let flushing = false
  let refreshing = false
  let modeRefreshing = false
  let flushes = 0
  let memo: UsageMemo | null = null
  let mode: GovernorMode = options.startMode || 'off'

  /** The mode as this isolate last learned it (off until one has been): no statement, no await. The seal listener and the flush decisions use it. */
  const modeNow = (): GovernorMode => mode

  /**
   * Learns the mode, called by the admission middleware once per /api request, BEFORE the route: it never makes a D1 call. A fresh switch memo answers
   * from memory; a stale one leaves the mode last learned. An isolate that is counting refreshes the stale memo AFTER the response (modeRefreshDue,
   * refreshMode); an isolate at off never asks, so off stays statement-for-statement today's and learns a flip when another feature's consult refreshes
   * the memo (the bootstrap and every cached read do). A failed read keeps the mode last learned.
   */
  async function followMode(env: Env): Promise<GovernorMode> {
    if (!switches.fresh()) return mode
    try { mode = asMode((await switches.read(env, GOVERNOR_SWITCH)).state) } catch { /* the mode last learned stands */ }
    return mode
  }

  /** The memo is stale and this isolate is already counting: the one refresh is due, after the response, on a request that already made D1 calls and has room. */
  function modeRefreshDue(plan: PlanLimits, attemptedCalls: number): boolean {
    return mode !== 'off' && !modeRefreshing && !switches.fresh() && attemptedCalls >= 1 && attemptedCalls <= plan.governorFlushMaxCalls
  }

  /** Learns the mode through the store (its one shared statement). Never throws: a failed read keeps the mode last learned. */
  async function refreshMode(env: Env): Promise<void> {
    if (modeRefreshing) return
    modeRefreshing = true
    try { mode = asMode((await switches.read(env, GOVERNOR_SWITCH)).state) } catch (error) { log('governor mode read failed; the mode last learned stands', error) } finally { modeRefreshing = false }
  }

  function note(rowsRead: number, rowsWritten: number): void {
    if (modeNow() === 'off') return
    if (lastFlushAt === 0) lastFlushAt = now()
    pendingRead += finite(rowsRead)
    pendingWritten += finite(rowsWritten)
  }

  /** Due by rows or by time; never for a request that made no D1 call of its own, never above the plan's call room. */
  function flushDue(plan: PlanLimits, attemptedCalls: number): boolean {
    if (modeNow() === 'off' || flushing) return false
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

  async function flush(env: FlushEnv): Promise<void> {
    const readDelta = pendingRead
    const writtenDelta = pendingWritten
    if (flushing || readDelta + writtenDelta <= 0) return
    flushing = true
    pendingRead = 0
    pendingWritten = 0
    lastFlushAt = now()
    const startedDay = governorDay(now())
    noteRawCall()
    try {
      const result = await env.DB.prepare(GOVERNOR_FLUSH_SQL).bind(GOVERNOR_READ_RESOURCE, GOVERNOR_WRITTEN_RESOURCE, startedDay, readDelta, writtenDelta).all()
      flushes += 1
      learnUsage(result, startedDay)
    } catch (error) {
      pendingRead += readDelta
      pendingWritten += writtenDelta
      log('governor flush failed; the count is kept for the next flush', error)
    } finally {
      flushing = false
    }
  }

  /** The memory has no figure for today, or the one it has is older than the plan's refresh period. */
  function usageStale(plan: PlanLimits): boolean {
    return !memo || memo.day !== governorDay(now()) || now() - memo.at >= plan.governorZoneRefreshSeconds * 1000
  }

  /** Due on a request that already made a D1 call (the session lookup) and has room; one at a time, never awaited by another request. */
  function refreshDue(plan: PlanLimits, attemptedCalls: number): boolean {
    return modeNow() !== 'off' && !refreshing && attemptedCalls >= 1 && attemptedCalls <= plan.governorFlushMaxCalls && usageStale(plan)
  }

  /** One read of today's two counters. A flush that lands while it runs has newer figures: this read is dropped then. */
  async function refreshUsage(env: FlushEnv): Promise<void> {
    if (refreshing) return
    refreshing = true
    const before = flushes
    const day = governorDay(now())
    try {
      noteRawCall()
      const result = await env.DB.prepare(GOVERNOR_USAGE_SQL).bind(day, GOVERNOR_READ_RESOURCE, GOVERNOR_WRITTEN_RESOURCE).all()
      if (flushes === before) learnUsage(result, day)
    } catch (error) {
      log('governor usage read failed; the zone memory is kept', error)
    } finally {
      refreshing = false
    }
  }

  function onSealed(acc: RequestMetrics, env: Env | undefined, waitUntil?: (promise: Promise<unknown>) => void): void {
    note(acc.rowsRead, acc.rowsWritten)
    if (!env || !waitUntil || !flushDue(getPlanLimits(env), acc.invocation.attemptedCalls)) return
    waitUntil(flush(env as unknown as FlushEnv))
  }

  /** Today's usage as this isolate last learned it, with what it has counted since; null when it has not learned today's yet. */
  function usage(): GovernorUsage | null {
    if (!memo || memo.day !== governorDay(now())) return null
    return { read: memo.read + pendingRead, written: memo.written + pendingWritten }
  }

  function reading(env: Env): GovernorReading | null {
    const current = usage()
    return current ? readGovernor(current, governorLimitsOf(getPlanLimits(env))) : null
  }

  return {
    note, flushDue, flush, onSealed, usage, reading, modeNow, followMode, modeRefreshDue, refreshMode, refreshDue, refreshUsage,
    memoFresh: (): boolean => switches.fresh(),
    mode: (): GovernorMode => mode,
    pending: (): GovernorUsage => ({ read: pendingRead, written: pendingWritten }),
    reset(): void { pendingRead = 0; pendingWritten = 0; lastFlushAt = 0; flushing = false; refreshing = false; flushes = 0; memo = null; mode = 'off' },
  }
}

export const governorCounter = createGovernorCounter()
addSealListener(governorCounter.onSealed)
