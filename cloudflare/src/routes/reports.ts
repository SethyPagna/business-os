import { Hono } from 'hono'
import { getDb } from '../lib/db'
import { requireAuth, type SessionUser } from '../lib/auth'
import { getActionTier, isAdminControlUser } from '../lib/permissions'
import { canViewAcquisitionCosts } from '../lib/acquisitionCostAccess'
import { canViewCourierCost } from '../lib/courierCostAccess'
import { round2 } from '../lib/saleTotals'
import {
  getBusinessSummaryDayRows,
  getBusinessSummaryPeriodRows,
  businessSummarySalesRowsFromSnapshot,
  readSalesReportSnapshot,
  salesTotalsFromSnapshot,
  SalesReportExportTooLargeError,
  type SalesReportSnapshot,
  getSalesTotals,
  getDeliveryContactTotals,
  getSalesGroupedReport,
  getSalesOverviewBlocks,
  BUCKET_MONEY_PLACES,
  reportCustomerNameExpr,
  returnSaleCancelledSql,
  getProductSalesReport,
  previousPeriodFilters,
  SALES_GROUP_KEYS,
  type SalesGroupKey,
  whereActiveSales,
  shiftWindowBound,
  reportMoneyDiagnostic,
  type SalesFilters,
} from '../lib/salesAnalytics'
import { ReportMoneyPrecisionError, reportMoneyHttpError } from '../lib/reportMoneyPrecision'
import { parseReportExport, readRecordExport, recordExportTotals, reportExportStamp, reportExportToken } from '../lib/reportExport'
import { localRangeClockError, isLocalRangeClock, localDateAtOrAfter, localDateAtOrBefore, localDateExpr } from '../lib/businessDateWindow'
import { costViewProfit } from '../lib/reportProfitView'
import { phoneSearchAccessOf } from '../lib/phoneAccess'
import { labelWithPresentCustomerNames, salesOfMatchingCustomers } from '../lib/salesCustomerSearch'
import { customerLookupColumnSql, restrictedColumnSql, salesReportSearchMatcher, type PhoneSearchAccess } from '../lib/phoneSearchGuard'
import { refundDrawerKhrSql, refundDrawerUsdSql } from '../lib/shiftReconciliation'
import type { Env } from '../index'

// Historical label (owner rule: old records are never relabelled): the row's own branch-name snapshot
// when it has a non-blank one, else the live directory name. The SAME expression as
// branchHistoryNameSql in lib/stockInSessionsQuery.ts; test-cutover-ld-historical-readers-native.cjs pins every copy.
const branchHistoryNameSql = (snapshot: string, fallback: string): string =>
  `CASE WHEN trim(COALESCE(${snapshot},''),char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))<>'' THEN ${snapshot} ELSE ${fallback} END`

// Section 5 (Sep 2, 2026 RC): the "Business summary" Excel workbook the
// Sales hub's Reports area can export -- Summary (per business day),
// Reconciliation (net revenue - expenses), and per-row Sales/Returns detail,
// all computed through lib/salesAnalytics.ts's canonical revenue kernel so
// this can never disagree with the Sales-page header or the Dashboard for
// the same range (single-source rule -- see that file's header comment).
//
// Cost/profit fields require product_cost_view (administrators retain it).
// Unauthorized keys are absent rather than zeroed. This capability does not
// grant report action access or change the separate delivery-expense gates.
//
// Data flows through the SAME snapshot/cursor keyset-pagination contract
// routes/sales.ts's GET /export already uses (see that file's own header
// comment): page 1 freezes `snapshot_max_id`, later pages pass it back with
// `afterCreatedAt`/`afterId` so newly-created/backdated rows can't shift,
// duplicate or vanish between pages. Exports additionally fingerprint a bounded
// full cohort. The day-bucketed Summary/Reconciliation endpoint is NOT
// paginated -- it's a GROUP BY aggregate bounded by calendar-day count (even
// a decade of history is ~3,660 rows), not by table size.

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)
app.onError((error, c) => {
  if (error instanceof SalesReportExportTooLargeError) return c.json({ code: 'report_export_too_large', error: 'Export at most 10000 receipts at a time.' }, 413)
  if (error instanceof ReportMoneyPrecisionError) {
    const mapped = reportMoneyHttpError(error)
    return c.json({ error: mapped.message, code: error.code }, mapped.status)
  }
  throw error
})

function canReadSales(user: SessionUser): boolean {
  return getActionTier(user, 'sales', 'view') !== 'none'
}
function canReadReturns(user: SessionUser): boolean {
  return getActionTier(user, 'returns', 'view') !== 'none'
}
function canReadFees(user: SessionUser): boolean {
  return getActionTier(user, 'fees', 'view') !== 'none'
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback
}

function parseFilters(query: Record<string, string>): SalesFilters {
  return {
    startDate: query.startDate || null,
    endDate: query.endDate || null,
    branchId: query.branchId || null,
  }
}

// ---- Pure row/day shaping (kept standalone, no Hono/D1 types, so a test
// script can extract these functions by name and exercise them directly --
// same approach test-fees-pure.cjs uses for routes/fees.ts's helpers). ----

// Per-record readers below also back the Reports hub's visible detail tabs.

// Reports redesign (Sep 3 2026, lane sec-10 / session 8c): overview, period
// roll-ups and grouped views for the Sales > Reports section. Pure helpers
// first (pinned by scripts/test-reports-views-pure.cjs), routes after. All
// money comes from the salesAnalytics kernel -- nothing here re-derives
// revenue; these routes only slice, roll up and GATE it.
// ---------------------------------------------------------------------------

type KernelTotals = Awaited<ReturnType<typeof getSalesTotals>>
type SummaryDayRow = Awaited<ReturnType<typeof getBusinessSummaryDayRows>>[number]

export type ReportGranularity = 'day' | 'week' | 'month'

export interface PeriodReportRow extends KernelTotals {
  period: string
  date_from: string
  date_to: string
  days: number
  cost_missing_snapshot_lines: number
}


export function parseGranularity(raw: unknown): ReportGranularity {
  const v = String(raw || '').trim().toLowerCase()
  return v === 'week' || v === 'month' ? v : 'day'
}

/**
 * Full SalesFilters from a query string. parseFilters (above) only takes
 * date + branch because the workbook export has no narrower scope; the
 * on-screen views also narrow by status, payment method and time of day --
 * the SAME fields whereActiveSales understands, so every view and the
 * headline totals agree for one set of controls.
 */
