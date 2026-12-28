import { productStockGuardStatement } from './productStockGuard'
// P3-L6: the three stock-side transitions on a TAGGED (held, non-sellable)
// stock row, as pure statement plans so scripts/test-stock-condition-tag-pure.cjs
// can drive them against the real migration chain -- the same zero-magic shape
// lib/stockRevert.ts uses.
//
// The transition table this file implements. S = sellable stock at the branch
// (branch_stock + products.stock_quantity + branch_batch_stock), D = held
// stock (SUM(damaged_stock_lots.quantity_remaining) for that product, branch
// and tag). Every delta is applied once per call; none of these calls is
// idempotent by itself, exactly like every other movement writer here, and a
// second call posts a second movement rather than silently re-applying.
//
//   HOLD      keep-as-tagged on a remove, or a tagged restock
//             S -= q, D += q     movement damage_out (own lot cost, NULL if unknown) + lot row
//             NOT a loss: the goods are still owned, still countable, still
//             disposable or restorable. See stockCondition.ts.
//   DISPOSE   the tagged row's "Remove entirely"
//             S unchanged, D -= q    movement write_off (held lot's own cost, NULL if unknown)
//             THIS is the loss, booked once, at cost. S is untouched because
//             the units already left sellable stock at HOLD time -- moving S
//             again here is the double-count this split exists to prevent.
//   RESTORE   the tagged row's "Restore to sellable"
//             S += q, D -= q     movement 'in' (held lot's own cost, NULL if unknown)
//             The exact reversal of HOLD.
//
// A plain untagged removal (no HOLD at all) keeps its existing 'remove'
// movement and is the loss in its own right -- the owner's "if remove
// directly it also counts toward losses".
import type { D1Compat } from './db'
import { incrementBatchStockStatement, type StockWriteStatement } from './productBatches'
import { createDamagedLotStatement } from './returnsStock'
import { resolveMovementCostSnapshot, type MovementCostPair } from './movementCostSnapshot'
import type { RemovalKind } from './removalLosses'
import { buildInClause, selectInChunks } from './sqlBinding'
import {
  damagedLotReference,
  taggedReasonText,
  TAGGED_DISPOSAL_MOVEMENT_TYPE,
  TAGGED_HOLD_MOVEMENT_TYPE,
  TAGGED_RESTORE_MOVEMENT_TYPE,
  type StockConditionSource,
  type StockConditionTag,
} from './stockCondition'

export type TaggedLotActor = { userId: number | string | null; userName: string | null }

/** One open held lot, oldest first -- what allocateTaggedLots draws from. */
export type OpenTaggedLot = {
  id: number
  batch_id: number | null
  quantity_remaining: number
  unit_cost_usd: number | null
  /** The customer return the units came back with; null for goods taken off our own shelf. */
  return_id?: number | null
}

export type TaggedLotTake = { lotId: number; batchId: number | null; quantity: number; unitCostUsd: number | null; fromReturn?: true }

/**
 * FIFO across a tag's open lots. Oldest lot first, because a held unit's cost
 * and its provenance belong to the lot it came from and the oldest held units
 * are the ones an operator means when they say "throw the broken ones out".
 * `uncovered` is what the lots could not supply; every caller refuses rather
 * than partially applying, so a stale client count can never dispose of more
 * than is held.
 */
export function allocateTaggedLots(lots: OpenTaggedLot[], quantity: number): { takes: TaggedLotTake[]; uncovered: number } {
  let remaining = Math.max(0, Number(quantity) || 0)
  const takes: TaggedLotTake[] = []
  for (const lot of lots) {
    if (remaining <= 0) break
    const available = Math.max(0, Number(lot.quantity_remaining) || 0)
    const take = Math.min(available, remaining)
    if (!(take > 0)) continue
    takes.push({
      lotId: Number(lot.id),
      batchId: lot.batch_id != null ? Number(lot.batch_id) : null,
      quantity: take,
      unitCostUsd: lot.unit_cost_usd ?? null,
      ...(lot.return_id != null ? { fromReturn: true as const } : {}),
    })
    remaining -= take
  }
  return { takes, uncovered: remaining }
}

const movementSql = (withKind: boolean) => `
  INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity,
    unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, created_at, batch_id${withKind ? ', removal_kind' : ''})
  VALUES (@productId, @productName, @branchId, @branchName, @movementType, @quantity,
    @unitCostUsd, @unitCostKhr, @totalCostUsd, @totalCostKhr,
    @reason, @referenceId, @userId, @userName, CURRENT_TIMESTAMP, @batchId${withKind ? ', @removalKind' : ''})
`

