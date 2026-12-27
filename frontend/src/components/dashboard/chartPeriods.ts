// The points a chart draws. Up to 180 days are drawn day by day; a longer range is added up per week, and past 180 weeks per month,
// so that no sale, refund or loss of the range is left out of the picture and every total can still be read from it.

import { fmtDateOnly } from '../../utils/formatters.ts'

export interface ChartPeriod { period?: string; period_label?: string }

export const CHART_POINT_LIMIT = 180
const DAY = 86_400_000
const isDay = (period: unknown): period is string => /^\d{4}-\d{2}-\d{2}$/.test(String(period ?? ''))
const iso = (time: number): string => new Date(time).toISOString().slice(0, 10)

function mondayOf(day: string): string {
  const time = Date.parse(`${day}T00:00:00Z`)
  return iso(time - ((new Date(time).getUTCDay() + 6) % 7) * DAY)
}

/** Money and counts add up; every other field of a day (a margin, an average) has no meaning for a week and is left out. */
const addsUp = (key: string, value: unknown): value is number => typeof value === 'number' && (/_usd$/.test(key) && !/^avg_/.test(key) || key === 'count' || key === 'tx_count')

function addUp<T extends ChartPeriod>(rows: T[], periodOf: (day: string) => string, labelOf: (period: string) => string): T[] {
  const groups = new Map<string, Record<string, unknown>>()
  for (const row of rows) {
    const period = periodOf(row.period as string)
    const sum = groups.get(period) ?? { period, date: period, period_label: labelOf(period) }
    for (const [key, value] of Object.entries(row)) if (addsUp(key, value)) sum[key] = (Number(sum[key]) || 0) + value
    groups.set(period, sum)
  }
  return [...groups.values()] as T[]
}

export function chartPeriods<T extends ChartPeriod>(rows: T[] | null | undefined, limit = CHART_POINT_LIMIT): T[] {
  const list = (rows ?? []).filter(Boolean)
  if (list.length <= limit || !list.every((row) => isDay(row.period))) return list
  const days = list.map((row) => row.period as string).sort(), first = days[0], last = days[days.length - 1]
  const weeks = addUp(list, mondayOf, (monday) => {
    const sunday = iso(Date.parse(`${monday}T00:00:00Z`) + 6 * DAY)
    return `${fmtDateOnly(monday < first ? first : monday)} – ${fmtDateOnly(sunday > last ? last : sunday)}`
  })
  return weeks.length <= limit ? weeks : addUp(list, (day) => day.slice(0, 7), (month) => month)
}
