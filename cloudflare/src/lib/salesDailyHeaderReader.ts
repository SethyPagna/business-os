import type { Env } from '../index'
import { recordAnalytics } from './analytics'
import { businessToday, localDateRangeClause } from './businessDateWindow'
import { getDb } from './db'
import { getPlanLimits } from './planTier'
import { readSwitch } from './readSwitches'
import { REPORT_EXACT_KEYS, readSalesHeaderExactBucket, type ReportExactBucket, type SalesHeaderTotals } from './salesAnalytics'
import { getSalesDailyKernel } from './salesDailyKernel'
import { COUNT_KEYS, foldStoredDays, storedTotals, type FoldedWindow } from './salesDailyPayload'
import { SALES_DAILY_ROW_COLUMNS } from './salesDailyRows'
import { salesDailyRowReadsOpen, salesDayRowsReadable } from './salesDailyRowStore'
import { D1_MAX_BOUND_PARAMS } from './sqlBinding'
import { SALES_DAILY_KERNEL_VERSION, SALES_DAILY_SWITCH, SalesDailyExactSum, exactToText, isSalesDailyDate, sumFractionTexts } from './salesDailyTotals'

// The Sales screen's header strip (GET /api/sales/stats) read from the stored days (migration 0333) instead of the raw sales. It answers ONLY when it is certain and returns null otherwise,
// and the route then runs today's reader for the whole request (no figure of a failed attempt is ever used). Certain means: the switch `sales_daily` is on, the window is two plain dates
// (no list filter, no clock range other than the screen's whole day 00:00-23:59), the global gate is open, the kernel is the current version, at most salesDailyLiveDirtyDaysMax days of the window must be computed live (today,
// every past day that is dirty, claimed, refused, of an old kernel or epoch), the window is not ALL live (then today's reader answers: 'all-live'), the live days are read by the header's own exact money bucket (readSalesHeaderExactBucket, never the kernel payload), no stored day moved while the request ran,
// and no sum left what a 64-bit integer holds. Today is never read from the store.
//
// Exactness: the stored money is q = floor(value x 10^4) plus an exact remainder rn/rd. SQL adds the q of every readable day (as TEXT, so a sum past 2^53 is not rounded by the driver) and the
// rn of each rd; this file adds them as exact fractions (BigInt) to the live days' own fractions, and the figures are finished by storedTotals (the report's own rounding), never by a copy.
// A day with no sales has no sales_daily_totals row (0308: every day that has a sale has one), so a past day with no row is empty, not live.

const W = 44
const MONEY_COLUMNS = SALES_DAILY_ROW_COLUMNS.money.slice(2, -1)
const KEY_COUNT = REPORT_EXACT_KEYS.length
const SCALE = 10_000n
const live = (day: string, today: string): boolean => day >= today
const nulls = (used: number): string => Array.from({ length: W - used }, (_, index) => `NULL AS a${used + index}`).join(', ')

const DAY_PART = `SELECT 'd' AS k, t.business_date AS a0, t.state AS a1, t.claim_gen AS a2, CASE WHEN ${salesDayRowsReadable('t.business_date')} THEN 1 ELSE 0 END AS a3,
  (SELECT value FROM system_flags WHERE key = 'data_epoch') AS a4, ${nulls(5)} FROM sales_daily_totals t WHERE t.business_date BETWEEN @from AND @to`

const liveRunPart = (index: number): string => `SELECT 'f' AS k, ${index} AS a0, COUNT(*) AS a1, COALESCE(SUM(s.id), 0) AS a2, COALESCE(SUM(r.revision), 0) AS a3, ${nulls(4)}
  FROM sales s LEFT JOIN sale_write_revisions r ON r.sale_id = s.id WHERE ${localDateRangeClause('s.created_at', `@liveFrom${index}`, `@liveTo${index}`)}`
const liveRunParams = (liveRuns: string[][]): Record<string, unknown> => Object.fromEntries(liveRuns.flatMap((run, index) => [[`liveFrom${index}`, run[0]], [`liveTo${index}`, run[run.length - 1]]]))

/** The window's totals rows (state, generation, readable flag, epoch) and any live runs' fingerprints: the second look that proves no stored day moved and no live sale was written while the live days were computed. */
export function salesHeaderDaysStatement(from: string, to: string, liveRuns: string[][] = []): { sql: string; params: Record<string, unknown> } {
  return { sql: [DAY_PART, ...liveRuns.map((_, index) => liveRunPart(index))].join(' UNION ALL '), params: { from, to, ...liveRunParams(liveRuns) } }
}