function movementStatement(input: {
  productId: number
  productName: string | null
  branchId: number
  branchName: string | null
  movementType: string
  quantity: number
  cost: MovementCostPair
  reason: string
  referenceId: string | number | null
  batchId: number | null
  /** Only a disposal is a loss; units held or restored have none. */
  removalKind?: RemovalKind
  actor: TaggedLotActor
}): StockWriteStatement {
  return {
    sql: movementSql(input.removalKind !== undefined),
    params: {
      productId: input.productId,
      productName: input.productName,
      branchId: input.branchId,
      branchName: input.branchName,
      movementType: input.movementType,
      quantity: input.quantity,
      ...input.cost,
      reason: input.reason,
      referenceId: input.referenceId,
      userId: input.actor.userId ?? null,
      userName: input.actor.userName ?? null,
      batchId: input.batchId,
      ...(input.removalKind === undefined ? {} : { removalKind: input.removalKind }),
    },
  }
}

export type HoldAsTaggedInput = {
  productId: number
  productName: string | null
  branchId: number
  branchName: string | null
  /** The lot the units were taken from, when one lot covered the whole move. */
  batchId: number | null
  quantity: number
  /**
   * A removal no single lot covered (spread across lots, or one lot plus units that sit under no lot): what
   * each source came to, one held row each with its own lot and USD unit cost. A later Restore then puts every
   * unit back on the lot it came from -- one batch-less row would restore branch_stock only and split the
   * lot ledger from it. `batchId: null` is the part no lot held. The parts must add up to `quantity`; absent,
   * the whole move is one row on `batchId`.
   */
  lotSplit?: ReadonlyArray<{ batchId: number | null; quantity: number; unitCostUsd: number | null }>
  tag: StockConditionTag
  source: Extract<StockConditionSource, 'remove' | 'restock'>
  reason: string | null
  /** The cost the movement records. Held units are valued at this, and the
   *  same USD unit cost is stamped on the lot so a later disposal can book the
   *  loss at what the goods actually cost, not at today's catalog price. */
  cost: MovementCostPair
  /** Session grouping for the Stock Change ledger (fast stock-in lines). */
  referenceId: string | number | null
  actor: TaggedLotActor
}

/**
 * HOLD. The caller has ALREADY taken the units out of sellable stock (the
 * /adjust remove path, or the tagged-restock path that receives and then
 * holds) -- this plan only records where they went. Returned as statements so
 * the movement and the lot row land in one db.batch: a movement with no lot
 * row would be an outflow nobody can restore, and a lot row with no movement
 * would be stock that left sellable without a ledger line.
 */
export function planHoldAsTagged(input: HoldAsTaggedInput): StockWriteStatement[] {
  const quantity = Number(input.quantity)
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Held quantity must be positive')
  const rows = input.lotSplit?.length ? input.lotSplit : [{ batchId: input.batchId, quantity, unitCostUsd: input.cost.unitCostUsd }]
  if (Math.abs(rows.reduce((sum, row) => sum + Number(row.quantity), 0) - quantity) > 0.000000001 || rows.some((row) => !(Number(row.quantity) > 0))) {
    throw new Error('The held rows must add up to the held quantity')
  }
  return [
    productStockGuardStatement([input.productId], 'active'),
    ...rows.map((row) => createDamagedLotStatement({
      productId: input.productId,
      productName: input.productName,
      branchId: input.branchId,
      batchId: row.batchId,
      returnIdSql: 'NULL',
      quantity: Number(row.quantity),
      reason: input.reason,
      userId: input.actor.userId,
      userName: input.actor.userName,
      conditionTag: input.tag,
      source: input.source,
      unitCostUsd: row.unitCostUsd,
    })),
    movementStatement({
      productId: input.productId,
      productName: input.productName,
      branchId: input.branchId,
      branchName: input.branchName,
      // damage_out, never 'remove': the Stock Change ledger already counts it
      // as an outflow, and a loss report must NOT count it as one. The loss
      // happens at DISPOSE. See stockCondition.ts.
      movementType: TAGGED_HOLD_MOVEMENT_TYPE,
      quantity,
      cost: input.cost,
      reason: taggedReasonText(input.tag, input.reason),
      referenceId: input.referenceId,
      batchId: input.batchId,
      actor: input.actor,
    }),
  ]
}

/** The code the in-batch guard below aborts with; the route answers 409 with it. */
export const TAGGED_LOT_CONFLICT_CODE = 'tagged_lot_conflict'

/**
 * True when a DISPOSE / RESTORE batch was refused by takeLotStatements' guard
 * (json_extract on a non-JSON code raises "malformed JSON"). The whole batch
 * rolled back: nothing was written.
 */