export function parseViewFilters(query: Record<string, string>): SalesFilters {
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) throw new RangeError(clockError)
  const f: SalesFilters = { ...parseFilters(query) }
  const status = String(query.status || '').trim().toLowerCase()
  if (status) f.status = status
  const paymentMethod = String(query.paymentMethod || '').trim()
  if (paymentMethod) f.paymentMethod = paymentMethod
  const rawCreatedFrom = String(query.createdFrom || '').trim()
  const rawCreatedTo = String(query.createdTo || '').trim()
  if (!!rawCreatedFrom !== !!rawCreatedTo) throw new RangeError('createdFrom and createdTo must be provided together')
  if (rawCreatedFrom && rawCreatedTo) {
    const createdFrom = shiftWindowBound(rawCreatedFrom)
    const createdTo = shiftWindowBound(rawCreatedTo)
    if (!createdFrom || !createdTo) throw new RangeError('createdFrom and createdTo must be valid timestamps')
    if (createdFrom >= createdTo) throw new RangeError('createdTo must be after createdFrom')
    f.createdFrom = createdFrom
    f.createdTo = createdTo
  } else if (isLocalRangeClock(String(query.startTime || '').trim()) && isLocalRangeClock(String(query.endTime || '').trim(), true)) {
    // Backward-compatible recurring daily mask for old/direct callers. The
    // Reports UI no longer emits this shape for endpoint date-times.
    f.startTime = String(query.startTime).trim()
    f.endTime = String(query.endTime).trim()
  }
  return f
}

type ReportRecordKind = 'returns' | 'expenses'

/**
 * One cohort predicate for report totals and record pages. Exact report
 * moments always use the row's system-entry timestamp. Without exact bounds,
 * returns retain their local created-at date and expenses retain fee_date.
 */
export function reportRecordRange(kind: ReportRecordKind, alias: string, f: SalesFilters): { sql: string; params: Record<string, unknown> } {
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  const createdFrom = shiftWindowBound(f.createdFrom)
  const createdTo = shiftWindowBound(f.createdTo)
  if (createdFrom && createdTo) {
    clauses.push(`datetime(${alias}.created_at) >= @createdFrom`, `datetime(${alias}.created_at) < @createdTo`)
    params.createdFrom = createdFrom
    params.createdTo = createdTo
  } else if (kind === 'returns') {
    if (f.startDate) { clauses.push(localDateAtOrAfter(`${alias}.created_at`)); params.startDate = f.startDate }
    if (f.endDate) { clauses.push(localDateAtOrBefore(`${alias}.created_at`)); params.endDate = f.endDate }
  } else {
    if (f.startDate) { clauses.push(`${alias}.fee_date >= @startDate`); params.startDate = f.startDate }
    if (f.endDate) { clauses.push(`${alias}.fee_date <= @endDate`); params.endDate = f.endDate }
  }
  if (f.branchId) { clauses.push(`${alias}.branch_id = @branchId`); params.branchId = f.branchId }
  return { sql: clauses.length ? clauses.join(' AND ') : '1=1', params }
}

function filterError(error: unknown): string {
  return error instanceof RangeError ? error.message : 'Invalid report filters'
}

/**
 * The unknown-cost state of a row, for a caller who may read cost. A count the
 * kernel did not send stays ABSENT (never coerced to 0, which would read as
 * "every cost known"); the read diagnostic is the fallback source for a row
 * that carries one. cost_complete follows the count it is printed beside.
 */
function unknownCostFields(sent: unknown, known: unknown, diagnostic: ReturnType<typeof reportMoneyDiagnostic>): Record<string, unknown> {
  const count = sent == null ? diagnostic?.unknown_cost_lines : num(sent)
  if (count === undefined) return {}
  return { cost_missing_snapshot_lines: count, ...(known == null ? {} : { cost_known_lines: num(known) }), cost_complete: count === 0 }
}

/**
 * Cost money never leaves the server for a caller who may not read it. The
 * cost / profit / margin keys are NOT assigned (a client cannot tell "0"
 * from "hidden", so absence is the contract -- same rule as
 * buildDaySummaryRow / buildSaleReportRow above). Product costs follow
 * canViewCosts (the View product costs grant, administrator by default; owner, 17 Nov 2026) and the courier's actual
 * cost follows canViewCourier (lib/courierCostAccess.ts: an administrator, or a
 * role holding sales:view_courier_cost, which staff do since 16 Nov 2026). So a
 * non-admin with the courier permission reaches the courier-only branches below
 * and reads the courier keys and no product cost or profit; the cost-without-
 * courier branches are kept for a caller that passes canViewCosts. An
 * administrator holds both.
 */
