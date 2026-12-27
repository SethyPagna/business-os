// The bell's stock section: how many products are out or low, and the first of them.
//
// One statement used to answer both with window totals, so the database stored and sorted every flagged product to show fifty. The count needs one plain read of the catalogue; the first products need
// none of it: idx_products_active_stock_name_pg holds the active products by quantity and name, which is the order the bell shows, so a walk of that index stops as soon as it has them. The limit of each
// walk is the number of products that exist, so it never runs on looking for one more. Removed products that still have stock (there should be none) are read apart and listed with the rest: those named in
// `removed` (lib/removedStock.ts), or every removed product when that list is null.
import type { D1Compat } from './db'
import { removedWithStockSql } from './productStockGuard'

export interface LowStockRow { id: number; name: string; stock_quantity: number; is_out: number }
export interface LowStockList { rows: LowStockRow[]; outCount: number; lowCount: number }

/** out-of-stock first, then fewest in stock, then name; `lowThresholdSql` reads the column low_stock_threshold of the alias p. */
export function lowStockListSql(lowThresholdSql: string, removedListed = false): string {
  const qty = 'COALESCE(p.stock_quantity, 0)', out = 'COALESCE(p.out_of_stock_threshold, 0)'
  const isOut = `${qty} <= ${out}`, isLow = `(${qty} > ${out} AND ${qty} <= ${lowThresholdSql})`
  const walk = (state: 0 | 1, limit: string) => `SELECT * FROM (
        SELECT p.id, p.name, p.stock_quantity, ${state} AS is_out FROM products p INDEXED BY idx_products_active_stock_name_pg
        WHERE p.is_active = 1 AND ${state ? isOut : isLow} ORDER BY p.stock_quantity ASC, p.name ASC, p.id ASC LIMIT (SELECT ${limit} FROM active_counts))`
  return `
    WITH apart AS MATERIALIZED (
      SELECT p.id, p.name, p.stock_quantity, CASE WHEN ${isOut} THEN 1 ELSE 0 END AS is_out FROM products p
      WHERE (${isOut} OR ${isLow}) AND ${removedWithStockSql(removedListed)}
    ),
    active_counts AS MATERIALIZED (
      SELECT COALESCE(SUM(CASE WHEN ${isOut} THEN 1 ELSE 0 END), 0) AS outs, COALESCE(SUM(CASE WHEN ${isLow} THEN 1 ELSE 0 END), 0) AS lows FROM products p WHERE +p.is_active = 1
    ),
    first_rows AS (
      SELECT * FROM apart
      UNION ALL ${walk(1, 'MIN(@itemLimit, outs)')}
      UNION ALL ${walk(0, 'MAX(0, MIN(@itemLimit - outs, lows))')}
    )
    SELECT id, name, stock_quantity, is_out,
      (SELECT outs FROM active_counts) + (SELECT COUNT(*) FROM apart WHERE is_out = 1) AS out_total,
      (SELECT lows FROM active_counts) + (SELECT COUNT(*) FROM apart WHERE is_out = 0) AS low_total
    FROM first_rows
    ORDER BY is_out DESC, stock_quantity ASC, name ASC, id ASC
    LIMIT @itemLimit`
}

export async function readLowStockList(db: D1Compat, lowThresholdSql: string, itemLimit: number, removed: string | null = null): Promise<LowStockList> {
  const rows = await db.prepare(lowStockListSql(lowThresholdSql, removed !== null)).all<LowStockRow & { out_total: number; low_total: number }>({ itemLimit, ...(removed === null ? {} : { removed }) })
  return {
    rows: rows.map(({ id, name, stock_quantity, is_out }) => ({ id, name, stock_quantity, is_out: Number(is_out) })),
    outCount: Number(rows[0]?.out_total || 0),
    lowCount: Number(rows[0]?.low_total || 0),
  }
}
