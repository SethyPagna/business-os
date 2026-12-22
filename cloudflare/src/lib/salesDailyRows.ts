import { REPORT_EXACT_KEYS } from './salesAnalytics'
import { COUNT_KEYS, STORED_DIMENSIONS, foldStoredDays, storedPeriodRows } from './salesDailyPayload'
import { isCanonicalFractionText, type SalesDailyPayload } from './salesDailyTotals'

// A stored day as ROWS the database can add (design F29 round 2 + 3). PURE: no D1. The rows are a function of the day's payload only.
//
// Exactness. Every stored money value is a canonical fraction n/d. At scale S = 10^4: q = floor(n*S/d) (floor, so the remainder is never negative) and the remainder
// rn/rd in [0, 1), reduced. SQL adds SUM(q) and SUM(rn) GROUP BY rd; the Worker adds the few (rd, rn) pairs exactly. rd that does not fit 31 bits goes to rx as text.
// A value whose q is not a safe integer is refused (sales_daily_q_overflow): D1 decodes integers as doubles, and SQLite's own SUM raises above 2^63 - 1.

export const SALES_DAILY_MONEY_SCALE = 10_000n
export const SALES_DAILY_REMAINDER_RD_MAX = 2_147_483_647n
export const SALES_DAILY_Q_OVERFLOW = 'sales_daily_q_overflow'
/** branch_key of the day row that sums every branch (a sale header with no branch is branch_key 0). */
export const SALES_DAILY_ALL_BRANCHES = -1
/** A group's rank (rk) is its highest voided sale id plus this, so a voided sale outranks every live one. */
export const SALES_DAILY_VOID_RANK_OFFSET = 2 ** 40

/** remainder sections: 0 money, 1..4 the group dimensions in STORED_DIMENSIONS order, 5 products. */
export const SALES_DAILY_REMAINDER_SECTION = Object.freeze({ money: 0, product: 5 } as const)
const GROUP_FIELDS = ['r', 'g', 'sd', 'md', 'rf'] as const
const PRODUCT_FIELDS = ['q', 'ls', 'c'] as const
export const SALES_DAILY_PERIOD_FIELDS = ['count', 'tx_count', 'revenue_usd', 'gross_sales_usd', 'refund_usd', 'discount_usd', 'item_discount_usd', 'total_discount_usd', 'tax_usd', 'delivery_usd', 'cost_usd', 'profit_usd', 'cancelled_tx_count', 'cost_missing_snapshot_lines', 'cost_known_lines', 'cost_complete'] as const

/** The columns of each row kind in insert order (the migration's columns, minus the rowid). */
export const SALES_DAILY_ROW_COLUMNS = Object.freeze({
  money: ['business_date', 'branch_key', ...REPORT_EXACT_KEYS.map((_, i) => `m${i}`), ...COUNT_KEYS.map((_, i) => `c${i}`), 'rows_n', 'legacy_n', 'psc', 'x'],
  group: ['dim', 'business_date', 'branch_key', 'gkey', 't', ...GROUP_FIELDS, 'x', 'rk', 'ent'],
  product: ['business_date', 'branch_key', 'pkey', 'product_id', 'q', 'u', 'ls', 'c', 'm', 'sc', 'x', 'n0k', 'nlk'],
  rem: ['business_date', 'branch_key', 'sect', 'skey', 'field', 'rd', 'rn', 'rx'],
  dayrow: ['business_date', 'branch_key', ...SALES_DAILY_PERIOD_FIELDS],
} as const)

export type SalesDailyRowValue = string | number | null
export type SalesDailyDayRows = { money: SalesDailyRowValue[][]; group: SalesDailyRowValue[][]; product: SalesDailyRowValue[][]; rem: SalesDailyRowValue[][]; dayrow: SalesDailyRowValue[][] }
export type SalesDailySplit = { q: bigint; rem: { rd: number; rn: number } | { rx: string } | null }

function gcd(left: bigint, right: bigint): bigint { while (right !== 0n) { const rest = left % right; left = right; right = rest } return left }

/** q = floor(value * 10^4) and the exact remainder of one canonical fraction text. */
export function splitSalesDailyFraction(text: string): SalesDailySplit {
  if (!isCanonicalFractionText(text)) throw new RangeError('fraction_text_invalid')
  const slash = text.indexOf('/')
  const n = BigInt(slash < 0 ? text : text.slice(0, slash))
  const d = slash < 0 ? 1n : BigInt(text.slice(slash + 1))
  const scaled = n * SALES_DAILY_MONEY_SCALE
  let q = scaled / d
  if (scaled % d !== 0n && scaled < 0n) q -= 1n
  if (q > BigInt(Number.MAX_SAFE_INTEGER) || q < -BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(SALES_DAILY_Q_OVERFLOW)
  const rn = scaled - q * d
  if (rn === 0n) return { q, rem: null }
  const divisor = gcd(rn, d)
  const reducedN = rn / divisor, reducedD = d / divisor
  return { q, rem: reducedD <= SALES_DAILY_REMAINDER_RD_MAX ? { rd: Number(reducedD), rn: Number(reducedN) } : { rx: `${reducedN}/${reducedD}` } }
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0')
const intOf = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) ? value : 0)

