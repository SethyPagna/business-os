import { localDateOf } from './businessDateWindow'
import { ReportExactDecimal, ReportMoneyPrecisionError } from './reportMoneyPrecision'
import {
  BUCKET_MONEY_PLACES, DASHBOARD_TOP_ROWS, REPORT_EXACT_KEYS, aggregateReportSnapshot, allocateUnits, attachReportDiagnostic, exactReportTotals, num, periodKeyFor, productRanking,
  reportBucket, reportGroupIdentity, reportMoney, reportQuantity, reportSaleFacts, revenueFirst, toUnits,
  type DashboardCustomerRow, type DashboardProductRow, type DashboardBranchRow, type DashboardHourRow, type DashboardPaymentRow, type ProductRevenueGroup, type ProductSalesRankingRow,
  type ProductSalesReport, type ReportExactBucket, type ReportExactKey, type ReportScalarRow, type SalesGroupedRow, type SalesPeriodRow, type SalesReportSnapshot, type SalesTotals,
} from './salesAnalytics'
import { SALES_DAILY_PAYLOAD_VERSION, SalesDailyExactSum, exactToText, isCanonicalFractionText, textToExact, type SalesDailyBranch, type SalesDailyPayload } from './salesDailyTotals'

// What one stored sales day holds, and how a window is made of stored days. PURE (no D1): the kernel read lives in lib/salesDailyKernel.ts.
//
// A stored day is the ADDITIVE state of the sales whose business date is that day: every figure that is a sum over sales (money as exact fraction text, counts, per
// group sums) and nothing that is finished (rounding, the cost floor, sorting, top-N, live product names). The facts are the kernel's own (lib/salesAnalytics.ts
// reportSaleFacts, aggregateReportSnapshot, reportGroupIdentity, the product line split); this file only partitions them by day and branch and sums them again.
// A return, a later payment, a cancellation or an amendment is a fact OF ITS SALE, so it lives on the sale's day, which is also the day the 0308 triggers dirty.
//
// Payload of a day: { v:1, branches: { "<COALESCE(branch_id,0) of the sale header>": branch } }, a branch being
//   bucket   { money: the 31 REPORT_EXACT_KEYS as exact fraction text, counts: the eight bucket counters }
//   rows, legacy   snapshot rows the branch contributed, and how many of them are money-v0 (sales and returns)
//   psc      sales that have at least one line (the by-product totals' sale_count; additive because a sale lives in one day and one branch)
//   pay, br, hr, cu   per group key: t (sales), r (recognized net + adjustment - refund), s / v = [highest sale id, entity id] of the live / voided sales (no label is stored: a reader resolves it from that sale); cu also
//            g, sd, md, rf (gross, store discount, membership discount, refund). cu is keyed by the RAW customer id: folding anonymous customers into "general" is a read-time act
//   pr       per product key: id, q (exact quantity), u (integer revenue units, the sale's own largest-remainder split), ls (exact line sales), c (exact cost), m (lines
//            without a cost), sc (distinct sales), n0 = [lowest line id, its name], nl = [highest sale id with a name, that name]
// psc sits in the branch (not beside `branches`) because a payload accepts no other top-level key and a branch-filtered window needs the branch's own count.

export const COUNT_KEYS = ['tx', 'pendingTx', 'deliveryActualCount', 'deliverySaleCount', 'cancelledTx', 'unvaluedTx', 'missingCostLines', 'knownCostLines'] as const
export type CountKey = typeof COUNT_KEYS[number]
const DIMENSIONS = [['pay', 'payment_method'], ['br', 'branch'], ['hr', 'hour'], ['cu', 'customer']] as const
export type Dimension = typeof DIMENSIONS[number][0]
export const STORED_DIMENSIONS: readonly Dimension[] = DIMENSIONS.map(([key]) => key)

