// The second check of a database copy (lib/dbCopy.ts): figures each database works out itself, with statements that do
// not use the copy's page statement, so that what that statement leaves out on both sides still shows. A figure never
// leaves the server: callers get only whether two databases agree, and a table's row count.
//
// Not seen: what is left out through the lists both checks share (NOT_COPIED_ROWS, the table classes), a text or a blob
// changed to another of the same length, and a change past the fourth decimal.

import { type SqlDriver, type StmtResult, toSqlValue } from './sql/driver'
import { SqlError } from './sql/errors'
import { CopyRefusal, NOT_COPIED_ROWS, quoteIdent, ridColumnFor } from './dbCopyCore'

/** One statement reads at most this many rows of a table. */
const FIGURE_PART_ROWS = 50_000
/** D1 works out at most 100 totals in one statement: two for each of these, the row count and the two row numbers. */
const COLUMNS_PER_STATEMENT = 48
const MOD = 1000000007

async function rowsOf(driver: SqlDriver, sql: string, args: unknown[] = []): Promise<StmtResult['rows']> {
  const [result] = await driver.independent([{ sql, args: args.map(toSqlValue) }])
  if (result instanceof SqlError) throw result
  return result.rows
}

/** Every value as text, so that the two drivers' number types cannot differ. */
const written = (row: Record<string, unknown>): string => JSON.stringify(Object.keys(row).sort().map((key) => [key, row[key] === null ? null : String(row[key])]))

const RID = /^-?\d{1,19}$/

/** A text or a blob counts by its length, each kind on a scale of its own: an empty text is not 0, and '1' is not 1. */
const lengthOn = (value: string, scale: number): string => `(length(CAST(${value} AS BLOB)) + 1) * ${scale} % ${MOD}`

/**
 * One column in one result column: how many values are filled, and their check sum. Each value is weighed by its row
 * number `k`, so that two rows that trade values move the sum.
 */
const columnFigure = (value: string): string => {
  const number = `CASE typeof(${value}) WHEN 'integer' THEN ${value} % ${MOD} WHEN 'real' THEN CAST(round(${value} * 10000) AS INTEGER) % ${MOD} WHEN 'text' THEN ${lengthOn(value, 1000003)} ELSE ${lengthOn(value, 1000033)} END`
  // The weight is never a multiple of MOD, which would hide the row's value.
  return `count(${value}) || ':' || coalesce(sum((${number}) * (abs(k % ${MOD - 1}) + 1) % ${MOD}), 0)`
}

function tableFigureSql(table: string, rid: string, columns: readonly string[], after: string | null, upTo: string | null): string {
  if ([after, upTo].some((bound) => bound !== null && !RID.test(bound))) throw new CopyRefusal('keyset_invalid', table)
  const where = [...(after === null ? [] : [`${rid} > ${after}`]), ...(upTo === null ? [] : [`${rid} <= ${upTo}`]), ...(NOT_COPIED_ROWS[table] ? [NOT_COPIED_ROWS[table]] : [])]
  const part = `SELECT ${rid} AS k, ${columns.map((column, i) => `${quoteIdent(column)} AS v${i}`).join(', ')} FROM ${quoteIdent(table)}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${rid} LIMIT ${FIGURE_PART_ROWS}`
  return `SELECT count(*) AS n, CAST(min(k) AS TEXT) AS lo, CAST(max(k) AS TEXT) AS hi, ${columns.map((_, i) => `${columnFigure(`v${i}`)} AS f${i}`).join(', ')} FROM (${part})`
}

export interface TablePart {
  same: boolean
  /** Rows of this part on the old database. */
  rows: number
  /** Where the next part starts, or null after the last. */
  next: string | null
}

/**
 * One part of a table: the next rows after `after` on the old database, the same row numbers on the new one. The columns
 * are asked of the database, not taken from the copy's list.
 */
export async function compareTablePart(source: SqlDriver, target: SqlDriver, table: string, after: string | null): Promise<TablePart> {
  const columns = (await rowsOf(source, `PRAGMA table_info(${quoteIdent(table)})`)).map((column) => String(column.name))
  const rid = ridColumnFor(columns)
  let same = true
  let rows = 0
  let hi: string | null = null
  let last = true
  for (let at = 0; at < columns.length; at += COLUMNS_PER_STATEMENT) {
    const group = columns.slice(at, at + COLUMNS_PER_STATEMENT)
    const [old] = await rowsOf(source, tableFigureSql(table, rid, group, after, null))
    rows = Number(old.n)
    last = rows < FIGURE_PART_ROWS
    hi = last ? null : String(old.hi)
    // The last part has no upper bound, and in a bounded one an extra row lowers the highest row number: both show.
    const [copy] = await rowsOf(target, tableFigureSql(table, rid, group, after, hi))
    same &&= written(old) === written(copy)
  }
  return { same, rows, next: hi }
}