export function isTaggedLotConflict(error: unknown): boolean {
  return /malformed JSON|tagged_lot_conflict/i.test(error instanceof Error ? error.message : String(error))
}

// One held-lot take, GUARDED IN THE BATCH (SCAN1 STK-D). The route reads the
// open lots and allocates before it writes; a concurrent POS damage sale (or a
// second Restore / Dispose) can draw the same quantity_remaining down in
// between. The decrement's own WHERE only stops the column going negative --
// on its own it turns into a silent 0-row UPDATE while the rest of the batch
// still credits sellable stock (Restore) or books a second loss (Dispose). So
// the guard aborts the whole batch first, and the route answers 409
// tagged_lot_conflict with nothing written.
function takeLotStatements(lotId: number, quantity: number): StockWriteStatement[] {
  const params = { lotId, quantity }
  return [
    {
      sql: `SELECT CASE WHEN EXISTS(
          SELECT 1 FROM damaged_stock_lots WHERE id = @lotId AND quantity_remaining >= @quantity
        ) THEN 1 ELSE json_extract('${TAGGED_LOT_CONFLICT_CODE}','$') END AS tagged_lot_guard`,
      params,
    },
    {
      sql: `UPDATE damaged_stock_lots
        SET quantity_remaining = quantity_remaining - @quantity, updated_at = CURRENT_TIMESTAMP
        WHERE id = @lotId AND quantity_remaining >= @quantity`,
      params,
    },
  ]
}

export type TaggedLotChangeInput = {
  productId: number
  productName: string | null
  branchId: number
  branchName: string | null
  tag: StockConditionTag
  takes: TaggedLotTake[]
  reason: string | null
  actor: TaggedLotActor
}

function takenQuantity(takes: TaggedLotTake[]): number {
  return takes.reduce((sum, take) => sum + Number(take.quantity || 0), 0)
}

// A held lot is valued at its OWN stamped cost. One with none (a returns-flow lot,
// or anything written before migration 0162) is unknown: the movement says so
// rather than borrowing the catalog cost of the day it is disposed or restored.
function costForTakes(input: TaggedLotChangeInput): MovementCostPair {
  return resolveMovementCostSnapshot({
    quantity: takenQuantity(input.takes),
    components: input.takes.map((take) => ({ quantity: take.quantity, unitCostUsd: take.unitCostUsd })),
  })
}

/** The lot that owns the whole move, else null -- the same "one lot or
 *  nothing" rule 0084 set for a movement's batch stamp. */
function singleBatchId(takes: TaggedLotTake[]): number | null {
  const ids = [...new Set(takes.map((take) => take.batchId).filter((id): id is number => id != null))]
  return takes.every((take) => take.batchId != null) && ids.length === 1 ? ids[0] : null
}

/**
 * DISPOSE -- the tagged row's "Remove entirely". The units are destroyed: the
 * held lots shrink and a write_off movement books the loss at the cost the
 * units were carried at. Sellable stock is deliberately NOT touched; these
 * units left it when they were held.
 *
 * Goods from our own shelf share one row. Each held lot from a customer return
 * has its own: profit may already carry its cost (removalLosses.ts), and the
 * row's reference names the lot that tells.
 */
export function planDisposeTagged(input: TaggedLotChangeInput): StockWriteStatement[] {
  if (!(takenQuantity(input.takes) > 0)) throw new Error('Disposed quantity must be positive')
  const rows = [input.takes.filter((take) => !take.fromReturn), ...input.takes.filter((take) => take.fromReturn).map((take) => [take])].filter((takes) => takes.length > 0)
  return [
    ...input.takes.flatMap((take) => takeLotStatements(take.lotId, take.quantity)),
    ...rows.map((takes) => movementStatement({
      productId: input.productId,
      productName: input.productName,
      branchId: input.branchId,
      branchName: input.branchName,
      movementType: TAGGED_DISPOSAL_MOVEMENT_TYPE,
      removalKind: 'broken',
      quantity: takenQuantity(takes),
      cost: costForTakes({ ...input, takes }),
      reason: taggedReasonText(input.tag, input.reason),
      referenceId: damagedLotReference(takes[0].lotId),
      batchId: singleBatchId(takes),
      actor: input.actor,
    })),
  ]
}

/**
 * RESTORE -- the tagged row's "Restore to sellable", the exact reversal of
 * HOLD. The held lots shrink and the units go back into sellable stock: into
 * the batch they came from when the held lot recorded one (reactivating it, so
 * migration 0154's "positive stock needs an active lot" invariant holds), plus
 * the branch/product aggregate either way.
 */