/** The live runs alone: for each run the number of its sales, their id sum and their write-revision sum. Two or more runs are separate snapshots; the same rows before and after the reads prove no write landed between them. */
export function salesHeaderLiveStatement(liveRuns: string[][]): { sql: string; params: Record<string, unknown> } {
  return { sql: liveRuns.map((_, index) => liveRunPart(index)).join(' UNION ALL '), params: liveRunParams(liveRuns) }
}

/** The days of the window with a totals row and, in the same snapshot, the sums of the readable past days (money, counters, remainders): ONE statement. */
export function salesHeaderStoredStatement(from: string, to: string, today: string): { sql: string; params: Record<string, unknown> } {
  const sums = MONEY_COLUMNS.map((column, index) => `CAST(COALESCE(SUM(${column}), 0) AS TEXT) AS a${index}`).join(', ')
  const money = `SELECT 'm' AS k, ${sums}, ${nulls(MONEY_COLUMNS.length)} FROM sales_day_money WHERE business_date BETWEEN @from AND @to AND business_date < @today AND ${salesDayRowsReadable('business_date')}`
  const remainders = `SELECT 'r' AS k, CAST(skey AS TEXT) AS a0, rd AS a1, CAST(SUM(rn) AS TEXT) AS a2, rx AS a3, COUNT(*) AS a4, ${nulls(5)} FROM sales_day_remainder
    WHERE sect = 0 AND field = 'm' AND business_date BETWEEN @from AND @to AND business_date < @today AND ${salesDayRowsReadable('business_date')} GROUP BY skey, rd, rx`
  return { sql: [DAY_PART, money, remainders].join(' UNION ALL '), params: { from, to, today } }
}

