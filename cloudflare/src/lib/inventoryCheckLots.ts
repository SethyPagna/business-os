// The received dates ("batches") one product holds at one branch, for a count typed per received date (ic_lot_counts). It is read ON DEMAND: only when a person opens the count
// popover of a row, one request for that one product, never for the page. Nothing in the answer is cost, supplier or price: a batch is its id, received date, expiry, the batch
// identity printed on it (lot code, batch number) and the sellable units it holds at THIS branch.
//
// The rows are the batches a counter counts: active batches that HOLD STOCK at the branch (quantity above 0; owner, 14 Nov: lists show only batches with stock). An empty batch is not listed,
// so "matches stock" can never write a zero line for it. The submission's guards (createInventoryCheckLotSubmission) re-check the same ids and branch inside their batch, and a stale figure
// is refused there (409), so a batch that emptied since the page was read cannot be counted against the figure it showed.
import type { D1Compat } from './db'
import { spreadTotal } from './countSpread'
import { getInventoryCheckAccess } from './inventoryCheckAccess'
import { getActionTier, type PermissionUser } from './permissions'
import { TILL_LOT_ORDER_SQL } from './productBatches'

export type InventoryCheckLot = { batchId: number; receivedAt: string | null; expiry: string | null; lotCode: string | null; batchNumber: number | null; quantity: number }
export type InventoryCheckLotsAnswer = { productId: number; branchId: number; lots: InventoryCheckLot[]; /** More batches than one count may carry exist; only the first `limit` are listed. */ more?: true }

export type LotRow = { id: number; received_at: string | null; expiry_date: string | null; lot_code: string | null; batch_number: number | null; quantity: number }

// The earliest expiry first (an undated batch last), then the oldest received: the order the shelf is counted in. The first index of product_batches
// (variant_product_id, expiry_date, received_at, id) serves the seek by product; each batch's branch row is a unique-index step (batch_id, branch_id).
// CROSS JOIN fixes the order of the loops (product first): without table statistics, which production does not have, the planner drove from the branch's whole stock list (every batch at the
// branch, 73,746 rows read on the harness world for one product) instead of from the product's few batches (20 rows).
const SHELF_ORDER_SQL = `(trim(COALESCE(pb.expiry_date,'')) = '') ASC, pb.expiry_date ASC, pb.received_at ASC, pb.id ASC`
export const INVENTORY_CHECK_LOTS_SQL = `SELECT pb.id AS id, pb.received_at AS received_at, pb.expiry_date AS expiry_date, pb.lot_code AS lot_code, pb.batch_number AS batch_number, bbs.quantity AS quantity
  FROM product_batches pb
  CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = @branchId
  WHERE pb.variant_product_id = @productId AND pb.is_active = 1 AND bbs.quantity > 0
  ORDER BY ${SHELF_ORDER_SQL}
  LIMIT @limit`
/** The stocked batches of SEVERAL products at one branch (@ids is a JSON array of product ids), in the same shelf order: what a refused incomplete count answers so the page can take the rows as they are now. */
export const INVENTORY_CHECK_LOTS_OF_PRODUCTS_SQL = `SELECT pb.variant_product_id AS product_id, pb.id AS id, pb.received_at AS received_at, pb.expiry_date AS expiry_date, pb.lot_code AS lot_code, pb.batch_number AS batch_number, bbs.quantity AS quantity
  FROM json_each(@ids) p
  CROSS JOIN product_batches pb ON pb.variant_product_id = p.value
  CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = @branchId
  WHERE pb.is_active = 1 AND bbs.quantity > 0
  ORDER BY pb.variant_product_id ASC, ${SHELF_ORDER_SQL}`

/** The same stocked batches in the TILL's order, oldest received first: what a count typed as one total is put on (lib/countSpread.ts). */
export const stockedDatesTillOrderStatement = (branchId: number, productIds: number[]): { sql: string; params: Record<string, unknown> } => ({
  sql: `SELECT pb.variant_product_id AS product_id, pb.id AS batch_id, pb.received_at AS received_at, pb.expiry_date AS expiry_date, pb.synthetic AS synthetic, bbs.quantity AS quantity
  FROM json_each(@ids) p
  CROSS JOIN product_batches pb ON pb.variant_product_id = p.value
  CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = @branchId
  WHERE pb.is_active = 1 AND bbs.quantity > 0
  ORDER BY pb.variant_product_id ASC, ${TILL_LOT_ORDER_SQL}`,
  params: { branchId, ids: JSON.stringify(productIds) } })

/**
 * True when the active received dates of a product cannot stand for its stock at the branch (@branchId): they do not add up to the branch quantity (units on no date, or dates above the branch;
 * tolerance @eps). `orAlso` is a further condition on the same walk of the dates (`bbs`, `pb`). A count typed date by date is then measured against a part of the product, so it may not be taken or set.
 */
export const datesCannotTellSql = (productId: string, orAlso?: string): string => `(SELECT abs(COALESCE((SELECT bs.quantity FROM branch_stock bs WHERE bs.product_id=${productId} AND bs.branch_id=@branchId),0)-COALESCE(SUM(bbs.quantity),0))>@eps${orAlso ? ` OR ${orAlso}` : ''}
  FROM product_batches pb CROSS JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id AND bbs.branch_id=@branchId WHERE pb.variant_product_id=${productId} AND pb.is_active=1)`

/** One batch row as the page reads it. */
export const lotOfRow = (row: LotRow): InventoryCheckLot => ({ batchId: Number(row.id), receivedAt: row.received_at ?? null, expiry: row.expiry_date ? row.expiry_date : null,
  lotCode: row.lot_code ? String(row.lot_code) : null, batchNumber: row.batch_number === null || row.batch_number === undefined ? null : Number(row.batch_number), quantity: finite(row.quantity) })
