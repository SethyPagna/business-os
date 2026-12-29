// One line a day about the database, to the System alarms topic only: yesterday's rows read, the parts that read most, a warning when one address read far more
// than usual, and how many requests were heavy. The figures are the counter's own rows in quota_usage (lib/readBudgetCount.ts). Words and send: lib/telegram.ts.
// Tried by the 5-minute Telegram visit at 00:00 UTC and, if that fails, on each hour until 05:00; one claim a UTC day, given back when Telegram refused. No topic
// or Telegram off is not an error: nothing is sent, claimed or logged. A visit that tried it does nothing else (src/index.ts): on Free both together can pass the
// 50 database calls of one visit. It never throws.
import type { Env } from '../index'
import { getDb } from './db'
import { getPlanLimits } from './planTier'
import { governorDay } from './readBudget'
import { readSwitchState } from './readSwitches'
import { alarmArea } from './systemAlarm'
import type { ReadsLineFigures, SystemArea } from './telegram'

export const READS_LINE_UNTIL_HOUR_UTC = 6
export const ROUTE_ROWS_KEPT_DAYS = 15
export const ROUTE_ROWS_DELETE_LIMIT = 500
const WARN_DAYS = 7
const WARN_DAYS_NEEDED = 4
const WARN_MIN_ROWS = 500_000
const TOP_AREAS = 3
const DAY_MS = 86_400_000