/** How many rows of a table with NOT_COPIED_ROWS were left out: a count the answer may hold. */
export async function countLeftOut(source: SqlDriver, table: string): Promise<number> {
  const [row] = await rowsOf(source, `SELECT count(*) - count(CASE WHEN ${NOT_COPIED_ROWS[table]} THEN 1 END) AS n FROM ${quoteIdent(table)}`)
  return Number(row.n)
}

const tenThousandths = (value: string): string => `CAST(round((${value}) * 10000) AS INTEGER)`
/** Money, units and points as whole ten-thousandths, each taken modulo MOD so that one very large amount cannot overflow the sum. */
const total = (value: string): string => `CAST(coalesce(sum(${tenThousandths(value)} % ${MOD}), 0) AS TEXT)`
/** A check sum that also follows whose amount it is, so that an amount moved to another owner shows. */
const owned = (value: string, owner: string): string => `CAST(coalesce(sum(((${tenThousandths(value)} % ${MOD}) * (${owner} % ${MOD})) % ${MOD}), 0) AS TEXT)`
const count = 'count(*) AS n'
const month = (value: string): string => `substr(${value}, 1, 7)`

export interface ShopFigure {
  /** Fixed, and never the name of a table. */
  name: string
  sql: string
}

/** Figures of the shop, across joins. One list: the copy check runs it, and a later online comparison can import it. */
export const SHOP_FIGURES: readonly ShopFigure[] = Object.freeze([
  { name: 'sales_by_month', sql: `SELECT ${month('created_at')} AS month, coalesce(sale_status,'') AS status, ${count}, ${total('total_usd')} AS a, ${total('total_khr')} AS b, ${total('amount_paid_usd')} AS c, ${total('amount_paid_khr')} AS d FROM sales GROUP BY 1, 2` },
  { name: 'sale_lines_by_month', sql: `SELECT ${month('s.created_at')} AS month, coalesce(s.sale_status,'') AS status, ${count}, ${total('i.quantity')} AS a, ${total('i.total_usd')} AS b, ${total('i.total_khr')} AS c, ${owned('i.total_usd', 'i.sale_id')} AS d FROM sale_items i LEFT JOIN sales s ON s.id = i.sale_id GROUP BY 1, 2` },
  { name: 'returns_by_scope', sql: `SELECT coalesce(return_scope,'') AS scope, ${count}, ${total('total_refund_usd')} AS a, ${total('total_refund_khr')} AS b, ${total('owed_reduction_usd')} AS c FROM returns GROUP BY 1` },
  { name: 'return_lines_by_scope', sql: `SELECT coalesce(r.return_scope,'') AS scope, ${count}, ${total('i.quantity')} AS a, ${total('i.total_usd')} AS b, ${total('i.total_khr')} AS c, ${owned('i.total_usd', 'i.return_id')} AS d FROM return_items i LEFT JOIN returns r ON r.id = i.return_id GROUP BY 1` },
  { name: 'expenses_by_type', sql: `SELECT fee_type, ${count}, ${total('amount_usd')} AS a, ${total('amount_khr')} AS b FROM fees GROUP BY 1` },
  { name: 'shift_cash', sql: `SELECT ${count}, ${total('coalesce(opening_float_usd,0) + coalesce(additional_cash_usd,0)')} AS a, ${total('closing_counted_usd')} AS b, ${total('closing_counted_khr')} AS c, ${total('coalesce(opening_float_khr,0) + coalesce(additional_cash_khr,0)')} AS d FROM shift_sessions` },
  { name: 'payments_by_direction', sql: `SELECT coalesce(direction,'') AS direction, coalesce(payment_method,'') AS method, ${count}, ${total('amount_paid_usd')} AS a, ${total('amount_paid_khr')} AS b, ${total('change_usd')} AS c, ${owned('amount_paid_usd', 'sale_id')} AS d FROM sale_payment_events GROUP BY 1, 2` },
  { name: 'receivable_totals', sql: `SELECT ${count}, ${total('total_amount_usd')} AS a, ${total('amount_paid_usd')} AS b, ${total('outstanding_balance_usd')} AS c, ${owned('outstanding_balance_usd', 'customer_id')} AS d FROM customer_receivables` },
  { name: 'stock_by_branch', sql: `SELECT branch_id, ${count}, ${total('quantity')} AS a, ${owned('quantity', 'product_id')} AS b FROM branch_stock GROUP BY 1` },
  { name: 'lot_stock_by_branch', sql: `SELECT branch_id, ${count}, CAST(coalesce(sum(q % ${MOD}), 0) AS TEXT) AS a, CAST(coalesce(sum(((q % ${MOD}) * (product_id % ${MOD})) % ${MOD}), 0) AS TEXT) AS b FROM (SELECT b.variant_product_id AS product_id, s.branch_id, sum(${tenThousandths('s.quantity')} % ${MOD}) AS q FROM branch_batch_stock s JOIN product_batches b ON b.id = s.batch_id GROUP BY 1, 2) GROUP BY 1` },
  { name: 'stock_ledgers_differ', sql: `SELECT count(DISTINCT product_id) AS n FROM (SELECT product_id, branch_id FROM (SELECT product_id, branch_id, ${tenThousandths('quantity')} AS q FROM branch_stock UNION ALL SELECT b.variant_product_id, s.branch_id, -${tenThousandths('s.quantity')} FROM branch_batch_stock s JOIN product_batches b ON b.id = s.batch_id) GROUP BY 1, 2 HAVING total(q) <> 0)` },
  { name: 'movements_by_type', sql: `SELECT coalesce(movement_type,'') AS type, ${count}, ${total('quantity')} AS a, ${owned('quantity', 'product_id')} AS b FROM inventory_movements GROUP BY 1` },
  { name: 'products_by_state', sql: `SELECT is_active, ${count} FROM products GROUP BY 1` },
  { name: 'customer_totals', sql: `SELECT ${count}, max(id) AS last FROM customers` },
  { name: 'customer_debts', sql: `SELECT ${count}, count(DISTINCT c.id) AS people, ${total('s.total_usd - s.amount_paid_usd')} AS a, ${owned('s.total_usd - s.amount_paid_usd', 'c.id')} AS b FROM sales s JOIN customers c ON c.id = s.customer_id WHERE s.total_usd > s.amount_paid_usd` },
  { name: 'customer_points', sql: `SELECT 'adjusted' AS k, ${count}, ${total('a.points')} AS a, ${owned('a.points', 'c.id')} AS b FROM loyalty_point_adjustments a LEFT JOIN customers c ON c.id = a.customer_id UNION ALL SELECT 'redeemed', count(*), ${total('s.membership_points_redeemed')}, ${owned('s.membership_points_redeemed', 'c.id')} FROM sales s LEFT JOIN customers c ON c.id = s.customer_id` },
  { name: 'supplier_totals', sql: `SELECT ${count}, max(id) AS last FROM suppliers` },
  { name: 'supplier_invoice_totals', sql: `SELECT ${count}, count(s.id) AS linked, ${total('i.total_amount_usd')} AS a, ${total('i.amount_paid_usd')} AS b, ${total('i.outstanding_balance_usd')} AS c, ${owned('i.outstanding_balance_usd', 'i.supplier_id')} AS d FROM supplier_invoices i LEFT JOIN suppliers s ON s.id = i.supplier_id` },
  { name: 'users_by_role', sql: `SELECT coalesce(r.code,'') AS role, ${count}, sum(u.is_active) AS active FROM users u LEFT JOIN roles r ON r.id = u.role_id GROUP BY 1` },
  { name: 'document_numbers', sql: `SELECT 'receipt' AS k, ${count}, count(DISTINCT receipt_number) AS d, max(id) AS last FROM sales UNION ALL SELECT 'return', count(*), count(DISTINCT return_number), max(id) FROM returns UNION ALL SELECT 'shift', count(*), count(DISTINCT shift_code), max(id) FROM shift_sessions` },
  { name: 'newest_receipt', sql: 'SELECT receipt_number FROM sales ORDER BY id DESC LIMIT 1' },
])

export async function compareShopFigure(source: SqlDriver, target: SqlDriver, figure: ShopFigure): Promise<boolean> {
  const answer = async (driver: SqlDriver) => JSON.stringify((await rowsOf(driver, figure.sql)).map(written).sort())
  return await answer(source) === await answer(target)
}
