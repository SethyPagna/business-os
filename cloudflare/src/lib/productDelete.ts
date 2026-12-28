import { PRODUCT_WAS_TRANSFERRED_CODE, PRODUCT_WAS_TRANSFERRED_MESSAGE, transferredProductIds, assertProductsHaveNoStock, stockedProductIds, PRODUCT_HAS_STOCK_CODE, PRODUCT_HAS_STOCK_MESSAGE, productStockGuardStatement, OPEN_SALE_PRODUCTS_SQL, PRODUCT_IN_OPEN_SALE_CODE, PRODUCT_IN_OPEN_SALE_MESSAGE } from './productStockGuard'
import type { SessionUser } from './auth'
import { actorSnapshot } from './actorSnapshot'
import { roundMoney4 } from './moneyPrecision'
import type { getDb } from './db'

export const PRODUCT_REMOVE_ACTION_KIND = 'product.remove'
export const PRODUCT_REMOVE_MAX_SOURCE_BYTES = 384 * 1024
export const PRODUCT_REMOVE_MAX_LOTS = 1000
export const PRODUCT_REMOVE_MAX_REVIEW_LOTS = 10000
export const PRODUCT_REMOVE_MAX_REVIEW_SOURCE_BYTES = 16 * 1024 * 1024

export type ProductRemoveStatement = { sql: string; params?: Record<string, unknown> }

export type ProductRemovePlan = {
  version: 1
  product_id: number
  reason: string
  product: Record<string, unknown>
  branch_stock: Array<Record<string, unknown>>
  batches: Array<Record<string, unknown>>
  branch_batch_stock: Array<Record<string, unknown>>
  product_images: Array<Record<string, unknown>>
  child_links: Array<Record<string, unknown>>
  /** P3-L6 held (tagged) lots. Optional: absent in a plan written before
    * the tagged-stock kernel existed -- see legacyPlanDamagedLots(). */
  damaged_lots?: Array<Record<string, unknown>>
  source_bytes: number
  state_digest: string
}

export type ProductRemoveOperationRow = {
  operation_id: string
  actor_id: number
  requester_id: number
  source: 'direct' | 'conflict_review'
  request_id: string
  review_id: string | null
  action_ordinal: number | null
  product_id: number
  reason: string
  state_digest: string
  plan_digest: string
  plan_json: string
  status: 'reviewed' | 'blocked' | 'ready' | 'approval_pending' | 'undo_ready' | 'refused' | 'reversed'
  pending_action_id: number | null
  undo_snapshot_id: number | null
  action_history_id: number | null
  generation: number
  response_json: string | null
}

export type ProductRemoveReviewPlan = {
  product_id: number
  reason: string
  plan: ProductRemovePlan | null
  state_digest: string
  plan_digest: string
  detail_json: string
  blocked: { code: string; message: string } | null
}

export const PRODUCT_IN_STOCK_IN_MESSAGE = 'A stock-in in History can still be undone for this product. Undo it there first.'

export class ProductRemoveError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 409 | 413 = 409) {
    super(message)
    this.name = 'ProductRemoveError'
  }
}

// Worked out by triggers from the name and the other products of that name (migration 0261): a removal and its Undo change it
// by themselves, so a saved removal neither compares it nor writes it back.
const TRIGGER_OWNED_PRODUCT_COLUMNS = new Set(['is_grouped_cached'])

