// Alarms about the system itself: a job that failed, repeated server errors, a daily limit that is nearly used, a database that
// refuses to work. One Telegram message through the existing sender (lib/telegram.ts), at most one per cause per hour.
//
// The claim is ONE statement on quota_usage (resource `alarm:<cause>`), so of every isolate that sees the same failure only the
// one whose statement returned a row sends. A message that could not be sent gives its claim back, unless Telegram only did not
// answer: that message may have arrived. One row per cause, reused; a limit adds one per day.
//
// When the database itself is down there is nothing to claim in and no settings to read. The last known chat is then taken from
// KV (kept there by refreshAlarmTarget, every heavy cron visit) and KV holds the hour. Nothing here ever throws: an alarm must
// not make a failure worse.
import type { Env } from '../index'
import type { SystemAlarm, SystemAlarmTarget, SystemArea, SystemJob } from './telegram'
import { getDb } from './db'
import { getPlanLimits } from './planTier'
import { deferRequestWork } from './requestDefer'

export type { SystemAlarm, SystemJob } from './telegram'

export const ALARM_QUIET_MINUTES = 60
/** What keeps failing by itself (a daily job, a limit of the month) says so once a day, not at every visit. */
export const DAILY_JOB_QUIET_MINUTES = 23 * 60
export const SERVER_ERROR_THRESHOLD = 5
export const SERVER_ERROR_GAP_MINUTES = 10
/** A picture copy of a backup takes minutes, an hour for a very large first one. */
export const BACKUP_COPY_STUCK_MS = 2.5 * 60 * 60_000
export const ALARM_TARGET_KEY = 'alarm:target'
const TRY_AGAIN_MS = 10 * 60_000
const MINUTES_PER_DAY = 24 * 60