function finite(value: unknown): number { const number = Number(value); return Number.isFinite(number) ? number : 0 }

/** The viewer's fields decide what exists for them: no stock field, no received-date field or no view right means no list (the count is then one total, as it always was). */
export async function readInventoryCheckLots(db: Pick<D1Compat, 'prepare'>, user: PermissionUser, input: { productId: number; branchId: number; limit: number }): Promise<InventoryCheckLotsAnswer> {
  const access = getInventoryCheckAccess(user)
  const empty = { productId: input.productId, branchId: input.branchId, lots: [] }
  if (!access.canView || !access.fields.stock || !access.fields.received) return empty
  const rows = await db.prepare(INVENTORY_CHECK_LOTS_SQL).all<LotRow>({ productId: input.productId, branchId: input.branchId, limit: input.limit + 1 })
  const lots = rows.slice(0, input.limit).map(lotOfRow)
  return { ...empty, lots, ...(rows.length > input.limit ? { more: true as const } : {}) }
}

/** What a Set of one typed total would write now: the branch figure it is guarded by and the date lines, by the rule of the Set after an approval. */
export type InventoryCheckSetLine = { stock_now: number; batch_id: number; received_at: string | null; spread?: Array<{ batch_id: number; received_at: string | null; expiry_date: string | null; from: number; to: number }> }
export async function readInventoryCheckSetLine(db: D1Compat, user: PermissionUser, input: { productId: number; branchId: number; total: number }): Promise<{ productId: number; branchId: number; lots: never[]; set: InventoryCheckSetLine | null }> {
  const access = getInventoryCheckAccess(user), { productId, branchId, total } = input
  const answer = { productId, branchId, lots: [] as never[], set: null }
  if (!access.canView || !access.fields.stock || getActionTier(user, 'inventory', 'adjust') !== 'full') return answer
  const [stock, stocked] = await db.batch([
    { sql: `SELECT COALESCE(SUM(quantity),0) AS quantity FROM branch_stock WHERE product_id=@productId AND branch_id=@branchId`, params: { productId, branchId } },
    stockedDatesTillOrderStatement(branchId, [productId]),
  ])
  const now = finite((stock.results?.[0] as { quantity?: unknown } | undefined)?.quantity)
  const dates = (stocked.results ?? []) as Array<{ batch_id: number; received_at: string | null; expiry_date: string | null; synthetic: number; quantity: number }>
  const { lines, uncovered } = spreadTotal(dates.map((date) => ({ batchId: Number(date.batch_id), quantity: Number(date.quantity) })), now, total)
  const spread = uncovered ? [] : lines.map((line) => { const date = dates.find((candidate) => Number(candidate.batch_id) === line.batchId)!
    return { batch_id: line.batchId, received_at: date.received_at ?? null, expiry_date: date.expiry_date || null, from: line.from, to: line.to } })
  // The newest stocked date, in newestLotStatement's own order; that statement is run only when no date holds stock.
  let last: { batch_id: number; received_at: string | null } | null = [...dates].sort((a, b) => Number(a.synthetic) - Number(b.synthetic) || String(b.received_at ?? '').localeCompare(String(a.received_at ?? '')) || Number(b.batch_id) - Number(a.batch_id))[0] ?? null
  if (!dates.length) {
    const newest = newestLotStatement(branchId, [productId], '', false)
    last = await db.prepare(`SELECT b.id AS batch_id, b.received_at AS received_at FROM (${newest.sql}) n JOIN product_batches b ON b.id=n.id`).get<{ batch_id: number; received_at: string | null }>(newest.params) ?? null
  }
  const chosen = spread.length === 1 ? spread[0] : access.fields.received && spread.length ? spread[0] : last
  if (uncovered || !chosen) return answer
  return { ...answer, set: { stock_now: now, batch_id: Number(chosen.batch_id), received_at: access.fields.received ? chosen.received_at ?? null : null, ...(access.fields.received && spread.length ? { spread } : {}) } }
}

/**
 * The newest received date holding this branch's stock, one per product, for the lines that name no received date (a branch total, an older product-level count). A product counted by
 * received date never needs one, so it is left out. Only the first date of each product is returned.
 */
export const newestLotStatement = (branchId: number, productIds: number[], sessionId: string, dated: boolean): { sql: string; params: Record<string, unknown> } => ({
  sql: `SELECT product_id,id FROM (SELECT b.variant_product_id AS product_id,b.id,ROW_NUMBER() OVER (PARTITION BY b.variant_product_id ORDER BY
      EXISTS(SELECT 1 FROM branch_batch_stock s WHERE s.batch_id=b.id AND s.branch_id=@branchId AND s.quantity>0) DESC,
      EXISTS(SELECT 1 FROM branch_batch_stock s WHERE s.batch_id=b.id AND s.branch_id=@branchId) DESC,b.synthetic ASC,b.received_at DESC,b.id DESC) AS rn
    FROM product_batches b WHERE b.is_active=1 AND b.variant_product_id IN (SELECT value FROM json_each(@ids))${dated
      ? ' AND NOT EXISTS(SELECT 1 FROM inventory_check_lot_lines l WHERE l.session_id=@sessionId AND l.product_id=b.variant_product_id AND l.scope=\'lot\')' : ''}) WHERE rn=1`,
  params: { branchId, ids: JSON.stringify(productIds), ...(dated ? { sessionId } : {}) } })