// A stock-in still holds a sold-out product only while its Undo could work: a line of units cannot be taken back from a
// product at zero, a line of none can. A stock-in already undone holds nothing: putting units on a removed product is refused.
function undoableStockInSql(product: string): string {
  return `EXISTS(SELECT 1 FROM stock_session_members sm JOIN stock_session_operations so ON so.id=sm.operation_id
    JOIN action_history ah ON ah.id=so.history_id WHERE sm.product_id=${product} AND ah.status='undoable'
    GROUP BY so.id HAVING MAX(sm.quantity)=0)`
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

async function sha256(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return `sha256-${[...new Uint8Array(digest)].map((part) => part.toString(16).padStart(2, '0')).join('')}`
}

function rows<T extends Record<string, unknown>>(value: T[]): T[] {
  return value.map((row) => ({ ...row }))
}

export async function prepareProductRemovePlan(
  db: ReturnType<typeof getDb>,
  productId: number,
  reason: string,
): Promise<ProductRemovePlan> {
  const product = await db.prepare('SELECT * FROM products WHERE id=@product').get<Record<string, unknown>>({ product: productId })
  if (!product) throw new ProductRemoveError('product_not_found', 'Product not found.', 404)
  if (Number(product.is_active) !== 1 || Number(product.is_group) === 1) {
    throw new ProductRemoveError('product_not_removable', 'Only an active non-group product can be removed.')
  }
  await assertProductsHaveNoStock(db, [productId])
  if ((await transferredProductIds(db, [productId])).length) {
    throw new ProductRemoveError(PRODUCT_WAS_TRANSFERRED_CODE, PRODUCT_WAS_TRANSFERRED_MESSAGE)
  }
  // One statement for what else the plan must know: a conflict review plans many products against a statement budget.
  const lotCount = await db.prepare(`SELECT COUNT(*) AS count, ${undoableStockInSql('@product')} AS stock_in,
      EXISTS(${OPEN_SALE_PRODUCTS_SQL} AND si.product_id=@product) AS open_sale
    FROM product_batches WHERE variant_product_id=@product`)
    .get<{ count: number; stock_in: number; open_sale: number }>({ product: productId })
  if (Number(lotCount?.stock_in)) throw new ProductRemoveError('product_in_stock_in', PRODUCT_IN_STOCK_IN_MESSAGE)
  if (Number(lotCount?.open_sale)) throw new ProductRemoveError(PRODUCT_IN_OPEN_SALE_CODE, PRODUCT_IN_OPEN_SALE_MESSAGE)
  if (Number(lotCount?.count) > PRODUCT_REMOVE_MAX_LOTS) {
    throw new ProductRemoveError('remove_graph_too_large', 'This product has too many received dates for one reversible removal.', 413)
  }
  const branchStock = rows(await db.prepare(`SELECT bs.id,bs.product_id,bs.branch_id,bs.quantity,bs.rfid_confirmed_qty,b.name AS branch_name
    FROM branch_stock bs LEFT JOIN branches b ON b.id=bs.branch_id WHERE bs.product_id=@product ORDER BY bs.id`)
    .all<Record<string, unknown>>({ product: productId }))
  const batches = rows(await db.prepare(`SELECT id,variant_product_id,batch_key,lot_code,expiry_date,received_at,is_active,notes,synthetic,
      created_at,updated_at,batch_number,supplier_id,supplier_name,payment_status,credit_due_date,unit_cost_usd,
      received_quantity,received_branch_id,received_cost_usd
    FROM product_batches WHERE variant_product_id=@product ORDER BY id`).all<Record<string, unknown>>({ product: productId }))
  const branchBatchStock = rows(await db.prepare(`SELECT bbs.id,bbs.batch_id,bbs.branch_id,bbs.quantity,bbs.created_at,bbs.updated_at
    FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
    WHERE pb.variant_product_id=@product ORDER BY bbs.id`).all<Record<string, unknown>>({ product: productId }))
  const productImages = rows(await db.prepare(`SELECT id,product_id,image_path,sort_order,created_at
    FROM product_images WHERE product_id=@product ORDER BY id`).all<Record<string, unknown>>({ product: productId }))
  const childLinks = rows(await db.prepare(`SELECT id,parent_id FROM products WHERE parent_id=@product ORDER BY id`)
    .all<Record<string, unknown>>({ product: productId }))
  // P3-L6: held (tagged) units are stock too -- they left branch_stock when
  // they were tagged and live on here. ALL rows are snapshotted, drained ones
  // included, because the graph guards assert an exact row set for this
  // product and a filtered snapshot could never match it after the delete.
  const damagedLots = rows(await db.prepare(`SELECT id,product_id,product_name,branch_id,batch_id,return_id,quantity,
      quantity_remaining,reason,condition_tag,source,unit_cost_usd,created_by_user_id,created_by_user_name,created_at,updated_at
    FROM damaged_stock_lots WHERE product_id=@product ORDER BY id`).all<Record<string, unknown>>({ product: productId }))
  const source = { product: { ...product }, branch_stock: branchStock, batches, branch_batch_stock: branchBatchStock,
    product_images: productImages, child_links: childLinks, damaged_lots: damagedLots }
  const sourceBytes = byteLength(source)
  if (sourceBytes > PRODUCT_REMOVE_MAX_SOURCE_BYTES) {
    throw new ProductRemoveError('remove_graph_too_large', 'This product graph is too large for one reversible removal.', 413)
  }
  return {
    version: 1, product_id: productId, reason, ...source, source_bytes: sourceBytes,
    state_digest: await sha256({ version: 1, product_id: productId, reason, source }),
  }
}

export async function prepareProductRemoveReviewPlans(
  db: ReturnType<typeof getDb>,
  removals: ReadonlyArray<{ product_id: number; reason: string }>,
): Promise<ProductRemoveReviewPlan[]> {
  if (!removals.length) return []
  const idsJson = JSON.stringify(removals.map((row) => row.product_id))
  const products = rows(await db.prepare(`SELECT p.* FROM products p
    JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=p.id ORDER BY p.id`)
    .all<Record<string, unknown>>({ ids: idsJson }))
  const lotCounts = rows(await db.prepare(`SELECT pb.variant_product_id AS product_id,COUNT(*) AS lot_count
    FROM product_batches pb JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=pb.variant_product_id
    GROUP BY pb.variant_product_id ORDER BY pb.variant_product_id`).all<Record<string, unknown>>({ ids: idsJson }))
  const stockedIds = new Set(await stockedProductIds(db, removals.map(row => row.product_id)))
  const transferredIds = new Set(await transferredProductIds(db, removals.map(row => row.product_id)))
  const productById = new Map(products.map((row) => [Number(row.id), row]))
  const lotsById = new Map(lotCounts.map((row) => [Number(row.product_id), Number(row.lot_count) || 0]))
  const blocked = new Map<number, { code: string; message: string }>()
  const allowedIds: number[] = []
  let retainedLots = 0
  for (const removal of removals) {
    const product = productById.get(removal.product_id)
    const lotCount = lotsById.get(removal.product_id) || 0
    if (!product) blocked.set(removal.product_id, { code: 'product_not_found', message: 'Product not found.' })
    else if (Number(product.is_active) !== 1 || Number(product.is_group) === 1) {
      blocked.set(removal.product_id, { code: 'product_not_removable', message: 'Only an active non-group product can be removed.' })
    } else if (stockedIds.has(removal.product_id)) {
      blocked.set(removal.product_id, { code: PRODUCT_HAS_STOCK_CODE, message: PRODUCT_HAS_STOCK_MESSAGE })
    } else if (transferredIds.has(removal.product_id)) {
      blocked.set(removal.product_id, { code: PRODUCT_WAS_TRANSFERRED_CODE, message: PRODUCT_WAS_TRANSFERRED_MESSAGE })
    } else if (lotCount > PRODUCT_REMOVE_MAX_LOTS) {
      blocked.set(removal.product_id, { code: 'remove_graph_too_large', message: 'This product has too many received dates for one reversible removal.' })
    } else if (retainedLots + lotCount > PRODUCT_REMOVE_MAX_REVIEW_LOTS) {
      blocked.set(removal.product_id, { code: 'remove_review_too_large', message: 'This removal exceeds the bounded receipt detail for one review.' })
    } else {
      retainedLots += lotCount
      allowedIds.push(removal.product_id)
    }
  }
  const allowedJson = JSON.stringify(allowedIds)
  const branchStock = rows(await db.prepare(`SELECT bs.id,bs.product_id,bs.branch_id,bs.quantity,bs.rfid_confirmed_qty,b.name AS branch_name
    FROM branch_stock bs LEFT JOIN branches b ON b.id=bs.branch_id
    JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=bs.product_id ORDER BY bs.product_id,bs.id`)
    .all<Record<string, unknown>>({ ids: allowedJson }))
  const batches = rows(await db.prepare(`SELECT pb.* FROM product_batches pb
    JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=pb.variant_product_id ORDER BY pb.variant_product_id,pb.id`)
    .all<Record<string, unknown>>({ ids: allowedJson }))
  const branchBatchStock = rows(await db.prepare(`SELECT bbs.*,pb.variant_product_id AS product_id FROM branch_batch_stock bbs
    JOIN product_batches pb ON pb.id=bbs.batch_id JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=pb.variant_product_id
    ORDER BY pb.variant_product_id,bbs.id`).all<Record<string, unknown>>({ ids: allowedJson }))
  const productImages = rows(await db.prepare(`SELECT pi.* FROM product_images pi
    JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=pi.product_id ORDER BY pi.product_id,pi.id`)
    .all<Record<string, unknown>>({ ids: allowedJson }))
  const childLinks = rows(await db.prepare(`SELECT child.id,child.parent_id FROM products child
    JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=child.parent_id ORDER BY child.parent_id,child.id`)
    .all<Record<string, unknown>>({ ids: allowedJson }))
  const damagedLots = rows(await db.prepare(`SELECT dsl.* FROM damaged_stock_lots dsl
    JOIN json_each(@ids) selected ON CAST(selected.value AS INTEGER)=dsl.product_id ORDER BY dsl.product_id,dsl.id`)
    .all<Record<string, unknown>>({ ids: allowedJson }))
  let retainedBytes = 0
  const results: ProductRemoveReviewPlan[] = []
  for (const removal of removals) {
    let blocker = blocked.get(removal.product_id) || null
    const product = productById.get(removal.product_id)
    let plan: ProductRemovePlan | null = null
    if (!blocker && product) {
      const source = {
        product: { ...product },
        branch_stock: branchStock.filter((row) => Number(row.product_id) === removal.product_id),
        batches: batches.filter((row) => Number(row.variant_product_id) === removal.product_id),
        branch_batch_stock: branchBatchStock.filter((row) => Number(row.product_id) === removal.product_id)
          .map(({ product_id: _productId, ...row }) => row),
        product_images: productImages.filter((row) => Number(row.product_id) === removal.product_id),
        child_links: childLinks.filter((row) => Number(row.parent_id) === removal.product_id),
        damaged_lots: damagedLots.filter((row) => Number(row.product_id) === removal.product_id),
      }
      const sourceBytes = byteLength(source)
      if (sourceBytes > PRODUCT_REMOVE_MAX_SOURCE_BYTES || retainedBytes + sourceBytes > PRODUCT_REMOVE_MAX_REVIEW_SOURCE_BYTES) {
        blocker = { code: sourceBytes > PRODUCT_REMOVE_MAX_SOURCE_BYTES ? 'remove_graph_too_large' : 'remove_review_too_large',
          message: sourceBytes > PRODUCT_REMOVE_MAX_SOURCE_BYTES
            ? 'This product graph is too large for one reversible removal.'
            : 'This removal exceeds the bounded source detail for one review.' }
      } else {
        retainedBytes += sourceBytes
        plan = { version: 1, product_id: removal.product_id, reason: removal.reason, ...source, source_bytes: sourceBytes,
          state_digest: await sha256({ version: 1, product_id: removal.product_id, reason: removal.reason, source }) }
      }
    }
    const detail = plan
      ? { product_id: removal.product_id, reason: removal.reason, product: plan.product, branch_stock: plan.branch_stock,
          batches: plan.batches, branch_batch_stock: plan.branch_batch_stock, product_images: plan.product_images,
          child_links: plan.child_links, damaged_lots: plan.damaged_lots, source_bytes: plan.source_bytes, blocked: null }
      : { product_id: removal.product_id, reason: removal.reason,
          product: product ? { id: product.id, name: product.name, barcode: product.barcode, is_active: product.is_active, is_group: product.is_group } : null,
          branch_stock: [], batches: [], branch_batch_stock: [], product_images: [], child_links: [], damaged_lots: [],
          source_bytes: 0, blocked: blocker }
    const stateDigest = plan?.state_digest || await sha256({ version: 1, removal, blocker, product: detail.product })
    const planDigest = await sha256(plan || detail)
    results.push({ product_id: removal.product_id, reason: removal.reason, plan, state_digest: stateDigest,
      plan_digest: planDigest, detail_json: JSON.stringify(detail), blocked: blocker })
  }
  return results
}

function identifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error('Unsafe database column in product removal snapshot.')
  return `"${value}"`
}

