// The products to warn about because of their expiry date: the bell and the Dashboard ask here, so they can never disagree.
//
// The date is on the goods. Each received date that still holds stock counts with its own expiry, and the product's own date speaks for the pieces that carry none: stock without a received date, or on a
// received date without an expiry. Once every piece carries its own date, the product's date says nothing about the goods in the shop: it may be the date of a delivery that is sold out. A product with
// nothing to sell is not listed (damaged pieces are not for sale). A product is listed once, by its earliest date in the window.
//
// Two dates are never passed over in silence, and are listed without a number of days, so that somebody looks at them: one that cannot be read ("31/12/2026", "soon"), and a product's own date in the window
// that none of its received dates ever had, while every piece carries another date. That is what a correction typed on the product form looks like. The date of a sold-out delivery is quiet.
//
// Cost: the received dates with an expiry up to the end of the window (idx_product_batches_expiry_day, migration 0339; also those of past years that are sold out, a few today), the products whose own date is inside it (idx_products_active_expiry_day, 0228), and the
// few products with a window longer than the usual one (idx_products_long_expiry_alert, 0339), and the dates that cannot be read (two indexes of 0340 that hold nothing else). Without those indexes the answer is the same.
import type { D1Compat } from './db'
import { BUSINESS_TZ_FORWARD } from './businessDateWindow'

export interface ExpiringProduct { id: number; name: string | null; category: string | null; unit: string | null; expiry_date: string | null; /** null: a date to be checked */ days_until_expiry: number | null }
export interface ExpiringProducts { rows: ExpiringProduct[]; total: number; expired: number; unreadable: number }
/** How far ahead to look: the same number of days for every product, or each product's own expiry_alert_days (30 when it has none). */
export type ExpiryWindow = { days: number } | 'product'

const USUAL_DAYS = 30
const TODAY = `date('now', '${BUSINESS_TZ_FORWARD}')`
const DAY_PATTERN = "GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*'"
// Exactly the condition and the column of idx_product_batches_expiry_day.
const LOT_HAS_DAY = `pb.expiry_date ${DAY_PATTERN}`
const LOT_DAY = 'substr(pb.expiry_date, 1, 10)'
// The pattern lets a month 19 through; the index cannot hold more than the pattern.
const LOT_IS_DATED = `${LOT_HAS_DAY} AND date(${LOT_DAY}) IS NOT NULL`
// Exactly the condition of the two indexes of 0340: a text that is there and is not dated.
const NOT_BLANK = (date: string): string => `trim(${date}, char(9, 10, 11, 12, 13, 32, 160)) <> ''`
const unreadableSql = (date: string): string =>
  `trim(${date}) <> '' AND (${date} NOT ${DAY_PATTERN} OR substr(${date}, 6, 2) NOT BETWEEN '01' AND '12' OR substr(${date}, 9, 2) NOT BETWEEN '01' AND '31')`
const HOLDS_STOCK = 'EXISTS (SELECT 1 FROM branch_batch_stock s WHERE s.batch_id = pb.id AND s.quantity > 0)'
// The pieces of a product (its own total, or its branches' when that total is behind) and those of them that carry a date.
const PIECES = 'MAX(COALESCE(p.stock_quantity, 0), COALESCE((SELECT SUM(s.quantity) FROM branch_stock s WHERE s.product_id = p.id AND s.quantity > 0), 0))'
const DATED_PIECES = `COALESCE((SELECT SUM(s.quantity) FROM product_batches pb JOIN branch_batch_stock s ON s.batch_id = pb.id AND s.quantity > 0 WHERE pb.variant_product_id = p.id AND ${LOT_IS_DATED}), 0)`
const OWN_DATE_SPEAKS = `(${PIECES} > ${DATED_PIECES} + 0.0001
        OR EXISTS (SELECT 1 FROM product_batches pb WHERE pb.variant_product_id = p.id AND ${HOLDS_STOCK} AND (${LOT_IS_DATED}) IS NOT 1))`

const noReceivedDateHas = (condition: string): string =>
  `(${PIECES} > 0.0001 AND NOT EXISTS (SELECT 1 FROM product_batches pb WHERE pb.variant_product_id = p.id AND ${condition}))`

