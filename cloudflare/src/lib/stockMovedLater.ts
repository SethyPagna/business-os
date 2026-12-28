import { localDateExpr } from './businessDateWindow'
import { DATED_STOCK_COUNT_REASON, type StockMovedOnDay } from './datedStockCountImport'
import type { D1Compat } from './db'
import { movementSignedQuantitySql } from './stockLedgerQuery'

/**
 * Lines about held (broken) goods, which have a stock of their own and leave the shelf alone: brought back as broken, sold from
 * the held goods (below zero; above zero units leave the shelf to be held), thrown away. Only the removal of a whole product
 * writes the shelf off.
 */
const HELD_GOODS_SQL = `(m.movement_type IN ('damage_in','damage_reversal') OR (m.movement_type = 'damage_out' AND m.quantity < 0)
         OR (m.movement_type = 'write_off' AND COALESCE(m.reference_id,'') NOT LIKE 'product_remove:%'))`

/**
 * Net units of the products that came onto or left the shelf after the day `earliest`, by business day: what a count of a past
 * day does not hold.
 * - Held goods (HELD_GOODS_SQL) are not on the shelf.
 * - A merge of duplicate rows moves no goods: its row carries over (or writes off) what the other row held (the reasons of
 *   MERGE_ROW_REASON in lib/stockRevert.ts), and that row's own history is on this product now.
 * - A Revert says a movement never happened, so it belongs to the day of what it reverts, also a Revert of a Revert.
 * - `withoutDatedCounts`: a dated count is a day of its own series and is left out there, with every Revert of it.
 */
export async function readMovedLater(db: D1Compat, productIds: number[], branchIds: number[], earliest: string, withoutDatedCounts: boolean): Promise<StockMovedOnDay[]> {
  const day = localDateExpr('m.created_at')
  const rows = await db.prepare(
    `SELECT m.product_id AS productId, m.branch_id AS branchId, ${day} AS day, SUM(${movementSignedQuantitySql('m')}) AS quantity,
       CASE WHEN m.reference_id LIKE 'revert:%' THEN CAST(substr(m.reference_id, 8) AS INTEGER) END AS reverts
     FROM inventory_movements m
     WHERE m.product_id IN (SELECT value FROM json_each(@products)) AND m.created_at >= @earliest AND +m.branch_id IN (SELECT value FROM json_each(@branches))
       AND ${day} > @earliest${withoutDatedCounts ? ' AND m.reason IS NOT @reason' : ''}
       AND NOT ${HELD_GOODS_SQL}
       AND NOT (m.movement_type = 'adjustment' AND (COALESCE(m.reason,'') LIKE '%) into this product --%' OR COALESCE(m.reason,'') LIKE '%) removed -- stock written off%' OR COALESCE(m.reason,'') LIKE '%[merge:%]%'))
     GROUP BY m.product_id, m.branch_id, ${day}, reverts`,
  ).all<StockMovedOnDay & { reverts: number | null }>({
    products: JSON.stringify(productIds), branches: JSON.stringify(branchIds), earliest, ...(withoutDatedCounts ? { reason: DATED_STOCK_COUNT_REASON } : {}),
  })
  const origins = new Map<number, { day: string; reverts: number | null; counted: number }>()
  for (let asked = rows.flatMap((row) => row.reverts ?? []); asked.length;) {
    const found = await db.prepare(
      `SELECT m.id, ${day} AS day, m.reason IS @reason AS counted, CASE WHEN m.reference_id LIKE 'revert:%' THEN CAST(substr(m.reference_id, 8) AS INTEGER) END AS reverts
       FROM inventory_movements m WHERE m.id IN (SELECT value FROM json_each(@ids))`,
    ).all<{ id: number; day: string; reverts: number | null; counted: number }>({ ids: JSON.stringify(asked), reason: DATED_STOCK_COUNT_REASON })
    for (const row of found) origins.set(Number(row.id), row)
    asked = found.flatMap((row) => (row.reverts != null && !origins.has(row.reverts) ? [row.reverts] : []))
  }
  return rows.flatMap((row) => {
    let origin = row.reverts == null ? undefined : origins.get(row.reverts)
    while (origin?.reverts != null && origins.has(origin.reverts)) origin = origins.get(origin.reverts)
    return origin?.counted && withoutDatedCounts ? [] : [{ productId: row.productId, branchId: row.branchId, day: origin?.day ?? row.day, quantity: row.quantity }]
  })
}
