// The daily allowance governor, counting half: every request's and background run's rows (D1's own meta.rows_read / rows_written, summed by
// lib/requestMetrics.ts) are added to this isolate's pending count and flushed to quota_usage in ONE upsert statement run in waitUntil.
// The flush is never the call that breaks a request: it runs only when the invocation has already made a D1 call and has room under the plan's call
// budget, a failure is logged and swallowed, and its delta is kept for the next flush. No migration: quota_usage (0050) holds the rows.
import type { Env } from '../index'
import { getPlanLimits, type PlanLimits } from './planTier'
import { addSealListener, type RequestMetrics } from './requestMetrics'
import { governorDay, governorLimitsOf, readGovernor, type GovernorMode, type GovernorReading, type GovernorUsage } from './readBudget'

export const GOVERNOR_READ_RESOURCE = 'd1_rows_read'
export const GOVERNOR_WRITTEN_RESOURCE = 'd1_rows_written'
export const GOVERNOR_MODE_FLAG = 'governor_mode'

export const GOVERNOR_FLUSH_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at)
VALUES (?1, ?3, ?4, CURRENT_TIMESTAMP), (?2, ?3, ?5, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET used = used + excluded.used, updated_at = CURRENT_TIMESTAMP
RETURNING resource, used`
export const GOVERNOR_MODE_SQL = 'SELECT value FROM system_flags WHERE key = ?1'

/** An unset, unknown or unreadable value is observe: the governor computes and reports, and refuses nothing. */
export function parseGovernorMode(raw: unknown): GovernorMode {
  return raw === 'off' || raw === 'enforce' ? raw : 'observe'
}

type D1Like = {
  prepare(sql: string): { bind(...values: unknown[]): unknown }
  batch(statements: unknown[]): Promise<Array<{ results?: unknown[]; meta?: { rows_read?: number; rows_written?: number } }>>
}
type FlushEnv = { DB: D1Like }

type CounterOptions = { now?: () => number; log?: (message: string, error: unknown) => void }

type UsageMemo = { day: string; read: number; written: number; at: number }

const finite = (value: unknown): number => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0)

export function createGovernorCounter(options: CounterOptions = {}) {
  const now = options.now || Date.now
  const log = options.log || ((message, error) => console.warn(message, error instanceof Error ? error.message : String(error)))
  let pendingRead = 0
  let pendingWritten = 0
  let lastFlushAt = 0
  let flushing = false
  let memo: UsageMemo | null = null
  let mode: GovernorMode = 'observe'

  function note(rowsRead: number, rowsWritten: number): void {
    if (mode === 'off') return
    if (lastFlushAt === 0) lastFlushAt = now()
    pendingRead += finite(rowsRead)
    pendingWritten += finite(rowsWritten)
  }

  /** Due by rows or by time; never for a request that made no D1 call of its own, never above the plan's call room. */
  function flushDue(plan: PlanLimits, attemptedCalls: number): boolean {
    if (mode === 'off' || flushing) return false
    if (pendingRead + pendingWritten <= 0) return false
    if (attemptedCalls < 1 || attemptedCalls > plan.governorFlushMaxCalls) return false
    return pendingRead + pendingWritten >= plan.governorFlushRows || now() - lastFlushAt >= plan.governorFlushSeconds * 1000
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
    try {
      const upsert = env.DB.prepare(GOVERNOR_FLUSH_SQL).bind(GOVERNOR_READ_RESOURCE, GOVERNOR_WRITTEN_RESOURCE, startedDay, readDelta, writtenDelta)
      const modeRead = env.DB.prepare(GOVERNOR_MODE_SQL).bind(GOVERNOR_MODE_FLAG)
      const [written, flag] = await env.DB.batch([upsert, modeRead])
      const used = new Map((written?.results || []).map((row) => [String((row as { resource: unknown }).resource), finite((row as { used: unknown }).used)]))
      memo = { day: startedDay, read: used.get(GOVERNOR_READ_RESOURCE) ?? 0, written: used.get(GOVERNOR_WRITTEN_RESOURCE) ?? 0, at: now() }
      mode = parseGovernorMode(((flag?.results || [])[0] as { value?: unknown } | undefined)?.value)
      pendingRead += finite(written?.meta?.rows_read) + finite(flag?.meta?.rows_read)
      pendingWritten += finite(written?.meta?.rows_written) + finite(flag?.meta?.rows_written)
    } catch (error) {
      pendingRead += readDelta
      pendingWritten += writtenDelta
      log('governor flush failed; the count is kept for the next flush', error)
    } finally {
      flushing = false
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
    note, flushDue, flush, onSealed, usage, reading,
    mode: (): GovernorMode => mode,
    pending: (): GovernorUsage => ({ read: pendingRead, written: pendingWritten }),
    reset(): void { pendingRead = 0; pendingWritten = 0; lastFlushAt = 0; flushing = false; memo = null; mode = 'observe' },
  }
}

export const governorCounter = createGovernorCounter()
addSealListener(governorCounter.onSealed)
