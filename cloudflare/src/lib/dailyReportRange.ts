import type { PlanLimits } from './planTier'

export type DailyReportRange =
  | { ok: true; startDate: string; endDate: string; days: number }
  | { ok: false; reason: 'invalid_date' }
  | { ok: false; reason: 'too_long'; days: number; maxDays: number }

const DAY_MS = 86_400_000
const dayMs = (date: string): number => Date.parse(`${date}T00:00:00Z`)
const isoOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/**
 * The days GET /api/sales/daily-report answers: the end defaults to today, the start to the plan's default span before the end, and a span over the plan's maximum is refused
 * (never cut). A start after the end passes through (an empty answer, as before). Both dates are YYYY-MM-DD already; a calendar-impossible one is invalid.
 */
export function resolveDailyReportRange(startDate: string, endDate: string, today: string, limits: Pick<PlanLimits, 'dailyReportDefaultDays' | 'dailyReportMaxDays'>): DailyReportRange {
  const end = endDate || today
  const endAt = dayMs(end)
  if (Number.isNaN(endAt) || isoOf(endAt) !== end) return { ok: false, reason: 'invalid_date' }
  const start = startDate || isoOf(endAt - (limits.dailyReportDefaultDays - 1) * DAY_MS)
  const startAt = dayMs(start)
  if (Number.isNaN(startAt) || isoOf(startAt) !== start) return { ok: false, reason: 'invalid_date' }
  const days = Math.round((endAt - startAt) / DAY_MS) + 1
  if (days > limits.dailyReportMaxDays) return { ok: false, reason: 'too_long', days, maxDays: limits.dailyReportMaxDays }
  return { ok: true, startDate: start, endDate: end, days }
}