type Row = Record<string, unknown>
const dayRowsOf = (rows: Row[]): string => JSON.stringify(rows.filter((row) => row.k === 'd').map((row) => [row.a0, row.a1, row.a2, row.a3, row.a4]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
const liveRowsOf = (rows: Row[]): string => JSON.stringify(rows.filter((row) => row.k === 'f').map((row) => [row.a0, row.a1, row.a2, row.a3]).sort((a, b) => Number(a[0]) - Number(b[0])))
const whole = (value: unknown): bigint => {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) throw new RangeError('stored_sum_unreadable')
  return BigInt(value)
}
const count = (value: unknown): number => {
  const n = whole(value)
  if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('stored_sum_unreadable')
  return Number(n)
}

function storedSums(rows: Row[]): { money: Record<string, string>; counts: Record<string, number>; rows: number; legacy: number; psc: number } {
  const total = rows.find((row) => row.k === 'm')
  if (!total) throw new RangeError('stored_sum_missing')
  const sums = REPORT_EXACT_KEYS.map((_, index) => new SalesDailyExactSum().addFraction(whole(total[`a${index}`]), SCALE))
  for (const row of rows) {
    if (row.k !== 'r') continue
    const index = Number(row.a0)
    if (!Number.isInteger(index) || index < 0 || index >= KEY_COUNT) throw new RangeError('stored_remainder_unreadable')
    const times = whole(String(row.a4))
    if (row.a1 !== null && row.a1 !== undefined) {
      if (typeof row.a1 !== 'number' || !Number.isSafeInteger(row.a1) || row.a1 <= 0) throw new RangeError('stored_remainder_unreadable')
      sums[index].addFraction(whole(row.a2), BigInt(row.a1) * SCALE)
    } else {
      const parts = typeof row.a3 === 'string' ? /^(-?\d+)\/(\d+)$/.exec(row.a3) : null
      if (!parts) throw new RangeError('stored_remainder_unreadable')
      sums[index].addFraction(BigInt(parts[1]) * times, BigInt(parts[2]) * SCALE)
    }
  }
  const money = Object.fromEntries(REPORT_EXACT_KEYS.map((key, index) => [key, sums[index].text()]))
  const at = (name: string): unknown => total[`a${(MONEY_COLUMNS as readonly string[]).indexOf(name)}`]
  const counts = Object.fromEntries(COUNT_KEYS.map((key, index) => [key, count(total[`a${KEY_COUNT + index}`])]))
  return { money, counts, rows: count(at('rows_n')), legacy: count(at('legacy_n')), psc: count(at('psc')) }
}

const dayAfter = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
function runsOf(days: string[]): string[][] {
  const runs: string[][] = []
  days.forEach((day, index) => { if (index === 0 || dayAfter(days[index - 1]) !== day) runs.push([day]); else runs[runs.length - 1].push(day) })
  return runs
}
const dayCount = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1

export type HeaderWindow = { startDate?: string | null; endDate?: string | null; startTime?: string | null; endTime?: string | null }

/** No clock range, or the screen's whole-day one: 'HH:MM' <= '23:59' always holds, so 00:00-23:59 (or 24:00) keeps every sale of the dates, as no range does. */
function wholeDays(window: HeaderWindow): boolean {
  const start = String(window.startTime ?? '').trim(), end = String(window.endTime ?? '').trim()
  return (!start && !end) || (start === '00:00' && (end === '23:59' || end === '24:00'))
}

function note(env: Env, outcome: 'stored' | 'fallback', reason: string, liveDays: number): void {
  recordAnalytics(env, { kind: 'sales_daily_header_read', labels: [outcome, reason], values: [liveDays] })
}

/** The header figures of a plain dated window from the stored days, or null (the caller runs today's reader). Never throws for a reason of the stored data. */
export async function readStoredSalesHeaderTotals(env: Env, window: HeaderWindow, scoped: boolean, nowMs: number = Date.now()): Promise<SalesHeaderTotals | null> {
  if (!(await readSwitch(env, SALES_DAILY_SWITCH))) return null
  const from = window.startDate ?? '', to = window.endDate ?? ''
  if (scoped || !wholeDays(window) || !isSalesDailyDate(from) || !isSalesDailyDate(to) || from > to) return null
  const fallback = (reason: string, liveDays = 0): null => { note(env, 'fallback', reason, liveDays); return null }
  try {
    const db = getDb(env)
    if (!(await salesDailyRowReadsOpen(db))) return fallback('gate')
    const kernel = getSalesDailyKernel()
    if (!kernel || kernel.version !== SALES_DAILY_KERNEL_VERSION) return fallback('kernel')
    const limits = getPlanLimits(env)
    const today = businessToday(nowMs)
    if (from === today && to === today) return fallback('all-live', 1)
    const statement = salesHeaderStoredStatement(from, to, today)
    const first = await db.prepare(statement.sql).all<Row>(statement.params)
    const liveDays = new Set<string>()
    if (today >= from && today <= to) liveDays.add(today)
    for (const row of first) if (row.k === 'd' && (Number(row.a3) !== 1 || live(String(row.a0), today)) && String(row.a0) >= from && String(row.a0) <= to) liveDays.add(String(row.a0))
    if (liveDays.size > limits.salesDailyLiveDirtyDaysMax) return fallback('live-days', liveDays.size)
    const days = [...liveDays].sort()
    if (days.length === dayCount(from, to)) return fallback('all-live', days.length)
    const runs = runsOf(days)
    const lookRuns = runs.length > 1 ? runs : []
    if ((lookRuns.length ? 4 : 3) + runs.length * limits.salesDailyKernelQueriesPerDay > limits.d1QueriesPerInvocation || 2 + lookRuns.length * 2 > D1_MAX_BOUND_PARAMS) return fallback('calls', days.length)
    const stored = storedSums(first)
    const look = lookRuns.length ? salesHeaderLiveStatement(lookRuns) : null
    const liveBefore = look ? await db.prepare(look.sql).all<Row>(look.params) : []
    const buckets: ReportExactBucket[] = []
    for (const run of runs) buckets.push(await readSalesHeaderExactBucket(env, { startDate: run[0], endDate: run[run.length - 1] }))
    const check = salesHeaderDaysStatement(from, to, lookRuns)
    const second = await db.prepare(check.sql).all<Row>(check.params)
    if (dayRowsOf(second) !== dayRowsOf(first) || liveRowsOf(second) !== liveRowsOf(liveBefore)) return fallback('moved', days.length)
    const merged: FoldedWindow = {
      ...foldStoredDays([]),
      money: Object.fromEntries(REPORT_EXACT_KEYS.map((key) => [key, sumFractionTexts([stored.money[key], ...buckets.map((bucket) => exactToText(bucket.money[key]))])])),
      counts: Object.fromEntries(COUNT_KEYS.map((key) => [key, stored.counts[key] + buckets.reduce((sum, bucket) => sum + bucket[key], 0)])),
      rows: stored.rows, legacy: stored.legacy, psc: stored.psc,
      precision_mode: stored.legacy === 0 ? 'canonical_v1' : 'exact_recorded',
    }
    const totals = storedTotals(merged)
    note(env, 'stored', 'ok', days.length)
    return {
      revenue_usd: totals.revenue_usd, pending_revenue_usd: totals.pending_revenue_usd, revenue_without_not_paid_usd: totals.revenue_without_not_paid_usd,
      not_paid_owed_usd: totals.not_paid_owed_usd, sale_count: merged.counts.tx, cancelled_count: merged.counts.cancelledTx,
    }
  } catch (error) {
    console.error('[sales_daily] header read fell back', error instanceof Error ? error.message : 'unknown')
    return fallback('error')
  }
}