export function planRestoreTagged(input: TaggedLotChangeInput): StockWriteStatement[] {
  const quantity = takenQuantity(input.takes)
  if (!(quantity > 0)) throw new Error('Restored quantity must be positive')
  const statements: StockWriteStatement[] = [productStockGuardStatement([input.productId], 'active'), ...input.takes.flatMap((take) => takeLotStatements(take.lotId, take.quantity))]
  for (const take of input.takes) {
    if (take.batchId == null) continue
    statements.push({
      sql: `UPDATE product_batches SET is_active = 1, updated_at = datetime('now') WHERE id = @batchId AND is_active IS NOT 1`,
      params: { batchId: take.batchId },
    })
    statements.push(incrementBatchStockStatement(take.batchId, input.branchId, take.quantity))
  }
  statements.push(
    {
      sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@productId, @branchId, @quantity)
            ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity`,
      params: { productId: input.productId, branchId: input.branchId, quantity },
    },
    {
      sql: 'UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + @quantity, updated_at = CURRENT_TIMESTAMP WHERE id = @productId',
      params: { productId: input.productId, quantity },
    },
    movementStatement({
      productId: input.productId,
      productName: input.productName,
      branchId: input.branchId,
      branchName: input.branchName,
      movementType: TAGGED_RESTORE_MOVEMENT_TYPE,
      quantity,
      cost: costForTakes(input),
      reason: taggedReasonText(input.tag, input.reason),
      // 'in' IS on stockRevert's revertible allowlist, so this marker is what
      // stops the ledger from "reverting" a restore -- which would pull the
      // units back out of sellable stock without putting them back on the
      // held lot, losing them entirely. stockCondition.ts explains the rule.
      referenceId: damagedLotReference(input.takes[0].lotId),
      batchId: singleBatchId(input.takes),
      actor: input.actor,
    }),
  )
  return statements
}

export type TaggedLotGroup = {
  product_id: number
  product_name: string | null
  branch_id: number | null
  branch_name: string | null
  condition_tag: string
  quantity: number
  lot_count: number
}

/**
 * The Products page's tagged child rows: one row per (product, tag, branch)
 * with quantity = SUM(quantity_remaining). Only OPEN lots (> 0) -- a fully
 * disposed, restored or sold-through tag leaves no row behind.
 */
export async function readTaggedLotGroups(db: D1Compat, productIds: number[]): Promise<TaggedLotGroup[]> {
  const ids = [...new Set(productIds.map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length) return []
  // D1 caps bound parameters at 100 (lib/sqlBinding.ts) -- a page of
  // products plus pinned recently-edited ones can exceed that, so this
  // chunks the IN(...) list the same way datedStockCountApply.ts does
  // rather than binding the whole id array in one statement. Each id
  // lands in exactly one chunk, so the per-chunk GROUP BY never needs to
  // be merged across chunks -- concatenating the chunk results is enough.
  return await selectInChunks(ids, 0, async (chunk) => {
    const { sql, params } = buildInClause('productId', chunk)
    return await db.prepare(`
      SELECT d.product_id AS product_id,
             d.product_name AS product_name,
             d.branch_id AS branch_id,
             b.name AS branch_name,
             COALESCE(d.condition_tag, 'damaged') AS condition_tag,
             SUM(d.quantity_remaining) AS quantity,
             COUNT(*) AS lot_count
      FROM damaged_stock_lots d
      LEFT JOIN branches b ON b.id = d.branch_id
      WHERE d.product_id IN (${sql}) AND d.quantity_remaining > 0
      GROUP BY d.product_id, d.branch_id, COALESCE(d.condition_tag, 'damaged')
      ORDER BY d.product_id ASC, COALESCE(d.condition_tag, 'damaged') ASC, d.branch_id ASC
    `).all<TaggedLotGroup>(params)
  })
}

/** Open lots for ONE (product, branch, tag), oldest first -- the allocation
 *  source for DISPOSE and RESTORE. */
export async function readOpenTaggedLots(db: D1Compat, input: {
  productId: number
  branchId: number
  tag: StockConditionTag
}): Promise<OpenTaggedLot[]> {
  return await db.prepare(`
    SELECT id, batch_id, quantity_remaining, unit_cost_usd, return_id
    FROM damaged_stock_lots
    WHERE product_id = @productId AND branch_id = @branchId
      AND COALESCE(condition_tag, 'damaged') = @tag AND quantity_remaining > 0
    ORDER BY created_at ASC, id ASC
  `).all<OpenTaggedLot>({ productId: input.productId, branchId: input.branchId, tag: input.tag })
}