export const ALARM_CLAIM_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES (@resource, @window_key, 1, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET used = used + 1, updated_at = CURRENT_TIMESTAMP
WHERE quota_usage.updated_at <= datetime('now', '-' || @quiet_minutes || ' minutes')
RETURNING used`

// Errors that follow each other within the gap are counted together, whichever isolate served them; a pause starts the count anew.
export const SERVER_ERROR_COUNT_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES (@resource, 'last', 1, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO UPDATE SET
  used = CASE WHEN quota_usage.updated_at <= datetime('now', '-${SERVER_ERROR_GAP_MINUTES} minutes') THEN 1 ELSE used + 1 END,
  updated_at = CURRENT_TIMESTAMP
RETURNING used`

export function alarmCause(alarm: SystemAlarm): string {
  if (alarm.kind === 'job') return `job:${alarm.job}`
  if (alarm.kind === 'limit') return `limit:${alarm.what}:${alarm.zone}`
  if (alarm.kind === 'month-limit') return `month-limit:${alarm.stage}`
  if (alarm.kind === 'server-errors') return `server-errors:${alarm.area ?? 'other'}`
  return alarm.kind
}

/** A daily limit belongs to its UTC day and is announced once in it; everything else has a quiet time. */
function alarmDay(alarm: SystemAlarm): string | null {
  if (alarm.kind === 'limit') return alarm.day
  if (alarm.kind === 'month-limit') return alarm.month
  return alarm.kind === 'database-limit' && alarm.daily ? new Date().toISOString().slice(0, 10) : null
}

/** Causes this isolate need not ask about again before the stored time. */
const quietUntil = new Map<string, number>()
const ownErrors = new Map<string, { count: number; at: number }>()

export function resetSystemAlarmMemory(): void {
  quietUntil.clear()
  ownErrors.clear()
}

type Claim = { target: SystemAlarmTarget | null; giveBack: () => Promise<unknown> }

async function claimInDatabase(env: Env, cause: string, day: string | null, quietMinutes: number): Promise<Claim | null> {
  const db = getDb(env)
  const claim = db.prepare(ALARM_CLAIM_SQL)
  const row = { resource: `alarm:${cause}`, window_key: day ?? 'last' }
  // Asked once: a repeat after a lost answer would find its own claim taken, and nobody would send.
  const claimed = await (claim.allOnce ? claim.allOnce<{ used: number }>({ ...row, quiet_minutes: quietMinutes }) : claim.all<{ used: number }>({ ...row, quiet_minutes: quietMinutes }))
  if (!claimed.length) return null
  const giveBack = () => db.prepare('DELETE FROM quota_usage WHERE resource = @resource AND window_key = @window_key').run(row)
  try {
    const { systemAlarmTarget } = await import('./telegram')
    return { target: await systemAlarmTarget(env), giveBack }
  } catch (error) {
    await giveBack()
    throw error
  }
}

async function claimWithoutDatabase(env: Env, cause: string, day: string | null, quietMinutes: number): Promise<Claim | null> {
  const stored = await env.CACHE.get(ALARM_TARGET_KEY)
  if (!stored || stored === 'off') return null
  const key = `alarm:sent:${cause}${day ? `:${day}` : ''}`
  if (await env.CACHE.get(key)) return null
  // KV may refuse the write (its own daily limit); the message matters more than a possible second one.
  try { await env.CACHE.put(key, '1', { expirationTtl: Math.min(quietMinutes, MINUTES_PER_DAY) * 60 }) } catch { /* sent anyway */ }
  return { target: JSON.parse(stored) as SystemAlarmTarget, giveBack: () => env.CACHE.delete(key) }
}

/** Sends one alarm unless the same cause was announced inside its quiet time. True when a message was sent. Never throws. */
export async function raiseSystemAlarm(env: Env, alarm: SystemAlarm, options: { quietMinutes?: number } = {}): Promise<boolean> {
  const cause = alarmCause(alarm)
  const day = alarmDay(alarm)
  const memoryKey = `${cause}@${day ?? 'last'}`
  const now = Date.now()
  if ((quietUntil.get(memoryKey) ?? 0) > now) return false
  // Nothing inside its day may claim a daily limit again. A block that is not daily lasts until somebody acts.
  const quietMinutes = day ? 40 * MINUTES_PER_DAY
    : alarm.kind === 'database-limit' ? DAILY_JOB_QUIET_MINUTES
      : Math.max(ALARM_QUIET_MINUTES, Math.floor(options.quietMinutes ?? ALARM_QUIET_MINUTES))
  quietUntil.set(memoryKey, now + quietMinutes * 60_000)
  let claim: Claim | null = null
  try {
    try {
      claim = await claimInDatabase(env, cause, day, quietMinutes)
    } catch (error) {
      console.warn('[alarm] the database did not answer; the last known chat is used', cause, String((error as Error)?.message || error).slice(0, 160))
      claim = await claimWithoutDatabase(env, cause, day, quietMinutes)
    }
    if (!claim) {
      quietUntil.set(memoryKey, now + TRY_AGAIN_MS)
      return false
    }
    if (!claim.target) {
      // No chat yet: the first failure after Telegram is switched on is still said. This isolate asks again in an hour.
      quietUntil.set(memoryKey, now + ALARM_QUIET_MINUTES * 60_000)
      await claim.giveBack()
      return false
    }
    const { sendSystemAlarm } = await import('./telegram')
    await sendSystemAlarm(env, claim.target, alarm)
    return true
  } catch (error) {
    console.error('[alarm] could not be sent', cause, String((error as Error)?.message || error).slice(0, 200))
    if ((error as { code?: string })?.code === 'telegram_no_answer') return false
    quietUntil.set(memoryKey, now + TRY_AGAIN_MS)
    try { await claim?.giveBack() } catch { /* the quiet time then stands */ }
    return false
  }
}

/** For code with no context at hand: after the answer inside a request, awaited in a cron or queue visit. */
export function raiseSystemAlarmLater(env: Env, alarm: SystemAlarm, options: { quietMinutes?: number } = {}): Promise<void> {
  return deferRequestWork(() => raiseSystemAlarm(env, alarm, options))
}

// The part of the app behind an address. A fixed list: an address made up by a stranger adds no row and no message of its own.
const AREA_OF_ROUTE = new Map<string, SystemArea>([
  ['sales', 'sales'], ['pos', 'sales'], ['returns', 'returns'], ['products', 'products'], ['batches', 'products'],
  ['inventory', 'inventory'], ['inventory-checks', 'inventory'], ['reports', 'reports'], ['dashboard', 'dashboard'],
  ['customers', 'contacts'], ['suppliers', 'contacts'], ['delivery-contacts', 'contacts'], ['branches', 'branches'],
  ['settings', 'settings'], ['portal', 'website'], ['auth', 'sign-in'], ['users', 'users'], ['roles', 'users'], ['backups', 'backup'],
  ['import-jobs', 'import'], ['files', 'library'], ['shifts', 'shift'], ['fees', 'expenses'], ['promotions', 'promotions'],
  ['notifications', 'bell'], ['categories', 'products'], ['units', 'products'], ['transfers', 'inventory'], ['analytics', 'dashboard'],
])

export function alarmArea(path: string): SystemArea | null {
  const word = /^\/api\/([a-z-]+)(?:\/|$)/.exec(String(path || ''))?.[1]
  return (word && AREA_OF_ROUTE.get(word)) || null
}

/** One 500 answer. The alarm goes out at the fifth one of the same part of the app, with no pause of 10 minutes between two of them. */
export async function noteServerError(env: Env, path: string): Promise<void> {
  const now = Date.now()
  const area = alarmArea(path)
  const cause = `server-errors:${area ?? 'other'}`
  if ((quietUntil.get(`${cause}@last`) ?? 0) > now) return
  const own = ownErrors.get(cause)
  const ownCount = own && now - own.at <= SERVER_ERROR_GAP_MINUTES * 60_000 ? own.count + 1 : 1
  ownErrors.set(cause, { count: ownCount, at: now })
  let count = ownCount
  try {
    const row = await getDb(env).prepare(SERVER_ERROR_COUNT_SQL).get<{ used: number }>({ resource: `alarm_count:${cause}` })
    count = Math.max(count, Number(row?.used) || 0)
  } catch { /* the database may be what fails: this isolate's own count stands */ }
  if (count < SERVER_ERROR_THRESHOLD) return
  await raiseSystemAlarm(env, { kind: 'server-errors', count, area })
}

/** A single dropped connection is not an outage: the third unanswered read of this isolate is. */
export const DATABASE_UNREACHABLE_THRESHOLD = 3
export const DATABASE_UNREACHABLE_APART_MS = 5_000

/** One `database_unreachable` answer (index.ts app.onError). The database is what fails, so this isolate counts alone. */
export async function noteDatabaseUnreachable(env: Env): Promise<void> {
  const now = Date.now()
  const own = ownErrors.get('database-unreachable')
  // The reads of one page fail together: they are one try.
  if (own && now - own.at < DATABASE_UNREACHABLE_APART_MS) return
  const count = own && now - own.at <= SERVER_ERROR_GAP_MINUTES * 60_000 ? own.count + 1 : 1
  ownErrors.set('database-unreachable', { count, at: now })
  if (count >= DATABASE_UNREACHABLE_THRESHOLD) await raiseSystemAlarm(env, { kind: 'database-unreachable' })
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

/**
 * The daily allowance of cache writes past 70% and past 90%: one message each a day. Looked at by the visit of every 15 minutes
 * and not where a write is counted: a request may ask the database 50 times on the free plan, and saving stock can need all 50.
 */
export async function alarmForDailyLimit(env: Env): Promise<void> {
  const { readQuota, windowKeyFor } = await import('./quotaGuard')
  const day = windowKeyFor('day')
  const status = await readQuota(env, 'kv_write')
  if (status.zone === 'ok') return
  await raiseSystemAlarm(env, {
    kind: 'limit', what: 'cache', zone: status.zone === 'warn' ? 'warn' : 'critical', percent: (status.used / status.limit) * 100, day,
  })
}

/** The month of a Turso database, looked at once an hour by the 5-minute visit: one message for each stage a month, the highest one reached, and one when the guard itself is off or does not know what the month held before it. */
export async function alarmForMonth(env: Env, nowMs: number): Promise<void> {
  const minute = new Date(nowMs).getUTCMinutes()
  const { governorCounter, hasMonthlyAllowance } = await import('./readBudgetCount')
  if (!hasMonthlyAllowance(env) || minute < 30 || minute >= 35) return
  const reading = await governorCounter.learnedMonth(env, true)
  const { governorMonth, nextMonthStart } = await import('./readBudget')
  const dayFirst = (date: string): string => date.slice(0, 10).split('-').reverse().join('/')
  const month = { kind: 'month-limit' as const, month: governorMonth(nowMs), until: dayFirst(nextMonthStart(nowMs)) }
  if (!reading) {
    // Only the switch's own word: a copy that could not read it starts at off too.
    if (governorCounter.learnedOff()) await raiseSystemAlarm(env, { ...month, stage: 'off', percent: 0 })
    return
  }
  if (reading.startMissing) await raiseSystemAlarm(env, { ...month, stage: 'start', percent: 0, since: dayFirst(reading.startMissing) })
  const percent = Math.max(reading.readPercent, reading.writtenPercent)
  const stage = reading.zone !== 'green' ? reading.zone : percent >= getPlanLimits(env).monthNoticePercent ? 'half' as const : null
  if (stage) await raiseSystemAlarm(env, { ...month, stage, percent })
}

export type CronVisit = { lane: string; tick?: { stepId: string | null; ok: boolean; skipped?: string; killedBefore?: boolean } }

/** After a cron visit: a step that failed, or whose previous visit was killed before it finished. */
export async function alarmForCronVisit(env: Env, visit: CronVisit): Promise<void> {
  const tick = visit.tick
  if (!tick?.stepId || tick.skipped || (tick.ok && !tick.killedBefore)) return
  const job = jobOfStep(tick.stepId)
  await raiseSystemAlarm(env, { kind: 'job', job }, job === 'backup' ? {} : { quietMinutes: DAILY_JOB_QUIET_MINUTES })
}

/**
 * After the nightly backup step (lib/backup.ts maybeRunScheduledBackup): a set that ended without being complete, or one whose
 * picture copy stopped half way without a word. Neither is an error of the visit, so alarmForCronVisit does not cover them.
 * Also a set whose marks could not be read (summary.marks null): it stays a good backup.
 */
export async function alarmForBackupVisit(env: Env, result: unknown): Promise<void> {
  const visit = (result ?? {}) as { backup?: { status?: string; summary?: { marks?: number | null } }; reason?: string; latest?: { uploaded?: string | null } }
  const status = visit.backup?.status
  if (status === 'failed' || status === 'partial') await raiseSystemAlarm(env, { kind: 'job', job: 'backup' })
  if (visit.backup?.summary?.marks === null) await raiseSystemAlarm(env, { kind: 'job', job: 'backup-settings' })
  const copyingSince = visit.reason === 'backup-in-progress' ? Date.parse(String(visit.latest?.uploaded)) : NaN
  if (Date.now() - copyingSince > BACKUP_COPY_STUCK_MS) {
    await raiseSystemAlarm(env, { kind: 'job', job: 'backup' }, { quietMinutes: DAILY_JOB_QUIET_MINUTES })
  }
}