type RawGroup = { t?: number; s?: [number, number | null]; v?: [number, number | null] } & Partial<Record<typeof GROUP_FIELDS[number], string>>
type RawProduct = { id: number | null; n0: [number, string]; nl: [number, string]; u: number; m: number; sc: number } & Record<typeof PRODUCT_FIELDS[number], string>
type RawBranch = {
  bucket: { money: Record<string, string>; counts: Record<string, number> }; rows: number; legacy: number; psc: number
  pr?: Record<string, RawProduct>
} & Partial<Record<typeof STORED_DIMENSIONS[number], Record<string, RawGroup>>>

/**
 * The rows of one stored day's payload: a money row per branch, a row per group (payment, branch, hour, customer) and per product, a remainder row for every value that is
 * not whole at 4 places, and the finished period row of the day per branch and for all branches. Throws sales_daily_q_overflow when a value does not fit.
 * A group stores no label, only its rank sale (rk) and entity id (ent). rk is the highest voided sale id offset by 2^40 when the group has a voided sale, else the highest live sale id
 * (0 and a NULL entity when it has none); MAX(rk) over days is the slot the fold picks (the voided one first, then the highest id) and its row's ent is that slot's entity. A reader
 * resolves the label from the sale rk names, through reportGroupIdentity.
 */
export function salesDailyRowsFromPayload(day: string, payload: SalesDailyPayload): SalesDailyDayRows {
  const out: SalesDailyDayRows = { money: [], group: [], product: [], rem: [], dayrow: [] }
  for (const [branchText, entry] of Object.entries(payload.branches)) {
    const branch = Number(branchText)
    const b = entry as unknown as RawBranch
    const remainder = (section: number, key: string, field: string, split: SalesDailySplit): boolean => {
      const rem = split.rem
      if (rem) out.rem.push([day, branch, section, key, field, 'rd' in rem ? rem.rd : null, 'rn' in rem ? rem.rn : null, 'rx' in rem ? rem.rx : null])
      return rem !== null
    }
    let x = 0
    const money = REPORT_EXACT_KEYS.map((key, i) => { const split = splitSalesDailyFraction(b.bucket.money[key] ?? '0'); if (remainder(SALES_DAILY_REMAINDER_SECTION.money, String(i), 'm', split)) x = 1; return Number(split.q) })
    out.money.push([day, branch, ...money, ...COUNT_KEYS.map((key) => intOf(b.bucket.counts[key])), intOf(b.rows), intOf(b.legacy), intOf(b.psc), x])
    STORED_DIMENSIONS.forEach((dimension, index) => {
      for (const [gkey, group] of Object.entries(b[dimension] ?? {})) {
        let gx = 0
        const values = GROUP_FIELDS.map((field) => {
          const text = group[field]
          if (text === undefined) return 0
          const split = splitSalesDailyFraction(text)
          if (remainder(index + 1, gkey, field, split)) gx = 1
          return Number(split.q)
        })
        const slot = group.v ?? group.s
        const rank = group.v ? SALES_DAILY_VOID_RANK_OFFSET + group.v[0] : group.s ? group.s[0] : 0
        out.group.push([index, day, branch, gkey, intOf(group.t), ...values, gx, rank, slot ? slot[1] : null])
      }
    })
    for (const [pkey, product] of Object.entries(b.pr ?? {})) {
      let px = 0
      const values = PRODUCT_FIELDS.map((field) => { const split = splitSalesDailyFraction(product[field]); if (remainder(SALES_DAILY_REMAINDER_SECTION.product, pkey, field, split)) px = 1; return Number(split.q) })
      out.product.push([day, branch, pkey, product.id, values[0], intOf(product.u), values[1], values[2], intOf(product.m), intOf(product.sc), px,
        `${pad(product.n0[0], 12)}\t${product.n0[1]}`, product.nl[0] > 0 ? `${pad(product.nl[0], 12)}\t${product.nl[1]}` : null])
    }
  }
  for (const branch of [...Object.keys(payload.branches).map(Number), SALES_DAILY_ALL_BRANCHES]) {
    const window = foldStoredDays([[day, payload]], branch === SALES_DAILY_ALL_BRANCHES ? {} : { branchId: branch })
    const row = storedPeriodRows(window, 'day')[0]
    if (row) out.dayrow.push([day, branch, ...SALES_DAILY_PERIOD_FIELDS.map((field) => (field === 'cost_complete' ? (row.cost_complete ? 1 : 0) : (row as unknown as Record<string, number>)[field]))])
  }
  return out
}