export const READS_LINE_CLAIM_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES ('reads_line', @day, 1, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO NOTHING
RETURNING used`
// Both route prefixes are ranges of the primary key, so only those rows are walked.
const ROUTE_ROWS_WHERE = `((resource >= 'heavy_route:' AND resource < 'heavy_route;') OR (resource >= 'rows_route:' AND resource < 'rows_route;'))`
export const ROUTE_ROWS_SQL = `SELECT resource, window_key, used FROM quota_usage WHERE ${ROUTE_ROWS_WHERE} AND window_key >= @from AND window_key <= @day`
export const DAY_TOTALS_SQL = `SELECT window_key, used FROM quota_usage WHERE resource = 'd1_rows_read' AND window_key IN (@day, @before)`
export const ROUTE_ROWS_DELETE_SQL = `DELETE FROM quota_usage WHERE rowid IN (SELECT rowid FROM quota_usage WHERE (resource = 'reads_line' OR ${ROUTE_ROWS_WHERE}) AND window_key < @cutoff LIMIT ${ROUTE_ROWS_DELETE_LIMIT})`

type Row = { resource: string; window_key: string; used: number }

/** The part of the app behind a route row ('rows_route:GET /api/x' gives '/api/x'); a job has no address. */
const areaOfResource = (resource: string): SystemArea | null => (resource.includes(':BG ') ? 'jobs' : alarmArea(resource.slice(resource.indexOf(' ') + 1)))

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const half = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

function mostFirst(sums: Map<SystemArea | null, number>): { area: SystemArea | null; rows: number }[] {
  return [...sums].map(([area, rows]) => ({ area, rows })).sort((a, b) => b.rows - a.rows)
}

const add = (sums: Map<SystemArea | null, number>, area: SystemArea | null, rows: number): void => { sums.set(area, (sums.get(area) || 0) + rows) }

export function figuresOf(day: string, before: string, totals: { window_key: string; used: number }[], routes: Row[], heavyLimit: number): ReadsLineFigures {
  const totalOf = (key: string): number | null => Number(totals.find((row) => row.window_key === key)?.used) || null
  const rowRoutes = routes.filter((row) => row.resource.startsWith('rows_route:'))
  // Rows by route exist since the counter counts every row. A day is comparable when the day before it has some too: then it was counted that way from its first hour.
  const whole = (key: string): boolean => [key, governorDay(Date.parse(key) - DAY_MS)].every((date) => rowRoutes.some((row) => row.window_key === date))
  const areas = new Map<SystemArea | null, number>()
  for (const row of rowRoutes) if (row.window_key === day) add(areas, areaOfResource(row.resource), Number(row.used))
  const heavy = new Map<SystemArea | null, number>()
  for (const row of routes) if (row.window_key === day && row.resource.startsWith('heavy_route:')) add(heavy, areaOfResource(row.resource), Number(row.used))
  const counted = [...new Set(rowRoutes.map((row) => row.window_key).filter((key) => key < day))].sort().slice(-WARN_DAYS)
  const warned: (SystemArea | null)[] = []
  if (counted.length >= WARN_DAYS_NEEDED) {
    for (const row of rowRoutes) {
      if (row.window_key !== day || Number(row.used) <= WARN_MIN_ROWS) continue
      const earlier = counted.map((key) => Number(rowRoutes.find((other) => other.resource === row.resource && other.window_key === key)?.used) || 0)
      const area = areaOfResource(row.resource)
      if (Number(row.used) > 2 * median(earlier) && !warned.includes(area)) warned.push(area)
    }
  }
  return {
    total: totalOf(day), before: whole(before) ? totalOf(before) : null, top: whole(day) ? mostFirst(areas).slice(0, TOP_AREAS) : [], warned,
    heavy: [...heavy.values()].reduce((sum, value) => sum + value, 0), heavyAreas: mostFirst(heavy).map((entry) => entry.area), heavyLimit,
  }
}

const NOT_COUNTED = (heavyLimit: number): ReadsLineFigures => ({ total: null, before: null, top: [], warned: [], heavy: 0, heavyAreas: [], heavyLimit })

async function readFigures(env: Env, day: string, before: string, from: string): Promise<ReadsLineFigures> {
  const heavyLimit = getPlanLimits(env).heavyRequestRows
  try {
    const { governorCounter } = await import('./readBudgetCount')
    const month = await governorCounter.learnedMonth(env, true)
    if (!month && (await readSwitchState(env, 'governor')).state === 'off') return NOT_COUNTED(heavyLimit)
    const db = getDb(env)
    const totals = await db.prepare(DAY_TOTALS_SQL).all<{ window_key: string; used: number }>({ day, before })
    const routes = await db.prepare(ROUTE_ROWS_SQL).all<Row>({ day, from })
    return { ...figuresOf(day, before, totals, routes, heavyLimit), month: month && { read: Math.floor(month.readPercent), written: Math.floor(month.writtenPercent) } }
  } catch {
    return NOT_COUNTED(heavyLimit)
  }
}

/** True when this visit tried to send the line. `nowMs` is the time the visit was planned for. */
export async function sendReadsLine(env: Env, nowMs: number = Date.now()): Promise<boolean> {
  const hour = new Date(nowMs).getUTCHours()
  if (hour >= READS_LINE_UNTIL_HOUR_UTC || new Date(nowMs).getUTCMinutes() >= 5) return false
  const back = (days: number): string => governorDay(nowMs - days * DAY_MS)
  try {
    const db = getDb(env)
    if (hour === 0) await db.prepare(ROUTE_ROWS_DELETE_SQL).run({ cutoff: back(ROUTE_ROWS_KEPT_DAYS) })
    const telegram = await import('./telegram')
    const target = await telegram.readsLineTarget(env)
    if (!target) return false
    const day = back(1)
    const claim = db.prepare(READS_LINE_CLAIM_SQL)
    const claimed = await (claim.allOnce ? claim.allOnce<{ used: number }>({ day }) : claim.all<{ used: number }>({ day }))
    if (!claimed.length) return false
    try {
      await telegram.sendReadsLine(env, target, await readFigures(env, day, back(2), back(ROUTE_ROWS_KEPT_DAYS)))
    } catch (error) {
      console.warn('[reads line] not sent', String((error as Error)?.message || error).slice(0, 200))
      // Without an answer Telegram may have it already; a topic that is gone will not be back within the hour.
      const { code, topicGone } = (error || {}) as { code?: string; topicGone?: boolean }
      if (code !== 'telegram_no_answer' && !topicGone) await db.prepare("DELETE FROM quota_usage WHERE resource = 'reads_line' AND window_key = @day").run({ day })
    }
    return true
  } catch (error) {
    console.warn('[reads line] not run', String((error as Error)?.message || error).slice(0, 200))
    return false
  }
}