export function gateTotals<T extends Record<string, unknown>>(row: T, isAdmin: boolean, canViewCosts: boolean, places: 2 | 4 = 2, canViewCourier = isAdmin): Record<string, unknown> {
  if (!isAdmin && canViewCosts && !canViewCourier) {
    // A cost grant without the courier-cost permission: the courier-cost keys
    // leave, and profit is restated on goods so the courier cost cannot come
    // back by subtraction either (AL finding L4, lib/reportProfitView.ts).
    return costViewProfit(gateTotals(row, true, true, places))
  }
  const diagnostic = reportMoneyDiagnostic(row)
  // pending_cost_usd / pending_profit_usd (S4R3-6) are the awaiting-payment
  // cohort's COGS and profit -- the same class of admin-only money as
  // cost_usd / profit_usd, so they leave with them. The rest of the pending
  // block (unpaid gross sales, discounts, revenue, delivery) is sale-header
  // money any sales-reading caller can already see and stays in `rest`.
  // unvalued_cost_usd and returned_cost_shortfall_usd (Sep 6 2026) are COGS
  // the kernel HELD OUT of cost_usd -- the cost of receipts with no sale
  // value, and the part of a return's cost that had no counted cost to come
  // off. They are the same money as cost_usd, reported separately so the
  // repair is auditable rather than silent, so they leave by the same door.
  // The removal-loss block (owner, Sep 14 2026) is COST money by construction
  // -- stock priced at what it cost -- so it leaves by the same door. That
  // includes revenue_after_losses_usd: revenue itself is not admin-only, so
  // sending it beside the canonical revenue would let any caller recover the
  // loss (and therefore cost) by subtraction. They travel together, and
  // they are OMITTED rather than zeroed, like every other gated key here.
  // Every figure named removal_loss_... belongs to it, the groups and any
  // figure added later too, so they are told by the name and not one by one.
  const {
    cost_usd, profit_usd, cost_missing_snapshot_lines, cost_known_lines, cost_complete, pending_cost_usd, pending_profit_usd,
    profit_without_not_paid_usd, unvalued_cost_usd, returned_cost_usd, returned_cost_shortfall_usd,
    delivery_actual_cost_usd, delivery_actual_cost_count, delivery_margin_usd, delivery_net_usd,
    recognized_delivery_cost_usd, pending_delivery_cost_usd, margin_pct,
    revenue_after_losses_usd, profit_after_losses_usd,
    money_precision_mode, money_complete, money_unknown_cost_lines, money_contributing_rows, ...named
  } = row as Record<string, unknown>
  const isLoss = ([key]: [string, unknown]): boolean => key.startsWith('removal_loss_')
  const losses = Object.entries(named).filter((entry) => isLoss(entry) && entry[1] !== undefined)
  const rest: Record<string, unknown> = Object.fromEntries(Object.entries(named).filter((entry) => !isLoss(entry)))
  // The kernel quantizes money: 2 places for a window total, 4 for a bucket row
  // (BUCKET_MONEY_PLACES, owner 13 Oct 2026). A bucket row keeps its 4 places.
  const money = (value: number): number => (places === 4 ? Math.round(value * 10_000) / 10_000 : round2(value))
  const courierMoney = {
    delivery_actual_cost_usd: money(num(delivery_actual_cost_usd)),
    delivery_actual_cost_count: num(delivery_actual_cost_count),
    delivery_margin_usd: money(num(delivery_margin_usd)),
    delivery_net_usd: money(num(delivery_net_usd)),
    recognized_delivery_cost_usd: money(num(recognized_delivery_cost_usd)),
    pending_delivery_cost_usd: money(num(pending_delivery_cost_usd)),
  }
  if (!isAdmin && !canViewCosts) return canViewCourier ? { ...rest, ...courierMoney } : rest
  const revenue = num(rest.revenue_usd)
  const profit = num(profit_usd)
  return {
    ...rest,
    cost_usd: money(num(cost_usd)),
    profit_usd: money(profit),
    ...unknownCostFields(cost_missing_snapshot_lines, cost_known_lines, diagnostic),
    margin_pct: revenue > 0 ? round2((profit / revenue) * 100) : null,
    pending_cost_usd: money(num(pending_cost_usd)),
    pending_profit_usd: money(num(pending_profit_usd)),
    ...(profit_without_not_paid_usd === undefined ? {} : { profit_without_not_paid_usd: money(num(profit_without_not_paid_usd)) }),
    unvalued_cost_usd: money(num(unvalued_cost_usd)),
    returned_cost_usd: money(num(returned_cost_usd)),
    returned_cost_shortfall_usd: money(num(returned_cost_shortfall_usd)),
    ...courierMoney,
    // Absent stays absent: the kernel omits these when the window cannot be
    // matched to stock movements (a payment-method or status filter, a grouped
    // row), and turning that into 0 would print "no losses" for a question
    // that was never asked.
    ...(losses.length === 0 ? {} : {
      ...Object.fromEntries(losses.map(([key, value]) => [key, key.endsWith('_usd') ? money(num(value)) : num(value)])),
      revenue_after_losses_usd: money(num(revenue_after_losses_usd)),
      profit_after_losses_usd: money(num(profit_after_losses_usd)),
    }),
    ...(diagnostic ? { money_precision_mode: diagnostic.precision_mode, money_complete: diagnostic.complete,
      money_unknown_cost_lines: diagnostic.unknown_cost_lines, money_contributing_rows: diagnostic.contributing_rows }
      : money_precision_mode !== undefined ? { money_precision_mode, money_complete, money_unknown_cost_lines, money_contributing_rows } : {}),
  }
}

export function gateProductRow(row: Record<string, unknown>, isAdmin: boolean, places: 2 | 4 = 2): Record<string, unknown> {
  const diagnostic = reportMoneyDiagnostic(row)
  const { cost_usd, profit_usd, cost_missing_snapshot_lines, cost_known_lines, cost_complete, margin_pct,
    money_precision_mode, money_complete, money_unknown_cost_lines, money_contributing_rows, ...rest } = row
  if (!isAdmin) return rest
  const money = (value: number): number => (places === 4 ? Math.round(value * 10_000) / 10_000 : round2(value))
  const lineSales = num(rest.line_sales_usd)
  const profit = num(profit_usd)
  return {
    ...rest,
    cost_usd: money(num(cost_usd)),
    profit_usd: money(profit),
    ...unknownCostFields(cost_missing_snapshot_lines, cost_known_lines, diagnostic),
    margin_pct: lineSales > 0 ? round2((profit / lineSales) * 100) : null,
    ...(diagnostic ? { money_precision_mode: diagnostic.precision_mode, money_complete: diagnostic.complete,
      money_unknown_cost_lines: diagnostic.unknown_cost_lines, money_contributing_rows: diagnostic.contributing_rows }
      : money_precision_mode !== undefined ? { money_precision_mode, money_complete, money_unknown_cost_lines, money_contributing_rows } : {}),
  }
}

/** The record behind the customer's name of each sale, from the rows the report has read anyway. A row whose name is not shown gets no id either. */
const customerIdOf = (snapshot: SalesReportSnapshot) => {
  const ids = new Map(snapshot.sales.map((sale) => [Number(sale.id), Number(sale.customer_id) || null]))
  return (row: Record<string, unknown>): Record<string, unknown> => ({ ...row, customer_id: row.customer ? ids.get(Number(row.id)) ?? null : null })
}

export function gateBusinessSummarySaleRow(row: Record<string, unknown>, isAdmin: boolean, canViewCosts: boolean, canViewCourier = isAdmin): Record<string, unknown> {
  const diagnostic = reportMoneyDiagnostic(row)
  const { cost_usd, cost_before_floor_usd, cost_missing_snapshot_lines, cost_complete, gross_profit_usd,
    money_precision_mode, money_complete, money_unknown_cost_lines, money_contributing_rows, ...publicRow } = row
  if (!isAdmin && !canViewCosts) return publicRow
  const adminRow = { ...publicRow, cost_usd, cost_before_floor_usd, cost_missing_snapshot_lines, cost_complete, gross_profit_usd,
    ...(diagnostic ? { money_precision_mode: diagnostic.precision_mode, money_complete: diagnostic.complete,
      money_unknown_cost_lines: diagnostic.unknown_cost_lines, money_contributing_rows: diagnostic.contributing_rows }
      : money_precision_mode !== undefined ? { money_precision_mode, money_complete, money_unknown_cost_lines, money_contributing_rows } : {}) }
  // A receipt's gross profit carries its courier cost (fee - courier); with the
  // fee and cost on the same row a cost viewer would read the courier off it,
  // so a caller without the courier-cost permission gets the receipt's goods profit instead (AL finding L4).
  if (!isAdmin && !canViewCourier) return costViewProfit(adminRow)
  return adminRow
}

