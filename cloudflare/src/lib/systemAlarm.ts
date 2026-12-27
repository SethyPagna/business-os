// Alarms about the system itself: a job that failed, repeated server errors, a daily limit that is nearly used, a database that
// refuses to work. One Telegram message through the existing sender (lib/telegram.ts), at most one per cause per hour.
//
// The claim is ONE statement on quota_usage (resource `alarm:<cause>`), so of every isolate that sees the same failure only the
// one whose statement returned a row sends. One row per cause, reused, so the table does not grow.
//
// When the database itself is down there is nothing to claim in and no settings to read. The last known chat is then taken from
// KV (kept there by refreshAlarmTarget, every heavy cron visit) and KV holds the hour. Nothing here ever throws: an alarm must
// not make a failure worse.
//
// What this cannot say: that the Worker itself is down. Nothing inside a Worker can; that needs a check from outside.
import type { Env } from '../index'
import type { SystemAlarm, SystemAlarmTarget, SystemJob } from './telegram'
import { getDb } from './db'
import { deferRequestWork } from './requestDefer'

export type { SystemAlarm, SystemJob } from './telegram'

export const ALARM_QUIET_MINUTES = 60
/** A daily job that keeps failing says so once a day, not at every visit. */
export const DAILY_JOB_QUIET_MINUTES = 23 * 60
export const SERVER_ERROR_THRESHOLD = 5
export const SERVER_ERROR_GAP_MINUTES = 10
export const ALARM_TARGET_KEY = 'alarm:target'
const LOST_CLAIM_QUIET_MS = 10 * 60_000