export function expiringProductsSql(window: ExpiryWindow): string {
  const own = window === 'product'
  const until = own ? `date(${TODAY}, '+' || COALESCE(p.expiry_alert_days, ${USUAL_DAYS}) || ' day')` : `date(${TODAY}, '+' || @days || ' day')`
  const usual = own ? `date(${TODAY}, '+${USUAL_DAYS} day')` : until
  const lots = (from: string, range: string) => `SELECT pb.variant_product_id AS id, ${LOT_DAY} AS day, ${LOT_DAY} AS shown FROM ${from} WHERE ${LOT_IS_DATED} AND ${range} AND ${HOLDS_STOCK}`
  // Not active is every value but 1; each form is a seek of the index of 0228.
  const products = (day: string, seek: string) => ['= 1', '< 1', '> 1', 'IS NULL'].map((state) => `SELECT p.id, CASE WHEN ${OWN_DATE_SPEAKS} THEN ${day} END, p.expiry_date FROM products p
      WHERE p.is_active ${state} AND p.expiry_date IS NOT NULL AND ${seek} AND p.expiry_date ${DAY_PATTERN}
        AND (${OWN_DATE_SPEAKS} OR ${noReceivedDateHas(`${LOT_DAY} = ${day}`)})`).join('\n      UNION ALL ')
  const OWN_DAY = 'date(p.expiry_date)', OWN_TEXT_DAY = 'date(substr(p.expiry_date, 1, 10))'
  // Lists of their own, because D1 takes at most five SELECTs in one UNION. A date outside the product's own window is dropped before the earliest is taken: it must not stand in front of one to be checked.
  return `
    WITH own_dates(id, day, shown) AS (
      ${products(OWN_DAY, `${OWN_DAY} <= ${until}`)}
    ), own_dates_with_text(id, day, shown) AS (
      ${products(OWN_TEXT_DAY, `${OWN_DAY} IS NULL AND ${OWN_TEXT_DAY} <= ${until}`)}
    ), unreadable(id, day, shown) AS (
      SELECT pb.variant_product_id, NULL, pb.expiry_date FROM product_batches pb WHERE ${unreadableSql('pb.expiry_date')} AND ${NOT_BLANK('pb.expiry_date')} AND ${HOLDS_STOCK}
      UNION ALL SELECT p.id, NULL, p.expiry_date FROM products p WHERE ${unreadableSql('p.expiry_date')} AND ${NOT_BLANK('p.expiry_date')}
        AND (${OWN_DATE_SPEAKS} OR ${noReceivedDateHas('pb.expiry_date = p.expiry_date')})
    ), dates(id, day, shown) AS (
      ${[lots('product_batches pb', `${LOT_DAY} <= ${usual}`),
        ...(own ? [lots('products p CROSS JOIN product_batches pb ON pb.variant_product_id = p.id', `p.expiry_alert_days > ${USUAL_DAYS} AND ${LOT_DAY} > ${usual} AND ${LOT_DAY} <= ${until}`)] : []),
        'SELECT id, day, shown FROM own_dates', 'SELECT id, day, shown FROM own_dates_with_text', 'SELECT id, day, shown FROM unreadable'].join('\n      UNION ALL ')}
    )
    SELECT p.id, p.name, p.category, p.unit, CASE WHEN first.day IS NULL THEN substr(first.shown, 1, 40) ELSE first.shown END AS expiry_date,
      CAST(julianday(first.day) - julianday(${TODAY}) AS INTEGER) AS days_until_expiry,
      COUNT(*) OVER () AS total, SUM(CASE WHEN first.day < ${TODAY} THEN 1 ELSE 0 END) OVER () AS expired, SUM(first.day IS NULL) OVER () AS unreadable
    FROM (SELECT ${own ? 'd.id' : 'id'}, MIN(day) AS day, shown FROM ${own ? `dates d CROSS JOIN products p ON p.id = d.id WHERE d.day IS NULL OR d.day <= ${until}` : 'dates'} GROUP BY ${own ? 'd.id' : 'id'}) first JOIN products p ON p.id = first.id
    ORDER BY COALESCE(first.day, ${TODAY}) ASC, p.name ASC, p.id ASC
    LIMIT @limit`
}

export async function readExpiringProducts(db: Pick<D1Compat, 'prepare'>, window: ExpiryWindow, limit: number): Promise<ExpiringProducts> {
  const rows = await db.prepare(expiringProductsSql(window)).all<ExpiringProduct & { total: number; expired: number; unreadable: number }>({ limit, ...(window === 'product' ? {} : { days: window.days }) })
  return { rows: rows.map(({ total: _total, expired: _expired, unreadable: _unreadable, ...row }) => row), total: Number(rows[0]?.total || 0), expired: Number(rows[0]?.expired || 0), unreadable: Number(rows[0]?.unreadable || 0) }
}
