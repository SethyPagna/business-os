// The products to warn about because of their expiry date: the bell and the Dashboard ask here, so they can never disagree.
//
// The date is on the goods. Each received date that still holds stock counts with its own expiry; one without an expiry counts with the product's own date, and so does stock that has no received date. A
// product with nothing in stock is not listed: an old date of its own must not come up on the day the last fresh piece is sold. A product is listed once, by its earliest date. An expiry that is not a
// date ("2029") on a received date counts as none.
//
// Cost: the received dates inside the window and nothing else (idx_product_batches_expiry_day, migration 0339), the products whose own date is inside it (idx_products_active_expiry_day, 0228), and the
// few products with a window longer than the usual one (idx_products_long_expiry_alert, 0339). Without those indexes the answer is the same.
import type { D1Compat } from './db'
import { BUSINESS_TZ_FORWARD } from './businessDateWindow'
import { productHasStockSql } from './productStockGuard'

export interface ExpiringProduct { id: number; name: string | null; category: string | null; unit: string | null; expiry_date: string | null; days_until_expiry: number | null }
export interface ExpiringProducts { rows: ExpiringProduct[]; total: number; expired: number }
/** How far ahead to look: the same number of days for every product, or each product's own expiry_alert_days (30 when it has none). */
export type ExpiryWindow = { days: number } | 'product'

const USUAL_DAYS = 30
const TODAY = `date('now', '${BUSINESS_TZ_FORWARD}')`
// Exactly the condition and the column of idx_product_batches_expiry_day.
const LOT_HAS_DAY = "pb.expiry_date GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*'"
const LOT_DAY = 'substr(pb.expiry_date, 1, 10)'
const HOLDS_STOCK = 'EXISTS (SELECT 1 FROM branch_batch_stock s WHERE s.batch_id = pb.id AND s.quantity > 0)'

export function expiringProductsSql(window: ExpiryWindow): string {
  const own = window === 'product'
  const until = own ? `date(${TODAY}, '+' || COALESCE(p.expiry_alert_days, ${USUAL_DAYS}) || ' day')` : `date(${TODAY}, '+' || @days || ' day')`
  const usual = own ? `date(${TODAY}, '+${USUAL_DAYS} day')` : until
  const lots = (from: string, range: string) => `SELECT pb.variant_product_id AS id, ${LOT_DAY} AS day, ${LOT_DAY} AS shown FROM ${from} WHERE ${LOT_HAS_DAY} AND ${range} AND ${HOLDS_STOCK}`
  // 0 when some stock carries no date of its own, so the product's own date speaks for it; 1 when every received date with stock is dated, or when there is no stock.
  const allDated = `COALESCE((SELECT MIN(CASE WHEN ${LOT_HAS_DAY} THEN 1 ELSE 0 END) FROM product_batches pb WHERE pb.variant_product_id = p.id AND ${HOLDS_STOCK}), CASE WHEN ${productHasStockSql()} THEN 0 ELSE 1 END)`
  // Not active is every value but 1; each form is a seek of the index of 0228.
  const products = ['= 1', '< 1', '> 1', 'IS NULL'].map((state) => `SELECT p.id, date(p.expiry_date), p.expiry_date FROM products p
      WHERE p.is_active ${state} AND p.expiry_date IS NOT NULL AND date(p.expiry_date) <= ${until} AND ${allDated} = 0`)
  // Two lists, because D1 takes at most five SELECTs in one UNION.
  return `
    WITH own_dates(id, day, shown) AS (
      ${products.join('\n      UNION ALL ')}
    ), dates(id, day, shown) AS (
      ${[lots('product_batches pb', `${LOT_DAY} <= ${usual}`),
        ...(own ? [lots('products p CROSS JOIN product_batches pb ON pb.variant_product_id = p.id', `p.expiry_alert_days > ${USUAL_DAYS} AND ${LOT_DAY} > ${usual} AND ${LOT_DAY} <= ${until}`)] : []),
        'SELECT id, day, shown FROM own_dates'].join('\n      UNION ALL ')}
    )
    SELECT p.id, p.name, p.category, p.unit, first.shown AS expiry_date,
      CAST(julianday(CASE WHEN first.day >= '1000-01-01' THEN first.day ELSE first.shown END) - julianday(${TODAY}) AS INTEGER) AS days_until_expiry,
      COUNT(*) OVER () AS total, SUM(CASE WHEN first.day < ${TODAY} THEN 1 ELSE 0 END) OVER () AS expired
    FROM (SELECT id, MIN(day) AS day, shown FROM dates GROUP BY id) first JOIN products p ON p.id = first.id${own ? `
    WHERE first.day <= ${until}` : ''}
    ORDER BY first.day ASC, p.name ASC, p.id ASC
    LIMIT @limit`
}

export async function readExpiringProducts(db: Pick<D1Compat, 'prepare'>, window: ExpiryWindow, limit: number): Promise<ExpiringProducts> {
  const rows = await db.prepare(expiringProductsSql(window)).all<ExpiringProduct & { total: number; expired: number }>({ limit, ...(window === 'product' ? {} : { days: window.days }) })
  return { rows: rows.map(({ total: _total, expired: _expired, ...row }) => row), total: Number(rows[0]?.total || 0), expired: Number(rows[0]?.expired || 0) }
}