// The four cost columns of a product row. A snapshot taken before the 4-place rule can hold a cost over 4 places; undo restores it rounded
// (restoreProductStatement, nearest, half away from zero) and 0313 rounds the live row with HALF_UP_4DP, which differs from that on a near-tie double,
// so the guards accept the saved figure or its 4-place form by either rule.
const PRODUCT_COST_FIELDS = ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr']
const roundCost = (value: number): number | null => (Number.isFinite(value) ? roundMoney4(value) : null)
// Identical to halfUp4dpJs in lib/catalogCostRecompute.ts (the JS twin of 0313's HALF_UP_4DP); pinned by scripts/test-half-up-4dp-js-twin-native.cjs.
function halfUp4dpJs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const scaled = value * 10000.0000000000036
  if (!(Math.abs(scaled) < 9.2e18)) return null
  const units = scaled < 0 ? -Math.trunc(-scaled + 0.5) : Math.trunc(scaled + 0.5)
  return units / 10000 + 0
}
const halfCost = (value: number): number | null => halfUp4dpJs(value)
const isLongCost = (value: number): boolean => roundCost(value) !== value || halfCost(value) !== value
function roundedProductCosts(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([field, value]) => [field, PRODUCT_COST_FIELDS.includes(field) && typeof value === 'number' ? roundCost(value) : value]))
}
function halfUpProductCosts(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([field, value]) => [field, PRODUCT_COST_FIELDS.includes(field) && typeof value === 'number' ? halfCost(value) : value]))
}

function exactObjectSql(alias: string, object: Record<string, unknown>, parameter: string, roundedParameter?: string, halfParameter?: string): string {
  const fields = Object.keys(object)
  if (!fields.length) return '0'
  return fields.map((field) => {
    const exact = `${alias}.${identifier(field)} IS json_extract(@${parameter},'$.${field}')`
    const value = object[field]
    return roundedParameter && halfParameter && PRODUCT_COST_FIELDS.includes(field) && typeof value === 'number' && isLongCost(value)
      ? `(${exact} OR ${alias}.${identifier(field)} IS json_extract(@${roundedParameter},'$.${field}') OR ${alias}.${identifier(field)} IS json_extract(@${halfParameter},'$.${field}'))` : exact
  }).join('\n        AND ')
}

// The two lot cost columns. A lot saved before the 4-place rule can hold a cost over 4 places and 0313 rounds the live row, so the lot guard
// accepts the saved figure or its 4-place form. Every other lot column stays exact.
const LOT_COST_FIELDS = ['unit_cost_usd', 'received_cost_usd']
const ROUNDED_KEY = '__r4'
const HALF_UP_KEY = '__h4'
function lotRowsWithRoundedTwin(rows: Array<Record<string, unknown>>): { rows: Array<Record<string, unknown>>; roundedFields: string[] } {
  const isLong = (row: Record<string, unknown>, field: string) => typeof row[field] === 'number' && isLongCost(row[field] as number)
  const roundedFields = LOT_COST_FIELDS.filter((field) => rows.some((row) => isLong(row, field)))
  if (!roundedFields.length) return { rows, roundedFields }
  return { roundedFields, rows: rows.map((row) => {
    const long = roundedFields.filter((field) => isLong(row, field))
    const twin = Object.fromEntries(long.map((field) => [field, roundCost(row[field] as number)]))
    const half = Object.fromEntries(long.map((field) => [field, halfCost(row[field] as number)]))
    return long.length ? { ...row, [ROUNDED_KEY]: twin, [HALF_UP_KEY]: half } : row
  }) }
}

function exactRowsSql(args: {
  table: string
  alias: string
  scope: string
  rows: Array<Record<string, unknown>>
  parameter: string
  identity: string[]
  roundedFields?: string[]
}): string {
  const columns = args.rows[0] ? Object.keys(args.rows[0]).filter((field) => field !== 'branch_name') : args.identity
  const matches = columns.map((field) => {
    const exact = `${args.alias}.${identifier(field)} IS json_extract(expected.value,'$.${field}')`
    return args.roundedFields?.includes(field)
      ? `(${exact} OR (json_type(expected.value,'$.${ROUNDED_KEY}.${field}') IS NOT NULL AND ${args.alias}.${identifier(field)} IS json_extract(expected.value,'$.${ROUNDED_KEY}.${field}'))
              OR (json_type(expected.value,'$.${HALF_UP_KEY}.${field}') IS NOT NULL AND ${args.alias}.${identifier(field)} IS json_extract(expected.value,'$.${HALF_UP_KEY}.${field}')))` : exact
  }).join('\n              AND ')
  return `(SELECT COUNT(*) FROM ${args.table} ${args.alias} WHERE ${args.scope})=json_array_length(json(@${args.parameter}))
      AND NOT EXISTS (SELECT 1 FROM json_each(json(@${args.parameter})) expected WHERE NOT EXISTS (
        SELECT 1 FROM ${args.table} ${args.alias} WHERE ${args.scope}${matches ? `\n              AND ${matches}` : ''}
      ))`
}

/** The recorded cost of the one lot that holds a branch's whole sellable quantity, else null.
  *
  * A branch spread over several lots, or over a lot with no recorded cost, has no single honest unit
  * cost: the movement then stores NULL (unknown) rather than a blend or the catalog cost. */