/** Business date (UTC+7) of a stored created_at, the JS mirror of the trigger's COALESCE(date(created_at,'+7 hours'),''): NULL or unreadable -> '', never a throw. */
export function salesDailyBusinessDay(createdAt: unknown): string {
  if (typeof createdAt !== 'string') return ''
  const text = createdAt.trim()
  if (!text) return ''
  return localDateOf(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00` : text)
}

/** The sales the '' day names: created_at NULL or unreadable by SQLite's date(). A scope for readSalesReportSnapshot (no parameters, so the read stays the two-pass reader). */
export const salesDailyUnreadableDayScope = (alias: string): { sql: string; params: Record<string, never> } => ({
  sql: `(${alias}.created_at IS NULL OR date(${alias}.created_at, '+7 hours') IS NULL)`,
  params: {},
})

const branchKeyOf = (sale: ReportScalarRow): string => String(Number(sale.branch_id) || 0)
const isRawCustomer = (sale: ReportScalarRow): ReportScalarRow => ({ ...sale, customer_is_anonymous: 0 })

type Slot = [number, number | null]
type StoredGroup = { t: number; r?: string; g?: string; sd?: string; md?: string; rf?: string; s?: Slot; v?: Slot }
type StoredProduct = { id: number | null; n0: [number, string]; nl: [number, string]; q: string; u: number; ls: string; c: string; m: number; sc: number }
type StoredBranch = {
  bucket: { money: Record<string, string>; counts: Record<string, number> }
  rows: number; legacy: number; psc: number
  pay: Record<string, StoredGroup>; br: Record<string, StoredGroup>; hr: Record<string, StoredGroup>; cu: Record<string, StoredGroup>
  pr: Record<string, StoredProduct>
}

type GroupAcc = { t: number; r?: SalesDailyExactSum; g?: SalesDailyExactSum; sd?: SalesDailyExactSum; md?: SalesDailyExactSum; rf?: SalesDailyExactSum; s?: Slot; v?: Slot }
type ProductAcc = { id: number | null; n0: [number, string]; nl: [number, string]; q: SalesDailyExactSum; u: number; ls: SalesDailyExactSum; c: SalesDailyExactSum; m: number; sc: number }
type Cell = {
  day: string; branch: string; bucket: ReportExactBucket | null; rows: number; legacy: number; psc: number
  groups: Record<Dimension, Map<string, GroupAcc>>; products: Map<string, ProductAcc>
}

const sumOf = (slot: SalesDailyExactSum | undefined, value: ReportExactDecimal): SalesDailyExactSum => (slot ?? new SalesDailyExactSum()).add(value)
const textOf = (sum: SalesDailyExactSum | undefined): string | undefined => (sum ? sum.text() : undefined)

/**
 * The payload of every business day the snapshot touches, one per day, branches inside. `dayOf` names a sale's day (the default mirrors the trigger; the '' day's read
 * passes a function that answers '' for every sale it scoped). Built only from the kernel's per-sale facts: nothing is re-derived here.
 */
export function dayPayloadsFromSnapshot(snapshot: SalesReportSnapshot, dayOf: (sale: ReportScalarRow) => string = (sale) => salesDailyBusinessDay(sale.created_at)): Map<string, SalesDailyPayload> {
  const cells = new Map<string, Cell>()
  const cellFor = (sale: ReportScalarRow): Cell => {
    const day = dayOf(sale), branch = branchKeyOf(sale)
    const key = `${day}\t${branch}`
    let cell = cells.get(key)
    if (!cell) {
      cell = { day, branch, bucket: null, rows: 0, legacy: 0, psc: 0, groups: { pay: new Map(), br: new Map(), hr: new Map(), cu: new Map() }, products: new Map() }
      cells.set(key, cell)
    }
    return cell
  }
  const saleCell = new Map<number, Cell>()
  for (const sale of snapshot.sales) { const cell = cellFor(sale); cell.rows += 1; if (Number(sale.money_precision_version) === 0) cell.legacy += 1; saleCell.set(Number(sale.id), cell) }
  for (const sale of snapshot.voidSales) cellFor(sale).rows += 1
  for (const item of snapshot.items) { const cell = saleCell.get(Number(item.sale_id)); if (cell) cell.rows += 1 }
  const returnCell = new Map<number, Cell>()
  for (const returned of snapshot.returns) {
    const cell = saleCell.get(Number(returned.sale_id))
    if (!cell) continue
    cell.rows += 1
    if (Number(returned.money_precision_version) === 0) cell.legacy += 1
    returnCell.set(Number(returned.id), cell)
  }
  for (const line of snapshot.returnItems) { const cell = returnCell.get(Number(line.return_id)); if (cell) cell.rows += 1 }

  for (const [key, bucket] of aggregateReportSnapshot(snapshot, (sale) => `${dayOf(sale)}\t${branchKeyOf(sale)}`)) { const cell = cells.get(key); if (cell) cell.bucket = bucket }

  const groupOf = (cell: Cell, dimension: Dimension, key: string): GroupAcc => {
    let group = cell.groups[dimension].get(key)
    if (!group) { group = { t: 0 }; cell.groups[dimension].set(key, group) }
    return group
  }
  for (const [list, slot] of [[snapshot.sales, 's'], [snapshot.voidSales, 'v']] as const) {
    for (const sale of list) {
      const cell = cellFor(sale)
      for (const [dimension, by] of DIMENSIONS) {
        const identity = reportGroupIdentity(isRawCustomer(sale), by)
        const group = groupOf(cell, dimension, identity.key)
        const held = group[slot]
        if (!held || held[0] < Number(sale.id)) group[slot] = [Number(sale.id), identity.entity_id]
      }
    }
  }

  const itemsBySale = new Map<number, ReportScalarRow[]>()
  for (const item of snapshot.items) { const id = Number(item.sale_id); const list = itemsBySale.get(id); if (list) list.push(item); else itemsBySale.set(id, [item]) }
  for (const fact of reportSaleFacts(snapshot)) {
    const cell = cellFor(fact.sale)
    const saleId = Number(fact.sale.id)
    const recognizedNet = fact.net.add(fact.adjustment).subtract(fact.refund)
    for (const [dimension, by] of DIMENSIONS) {
      const group = groupOf(cell, dimension, reportGroupIdentity(isRawCustomer(fact.sale), by).key)
      group.t += 1
      if (dimension === 'cu') { group.g = sumOf(group.g, fact.subtotal); group.sd = sumOf(group.sd, fact.storeDiscount); group.md = sumOf(group.md, fact.membershipDiscount) }
      if (!fact.recognized) continue
      group.r = sumOf(group.r, recognizedNet)
      if (dimension === 'cu') group.rf = sumOf(group.rf, fact.refund)
    }
    if (!fact.recognized) continue
    const saleItems = itemsBySale.get(saleId) || []
    const lines = new Map<string, { key: string; name: string; weight: number }>()
    const seen = new Set<string>()
    for (const item of saleItems) {
      const id = item.product_id == null ? null : Number(item.product_id)
      const name = String(item.product_name || '')
      const key = id == null ? `name:${name.trim().toLowerCase()}` : `id:${id}`
      const line = lines.get(key) || { key, name, weight: 0 }
      line.weight += Math.max(0, toUnits(reportMoney(item, 'total_usd', fact.version)))
      line.name = name || line.name
      lines.set(key, line)
      let product = cell.products.get(key)
      if (!product) {
        product = { id, n0: [Number(item.id), name], nl: [0, ''], q: new SalesDailyExactSum(), u: 0, ls: new SalesDailyExactSum(), c: new SalesDailyExactSum(), m: 0, sc: 0 }
        cell.products.set(key, product)
      }
      if (Number(item.id) < product.n0[0]) product.n0 = [Number(item.id), name]
      const quantity = ReportExactDecimal.quantity(item.quantity as string | number)
      product.q.add(quantity)
      product.ls.add(reportMoney(item, 'total_usd', fact.version))
      if (item.cost_price_usd == null) product.m += 1
      else {
        const unit = reportMoney(item, 'cost_price_usd', fact.version, false)
        if (unit.isNegative()) throw new ReportMoneyPrecisionError('invalid_recorded_decimal')
        product.c.add(unit.multiply(quantity))
      }
      if (!seen.has(key)) { seen.add(key); product.sc += 1 }
    }
    if (saleItems.length) cell.psc += 1
    const list = [...lines.values()]
    const shares = allocateUnits(toUnits(recognizedNet), list.map((line) => line.weight))
    list.forEach((line, index) => {
      const product = cell.products.get(line.key) as ProductAcc
      product.u += shares ? shares[index] : 0
      if (line.name && saleId > product.nl[0]) product.nl = [saleId, line.name]
    })
  }

  const out = new Map<string, SalesDailyPayload>()
  for (const cell of cells.values()) {
    const bucket = cell.bucket ?? reportBucket()
    const money: Record<string, string> = {}
    for (const key of REPORT_EXACT_KEYS) money[key] = exactToText(bucket.money[key])
    const counts: Record<string, number> = {}
    for (const key of COUNT_KEYS) counts[key] = bucket[key]
    const groups = (dimension: Dimension): Record<string, StoredGroup> => Object.fromEntries([...cell.groups[dimension]].map(([key, acc]) => {
      const group: StoredGroup = { t: acc.t }
      for (const field of ['r', 'g', 'sd', 'md', 'rf'] as const) { const text = textOf(acc[field]); if (text !== undefined) group[field] = text }
      if (acc.s) group.s = acc.s
      if (acc.v) group.v = acc.v
      return [key, group]
    }))
    const stored: StoredBranch = {
      bucket: { money, counts }, rows: cell.rows, legacy: cell.legacy, psc: cell.psc,
      pay: groups('pay'), br: groups('br'), hr: groups('hr'), cu: groups('cu'),
      pr: Object.fromEntries([...cell.products].map(([key, p]) => [key, { id: p.id, n0: p.n0, nl: p.nl, q: p.q.text(), u: p.u, ls: p.ls.text(), c: p.c.text(), m: p.m, sc: p.sc }])),
    }
    const payload = out.get(cell.day) || { v: SALES_DAILY_PAYLOAD_VERSION, branches: {} }
    payload.branches[cell.branch] = stored as unknown as SalesDailyBranch
    out.set(cell.day, payload)
  }
  return out
}

// ---- the fold: stored days -> the additive state of a window ----------------------------------------------------------------------------------------------

export type FoldedGroup = { key: string; label: string; rank: { saleId: number; voided: boolean } | null; entity_id: number | null; t: number; r: string; g: string; sd: string; md: string; rf: string }
export type FoldedProduct = { key: string; id: number | null; first_line_id: number; first_name: string; name: string; q: string; u: number; ls: string; c: string; m: number; sc: number }
export type FoldedDay = { day: string; money: Record<string, string>; counts: Record<string, number> }
export type FoldedWindow = {
  /** One entry per stored day with a branch to count, ascending; money summed over the branches kept. */
  days: FoldedDay[]
  money: Record<string, string>
  counts: Record<string, number>
  rows: number
  legacy: number
  /** Sales with a line. */
  psc: number
  pay: FoldedGroup[]
  br: FoldedGroup[]
  hr: FoldedGroup[]
  cu: FoldedGroup[]
  products: FoldedProduct[]
  precision_mode: 'canonical_v1' | 'exact_recorded'
}
export type FoldOptions = {
  /** Only this sale-header branch (the filter `s.branch_id = @branchId`). */
  branchId?: number | string | null
  /** Customer ids that are anonymous NOW: their groups fold into 'general' (the live customers.is_anonymous join, applied at read time). */
  anonymousCustomerIds?: Iterable<number | string>
  /** A group's label, resolved at read time from its rank sale (no label is stored): reportGroupIdentity(<that sale's row>, by).label. Absent: ''. */
  labelOf?: (dimension: Dimension, rank: { saleId: number; voided: boolean }) => string
}

class TextSum {
  private readonly sum = new SalesDailyExactSum()
  add(text: unknown): void {
    if (!isCanonicalFractionText(text)) throw new RangeError('fraction_text_invalid')
    const slash = text.indexOf('/')
    if (slash < 0) this.sum.addFraction(BigInt(text), 1n)
    else this.sum.addFraction(BigInt(text.slice(0, slash)), BigInt(text.slice(slash + 1)))
  }
  text(): string { return this.sum.text() }
}
const intOf = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) ? value : 0)
const slotOf = (value: unknown): Slot | null => (Array.isArray(value) && typeof value[0] === 'number' ? [value[0], value[1] == null ? null : Number(value[1])] : null)

type GroupFold = { key: string; t: number; sums: Record<'r' | 'g' | 'sd' | 'md' | 'rf', TextSum>; s: Slot | null; v: Slot | null }
type ProductFold = { key: string; id: number | null; n0: [number, string]; nl: [number, string]; q: TextSum; ls: TextSum; c: TextSum; u: number; m: number; sc: number }

/**
 * The summed sections of a window of stored days. Money is added as exact fractions (SalesDailyExactSum), so the order of the days cannot matter. A group's label is
 * its last row: the highest-id VOIDED sale when the group has one, else the highest-id live sale (the kernel's own metadata map reads live rows then voided ones).
 */
export function foldStoredDays(payloads: Iterable<readonly [string, SalesDailyPayload]>, options: FoldOptions = {}): FoldedWindow {
  const branchKey = options.branchId == null || options.branchId === '' ? null : String(Number(options.branchId) || 0)
  const anonymous = new Set([...(options.anonymousCustomerIds ?? [])].map((id) => `id:${Number(id)}`))
  const money: Record<string, TextSum> = Object.fromEntries(REPORT_EXACT_KEYS.map((key) => [key, new TextSum()]))
  const counts: Record<string, number> = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0]))
  const dims: Record<Dimension, Map<string, GroupFold>> = { pay: new Map(), br: new Map(), hr: new Map(), cu: new Map() }
  const products = new Map<string, ProductFold>()
  const days: FoldedDay[] = []
  let rows = 0, legacy = 0, psc = 0
  const ordered = [...payloads].sort((a, b) => a[0].localeCompare(b[0]))
  for (const [day, payload] of ordered) {
    const dayMoney: Record<string, TextSum> = Object.fromEntries(REPORT_EXACT_KEYS.map((key) => [key, new TextSum()]))
    const dayCounts: Record<string, number> = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0]))
    let kept = 0
    for (const [branch, entry] of Object.entries(payload.branches)) {
      if (branchKey !== null && branch !== branchKey) continue
      const b = entry as unknown as StoredBranch
      kept += 1
      for (const key of REPORT_EXACT_KEYS) { money[key].add(b.bucket.money[key]); dayMoney[key].add(b.bucket.money[key]) }
      for (const key of COUNT_KEYS) { const n = intOf(b.bucket.counts[key]); counts[key] += n; dayCounts[key] += n }
      rows += intOf(b.rows); legacy += intOf(b.legacy); psc += intOf(b.psc)
      for (const dimension of ['pay', 'br', 'hr', 'cu'] as const) {
        for (const [rawKey, g] of Object.entries(b[dimension] || {})) {
          const key = dimension === 'cu' && anonymous.has(rawKey) ? 'general' : rawKey
          let fold = dims[dimension].get(key)
          if (!fold) { fold = { key, t: 0, sums: { r: new TextSum(), g: new TextSum(), sd: new TextSum(), md: new TextSum(), rf: new TextSum() }, s: null, v: null }; dims[dimension].set(key, fold) }
          fold.t += intOf(g.t)
          for (const field of ['r', 'g', 'sd', 'md', 'rf'] as const) if (g[field] !== undefined) fold.sums[field].add(g[field])
          const s = slotOf(g.s), v = slotOf(g.v)
          if (s && (!fold.s || s[0] > fold.s[0])) fold.s = s
          if (v && (!fold.v || v[0] > fold.v[0])) fold.v = v
        }
      }
      for (const [key, p] of Object.entries(b.pr || {})) {
        let fold = products.get(key)
        if (!fold) { fold = { key, id: p.id == null ? null : Number(p.id), n0: [p.n0[0], p.n0[1]], nl: [p.nl[0], p.nl[1]], q: new TextSum(), ls: new TextSum(), c: new TextSum(), u: 0, m: 0, sc: 0 }; products.set(key, fold) }
        else {
          if (p.n0[0] < fold.n0[0]) fold.n0 = [p.n0[0], p.n0[1]]
          if (p.nl[0] > fold.nl[0]) fold.nl = [p.nl[0], p.nl[1]]
        }
        fold.q.add(p.q); fold.ls.add(p.ls); fold.c.add(p.c)
        fold.u += intOf(p.u); fold.m += intOf(p.m); fold.sc += intOf(p.sc)
      }
    }
    if (kept) days.push({ day, money: Object.fromEntries(REPORT_EXACT_KEYS.map((key) => [key, dayMoney[key].text()])), counts: dayCounts })
  }
  const groupsOf = (dimension: Dimension): FoldedGroup[] => [...dims[dimension].values()].map((fold) => {
    const meta = dimension === 'cu' && fold.key === 'general' ? [0, null] as Slot : (fold.v ?? fold.s ?? [0, null] as Slot)
    const rank = meta[0] > 0 ? { saleId: meta[0], voided: meta === fold.v } : null
    return { key: fold.key, label: rank && options.labelOf ? options.labelOf(dimension, rank) : '', rank, entity_id: meta[1], t: fold.t, r: fold.sums.r.text(), g: fold.sums.g.text(), sd: fold.sums.sd.text(), md: fold.sums.md.text(), rf: fold.sums.rf.text() }
  }).sort((a, b) => a.key.localeCompare(b.key))
  return {
    days, money: Object.fromEntries(REPORT_EXACT_KEYS.map((key) => [key, money[key].text()])), counts, rows, legacy, psc,
    pay: groupsOf('pay'), br: groupsOf('br'), hr: groupsOf('hr'), cu: groupsOf('cu'),
    products: [...products.values()].map((p) => ({ key: p.key, id: p.id, first_line_id: p.n0[0], first_name: p.n0[1], name: p.nl[1], q: p.q.text(), u: p.u, ls: p.ls.text(), c: p.c.text(), m: p.m, sc: p.sc }))
      .sort((a, b) => a.first_line_id - b.first_line_id),
    precision_mode: legacy === 0 ? 'canonical_v1' : 'exact_recorded',
  }
}

// ---- finishing: the kernel's own non-additive steps over a fold -------------------------------------------------------------------------------------------

function bucketOf(money: Record<string, string>, counts: Record<string, number>): ReportExactBucket {
  const bucket = reportBucket()
  for (const key of REPORT_EXACT_KEYS) bucket.money[key as ReportExactKey] = textToExact(money[key] ?? '0')
  for (const key of COUNT_KEYS) (bucket as unknown as Record<CountKey, number>)[key] = intOf(counts[key])
  return bucket
}
const snapshotOf = (window: FoldedWindow): SalesReportSnapshot => ({ precision_mode: window.precision_mode, row_count: window.rows } as SalesReportSnapshot)

/** The window's SalesTotals (no removal losses), exactly what exactReportTotals gives the raw snapshot's one bucket. */
export function storedTotals(window: FoldedWindow, places = 2): SalesTotals {
  return exactReportTotals(bucketOf(window.money, window.counts), snapshotOf(window), places)
}

/** The trend rows: stored days grouped by period (the '' day has no period and is left out), at BUCKET_MONEY_PLACES like the raw series. */
export function storedPeriodRows(window: FoldedWindow, granularity: 'day' | 'week' | 'month'): SalesPeriodRow[] {
  const byPeriod = new Map<string, FoldedDay[]>()
  for (const day of window.days) {
    if (day.day === '') continue
    const period = periodKeyFor({ id: 0, created_at: `${day.day}T00:00:00+07:00` }, granularity)
    byPeriod.set(period, [...(byPeriod.get(period) || []), day])
  }
  const snapshot = snapshotOf(window)
  return [...byPeriod.entries()].map(([period, days]) => {
    const money: Record<string, string> = {}
    for (const key of REPORT_EXACT_KEYS) { const sum = new TextSum(); for (const day of days) sum.add(day.money[key]); money[key] = sum.text() }
    const counts: Record<string, number> = {}
    for (const key of COUNT_KEYS) counts[key] = days.reduce((acc, day) => acc + intOf(day.counts[key]), 0)
    const totals = exactReportTotals(bucketOf(money, counts), snapshot, BUCKET_MONEY_PLACES)
    return { period, date: period, count: totals.tx_count, tx_count: totals.tx_count,
      revenue_usd: totals.revenue_usd, gross_sales_usd: totals.gross_sales_usd, refund_usd: totals.refund_usd,
      discount_usd: totals.discount_usd, item_discount_usd: totals.item_discount_usd,
      total_discount_usd: totals.total_discount_usd, tax_usd: totals.tax_usd, delivery_usd: totals.delivery_usd,
      cost_usd: totals.cost_usd, profit_usd: totals.profit_usd, cancelled_tx_count: totals.cancelled_tx_count,
      cost_missing_snapshot_lines: totals.cost_missing_snapshot_lines, cost_known_lines: totals.cost_known_lines, cost_complete: totals.cost_complete }
  }).sort((a, b) => a.period.localeCompare(b.period))
}

const exactSum = (texts: string[]): ReportExactDecimal => { const sum = new TextSum(); for (const text of texts) sum.add(text); return textToExact(sum.text()) }
const places4 = (text: string): number => textToExact(text).toNumber(BUCKET_MONEY_PLACES)

/** The same rows groupedRowsFromSnapshot makes for a group: revenue, gross and the discounts at 4 places. Labels are the sale rows' own. */
function groupedRows(groups: FoldedGroup[]): SalesGroupedRow[] {
  return groups.map((group) => ({
    key: group.key, label: group.label, entity_id: group.entity_id, tx_count: group.t, revenue_usd: places4(group.r), gross_sales_usd: places4(group.g),
    store_discount_usd: places4(group.sd), membership_discount_usd: places4(group.md), refund_usd: places4(group.rf),
  }) as unknown as SalesGroupedRow)
}

export type StoredDashboardGroups = {
  byPayment: DashboardPaymentRow[]; byBranch: DashboardBranchRow[]; topCustomers: DashboardCustomerRow[]; hourlyDist: DashboardHourRow[]
  topProducts: DashboardProductRow[]; topProductsQty: DashboardProductRow[]
}

/** The Dashboard's payment, branch, customer, hour and product cards of a fold; product names are the sale lines' own (the reader swaps in live names for the rows it shows). */
export function storedDashboardGroups(window: FoldedWindow, limit = DASHBOARD_TOP_ROWS): StoredDashboardGroups {
  const live = (groups: FoldedGroup[]) => groupedRows(groups).filter((row) => row.tx_count > 0).sort(revenueFirst)
  const groups: ProductRevenueGroup[] = window.products.map((p) => ({ key: p.key, id: p.id, name: p.name, qty: textToExact(p.q), units: p.u }))
  return {
    byPayment: live(window.pay).map((row) => ({ method: row.label || 'Unknown', payment_method: row.label || 'Unknown', count: row.tx_count, revenue_usd: row.revenue_usd })),
    byBranch: live(window.br).map((row) => ({ branch_id: row.entity_id, branch_name: row.label || 'Unassigned', tx_count: row.tx_count, count: row.tx_count, revenue_usd: row.revenue_usd })),
    topCustomers: live(window.cu).slice(0, limit).map((row) => ({ customer_name: row.label, sale_count: row.tx_count, gross_revenue_usd: row.gross_sales_usd,
      store_discount_usd: row.store_discount_usd, membership_discount_usd: row.membership_discount_usd, total_refund_usd: row.refund_usd, net_revenue_usd: row.revenue_usd })),
    hourlyDist: groupedRows(window.hr).filter((row) => row.tx_count > 0).map((row) => ({ hour: Number(row.key), count: row.tx_count, revenue_usd: row.revenue_usd })).sort((a, b) => a.hour - b.hour),
    topProducts: productRanking(groups, 'top_products', limit),
    topProductsQty: productRanking(groups, 'top_products_qty', limit),
  }
}

type ProductRow = { product: FoldedProduct; qty: ReportExactDecimal; lineSales: ReportExactDecimal; cost: ReportExactDecimal; line: number; q: number }
function rankedProducts(window: FoldedWindow, limit: number): { rows: ProductRow[]; page: ProductRow[] } {
  const rows = window.products.map((product) => {
    const qty = textToExact(product.q), lineSales = textToExact(product.ls)
    return { product, qty, lineSales, cost: textToExact(product.c), line: lineSales.toNumber(BUCKET_MONEY_PLACES), q: reportQuantity(qty) }
  }).sort((a, b) => b.line - a.line || b.q - a.q)
  return { rows, page: rows.slice(0, Math.max(1, Math.min(1000, Math.trunc(limit) || 200))) }
}

/** The product ids of the rows a by-product report of this fold shows: the only catalog rows the reader needs to fetch. */
export function storedProductPageIds(window: FoldedWindow, limit = 200): number[] {
  return rankedProducts(window, limit).page.map((row) => row.product.id).filter((id): id is number => id != null)
}

/** The by-product report of a fold, rows in the order and with the figures getProductSalesReport gives; `metadata` holds the catalog rows of storedProductPageIds. */
export function storedProductSalesReport(window: FoldedWindow, limit: number, metadata: ReadonlyMap<number, Record<string, unknown>>): ProductSalesReport {
  const { rows: all, page } = rankedProducts(window, limit)
  const diagnostic = { precision_mode: window.precision_mode, complete: true, unknown_cost_lines: 0, contributing_rows: window.rows }
  const rows = page.map(({ product, lineSales, cost, line, q }) => {
    const meta = product.id == null ? null : metadata.get(product.id)
    const row: ProductSalesRankingRow = {
      product_id: product.id, product_name: String(meta?.name || product.first_name), sale_count: product.sc, qty: q,
      line_sales_usd: line, cost_usd: cost.toNumber(BUCKET_MONEY_PLACES),
      profit_usd: lineSales.subtract(cost).toNumber(BUCKET_MONEY_PLACES), cost_missing_snapshot_lines: product.m,
      category_id: meta?.category_id == null ? null : Number(meta.category_id), category_name: String(meta?.category || ''),
      barcode: String(meta?.barcode || ''), on_hand_qty: num(meta?.on_hand_qty),
    }
    return attachReportDiagnostic(row, { ...diagnostic, complete: product.m === 0, unknown_cost_lines: product.m })
  })
  const allQty = exactSum(window.products.map((p) => p.q)), allLine = exactSum(window.products.map((p) => p.ls)), allCost = exactSum(window.products.map((p) => p.c))
  return {
    rows, total_groups: all.length,
    totals: { sale_count: window.psc, qty: reportQuantity(allQty), line_sales_usd: allLine.toNumber(BUCKET_MONEY_PLACES), cost_usd: allCost.toNumber(BUCKET_MONEY_PLACES),
      profit_usd: allLine.subtract(allCost).toNumber(BUCKET_MONEY_PLACES), cost_missing_snapshot_lines: window.products.reduce((acc, p) => acc + p.m, 0) },
  }
}