export const ALARM_CLAIM_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES (@resource, @window_key, 1, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET used = used + 1, updated_at = CURRENT_TIMESTAMP
WHERE quota_usage.updated_at <= datetime('now', '-' || @quiet_minutes || ' minutes')
RETURNING used`

// Errors that follow each other within the gap are counted together, whichever isolate served them; a pause starts the count anew.
export const SERVER_ERROR_COUNT_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES ('alarm_count:server-errors', 'last', 1, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET
  used = CASE WHEN quota_usage.updated_at <= datetime('now', '-${SERVER_ERROR_GAP_MINUTES} minutes') THEN 1 ELSE used + 1 END,
  updated_at = CURRENT_TIMESTAMP
RETURNING used`

export function alarmCause(alarm: SystemAlarm): string {
  if (alarm.kind === 'job') return `job:${alarm.job}`
  if (alarm.kind === 'limit') return `limit:${alarm.what}:${alarm.zone}`
  return alarm.kind
}

// A limit is announced once per zone per day; everything else once per quiet time.
const alarmWindowKey = (alarm: SystemAlarm): string => (alarm.kind === 'limit' ? alarm.day : 'last')

/** Causes this isolate need not ask about again before the stored time. */
const quietUntil = new Map<string, number>()
let ownErrors = 0
let lastOwnErrorAt = 0

export function resetSystemAlarmMemory(): void {
  quietUntil.clear()
  ownErrors = 0
  lastOwnErrorAt = 0
}

async function claimWithoutDatabase(env: Env, cause: string, quietMinutes: number): Promise<SystemAlarmTarget | null> {
  const stored = await env.CACHE.get(ALARM_TARGET_KEY)
  if (!stored || stored === 'off') return null
  const key = `alarm:sent:${cause}`
  if (await env.CACHE.get(key)) return null
  // KV may refuse the write (its own daily limit); the message matters more than a possible second one.
  try { await env.CACHE.put(key, '1', { expirationTtl: quietMinutes * 60 }) } catch { /* sent anyway */ }
  return JSON.parse(stored) as SystemAlarmTarget
}

/** Sends one alarm unless the same cause was announced inside its quiet time. True when a message was sent. Never throws. */
export async function raiseSystemAlarm(env: Env, alarm: SystemAlarm, options: { quietMinutes?: number } = {}): Promise<boolean> {
  const cause = alarmCause(alarm)
  const memoryKey = `${cause}@${alarmWindowKey(alarm)}`
  const quietMinutes = Math.max(ALARM_QUIET_MINUTES, Math.floor(options.quietMinutes ?? ALARM_QUIET_MINUTES))
  if ((quietUntil.get(memoryKey) ?? 0) > Date.now()) return false
  quietUntil.set(memoryKey, Date.now() + quietMinutes * 60_000)
  try {
    const telegram = await import('./telegram')
    let target: SystemAlarmTarget | null
    try {
      const claimed = await getDb(env).prepare(ALARM_CLAIM_SQL).all<{ used: number }>({
        resource: `alarm:${cause}`, window_key: alarmWindowKey(alarm),
        // A limit's row belongs to its day; nothing inside that day may claim it again.
        quiet_minutes: alarm.kind === 'limit' ? 60 * 24 * 40 : quietMinutes,
      })
      if (!claimed.length) {
        quietUntil.set(memoryKey, Date.now() + LOST_CLAIM_QUIET_MS)
        return false
      }
      target = await telegram.systemAlarmTarget(env)
    } catch (error) {
      console.warn('[alarm] the database did not answer; the last known chat is used', cause, String((error as Error)?.message || error).slice(0, 160))
      target = await claimWithoutDatabase(env, cause, quietMinutes)
    }
    if (!target) return false
    await telegram.sendSystemAlarm(env, target, alarm)
    return true
  } catch (error) {
    console.error('[alarm] could not be sent', cause, String((error as Error)?.message || error).slice(0, 200))
    return false
  }
}

/** For code with no context at hand: after the answer inside a request, awaited in a cron or queue visit. */
export function raiseSystemAlarmLater(env: Env, alarm: SystemAlarm, options: { quietMinutes?: number } = {}): Promise<void> {
  return deferRequestWork(() => raiseSystemAlarm(env, alarm, options))
}

/** The part of the app an error came from: the path's first word after /api, never an id or a search text. */
export function alarmArea(path: string): string | null {
  const word = /^\/api\/([a-z][a-z-]{1,30})(?:\/|$)/.exec(String(path || ''))?.[1]
  return word ?? null
}

/** One 500 answer. The alarm goes out at the fifth one in a row (no pause of 10 minutes between two of them). */
export async function noteServerError(env: Env, path: string): Promise<void> {
  const now = Date.now()
  if ((quietUntil.get('server-errors@last') ?? 0) > now) return
  ownErrors = now - lastOwnErrorAt > SERVER_ERROR_GAP_MINUTES * 60_000 ? 1 : ownErrors + 1
  lastOwnErrorAt = now
  let count = ownErrors
  try {
    const row = await getDb(env).prepare(SERVER_ERROR_COUNT_SQL).get<{ used: number }>()
    count = Math.max(count, Number(row?.used) || 0)
  } catch { /* the database may be what fails: this isolate's own count stands */ }
  if (count < SERVER_ERROR_THRESHOLD) return
  await raiseSystemAlarm(env, { kind: 'server-errors', count, area: alarmArea(path) })
}

/** Keeps the chat, topic and language where they can be read while the database is down. One KV read, a write only on a change. */
export async function refreshAlarmTarget(env: Env): Promise<void> {
  try {
    const { systemAlarmTarget } = await import('./telegram')
    const target = await systemAlarmTarget(env)
    const next = target ? JSON.stringify(target) : 'off'
    if ((await env.CACHE.get(ALARM_TARGET_KEY)) !== next) await env.CACHE.put(ALARM_TARGET_KEY, next)
  } catch (error) {
    console.warn('[alarm] the chat for database-down alarms was not refreshed', String((error as Error)?.message || error).slice(0, 160))
  }
}

/** The job a cron step belongs to, in words a person knows. */
export function jobOfStep(stepId: string): SystemJob {
  if (stepId === 'backup') return 'backup'
  if (stepId === 'image-audit') return 'pictures'
  if (stepId === 'drive-sync') return 'drive-copy'
  if (stepId.startsWith('sales-daily')) return 'daily-totals'
  return 'cleanup'
}

export type CronVisit = { lane: string; tick?: { stepId: string | null; ok: boolean; skipped?: string; killedBefore?: boolean } }

/** After a cron visit: a step that failed, or whose previous visit was killed before it finished. */
export async function alarmForCronVisit(env: Env, visit: CronVisit): Promise<void> {
  const tick = visit.tick
  if (!tick?.stepId || tick.skipped || (tick.ok && !tick.killedBefore)) return
  await raiseSystemAlarm(env, { kind: 'job', job: jobOfStep(tick.stepId) }, visit.lane === 'heavy' ? {} : { quietMinutes: DAILY_JOB_QUIET_MINUTES })
}

/** A backup set that ended without being complete; a set still copying is not a failure. */
export async function alarmForBackupSet(env: Env, status: string | null | undefined): Promise<void> {
  if (status === 'failed' || status === 'partial') await raiseSystemAlarm(env, { kind: 'job', job: 'backup' })
}