function singleLotUnitCostUsd(plan: ProductRemovePlan, branchRow: Record<string, unknown>): number | null {
  const held = plan.branch_batch_stock.filter((row) => Number(row.branch_id) === Number(branchRow.branch_id) && Number(row.quantity) > 0)
  if (held.length !== 1 || Math.abs(Number(held[0].quantity) - Number(branchRow.quantity)) > 1e-6) return null
  const lot = plan.batches.find((row) => Number(row.id) === Number(held[0].batch_id))
  return lot?.unit_cost_usd == null || !Number.isFinite(Number(lot.unit_cost_usd)) ? null : Number(lot.unit_cost_usd)
}

/** The held lots a plan governs, or null when the plan predates P3-L6.
  *
  * null is NOT the same as []. A legacy plan never snapshotted these rows, so
  * it must not guard them (a product with return-sourced lots would fail an
  * exact-set guard expecting none), must not zero them on apply (nothing
  * could restore them), and must not touch them on undo. It keeps exactly
  * the behaviour it had when it was written. */
function legacyPlanDamagedLots(plan: ProductRemovePlan): Array<Record<string, unknown>> | null {
  return Array.isArray(plan.damaged_lots) ? plan.damaged_lots : null
}

/**
 * P3-losses-writeoff (Sep 15 2026), owner ruling: "if remove directly it also
 * counts toward losses. as cost price no selling price means loss." Deleting a
 * product with OPEN held (tagged) lots destroys those units exactly as
 * finally as a tagged row's own "Remove entirely" (damagedLotActions.ts
 * planDisposeTagged) does -- the held quantity_remaining is zeroed and never
 * comes back on its own. It must be booked as a loss the same way: one
 * write_off row per lot, at the lot's own stamped cost, carrying its batch_id
 * so removalLosses.ts can value it.
 *
 * This intentionally does NOT touch branch_stock's write-off (the sellable
 * units) -- those are a separate, already-booked loss (see the INSERT this
 * sits beside in productRemoveApplyStatements/productRemoveReplayStatements).
 * A lot with quantity_remaining already at 0 (previously disposed, or a
 * legacy plan) contributes no row -- nothing left to destroy twice.
 */
function damagedLotWriteOffStatements(args: {
  plan: ProductRemovePlan
  movementType: 'write_off' | 'add'
  referenceId: string
  reason: string
  stamp: string
  userId: number | string
  userName: string | null
}): ProductRemoveStatement[] {
  const lots = legacyPlanDamagedLots(args.plan) || []
  return lots
    .filter((row) => Number(row.quantity_remaining) > 0)
    .map((row) => {
      const quantity = Number(row.quantity_remaining)
      const unitCostUsd = row.unit_cost_usd != null ? Number(row.unit_cost_usd) : null
      return {
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, movement_type, quantity,
          unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, created_at, batch_id)
          VALUES (@productId, @productName, @branchId, @movementType, @quantity,
            @unitCostUsd, NULL, @totalCostUsd, NULL, @reason, @referenceId, @userId, @userName, @stamp, @batchId)`,
        params: {
          productId: args.plan.product_id,
          productName: (args.plan.product.name as string) ?? null,
          branchId: row.branch_id != null ? Number(row.branch_id) : null,
          movementType: args.movementType,
          quantity,
          unitCostUsd,
          totalCostUsd: unitCostUsd != null ? unitCostUsd * quantity : null,
          reason: args.reason,
          referenceId: args.referenceId,
          userId: args.userId,
          userName: args.userName,
          stamp: args.stamp,
          batchId: row.batch_id != null ? Number(row.batch_id) : null,
        },
      }
    })
}

/**
 * The shared reference_id every write_off row from ONE apply/redo of a
 * product removal carries -- both the branch_stock write-off and the held-lot
 * write-off(s), so a SINGLE undo counter (reference_id 'revert:' + this
 * string) excludes all of them together in removalLosses.ts, the same
 * numeric-id 'revert:<id>' scheme stockRevert.ts uses, generalized to a
 * string because this operation can write more than one row per transition.
 * Keyed by generation (0 = the initial apply; redo's nextGeneration after
 * that) so a later re-delete after an undo is a FRESH, uncounted loss again.
 */
function productRemoveWriteOffReferenceId(operationId: string, generation: number): string {
  return `product_remove:${operationId}:${generation}`
}

function expectedDeletedPlan(plan: ProductRemovePlan, transitionStamp: string): ProductRemovePlan {
  const damagedLots = legacyPlanDamagedLots(plan)
  return {
    ...plan,
    product: { ...plan.product, is_active: 0, stock_quantity: 0, rfid_confirmed_qty: 0, updated_at: transitionStamp },
    branch_stock: plan.branch_stock.map((row) => ({ ...row, quantity: 0, rfid_confirmed_qty: 0 })),
    batches: plan.batches.map((row) => ({ ...row, is_active: 0, updated_at: transitionStamp })),
    branch_batch_stock: plan.branch_batch_stock.map((row) => ({ ...row, quantity: 0, updated_at: transitionStamp })),
    ...(damagedLots
      ? { damaged_lots: damagedLots.map((row) => ({ ...row, quantity_remaining: 0, updated_at: transitionStamp })) }
      : {}),
  }
}

export function productRemoveGraphGuards(
  plan: ProductRemovePlan,
  expected: 'source' | 'deleted',
  transitionStamp?: string,
): ProductRemoveStatement[] {
  const snapshot = expected === 'source' ? plan : expectedDeletedPlan(plan, String(transitionStamp || ''))
  const damagedLots = legacyPlanDamagedLots(snapshot)
  const productColumns = Object.keys(snapshot.product).filter((field) => !TRIGGER_OWNED_PRODUCT_COLUMNS.has(field))
  if (!productColumns.length) throw new Error('Product removal snapshot is missing the product row.')
  const productGuards: ProductRemoveStatement[] = []
  for (let offset = 0; offset < productColumns.length; offset += 32) {
    const selected = Object.fromEntries(productColumns.slice(offset, offset + 32).map((field) => [field, snapshot.product[field]]))
    productGuards.push({
      sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM products p WHERE p.id=@product
        AND ${exactObjectSql('p', selected, 'productJson', 'productRoundedJson', 'productHalfJson')})
        THEN 1 ELSE json_extract('', '$') END AS product_remove_product_guard`,
      // The rounded twin is bound only when some saved cost is over 4 places (the SQL names it only then), so a plan without one binds exactly what it always did.
      params: { product: plan.product_id, productJson: JSON.stringify(selected), ...(JSON.stringify(roundedProductCosts(selected)) !== JSON.stringify(selected) || JSON.stringify(halfUpProductCosts(selected)) !== JSON.stringify(selected)
        ? { productRoundedJson: JSON.stringify(roundedProductCosts(selected)), productHalfJson: JSON.stringify(halfUpProductCosts(selected)) } : {}) },
    })
  }
  const lots = lotRowsWithRoundedTwin(snapshot.batches)
  const rowGuards: Array<Parameters<typeof exactRowsSql>[0] & { bound?: Array<Record<string, unknown>> }> = [
    { table: 'branch_stock', alias: 'bs', scope: 'bs.product_id=@product', rows: snapshot.branch_stock,
      parameter: 'rowsJson', identity: ['id', 'product_id', 'branch_id', 'quantity', 'rfid_confirmed_qty'] },
    { table: 'product_batches', alias: 'pb', scope: 'pb.variant_product_id=@product', rows: snapshot.batches,
      parameter: 'rowsJson', identity: ['id'], roundedFields: lots.roundedFields, bound: lots.rows },
    { table: 'branch_batch_stock', alias: 'bbs', scope: 'bbs.batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=@product)',
      rows: snapshot.branch_batch_stock, parameter: 'rowsJson', identity: ['id'] },
    { table: 'product_images', alias: 'pi', scope: 'pi.product_id=@product', rows: snapshot.product_images,
      parameter: 'rowsJson', identity: ['id'] },
    { table: 'products', alias: 'child', scope: 'child.parent_id=@product', rows: snapshot.child_links,
      parameter: 'rowsJson', identity: ['id', 'parent_id'] },
    ...(damagedLots
      ? [{ table: 'damaged_stock_lots', alias: 'dsl', scope: 'dsl.product_id=@product', rows: damagedLots,
          parameter: 'rowsJson', identity: ['id'] }]
      : []),
  ]
  return [...productGuards, ...rowGuards.map((guard) => ({
    sql: `SELECT CASE WHEN ${exactRowsSql(guard)}
      THEN 1 ELSE json_extract('', '$') END AS product_remove_graph_guard`,
    params: { product: plan.product_id, rowsJson: JSON.stringify(guard.bound ?? guard.rows) },
  }))]
}

