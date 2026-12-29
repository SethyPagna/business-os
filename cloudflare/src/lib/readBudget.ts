// The daily allowance governor: the Worker counts the D1 rows it reads and writes each UTC day (Cloudflare Free allows 5,000,000 read and 100,000
// written, reset at 00:00 UTC = 07:00 Cambodia) and knows which stage the day is in. This part is pure: no I/O, so every number is testable.
import type { PlanLimits } from './planTier'

export type GovernorZone = 'green' | 'amber' | 'red' | 'black'
/** The read switch `governor`: off does nothing, shadow observes (counts, never refuses), on enforces. */
export type GovernorMode = 'off' | 'shadow' | 'on'

export const GOVERNOR_ZONES: readonly GovernorZone[] = ['green', 'amber', 'red', 'black']

export type GovernorThresholds = { amberPercent: number; redPercent: number; blackPercent: number }
export type GovernorLimits = GovernorThresholds & { rowsRead: number; rowsWritten: number }

export function governorLimitsOf(plan: PlanLimits): GovernorLimits {
  return {
    amberPercent: plan.governorAmberPercent,
    redPercent: plan.governorRedPercent,
    blackPercent: plan.governorBlackPercent,
    rowsRead: plan.d1DailyRowsRead,
    rowsWritten: plan.d1DailyRowsWritten,
  }
}

/** The UTC date a day's count belongs to: the same key quotaGuard's windowKeyFor('day') gives, never local time. */
export function governorDay(now: Date | number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10)
}

/** The stage `used` rows of `limit` put the day in. Integer comparison, so 69.9 is green and 70 is amber exactly. */
export function zoneOfUsage(used: number, limit: number, thresholds: GovernorThresholds): GovernorZone {
  if (!(limit > 0) || !(used > 0)) return 'green'
  const scaled = used * 100
  if (scaled >= limit * thresholds.blackPercent) return 'black'
  if (scaled >= limit * thresholds.redPercent) return 'red'
  if (scaled >= limit * thresholds.amberPercent) return 'amber'
  return 'green'
}

export function worseZone(a: GovernorZone, b: GovernorZone): GovernorZone {
  return GOVERNOR_ZONES.indexOf(a) >= GOVERNOR_ZONES.indexOf(b) ? a : b
}

export type PollFigures = { acctUsed: number; selfAtPoll: number }

/**
 * est_used = max(self, acct_at_poll + (self - self_at_poll)). With no outside figure it is the Worker's own count. The outside poll lags, so the
 * delta partly double-counts the lag window and the error stays on the safe side. A figure that is missing, negative or not finite is ignored.
 */
export function estimateUsed(self: number, poll?: PollFigures | null): number {
  const own = Number.isFinite(self) && self > 0 ? self : 0
  if (!poll || !Number.isFinite(poll.acctUsed) || !Number.isFinite(poll.selfAtPoll) || poll.acctUsed <= 0) return own
  const sinceThen = Math.max(0, own - Math.max(0, poll.selfAtPoll))
  return Math.max(own, poll.acctUsed + sinceThen)
}

export type GovernorUsage = { read: number; written: number }

export type GovernorReading = {
  zone: GovernorZone
  readZone: GovernorZone
  writtenZone: GovernorZone
  readPercent: number
  writtenPercent: number
  /** True once either allowance is used up: D1 itself refuses until the reset. */
  exhausted: boolean
}

const percentOf = (used: number, limit: number): number => (limit > 0 && used > 0 ? Math.round((used / limit) * 1000) / 10 : 0)

/** Reads and writes each get the zones; the worse one wins. */
export function readGovernor(usage: GovernorUsage, limits: GovernorLimits): GovernorReading {
  const readZone = zoneOfUsage(usage.read, limits.rowsRead, limits)
  const writtenZone = zoneOfUsage(usage.written, limits.rowsWritten, limits)
  return {
    zone: worseZone(readZone, writtenZone),
    readZone,
    writtenZone,
    readPercent: percentOf(usage.read, limits.rowsRead),
    writtenPercent: percentOf(usage.written, limits.rowsWritten),
    exhausted: (limits.rowsRead > 0 && usage.read >= limits.rowsRead) || (limits.rowsWritten > 0 && usage.written >= limits.rowsWritten),
  }
}

// ---- The month of a Turso database. Its free plan counts a calendar month (UTC); at the limit it refuses everything, reading too. ----

/**
 * The row of system_flags with this shop's own figures, each may be missing: { rowsRead, rowsWritten, marginPercent, start: { from: '2027-01-05', read, written }, eachMonth: { read, written } }.
 * `start` is what was used before the counter began on the day `from`; `eachMonth` is what is read past the app every month and no counter in it can see.
 */
export const MONTH_ALLOWANCE_KEY = 'database_month'
export type MonthAllowance = { limits: GovernorLimits; marginPercent: number; before: GovernorUsage; from: string | null }
/** `startMissing`: the counter began inside the month and no starting figure belongs to that day, so the month holds more than is counted. */
export type MonthReading = GovernorReading & { startMissing: string | null }

export const governorMonth = (now: Date | number = Date.now()): string => governorDay(now).slice(0, 7)

export function nextMonthStart(now: Date | number = Date.now()): string {
  const at = new Date(now)
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString()
}

const figureOf = (value: unknown): number => (typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN)
const above = (value: unknown, least: number, otherwise: number): number => (Number.isFinite(figureOf(value)) && figureOf(value) > least ? figureOf(value) : otherwise)

/** The starting figure belongs to its own month only. An unreadable row means the plan's figures. */
export function monthAllowanceOf(stored: unknown, plan: PlanLimits, month: string): MonthAllowance {
  type Used = { from?: unknown; read?: unknown; written?: unknown }
  let set: { rowsRead?: unknown; rowsWritten?: unknown; marginPercent?: unknown; start?: Used; eachMonth?: Used } = {}
  try { set = JSON.parse(String(stored || '{}')) || {} } catch { /* the plan's figures */ }
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(set.start?.from)) && String(set.start?.from).startsWith(month) ? String(set.start?.from) : null
  const start: Used = from ? set.start || {} : {}
  const both = (key: 'read' | 'written'): number => above(start[key], 0, 0) + above(set.eachMonth?.[key], 0, 0)
  return {
    limits: { ...governorLimitsOf(plan), rowsRead: above(set.rowsRead, 0, plan.monthRowsRead), rowsWritten: above(set.rowsWritten, 0, plan.monthRowsWritten) },
    marginPercent: above(set.marginPercent, -1, plan.monthMarginPercent),
    before: { read: both('read'), written: both('written') },
    // Its day vouches for both figures; one that is missing or cannot be read ("5.2M") leaves the month incomplete.
    from: [start.read, start.written].every((value) => figureOf(value) >= 0) ? from : null,
  }
}

/** The stage of the month: what was used without the counter plus what was counted, with the margin for the rows it misses. `began` is the first day of the month with a count. */
export function readMonth(counted: GovernorUsage, allowance: MonthAllowance, began: string): MonthReading {
  const share = 1 + allowance.marginPercent / 100
  const { before, from, limits } = allowance
  const reading = readGovernor({ read: before.read + counted.read * share, written: before.written + counted.written * share }, limits)
  // One day of play: the move runs over midnight UTC.
  const known = began.endsWith('-01') || (from !== null && Math.abs(Date.parse(began) - Date.parse(from)) <= 86_400_000)
  return { ...reading, startMissing: known ? null : began }
}