/** The searched receipts define both detail and exact totals. Preserve the
 * snapshot rows themselves: spreading a shaped row loses its diagnostic. */
export function salesExportCohort(snapshot: SalesReportSnapshot, search: string, access: PhoneSearchAccess, linkedSaleIds?: ReadonlySet<number>): SalesReportSnapshot {
  const selected = businessSummarySalesRowsFromSnapshot(snapshot).filter(salesReportSearchMatcher(search, access, linkedSaleIds))
  const ids = new Set(selected.map((row) => Number(row.id)))
  const voidIds = new Set(selected.filter((row) => row.status === 'cancelled').map((row) => Number(row.id)))
  const sales = snapshot.sales.filter((row) => ids.has(Number(row.id)))
  const items = snapshot.items.filter((row) => ids.has(Number(row.sale_id)))
  const returns = snapshot.returns.filter((row) => ids.has(Number(row.sale_id)))
  const returnIds = new Set(returns.map((row) => Number(row.id)))
  const returnItems = snapshot.returnItems.filter((row) => returnIds.has(Number(row.return_id)))
  return { sales, items, returns, returnItems, voidSales: sales.filter((row) => voidIds.has(Number(row.id))), deliveryFees: [],
    precision_mode: [...sales, ...returns].some((row) => Number(row.money_precision_version) !== 1) ? 'exact_recorded' : 'canonical_v1',
    row_count: sales.length + items.length + returns.length + returnItems.length }
}

export function gateCourierRow(row: Record<string, unknown>, canViewCourier: boolean): Record<string, unknown> {
  if (canViewCourier) return row
  const {
    actual_cost_usd, actual_cost_count, linked_expense_count, linked_expense_usd, linked_expense_khr,
    last_expense_at, delivery_margin_usd, ...publicRow
  } = row
  return publicRow
}

const DAY_MS = 24 * 60 * 60 * 1000

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Period bucket of a YYYY-MM-DD business date: the date itself, its Monday-Sunday week, or its month. */
export function periodKeyFor(date: string, granularity: ReportGranularity): { period: string; date_from: string; date_to: string } {
  if (granularity === 'day') return { period: date, date_from: date, date_to: date }
  const d = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return { period: date, date_from: date, date_to: date }
  if (granularity === 'month') {
    const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))
    const to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))
    return { period: date.slice(0, 7), date_from: ymd(from), date_to: ymd(to) }
  }
  // week: Monday..Sunday, keyed by the Monday date.
  const dow = d.getUTCDay() // 0 = Sunday
  const back = dow === 0 ? 6 : dow - 1
  const monday = new Date(d.getTime() - back * DAY_MS)
  const sunday = new Date(monday.getTime() + 6 * DAY_MS)
  return { period: ymd(monday), date_from: ymd(monday), date_to: ymd(sunday) }
}

const NON_ADDITIVE = new Set(['date', 'avg_order_usd'])

/**
 * Roll canonical day rows up into day / week / month rows. Every additive
 * field is summed generically (so a field added to SalesTotals later is
 * carried automatically), money is re-rounded to cents, and avg_order_usd
 * is recomputed the way deriveTotals does (revenue / tx_count). Input order
 * does not matter; output is chronological.
 */
export function rollupPeriodRows(rows: SummaryDayRow[], granularity: ReportGranularity): PeriodReportRow[] {
  const buckets = new Map<string, Record<string, number> & { period: string; date_from: string; date_to: string; days: number }>()
  for (const row of rows) {
    const key = periodKeyFor(row.date, granularity)
    let acc = buckets.get(key.period)
    if (!acc) {
      acc = { period: key.period, date_from: key.date_from, date_to: key.date_to, days: 0 } as Record<string, number> & { period: string; date_from: string; date_to: string; days: number }
      buckets.set(key.period, acc)
    }
    acc.days += 1
    for (const [k, v] of Object.entries(row as unknown as Record<string, unknown>)) {
      if (typeof v !== 'number' || NON_ADDITIVE.has(k)) continue
      acc[k] = (acc[k] || 0) + v
    }
  }
  const out: PeriodReportRow[] = []
  for (const acc of buckets.values()) {
    const finished: Record<string, unknown> = { ...acc }
    for (const [k, v] of Object.entries(acc)) {
      if (typeof v === 'number' && k.endsWith('_usd')) finished[k] = round2(v)
    }
    const tx = num(acc.tx_count)
    finished.avg_order_usd = tx > 0 ? round2(num(acc.revenue_usd) / tx) : 0
    if (acc.cost_missing_snapshot_lines !== undefined) finished.cost_complete = num(acc.cost_missing_snapshot_lines) === 0
    out.push(finished as unknown as PeriodReportRow)
  }
  return out.sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
}