export async function productRemovePlanDigest(plan: ProductRemovePlan): Promise<string> {
  return sha256(plan)
}

export function parseProductRemovePlan(value: unknown): ProductRemovePlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProductRemoveError('invalid_remove_plan', 'Invalid saved product removal plan.')
  const plan = value as ProductRemovePlan
  if (plan.version !== 1 || !Number.isSafeInteger(Number(plan.product_id)) || Number(plan.product_id) <= 0
    || typeof plan.reason !== 'string' || !plan.reason.trim() || plan.reason.length > 500
    || !plan.product || typeof plan.product !== 'object' || Array.isArray(plan.product)
    || !Array.isArray(plan.branch_stock) || !Array.isArray(plan.batches) || !Array.isArray(plan.branch_batch_stock)
    || !Array.isArray(plan.product_images) || !Array.isArray(plan.child_links)
    || (plan.damaged_lots !== undefined && !Array.isArray(plan.damaged_lots))
    || !Number.isSafeInteger(Number(plan.source_bytes)) || Number(plan.source_bytes) < 0
    || typeof plan.state_digest !== 'string' || !plan.state_digest) {
    throw new ProductRemoveError('invalid_remove_plan', 'Invalid saved product removal plan.')
  }
  return plan
}

export function parseProductRemovePendingPointer(value: unknown): { operation_id: string; plan_digest: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const pointer = value as Record<string, unknown>
  if (Object.keys(pointer).sort().join(',') !== 'kind,operation_id,plan_digest'
    || pointer.kind !== 'product.remove.pending'
    || typeof pointer.operation_id !== 'string' || !pointer.operation_id
    || typeof pointer.plan_digest !== 'string' || !pointer.plan_digest) return null
  return { operation_id: pointer.operation_id, plan_digest: pointer.plan_digest }
}

export function productRemoveQueueStatements(args: {
  plan: ProductRemovePlan
  operationId: string
  requestId: string
  user: SessionUser
  planDigest: string
}): ProductRemoveStatement[] {
  const userName = actorSnapshot(args.user)
  const payload = JSON.stringify({ kind: 'product.remove.pending', operation_id: args.operationId, plan_digest: args.planDigest })
  return [productStockGuardStatement([args.plan.product_id]), ...productRemoveGraphGuards(args.plan, 'source'), {
    sql: `INSERT INTO product_remove_operations(operation_id,actor_id,requester_id,source,request_id,product_id,reason,
      state_digest,plan_digest,plan_json,status)
      VALUES(@operation,@actor,@actor,'direct',@request,@product,@reason,@stateDigest,@planDigest,@plan,'approval_pending')`,
    params: { operation: args.operationId, actor: args.user.id, request: args.requestId, product: args.plan.product_id,
      reason: args.plan.reason, stateDigest: args.plan.state_digest, planDigest: args.planDigest, plan: JSON.stringify(args.plan) },
  }, {
    sql: `INSERT INTO pending_actions(section,action_type,entity_type,entity_id,payload_json,summary,status,requested_by,requested_by_name)
      VALUES('products','delete','product',@product,@payload,@summary,'open',@actor,@actorName)`,
    params: { product: args.plan.product_id, payload, summary: `Remove product #${args.plan.product_id}: ${String(args.plan.product.name || "")} — ${args.plan.reason}`,
      actor: args.user.id, actorName: userName },
  }, {
    sql: `UPDATE product_remove_operations SET pending_action_id=last_insert_rowid(),updated_at=CURRENT_TIMESTAMP
      WHERE operation_id=@operation AND status='approval_pending' AND pending_action_id IS NULL`,
    params: { operation: args.operationId },
  }]
}

export function productRemoveReviewQueueStatements(args: {
  operation: ProductRemoveOperationRow
  plan: ProductRemovePlan
  user: SessionUser
}): ProductRemoveStatement[] {
  const pointer = JSON.stringify({ kind: 'product.remove.pending', operation_id: args.operation.operation_id,
    plan_digest: args.operation.plan_digest })
  return [productStockGuardStatement([args.plan.product_id]), ...productRemoveGraphGuards(args.plan, 'source'), {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_remove_operations WHERE operation_id=@operation
      AND actor_id=@actor AND requester_id=@actor AND source='conflict_review' AND review_id=@review
      AND action_ordinal=@ordinal AND product_id=@product AND plan_digest=@planDigest AND status='ready'
      AND pending_action_id IS NULL AND generation=0)
      THEN 1 ELSE json_extract('', '$') END AS product_remove_review_queue_guard`,
    params: { operation: args.operation.operation_id, actor: args.operation.actor_id, review: args.operation.review_id,
      ordinal: args.operation.action_ordinal, product: args.operation.product_id, planDigest: args.operation.plan_digest },
  }, {
    sql: `INSERT INTO pending_actions(section,action_type,entity_type,entity_id,payload_json,summary,status,requested_by,requested_by_name)
      VALUES('products','delete','product',@product,@payload,@summary,'open',@actor,@actorName)`,
    params: { product: args.operation.product_id, payload: pointer, summary: `Remove product #${args.operation.product_id}: ${String(args.plan.product.name || "")} — ${args.plan.reason}`,
      actor: args.user.id, actorName: actorSnapshot(args.user) },
  }, {
    sql: `UPDATE product_remove_operations SET status='approval_pending',pending_action_id=last_insert_rowid(),updated_at=CURRENT_TIMESTAMP
      WHERE operation_id=@operation AND status='ready' AND pending_action_id IS NULL`,
    params: { operation: args.operation.operation_id },
  }, {
    sql: `UPDATE product_conflict_action_reviews SET status='approval_pending',updated_at=CURRENT_TIMESTAMP
      WHERE id=@review AND actor_id=@actor AND status IN ('finalized','running','interrupted','approval_pending')`,
    params: { review: args.operation.review_id, actor: args.operation.actor_id },
  }]
}