// ---------------------------------------------------------------------------
// GET /api/reports/overview -- the "All" view: one canonical totals block
// (+ optional previous period for the Δ), payment / courier breakdowns, and
// the returns + expenses totals the income statement subtracts. Each block
// is present only when the caller may read that area.
// ---------------------------------------------------------------------------
app.get('/overview', async (c) => {
  const user = c.get('user')
  const canSales = canReadSales(user)
  const canReturns = canReadReturns(user)
  const canFees = canReadFees(user)
  if (!canSales && !canReturns && !canFees) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const db = getDb(c.env)
  const query = c.req.query()
  let f: SalesFilters
  try { f = parseViewFilters(query) } catch (error) { return c.json({ error: filterError(error) }, 400) }
  const isAdmin = isAdminControlUser(user)
  const compare = query.compare === '1' && !!f.startDate && !!f.endDate
  const prev: SalesFilters | null = compare ? { ...f, ...previousPeriodFilters(f) } : null
  const out: Record<string, unknown> = {
    is_admin: isAdmin,
    filters: f,
    previous_range: prev ? { startDate: prev.startDate, endDate: prev.endDate, createdFrom: prev.createdFrom, createdTo: prev.createdTo } : null,
  }

  if (canSales) {
    // The payments fold is the SAME grouped kernel the "Payment methods" view
    // reads (case-insensitive method key, canonical revenue / collected
    // figures), so the two can never disagree. It shares the totals' snapshot.
    const [{ totals, paymentMethods: payments, couriers }, previous] = await Promise.all([
      getSalesOverviewBlocks(c.env, f),
      prev ? getSalesTotals(c.env, prev) : Promise.resolve(null),
    ])
    const paymentMethods = payments.rows
    out.sales = {
      totals: gateTotals(totals as unknown as Record<string, unknown>, isAdmin, canViewAcquisitionCosts(user), 2, canViewCourierCost(user)),
      previous: previous ? gateTotals(previous as unknown as Record<string, unknown>, isAdmin, canViewAcquisitionCosts(user), 2, canViewCourierCost(user)) : null,
      payment_methods_total_groups: payments.total_groups,
      payment_methods_truncated: payments.total_groups > paymentMethods.length,
      payment_methods: paymentMethods.map((r) => ({
        key: r.key,
        payment_method: r.label || r.key,
        tx_count: r.tx_count,
        revenue_usd: r.revenue_usd,
        pending_revenue_usd: r.pending_revenue_usd,
        collected_usd: r.collected_total_usd,
      })),
      couriers: couriers.map((row) => gateCourierRow(row as unknown as Record<string, unknown>, canViewCourierCost(user))),
    }
  }

  if (canReturns) {
  // RETURN-DATE ACTIVITY, not a revenue term. Every figure below is scoped
  // by the date the RETURN was created, which answers "what did the returns
  // desk do in this window". The kernel reverses a refund in the period of
  // the SALE it belongs to, so these two totals differ whenever a return
  // crosses a period boundary, and they are not interchangeable. Nothing may
  // subtract this from a revenue, profit or collected figure -- doing so
  // takes refunds off twice, on mismatched bases, and can drive a period
  // below zero. The sale-basis reversal is SalesTotals.refund_usd.
    const base = `COALESCE(return_scope, 'customer') = 'customer' AND COALESCE(status, 'completed') <> 'cancelled' AND NOT ${returnSaleCancelledSql('returns')}`
    // cash_refund_*: the part of these refunds that left the drawers, riel as paid in riel (owner, 29 Sep 2026: a riel row).
    const money = `COUNT(*) AS count, ROUND(COALESCE(SUM(total_refund_usd), 0), 2) AS refund_usd, ROUND(COALESCE(SUM(total_refund_khr), 0), 0) AS refund_khr,
      ROUND(COALESCE(SUM(owed_reduction_usd), 0), 2) AS owed_reduction_usd, ROUND(COALESCE(SUM(${refundDrawerUsdSql('returns')}), 0), 2) AS cash_refund_usd,
      ROUND(COALESCE(SUM(${refundDrawerKhrSql('returns')}), 0), 0) AS cash_refund_khr`
    const cur = reportRecordRange('returns', 'returns', f)
    const shape = (r: Record<string, unknown> | null | undefined) => ({ count: num(r?.count), refund_usd: num(r?.refund_usd), refund_khr: num(r?.refund_khr),
      owed_reduction_usd: num(r?.owed_reduction_usd), cash_refund_usd: num(r?.cash_refund_usd), cash_refund_khr: num(r?.cash_refund_khr) })
    const [totals, byReason, previous] = await Promise.all([
      db.prepare(`SELECT ${money} FROM returns WHERE ${base} AND ${cur.sql}`).get<Record<string, unknown>>(cur.params),
      db.prepare(`SELECT COALESCE(NULLIF(TRIM(reason), ''), '') AS reason, ${money} FROM returns WHERE ${base} AND ${cur.sql} GROUP BY COALESCE(NULLIF(TRIM(reason), ''), '') ORDER BY refund_usd DESC, refund_khr DESC, count DESC LIMIT 50`).all<Record<string, unknown>>(cur.params),
      prev
        ? (() => { const p = reportRecordRange('returns', 'returns', prev); return db.prepare(`SELECT ${money} FROM returns WHERE ${base} AND ${p.sql}`).get<Record<string, unknown>>(p.params) })()
        : Promise.resolve(null),
    ])
    out.returns = {
      totals: shape(totals),
      previous: previous ? shape(previous) : null,
      by_reason: (byReason || []).map((r) => ({ reason: String(r.reason || ''), ...shape(r) })),
    }
  }

  if (canFees) {
    const money = `COUNT(*) AS count, ROUND(COALESCE(SUM(amount_usd), 0), 2) AS amount_usd, ROUND(COALESCE(SUM(amount_khr), 0), 0) AS amount_khr`
    const cur = reportRecordRange('expenses', 'fees', f)
    const shape = (r: Record<string, unknown> | null | undefined) => ({ count: num(r?.count), amount_usd: num(r?.amount_usd), amount_khr: num(r?.amount_khr) })
    const [totals, byType, previous] = await Promise.all([
      db.prepare(`SELECT ${money} FROM fees WHERE ${cur.sql}`).get<Record<string, unknown>>(cur.params),
      db.prepare(`SELECT COALESCE(fee_type, '') AS fee_type, ${money} FROM fees WHERE ${cur.sql} GROUP BY COALESCE(fee_type, '') ORDER BY amount_usd DESC, amount_khr DESC LIMIT 50`).all<Record<string, unknown>>(cur.params),
      prev
        ? (() => { const p = reportRecordRange('expenses', 'fees', prev); return db.prepare(`SELECT ${money} FROM fees WHERE ${p.sql}`).get<Record<string, unknown>>(p.params) })()
        : Promise.resolve(null),
    ])
    out.expenses = {
      totals: shape(totals),
      previous: previous ? shape(previous) : null,
      by_type: (byType || []).map((r) => ({ fee_type: String(r.fee_type || ''), ...shape(r) })),
    }
  }

  return c.json(out)
})