export function productRemoveApplyStatements(args: {
  plan: ProductRemovePlan
  operationId: string
  source: 'direct' | 'conflict_review'
  requestId: string
  reviewId?: string | null
  actionOrdinal?: number | null
  user: SessionUser
  transitionStamp: string
  planDigest: string
  pendingActionId?: number | null
  receiptActorId?: number
  requesterId?: number
}): ProductRemoveStatement[] {
  const { plan } = args
  const userName = actorSnapshot(args.user)
  const receiptActorId = args.receiptActorId ?? args.user.id
  const requesterId = args.requesterId ?? receiptActorId
  const pointer = JSON.stringify({ applier: PRODUCT_REMOVE_ACTION_KIND, operation_id: args.operationId, generation: 0 })
  const snapshot = JSON.stringify({ version: 1, operation_id: args.operationId, generation: 0, transition_stamp: args.transitionStamp, plan })
  const details = JSON.stringify({ operation_id: args.operationId, reason: plan.reason, source: args.source })
  return [productStockGuardStatement([plan.product_id]), {
    sql: `INSERT INTO product_remove_operations(operation_id,actor_id,requester_id,source,request_id,review_id,action_ordinal,
      product_id,reason,state_digest,plan_digest,plan_json,status,pending_action_id)
      VALUES(@operation,@actor,@requester,@source,@request,@review,@ordinal,@product,@reason,@stateDigest,@planDigest,@plan,'ready',@pending)
      ON CONFLICT(actor_id,source,request_id) DO NOTHING`,
    params: { operation: args.operationId, actor: receiptActorId, requester: requesterId, source: args.source, request: args.requestId,
      review: args.reviewId ?? null, ordinal: args.actionOrdinal ?? null, product: plan.product_id, reason: plan.reason,
      stateDigest: plan.state_digest, planDigest: args.planDigest, plan: JSON.stringify(plan), pending: args.pendingActionId ?? null },
  }, {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_remove_operations
      WHERE operation_id=@operation AND actor_id=@actor AND source=@source AND request_id=@request
        AND product_id=@product AND state_digest=@stateDigest AND plan_digest=@planDigest AND status='ready' AND generation=0
        AND ((@review IS NULL AND review_id IS NULL) OR review_id=@review)
        AND ((@pending IS NULL AND pending_action_id IS NULL) OR pending_action_id=@pending))
      AND (@pending IS NULL OR EXISTS(SELECT 1 FROM pending_actions WHERE id=@pending AND status='open'))
      AND NOT ${undoableStockInSql('@product')}
      AND NOT EXISTS(${OPEN_SALE_PRODUCTS_SQL} AND si.product_id=@product)
      THEN 1 ELSE json_extract('', '$') END AS product_remove_receipt_guard`,
    params: { operation: args.operationId, actor: receiptActorId, source: args.source, request: args.requestId,
      product: plan.product_id, stateDigest: plan.state_digest, planDigest: args.planDigest,
      review: args.reviewId ?? null, pending: args.pendingActionId ?? null },
  }, ...productRemoveGraphGuards(plan, 'source'), {
    sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name)
      VALUES(@kind,'applied',@payload,@actor,@actorName)`,
    params: { kind: PRODUCT_REMOVE_ACTION_KIND, payload: snapshot, actor: args.user.id, actorName: userName },
  }, {
    sql: `UPDATE product_remove_operations SET undo_snapshot_id=last_insert_rowid() WHERE operation_id=@operation AND status='ready'`,
    params: { operation: args.operationId },
  }, {
    sql: `INSERT INTO action_history(scope,entity,entity_id,label,undo_label,redo_label,reversible,status,undo_payload,redo_payload,
      created_by_id,created_by_name)
      VALUES('products','product',@product,@label,'Restore removed product','Remove product again',1,'undoable',@pointer,@pointer,@actor,@actorName)`,
    params: { product: String(plan.product_id), label: `Removed product ${String(plan.product.name || `#${plan.product_id}`)}`,
      pointer, actor: args.user.id, actorName: userName },
  }, {
    sql: `UPDATE product_remove_operations SET action_history_id=last_insert_rowid() WHERE operation_id=@operation AND status='ready'`,
    params: { operation: args.operationId },
  }, {
    sql: `UPDATE products SET is_active=0,stock_quantity=0,rfid_confirmed_qty=0,updated_at=@stamp WHERE id=@product`,
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, {
    sql: `UPDATE branch_stock SET rfid_confirmed_qty=0 WHERE product_id=@product`,
    params: { product: plan.product_id },
  }, {
    sql: `UPDATE product_batches SET is_active=0,updated_at=@stamp WHERE variant_product_id=@product`,
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, {
    sql: `UPDATE branch_batch_stock SET updated_at=@stamp WHERE batch_id IN
      (SELECT id FROM product_batches WHERE variant_product_id=@product)`,
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, {
    sql: `UPDATE damaged_stock_lots SET updated_at=@stamp WHERE product_id=@product`,
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, {
    sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
      VALUES(@actor,@actorName,'delete','product',@product,@details,'products',@product,@details)`,
    params: { actor: args.user.id, actorName: userName, product: String(plan.product_id), details },
  }, ...(args.pendingActionId ? [{
    sql: `UPDATE pending_actions SET status='approved',reviewed_by=@actor,reviewed_by_name=@actorName,
      reviewed_at=@stamp,updated_at=@stamp WHERE id=@pending AND status='open'`,
    params: { actor: args.user.id, actorName: userName, stamp: args.transitionStamp, pending: args.pendingActionId },
  }] : []), {
    sql: `UPDATE product_remove_operations SET status='undo_ready',generation=0,
      last_transition_request_id=@request,last_transition_direction='apply',last_transition_from_generation=0,
      last_transition_to_generation=0,response_json=json_object('success',json('true'),'operation_id',@operation,
        'product_id',@product,'status','undo_ready','action_history_id',action_history_id,'generation',0),updated_at=@stamp
      WHERE operation_id=@operation AND status='ready' AND undo_snapshot_id IS NOT NULL AND action_history_id IS NOT NULL`,
    params: { request: args.requestId, operation: args.operationId, product: plan.product_id, stamp: args.transitionStamp },
  }, ...(args.reviewId ? [{
    sql: `UPDATE product_conflict_action_reviews SET status=CASE
      WHEN EXISTS(SELECT 1 FROM product_remove_operations WHERE review_id=@review AND status='reversed')
        OR EXISTS(SELECT 1 FROM product_conflict_action_groups WHERE review_id=@review AND status='reversed')
        OR EXISTS(SELECT 1 FROM product_conflict_action_group_members WHERE review_id=@review AND status='reversed') THEN 'interrupted'
      WHEN EXISTS(SELECT 1 FROM product_remove_operations WHERE review_id=@review AND status='approval_pending') THEN 'approval_pending'
      WHEN NOT EXISTS(SELECT 1 FROM product_remove_operations WHERE review_id=@review AND status IN ('reviewed','ready'))
        AND NOT EXISTS(SELECT 1 FROM product_conflict_action_groups WHERE review_id=@review AND status IN ('actionable','ready','running','partial'))
        AND NOT EXISTS(SELECT 1 FROM product_conflict_action_group_members WHERE review_id=@review AND status IN ('planned','history_pending'))
        THEN 'completed' ELSE 'running' END,updated_at=@stamp
      WHERE id=@review AND actor_id=@owner`,
    params: { review: args.reviewId, owner: receiptActorId, stamp: args.transitionStamp },
  }] : [])]
}

export function productRemoveApprovalStatements(args: {
  operation: ProductRemoveOperationRow
  plan: ProductRemovePlan
  pendingActionId: number
  reviewer: SessionUser
  transitionStamp: string
}): ProductRemoveStatement[] {
  return [{
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_remove_operations
      WHERE operation_id=@operation AND actor_id=@actor AND requester_id=@requester
        AND source=@source AND request_id=@request AND product_id=@product AND plan_digest=@planDigest
        AND ((@review IS NULL AND review_id IS NULL) OR review_id=@review)
        AND ((@ordinal IS NULL AND action_ordinal IS NULL) OR action_ordinal=@ordinal)
        AND status='approval_pending' AND generation=0 AND pending_action_id=@pending)
      AND EXISTS(SELECT 1 FROM pending_actions WHERE id=@pending AND status='open'
        AND section='products' AND action_type='delete' AND entity_type='product' AND entity_id=@product
        AND requested_by=@requester)
      THEN 1 ELSE json_extract('', '$') END AS product_remove_approval_guard`,
    params: { operation: args.operation.operation_id, actor: args.operation.actor_id, requester: args.operation.requester_id,
      source: args.operation.source, review: args.operation.review_id, ordinal: args.operation.action_ordinal,
      request: args.operation.request_id, product: args.operation.product_id, planDigest: args.operation.plan_digest,
      pending: args.pendingActionId },
  }, {
    sql: `UPDATE product_remove_operations SET status='ready',updated_at=@stamp
      WHERE operation_id=@operation AND status='approval_pending' AND generation=0 AND pending_action_id=@pending`,
    params: { stamp: args.transitionStamp, operation: args.operation.operation_id, pending: args.pendingActionId },
  }, ...productRemoveApplyStatements({
    plan: args.plan, operationId: args.operation.operation_id, source: args.operation.source, requestId: args.operation.request_id,
    reviewId: args.operation.review_id, actionOrdinal: args.operation.action_ordinal, user: args.reviewer, transitionStamp: args.transitionStamp,
    planDigest: args.operation.plan_digest, pendingActionId: args.pendingActionId,
    receiptActorId: args.operation.actor_id, requesterId: args.operation.requester_id,
  })]
}

export type ProductRemoveSnapshot = {
  version: 1
  operation_id: string
  generation: number
  transition_stamp: string
  plan: ProductRemovePlan
}

export function parseProductRemoveSnapshot(value: unknown): ProductRemoveSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid product removal snapshot.')
  const snapshot = value as ProductRemoveSnapshot
  if (snapshot.version !== 1 || typeof snapshot.operation_id !== 'string'
    || !Number.isSafeInteger(Number(snapshot.generation)) || Number(snapshot.generation) < 0
    || typeof snapshot.transition_stamp !== 'string' || !snapshot.transition_stamp
    || !snapshot.plan || snapshot.plan.version !== 1 || snapshot.plan.product_id <= 0) {
    throw new Error('Invalid product removal snapshot.')
  }
  return snapshot
}

function restoreProductStatement(plan: ProductRemovePlan): ProductRemoveStatement {
  const fields = Object.keys(plan.product).filter((field) => field !== 'id' && !TRIGGER_OWNED_PRODUCT_COLUMNS.has(field))
  return {
    sql: `UPDATE products SET ${fields.map((field) => `${identifier(field)}=json_extract(@row,'$.${field}')`).join(',')}
      WHERE id=@product`,
    params: { row: JSON.stringify({ ...roundedProductCosts(plan.product), is_active: 1 }), product: plan.product_id },
  }
}

export function productRemoveReplayStatements(args: {
  snapshot: ProductRemoveSnapshot
  operation: ProductRemoveOperationRow
  direction: 'undo' | 'redo'
  historyId: number
  expectedGeneration: number
  user: SessionUser
  transitionStamp: string
  transitionRequestId: string
}): ProductRemoveStatement[] {
  const { snapshot, operation, direction } = args
  const plan = snapshot.plan
  const undo = direction === 'undo'
  const nextGeneration = args.expectedGeneration + 1
  const fromStatus = undo ? 'undo_ready' : 'reversed'
  const toStatus = undo ? 'reversed' : 'undo_ready'
  const snapshotFrom = undo ? 'applied' : 'reversed'
  const snapshotTo = undo ? 'reversed' : 'applied'
  const historyFrom = undo ? 'undoable' : 'redoable'
  const historyTo = undo ? 'redoable' : 'undoable'
  const actorName = actorSnapshot(args.user)
  const pointer = JSON.stringify({ applier: PRODUCT_REMOVE_ACTION_KIND, operation_id: operation.operation_id, generation: nextGeneration })
  const details = JSON.stringify({ operation_id: operation.operation_id, reason: plan.reason, generation: args.expectedGeneration,
    direction, via: 'undo_applier' })
  // Undo compensates the generation that was JUST live (expectedGeneration,
  // the write-off's own tag); redo re-drains at the NEW generation it is
  // about to enter, so a later undo of THIS redo compensates the right one.
  const writeOffReferenceId = undo
    ? `revert:${productRemoveWriteOffReferenceId(operation.operation_id, args.expectedGeneration)}`
    : productRemoveWriteOffReferenceId(operation.operation_id, nextGeneration)
  const mutation: ProductRemoveStatement[] = undo ? [restoreProductStatement(plan), {
    sql: `UPDATE branch_stock SET
      quantity=(SELECT json_extract(value,'$.quantity') FROM json_each(@rows) WHERE json_extract(value,'$.id')=branch_stock.id),
      rfid_confirmed_qty=(SELECT json_extract(value,'$.rfid_confirmed_qty') FROM json_each(@rows) WHERE json_extract(value,'$.id')=branch_stock.id)
      WHERE product_id=@product`,
    params: { rows: JSON.stringify(plan.branch_stock), product: plan.product_id },
  }, {
    // Restore each saved parent state before its positive stock. Empty
    // historical lots retain their saved inactive state; the graph guards
    // already require all untouched received-date/cost metadata to match.
    sql: `UPDATE product_batches SET
      is_active=(SELECT json_extract(value,'$.is_active') FROM json_each(@rows) WHERE json_extract(value,'$.id')=product_batches.id),
      updated_at=(SELECT json_extract(value,'$.updated_at') FROM json_each(@rows) WHERE json_extract(value,'$.id')=product_batches.id)
      WHERE variant_product_id=@product`,
    params: { rows: JSON.stringify(plan.batches), product: plan.product_id },
  }, {
    sql: `UPDATE branch_batch_stock SET
      quantity=(SELECT json_extract(value,'$.quantity') FROM json_each(@rows) WHERE json_extract(value,'$.id')=branch_batch_stock.id),
      updated_at=(SELECT json_extract(value,'$.updated_at') FROM json_each(@rows) WHERE json_extract(value,'$.id')=branch_batch_stock.id)
      WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=@product)`,
    params: { rows: JSON.stringify(plan.branch_batch_stock), product: plan.product_id },
  }, ...(legacyPlanDamagedLots(plan) ? [{
    sql: `UPDATE damaged_stock_lots SET
      quantity_remaining=(SELECT json_extract(value,'$.quantity_remaining') FROM json_each(@rows) WHERE json_extract(value,'$.id')=damaged_stock_lots.id),
      updated_at=(SELECT json_extract(value,'$.updated_at') FROM json_each(@rows) WHERE json_extract(value,'$.id')=damaged_stock_lots.id)
      WHERE product_id=@product`,
    params: { rows: JSON.stringify(plan.damaged_lots), product: plan.product_id },
  }] : [])] : [{
    sql: `UPDATE products SET is_active=0,stock_quantity=0,rfid_confirmed_qty=0,updated_at=@stamp WHERE id=@product`,
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, {
    sql: 'UPDATE branch_stock SET rfid_confirmed_qty=0 WHERE product_id=@product',
    params: { product: plan.product_id },
  }, {
    sql: `UPDATE branch_batch_stock SET updated_at=@stamp
      WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=@product)`,
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, {
    sql: 'UPDATE product_batches SET is_active=0,updated_at=@stamp WHERE variant_product_id=@product',
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }, ...(legacyPlanDamagedLots(plan) ? [{
    sql: 'UPDATE damaged_stock_lots SET updated_at=@stamp WHERE product_id=@product',
    params: { stamp: args.transitionStamp, product: plan.product_id },
  }] : [])]
  return [...(undo ? [] : [productStockGuardStatement([plan.product_id])]), {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_remove_operations
      WHERE operation_id=@operation AND product_id=@product AND status=@status AND generation=@generation
        AND undo_snapshot_id=@snapshot AND action_history_id=@history)
      AND EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshot AND kind=@kind AND status=@snapshotStatus)
      AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status=@historyStatus AND reversible=1)
      THEN 1 ELSE json_extract('', '$') END AS product_remove_replay_guard`,
    params: { operation: operation.operation_id, product: plan.product_id, status: fromStatus,
      generation: args.expectedGeneration, snapshot: operation.undo_snapshot_id, history: args.historyId,
      kind: PRODUCT_REMOVE_ACTION_KIND, snapshotStatus: snapshotFrom, historyStatus: historyFrom },
  }, ...productRemoveGraphGuards(plan, undo ? 'deleted' : 'source', snapshot.transition_stamp), ...mutation, {
    sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at)
      SELECT @product,@productName,CAST(json_extract(value,'$.branch_id') AS INTEGER),json_extract(value,'$.branch_name'),
        @movement,CAST(json_extract(value,'$.quantity') AS REAL),json_extract(value,'$.unit_cost_usd'),NULL,
        ROUND(json_extract(value,'$.unit_cost_usd')*CAST(json_extract(value,'$.quantity') AS REAL),4),NULL,
        @reason,@referenceId,@actor,@actorName,@stamp
      FROM json_each(@rows) WHERE @undo=1 AND CAST(json_extract(value,'$.quantity') AS REAL)>0`,
    params: { undo: undo ? 1 : 0, product: plan.product_id, productName: plan.product.name ?? null, movement: undo ? 'add' : 'write_off',
      reason: `${undo ? 'Undo' : 'Redo'}: ${plan.reason}`, referenceId: writeOffReferenceId,
      actor: args.user.id, actorName, stamp: args.transitionStamp,
      rows: JSON.stringify(plan.branch_stock.map((row) => ({ ...row, unit_cost_usd: singleLotUnitCostUsd(plan, row) }))) },
  }, ...(undo ? damagedLotWriteOffStatements({
    plan, movementType: undo ? 'add' : 'write_off', referenceId: writeOffReferenceId,
    reason: `${undo ? 'Undo' : 'Redo'}: ${plan.reason}`, stamp: args.transitionStamp,
    userId: args.user.id, userName: actorName,
  }) : []), {
    sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
      VALUES(@actor,@actorName,@action,'product',@product,@details,'products',@product,@details)`,
    params: { actor: args.user.id, actorName, action: undo ? 'action_undo' : 'action_redo', product: String(plan.product_id), details },
  }, {
    sql: `UPDATE undo_snapshots SET status=@status,
      payload_json=json_set(payload_json,'$.generation',@nextGeneration,'$.transition_stamp',@stamp),updated_at=@stamp
      WHERE id=@snapshot AND kind=@kind AND status=@fromStatus`,
    params: { status: snapshotTo, nextGeneration, stamp: args.transitionStamp,
      snapshot: operation.undo_snapshot_id, kind: PRODUCT_REMOVE_ACTION_KIND, fromStatus: snapshotFrom },
  }, {
    sql: `UPDATE action_history SET status=@status,undo_payload=@pointer,redo_payload=@pointer,last_error=NULL,updated_at=@stamp
      WHERE id=@history AND status=@fromStatus`,
    params: { status: historyTo, pointer, stamp: args.transitionStamp, history: args.historyId, fromStatus: historyFrom },
  }, {
    sql: `UPDATE product_remove_operations SET status=@status,generation=@nextGeneration,
      last_transition_request_id=@request,last_transition_direction=@direction,last_transition_from_generation=@generation,
      last_transition_to_generation=@nextGeneration,response_json=json_object('success',json('true'),'operation_id',operation_id,
        'product_id',product_id,'status',@status,'action_history_id',action_history_id,'generation',@nextGeneration),updated_at=@stamp
      WHERE operation_id=@operation AND status=@fromStatus AND generation=@generation`,
    params: { status: toStatus, nextGeneration, request: args.transitionRequestId, direction, generation: args.expectedGeneration,
      stamp: args.transitionStamp, operation: operation.operation_id, fromStatus },
  }, ...(operation.review_id ? [{
    sql: undo
      ? `UPDATE product_conflict_action_reviews SET status='interrupted',updated_at=@stamp WHERE id=@review AND actor_id=@owner`
      : `UPDATE product_conflict_action_reviews SET status=CASE
          WHEN EXISTS(SELECT 1 FROM product_remove_operations WHERE review_id=@review AND status='reversed')
            OR EXISTS(SELECT 1 FROM product_conflict_action_groups WHERE review_id=@review AND status='reversed')
            OR EXISTS(SELECT 1 FROM product_conflict_action_group_members WHERE review_id=@review AND status='reversed') THEN 'interrupted'
          WHEN EXISTS(SELECT 1 FROM product_remove_operations WHERE review_id=@review AND status='approval_pending') THEN 'approval_pending'
          WHEN NOT EXISTS(SELECT 1 FROM product_remove_operations WHERE review_id=@review AND status IN ('reviewed','ready'))
            AND NOT EXISTS(SELECT 1 FROM product_conflict_action_groups WHERE review_id=@review AND status IN ('actionable','ready','running','partial'))
            AND NOT EXISTS(SELECT 1 FROM product_conflict_action_group_members WHERE review_id=@review AND status IN ('planned','history_pending'))
            THEN 'completed' ELSE 'running' END,updated_at=@stamp WHERE id=@review AND actor_id=@owner`,
    params: { stamp: args.transitionStamp, review: operation.review_id, owner: operation.actor_id },
  }] : [])]
}