// ---------------------------------------------------------------------------
// GET /api/reports/periods?granularity=day|week|month -- canonical totals
// per period (day rows from the kernel, rolled up here), admin-gated.
// ---------------------------------------------------------------------------
app.get('/periods', async (c) => {
  const user = c.get('user')
  if (!canReadSales(user)) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const query = c.req.query()
  let f: SalesFilters
  try { f = parseViewFilters(query) } catch (error) { return c.json({ error: filterError(error) }, 400) }
  const granularity = parseGranularity(query.granularity)
  const isAdmin = isAdminControlUser(user)
  const costs = canViewAcquisitionCosts(user)
  // A period is also there for a stock loss alone. Without the cost right such a row would be a $0.00 day that says something was lost: it is left out.
  const periodRows = (await getBusinessSummaryPeriodRows(c.env, f, granularity)).filter((row) => costs || row.tx_count > 0 || row.cancelled_tx_count > 0)
  const rows = periodRows.map((r) => gateTotals(r as unknown as Record<string, unknown>, isAdmin, costs, BUCKET_MONEY_PLACES, canViewCourierCost(user)))
  return c.json({ granularity, is_admin: isAdmin, filters: f, rows })
})

// ---------------------------------------------------------------------------
// GET /api/reports/grouped?by=customer|cashier|payment_method|hour|weekday|
// branch|product|courier -- one canonical totals row per group, admin-gated.
// ---------------------------------------------------------------------------
app.get('/grouped', async (c) => {
  const user = c.get('user')
  if (!canReadSales(user)) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const query = c.req.query()
  let f: SalesFilters
  try { f = parseViewFilters(query) } catch (error) { return c.json({ error: filterError(error) }, 400) }
  const by = String(query.by || '').trim().toLowerCase()
  const limit = clampInt(query.limit, 300, 1, 1000)
  const isAdmin = isAdminControlUser(user)
  // A capped list says so: total_groups counts every group in the window,
  // truncated flags that rows hold fewer, and totals are the whole window's
  // (never the sum of the returned rows) so a totals line or export stays true.
  let rows: unknown[]
  let totalGroups: number
  let totals: Record<string, unknown> | null = null
  if (by === 'product') {
    const report = await getProductSalesReport(c.env, f, limit)
    rows = report.rows.map((r) => gateProductRow(r as unknown as Record<string, unknown>, canViewAcquisitionCosts(user), BUCKET_MONEY_PLACES))
    totalGroups = report.total_groups
    totals = gateProductRow(report.totals as unknown as Record<string, unknown>, canViewAcquisitionCosts(user), BUCKET_MONEY_PLACES)
  } else if (by === 'courier') {
    rows = (await getDeliveryContactTotals(c.env, f)).map((row) => gateCourierRow(row as unknown as Record<string, unknown>, canViewCourierCost(user)))
    totalGroups = rows.length
  } else if ((SALES_GROUP_KEYS as readonly string[]).includes(by)) {
    const report = await getSalesGroupedReport(c.env, f, by as SalesGroupKey, limit)
    if (by === 'customer') await labelWithPresentCustomerNames(getDb(c.env), report.rows)
    rows = report.rows.map((r) => gateTotals(r as unknown as Record<string, unknown>, isAdmin, canViewAcquisitionCosts(user), BUCKET_MONEY_PLACES, canViewCourierCost(user)))
    totalGroups = report.total_groups
    totals = gateTotals(report.totals as unknown as Record<string, unknown>, isAdmin, canViewAcquisitionCosts(user), BUCKET_MONEY_PLACES, canViewCourierCost(user))
  } else {
    return c.json({ error: 'by must be one of customer, cashier, payment_method, hour, weekday, branch, product, courier' }, 400)
  }
  return c.json({ by, is_admin: isAdmin, filters: f, rows, total_groups: totalGroups, truncated: totalGroups > rows.length, totals })
})


// Bounded record pages for the existing Sales/Returns/Expenses report tabs.
// Snapshot IDs exclude newly inserted/backdated records; they do not freeze
// updates to existing rows. Caller must restart paging when filters change.
// Ordinary reads remain available to report tabs. Export callers explicitly
// request intent=export and verify the frozen bounded cohort before publishing.
for (const kind of ['sales', 'returns', 'expenses'] as const) {
  app.get(`/business-summary/${kind}`, async (c) => {
    const user = c.get('user')
    const intents = c.req.queries('intent')
    if (intents && (intents.length !== 1 || intents[0] !== 'export')) {
      return c.json({ error: 'intent must be export when provided' }, 400)
    }
    const allowed = kind === 'sales' ? canReadSales(user) : kind === 'returns' ? canReadReturns(user) : canReadFees(user)
    if (!allowed) return c.json({ error: 'Forbidden' }, 403)
    if (intents) {
      const tier = getActionTier(user, kind === 'expenses' ? 'fees' : kind, 'export')
      // Match permissionActions.ts: Returns review blocks export, whereas
      // Sales view and Fees review permit it unless explicitly switched off.
      if (kind === 'returns' ? tier !== 'full' : tier === 'none') return c.json({ error: 'Forbidden' }, 403)
    }
    const query = c.req.query(); const db = getDb(c.env); const isAdmin = isAdminControlUser(user)
    let f: SalesFilters
    try { f = parseViewFilters(query) } catch (error) { return c.json({ error: filterError(error) }, 400) }
    const pageSize = clampInt(query.pageSize, 250, 1, 500)
    if (kind === 'sales') {
      if (intents) {
        // A continuation is a complete frozen query plus token and ceiling.
        // Reject partial/ambiguous state before any report read.
        const continuation = parseReportExport(query, (key) => c.req.queries(key))
        if (!continuation) return c.json({ error: 'Invalid sales export continuation' }, 400)
        const { hasCursor, hasToken, verifyOnly, snapshotMaxId, afterId, afterStamp, limit } = continuation
        // Normalize only effective SQL filters; do not bind page size, cursor,
        // generated time or hidden raw facts into the authorization token.
        if (f.branchId && /^\d+$/.test(String(f.branchId))) f.branchId = String(Number(f.branchId))
        const effective = whereActiveSales('s', f)
        const search = String(query.q || '').trim().toLowerCase()
        const descending = query.order !== 'asc'
        let snapshot: SalesReportSnapshot
        try {
          snapshot = await readSalesReportSnapshot(c.env, f, false,
            snapshotMaxId === null ? undefined : (alias) => ({ sql: `${alias}.id <= @reportScope_exportMax`, params: { reportScope_exportMax: snapshotMaxId } }),
            { maxReceipts: 10_000 })
        } catch (error) {
          if (error instanceof ReportMoneyPrecisionError && error.code === 'too_many_rows') {
            return c.json({ code: 'report_export_too_large', error: 'This export is too large. Narrow the report filters.' }, 413)
          }
          if (error instanceof ReportMoneyPrecisionError && error.code === 'snapshot_changed') {
            return c.json({ code: 'report_export_changed', error: 'Sales changed. Restart the export.' }, 409)
          }
          throw error
        }
        const maximum = snapshotMaxId ?? snapshot.sales.reduce((max, row) => Math.max(max, Number(row.id)), 0)
        const cohort = salesExportCohort(snapshot, search, phoneSearchAccessOf(user), await salesOfMatchingCustomers(db, search))
        const canViewCosts = canViewAcquisitionCosts(user)
        const canViewCourier = canViewCourierCost(user)
        const rows = businessSummarySalesRowsFromSnapshot(cohort).map((row) => gateBusinessSummarySaleRow(row, isAdmin, canViewCosts, canViewCourier)).map(customerIdOf(cohort))
        rows.sort((left, right) => (descending ? -1 : 1) * (reportExportStamp(String(left.cursor_at)) - reportExportStamp(String(right.cursor_at))
          || Number(left.id) - Number(right.id)))
        // The export's totals row sits under 4-place receipt rows and is their
        // exact sum, not a headline (owner, 13 Oct 2026).
        const totals = gateTotals(salesTotalsFromSnapshot(cohort, BUCKET_MONEY_PLACES) as unknown as Record<string, unknown>, isAdmin, canViewCosts, BUCKET_MONEY_PLACES, canViewCourier)
        const token = await reportExportToken({ export_version: 1, query: effective, search, order: descending ? 'desc' : 'asc',
          snapshot_max_id: maximum, authorization: { is_admin: isAdmin, can_view_costs: canViewCosts, can_view_courier_cost: canViewCourier }, row_count: rows.length, rows, totals })
        if (hasToken && token !== query.exportToken) return c.json({ code: 'report_export_changed', error: 'Sales changed. Restart the export.' }, 409)
        const envelope = { export_version: 1, export_token: token, snapshot_max_id: maximum, row_count: rows.length }
        if (verifyOnly) return c.json({ ...envelope, verified: true })
        const cursorIndex = hasCursor ? rows.findIndex((row) => Number(row.id) === afterId && reportExportStamp(String(row.cursor_at)) === afterStamp) : -1
        if (hasCursor && cursorIndex < 0) return c.json({ error: 'Invalid sales export cursor' }, 400)
        const start = cursorIndex + 1
        const page = rows.slice(start, start + limit)
        const hasMore = start + page.length < rows.length
        const last = page[page.length - 1]
        return c.json({ ...envelope, totals, rows: page, has_more: hasMore,
          next_cursor: hasMore && last ? { created_at: last.cursor_at, id: last.id } : null, is_admin: isAdmin })
      }
      const requestedSnapshot = query.snapshotMaxId != null && query.snapshotMaxId !== ''
        ? clampInt(query.snapshotMaxId, 0, 0, Number.MAX_SAFE_INTEGER) : null
      if (requestedSnapshot === 0) return c.json({ rows: [], snapshot_max_id: 0, has_more: false, next_cursor: null })
      if (requestedSnapshot != null) f.maxSaleId = requestedSnapshot
      const read = await readSalesReportSnapshot(c.env, f)
      let rows = businessSummarySalesRowsFromSnapshot(read)
      const snapshot = requestedSnapshot ?? rows.reduce((maximum, row) => Math.max(maximum, num(row.id)), 0)
      if (!snapshot) return c.json({ rows: [], snapshot_max_id: 0, has_more: false, next_cursor: null })
      if (query.q?.trim()) {
        const search = query.q.trim().toLowerCase()
        rows = rows.filter(salesReportSearchMatcher(search, phoneSearchAccessOf(user), await salesOfMatchingCustomers(db, search)))
      }
      const stamp = (row: Record<string, unknown>) => {
        const raw = String(row.cursor_at || '')
        const value = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`).getTime()
        return Number.isFinite(value) ? value : 0
      }
      const descending = query.order === 'desc'
      rows.sort((left, right) => (descending ? stamp(right) - stamp(left) : stamp(left) - stamp(right))
        || (descending ? num(right.id) - num(left.id) : num(left.id) - num(right.id)))
      const afterId = Number(query.afterId)
      if (Number.isSafeInteger(afterId) && afterId > 0) {
        const afterRaw = String(query.afterCreatedAt || '')
        const afterStamp = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(afterRaw) ? afterRaw : `${afterRaw.replace(' ', 'T')}Z`).getTime()
        rows = rows.filter((row) => descending
          ? stamp(row) < afterStamp || (stamp(row) === afterStamp && num(row.id) < afterId)
          : stamp(row) > afterStamp || (stamp(row) === afterStamp && num(row.id) > afterId))
      }
      const hasMore = rows.length > pageSize
      const page = rows.slice(0, pageSize).map((row) => gateBusinessSummarySaleRow(row, isAdmin, canViewAcquisitionCosts(user), canViewCourierCost(user))).map(customerIdOf(read))
      const last = page[page.length - 1]
      return c.json({ rows: page, snapshot_max_id: snapshot, has_more: hasMore,
        next_cursor: hasMore && last ? { created_at: last.cursor_at || '', id: last.id } : null, is_admin: isAdmin })
    }
    const table = kind === 'expenses' ? 'fees' : kind
    const alias = kind === 'returns' ? 'r' : 'f'
    const range = reportRecordRange(kind, alias, f)
    const clauses = ['1=1', range.sql]
    const params: Record<string, unknown> = { ...range.params }
    if (kind === 'returns') clauses.push("COALESCE(r.return_scope, 'customer') = 'customer'", "COALESCE(r.status, 'completed') <> 'cancelled'")
    if (query.q?.trim()) {
      const fields = kind === 'returns' ? ['return_number', 'receipt_number', 'customer_name', 'reason'] : ['label', 'notes', 'fee_type']
      // Without the full-phone permission a field the response masks (a label or note that is a number, a reason that quotes one)
      // reads as empty to the search: the projection's own rule (restrictedColumnSql), not a list of columns kept here. The customer is
      // searched as stored: a customer is found by part of their number.
      const unrestricted = phoneSearchAccessOf(user).fullPhone
      const fieldSql = (name: string) => (unrestricted || name === 'customer_name' ? customerLookupColumnSql(`${alias}.${name}`) : restrictedColumnSql(`${alias}.${name}`))
      // A return keeps the customer name it was made with and is found by the present one too.
      const presentName = kind === 'returns' ? ["COALESCE((SELECT pc.name FROM customers pc WHERE pc.id = r.customer_id), '')"] : []
      clauses.push(`instr(lower(${[...fields.map(fieldSql), ...presentName].join(" || ' ' || ")}), lower(@search)) > 0`)
      params.search = query.q.trim()
    }
    let select: string; let joins = ''
    if (kind === 'returns') {
      select = `r.id, r.created_at AS cursor_at, r.created_at AS date, ${localDateExpr('r.created_at')} AS business_date,
        r.return_number, r.receipt_number AS sale_receipt_number, ${reportCustomerNameExpr('r.')} AS party, r.return_scope AS scope,
        r.sale_id, r.return_type AS type, r.reason, r.status, r.total_refund_usd AS refund_usd, r.total_refund_khr AS refund_khr, ${returnSaleCancelledSql('r')} AS sale_cancelled`
    } else {
      select = `f.id, f.created_at AS cursor_at, f.created_at, f.fee_date AS date, f.fee_type AS type, f.label,
        ${branchHistoryNameSql('f.branch_name', 'b.name')} AS branch, s.receipt_number AS linked_sale_receipt_number, f.sale_id AS linked_sale_id, f.notes, f.amount_usd, f.amount_khr`
      joins = 'LEFT JOIN branches b ON b.id=f.branch_id LEFT JOIN sales s ON s.id=f.sale_id'
    }
    if (intents) {
      const continuation = parseReportExport(query, (key) => c.req.queries(key))
      if (!continuation) return c.json({ error: 'Invalid report export continuation' }, 400)
      const { hasCursor, hasToken, verifyOnly, snapshotMaxId, afterId, afterStamp, limit } = continuation
      const effective = { sql: clauses.join(' AND '), params: { ...params } }
      if (snapshotMaxId !== null) { clauses.push(`${alias}.id <= @exportMaximum`); params.exportMaximum = snapshotMaxId }
      const columns = kind === 'returns'
        ? ['id', 'cursor_at', 'date', 'business_date', 'return_number', 'sale_receipt_number', 'sale_id', 'party', 'scope', 'type', 'reason', 'status', 'refund_usd', 'refund_khr', 'sale_cancelled']
        : ['id', 'cursor_at', 'created_at', 'date', 'type', 'label', 'branch', 'linked_sale_receipt_number', 'linked_sale_id', 'notes', 'amount_usd', 'amount_khr']
      const rows = await readRecordExport(db, `SELECT ${select} FROM ${table} ${alias} ${joins} WHERE ${clauses.join(' AND ')} ORDER BY ${alias}.id`, params, columns)
      if (!rows) return c.json({ code: 'report_export_too_large', error: 'This export is too large. Narrow the report filters.' }, 413)
      const maximum = snapshotMaxId ?? rows.reduce((max, row) => Math.max(max, Number(row.id)), 0)
      const descending = query.order === 'desc'
      rows.sort((left, right) => (descending ? -1 : 1) * (reportExportStamp(String(left.cursor_at)) - reportExportStamp(String(right.cursor_at))
        || Number(left.id) - Number(right.id)))
      const totals = recordExportTotals(kind, rows)
      const token = await reportExportToken({ export_version: 1, kind, query: effective, order: descending ? 'desc' : 'asc',
        snapshot_max_id: maximum, authorization: { actor_id: user.id, organization_id: user.organization_id, is_admin: isAdmin }, rows, totals })
      if (hasToken && token !== query.exportToken) return c.json({ code: 'report_export_changed', error: 'Report changed. Restart the export.' }, 409)
      const envelope = { export_version: 1, export_token: token, snapshot_max_id: maximum, row_count: rows.length }
      if (verifyOnly) return c.json({ ...envelope, verified: true })
      const cursorIndex = hasCursor ? rows.findIndex(row => Number(row.id) === afterId && reportExportStamp(String(row.cursor_at)) === afterStamp) : -1
      if (hasCursor && cursorIndex < 0) return c.json({ error: 'Invalid report export cursor' }, 400)
      const start = cursorIndex + 1
      const page = rows.slice(start, start + limit)
      const hasMore = start + page.length < rows.length
      const last = page[page.length - 1]
      return c.json({ ...envelope, totals, rows: page, has_more: hasMore,
        next_cursor: hasMore && last ? { created_at: last.cursor_at, id: last.id } : null, is_admin: isAdmin })
    }
    let snapshot = query.snapshotMaxId != null && query.snapshotMaxId !== '' ? clampInt(query.snapshotMaxId, 0, 0, Number.MAX_SAFE_INTEGER) : null
    if (snapshot == null) snapshot = num((await db.prepare(`SELECT MAX(${alias}.id) AS max_id FROM ${table} ${alias} WHERE ${clauses.join(' AND ')}`).get<{ max_id: number }>(params))?.max_id)
    if (!snapshot) return c.json({ rows: [], snapshot_max_id: 0, has_more: false, next_cursor: null })
    clauses.push(`${alias}.id <= @snapshot`); params.snapshot = snapshot
    const descending = query.order === 'desc'; const direction = descending ? 'DESC' : 'ASC'; const op = descending ? '<' : '>'
    const stamp = `COALESCE(datetime(${alias}.created_at), '')`
    const afterId = Number(query.afterId)
    if (Number.isSafeInteger(afterId) && afterId > 0) {
      clauses.push(`(${stamp} ${op} COALESCE(datetime(@afterCreatedAt), '') OR (${stamp} = COALESCE(datetime(@afterCreatedAt), '') AND ${alias}.id ${op} @afterId))`)
      params.afterCreatedAt = query.afterCreatedAt || ''; params.afterId = afterId
    }
    const rows = await db.prepare(`SELECT ${select} FROM ${table} ${alias} ${joins} WHERE ${clauses.join(' AND ')}
      ORDER BY ${stamp} ${direction}, ${alias}.id ${direction} LIMIT @limit`).all<Record<string, unknown>>({ ...params, limit: pageSize + 1 })
    const hasMore = rows.length > pageSize; const page = rows.slice(0, pageSize); const last = page[page.length - 1]
    return c.json({ rows: page.map(({ cursor_at, ...row }) => row), snapshot_max_id: snapshot, has_more: hasMore,
      next_cursor: hasMore && last ? { created_at: last.cursor_at || '', id: last.id } : null, is_admin: isAdmin })
  })
}

export default app
