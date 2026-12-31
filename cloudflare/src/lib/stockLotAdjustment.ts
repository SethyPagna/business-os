import { productStockGuardStatement, productStockGuardError } from './productStockGuard'
// The ONE lot-level "Set quantity" writer (owner, 17 Sep; confirmed 24 Sep:
// "Set Quantity: offer selected received-date lot or branch total; selected
// lot is the default"). Two entry points share it and nothing else sets a
// lot's quantity to an absolute figure:
//
//   POST  /api/inventory/adjust  {type:'set', setScope:'lot'|'branch', batchId}
//   PATCH /api/batches/:id/branches/:branchId   (ManageBatchesModal, lot scope)
//
// A body without setScope keeps the historical branch-total conversion in
// routes/inventory.ts (old clients, queued offline replays).
//
// TRANSITION TABLE. L = the selected lot's quantity at the branch
// (branch_batch_stock), B = the branch aggregate (branch_stock), P =
// products.stock_quantity, H = the held (tagged) row. q = the operator's
// target, d = the lot delta.
//
//   variance      q is computed here, not sent: q = max(0, live + counted - seen) of the scope's
//                 quantity (lot L, or branch B), read by this writer's own facts and pinned by
//                 stateGuard; then exactly one of the two rows below (INV S6, count approvals)
//   scope lot     d = q - L        L' = q      B' = B + X + d       P += X + d
//                 X = max(0, S - B), S = all received dates at the branch: 0 unless the dates hold more
//                 than the branch, which the person's figure then puts right in the same batch (31 Dec 2026):
//                   adjustment +X    no date, no cost: the branch is matched to its received dates
//                   adjustment -c    c = min(X, -d), no cost, 'count': the units only the date held
//                   then the row below for what is left of d: the units the branch really had
//                 so B' = S + d, never below 0, and each ledger moves by the sum of its rows
//   scope branch  d = q - B        L' = L + d  B' = q               P += d
//                 (refused 409 when L + d < 0: the lot cannot cover it)
//   d > 0         movement 'adjustment' |d| at the lot's unit_cost_usd
//                 (an upward count correction is not a purchase and not a loss)
//   d < 0         movement 'remove' |d| at the lot's unit_cost_usd with the
//                 group of the chosen reason (removal_kind: count, broken,
//                 lost, or none yet); removalLosses.ts counts every one that
//                 is not a count
//   d < 0 tagged  the existing tagged Remove path (damagedLotActions.ts
//                 planHoldAsTagged): H += |d|, movement 'damage_out', not a
//                 loss until the held row is disposed of
//   d = 0         no write at all (with X > 0 the branch alone is matched)
//   tag with no unit the branch had  refused 400 (a tag names units that LEFT sellable stock)
//
// Until 31 Dec 2026 B stopped at 0 on lot scope (the Part-77 decision), so the
// movement told more units than the branch gave. The exact B'/B pair is kept in
// the snapshots, so the undo of such an old Set still restores B exactly.
//
// VARIANCE (INV S6). An approved count line is applied as what the count FOUND: request.variance = {counted, seen} (what was counted, and the figure the counter saw). The target is
// max(0, live + counted - seen), computed from the quantity this writer reads in its own facts, so a sale between the count and the approval survives it, and pinned by stateGuard in the
// same batch. It is accepted only inside an approval's claim (the receipt wrapper's atomicMark carries the claim into the batch; without one the request is refused 400), never from a
// plain Set. The answer carries variance: {counted, seen, wanted, clamped?} so the approval records what was applied; the request id keys the receipt like any Set, so a repeat is replayed.
//
// IDEMPOTENCY. The whole forward write is one ordinaryBusinessBatch (the
// maintenance guard is its last statement), so a Set either lands completely
// or not at all. A repeat of the same client_request_id is answered from the
// 0192 receipt (lib/stockMutationReceipt.ts) or, where 0192 is not applied,
// from this table's UNIQUE(actor_id, request_id); a different body under the
// same id is refused 409.
//
// UNDO / REDO (`stock.quantity_set`). A Set is recorded as a DELTA: d = L' - L
// on the lot and e = B' - B on the branch (e = X + d; d except under the old
// lot-scope floor). Undo moves exactly -d / -e and redo exactly +d / +e (owner, 6 Oct
// 2026: "set 3 to 30 adds 27; reverting it must deduct the 27" -- never
// restore an absolute target, which would also undo every later sale,
// receipt or revert on the branch):
//
//   undo   L -= d   B -= e   P -= e    refused whole when L - d < 0 or B - e < 0
//   redo   L += d   B += e   P += e    refused whole when L + d < 0 or B + e < 0
//   tagged undo also takes |d| back out of THIS generation's held row and is
//   refused unless that row still holds exactly |d| (not disposed of).
//
// Later changes on the same branch (a sale of another lot, a receipt, a
// revert) no longer block the replay; only a lot or branch that cannot cover
// the delta does -- the same rule the Stock Changes ledger Revert applies to an
// Add or Remove (lib/stockRevert.ts). Nothing is ever applied partially.
// Undo posts the counter-movement stamped `revert:<forward movement id>` (so
// removalLosses.ts drops the undone loss, and the undo of an upward Set is not
// itself a loss) and is refused when that forward row already has a Revert;
// redo posts a fresh forward movement under the next generation's reference.
// The generation is advanced in the same batch, so a stale history row can
// never apply twice. Like before, a historical inverse may put stock back on
// a branch deactivated since (test-stock-lot-receiving-native.cjs); the branch
// consolidation closes its own entries before any replay runs.
//
// Migration 0193 not applied: the Set still applies with the same guards and
// movements, but records no operation row and no history row (no undo).
import type { D1Compat } from './db'
import { getDb } from './db'
import type { Env } from '../index'
import type { SessionUser } from './auth'
import { getActionTier } from './permissions'
import { actorSnapshot } from './actorSnapshot'
import { executeStockTransaction, StockTransactionUnavailableError, StockTransactionOutcomeUnknownError } from './stockTransaction'
import { requireReceivingBranch, receivingBranchAssertion, isReceivingBranchError, RECEIVING_BRANCH_INACTIVE } from './receivingBranch'
import { resolveMovementCostSnapshot, type MovementCostPair } from './movementCostSnapshot'
import { planHoldAsTagged } from './damagedLotActions'
import type { StockWriteStatement } from './productBatches'
import type { StockConditionTag } from './stockCondition'
import { askStockCorrection } from './stockKindRule'
import type { RemovalKind } from './removalLosses'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersions } from './cache'
import { readSwitch } from './readSwitches'
import { closedTasksSelect, closeIssueStatements, reopenIssueStatements, restoreSetCountStatements, setCountKey, SET_SESSION_FACTS_SQL, takeBackSetCountStatements } from './stockSetClosesIssue'
import { icTasksNamespace } from './inventoryCheckTasks'
import { findConsumingBlocker, findLaterChangeBlocker, type StockRefusalDetails } from './stockRefusalBlocker'
import {
  UNDO_CLOSED_BRANCH_RETIRED_CODE, UNDO_CLOSED_BRANCH_RETIRED_MESSAGE, addressedStatements, branchEffectRefusal, branchRedirectGuardRefusal,
  isBranchRedirectGuardError, landingLotId, requestBranchEffect, type BranchEffect, type RedirectTarget,
} from './branchRedirectWrite'

export const STOCK_LOT_SET_KIND = 'stock.quantity_set'
export const STOCK_SET_REFERENCE_PREFIX = 'stock-set:'
export type StockLotSetScope = 'lot' | 'branch'

export type StockLotSetRequest = {
  productId: number
  branchId: number
  batchId: number
  quantity: number
  setScope: StockLotSetScope
  /** The person's Note. */
  reason: string
  /** The saved reason the person chose, as the page sent it; asked when the Set lowers stock (lib/stockKindRule.ts). */
  stock_reason?: unknown
  conditionTag: StockConditionTag | null
  expectedLotQuantity?: number
  expectedBranchQuantity?: number
  /** An approved count line: the target is computed from what the count found, inside this writer. Only under an approval claim. */
  /** `moved`: these units only move to another received date in the same approval, so this Set is a count and asks no reason. */
  variance?: { counted: number; seen: number; moved?: true }
}

/** `recorded`: the reason text and the group the Set stored, for the audit line. Not part of the answer. */
export type StockLotSetResult = { status: number; body: Record<string, unknown>; recorded?: { reason: string; removal_kind: RemovalKind | null } }

type Statement = StockWriteStatement

type Snapshot = {
  productId: number
  branchId: number
  batchId: number
  lotQuantity: number
  branchQuantity: number
  lotExists: number
  branchExists: number
}

type Effect = {
  productName: string
  branchName: string | null
  unitCostUsd: number | null
  lotDelta: number
  tag: StockConditionTag | null
  reason: string
  /** Why a lowered row went down; null on a raised row and on units set aside. */
  removalKind: RemovalKind | null
}

type OperationRow = {
  id: string
  actor_id: number
  request_json: string
  response_json: string
  before_json: string
  after_json: string
  revision_json: string
  history_id: number | null
  generation: number
  state: string
}

/** `stock-set:<operation>:<generation>` -- the forward movement of one generation. */
export function stockSetReference(operationId: string, generation: number): string {
  return `${STOCK_SET_REFERENCE_PREFIX}${operationId}:${generation}`
}

export function isStockSetReference(referenceId: unknown): boolean {
  return String(referenceId ?? '').startsWith(STOCK_SET_REFERENCE_PREFIX)
}

// Same probe contract as lib/stockMutationReceipt.ts: only a positive answer
// is memoised, so an isolate that probed mid-migration starts recording
// operations the moment the table exists.
let operationsReady = false
export function resetStockLotSetSchemaProbe(): void { operationsReady = false }
async function operationsAvailable(db: D1Compat): Promise<boolean> {
  if (operationsReady) return true
  try {
    // Ask the table itself, not the schema: COUNT(*) over sqlite_master scanned every object (751 rows on the budget seed) on each cold isolate. A missing table
    // throws, which is the same "not ready yet" answer; LIMIT 0 reads no row.
    await db.prepare('SELECT 1 FROM stock_lot_adjustment_operations LIMIT 0').all()
    operationsReady = true
  } catch {
    operationsReady = false
  }
  return operationsReady
}

// A failed guard inserts 0 into stock_session_guards, whose CHECK(guard_value
// = 1) aborts the whole batch. Nothing is left behind on success.
function guard(condition: string, params: Record<string, unknown>): Statement {
  return { sql: `INSERT INTO stock_session_guards(guard_value) SELECT 0 WHERE COALESCE((${condition}),0)=0`, params }
}

const MAINTENANCE_ERROR = /ordinary_business_maintenance_active/

function isMaintenanceError(error: unknown): boolean {
  return MAINTENANCE_ERROR.test(error instanceof Error ? error.message : String(error))
}

const MAINTENANCE_RESPONSE: StockLotSetResult = {
  status: 503,
  body: { error: 'Maintenance is in progress. No stock was changed; try again shortly.', code: 'maintenance_active' },
}

function conflict(error: string, code = 'stock_conflict', extra: Record<string, unknown> = {}): StockLotSetResult {
  return { status: 409, body: { error, code, ...extra } }
}

function stateGuard(from: Snapshot): Statement {
  return guard(`EXISTS(SELECT 1 FROM product_batches WHERE id=@batch AND variant_product_id=@product)
    AND COALESCE((SELECT quantity FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch),0)=@lot
    AND COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0)=@branchQty
    AND EXISTS(SELECT 1 FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch)=@lotExists
    AND EXISTS(SELECT 1 FROM branch_stock WHERE product_id=@product AND branch_id=@branch)=@branchExists`, {
    product: from.productId, branch: from.branchId, batch: from.batchId,
    lot: from.lotQuantity, branchQty: from.branchQuantity, lotExists: from.lotExists, branchExists: from.branchExists,
  })
}

// Absolute writes are exact here because stateGuard pinned the preimage in the
// same transaction: writing `to` equals applying (to - from) to each ledger.
function quantityStatements(from: Snapshot, to: Snapshot): Statement[] {
  const params = {
    product: to.productId, branch: to.branchId, batch: to.batchId,
    lot: to.lotQuantity, branchQty: to.branchQuantity, lotExists: to.lotExists, branchExists: to.branchExists,
    productDelta: to.branchQuantity - from.branchQuantity,
  }
  return [
    ...(to.lotQuantity > from.lotQuantity || to.branchQuantity > from.branchQuantity ? [productStockGuardStatement([to.productId], 'active')] : []),
    // 0154: positive lot stock needs an active lot. Activate first.
    ...(to.lotQuantity > 0 ? [{ sql: `UPDATE product_batches SET is_active=1, updated_at=datetime('now') WHERE id=@batch AND is_active IS NOT 1`, params }] : []),
    { sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) SELECT @batch,@branch,@lot WHERE @lotExists=1
      ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=excluded.quantity, updated_at=datetime('now')`, params },
    { sql: 'DELETE FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch AND @lotExists=0', params },
    { sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) SELECT @product,@branch,@branchQty WHERE @branchExists=1
      ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=excluded.quantity`, params },
    { sql: 'DELETE FROM branch_stock WHERE product_id=@product AND branch_id=@branch AND @branchExists=0', params },
    { sql: 'UPDATE products SET stock_quantity=COALESCE(stock_quantity,0)+@productDelta, updated_at=CURRENT_TIMESTAMP WHERE id=@product AND @productDelta<>0', params },
  ]
}

// Undo / redo of a recorded Set: move the lot and the branch by exactly the
// recorded change. Guarded first (the lot still belongs to the product and
// neither ledger would go below 0), so a concurrent sale aborts the batch.
// A negative change is a plain UPDATE: branch_stock / branch_batch_stock carry
// CHECK(quantity >= 0), which an UPSERT's negative candidate row would trip.
function deltaStatements(at: Snapshot, lotChange: number, branchChange: number): Statement[] {
  const params = { product: at.productId, branch: at.branchId, batch: at.batchId, lotChange, branchChange }
  const statements: Statement[] = [guard(`EXISTS(SELECT 1 FROM product_batches WHERE id=@batch AND variant_product_id=@product)
      AND COALESCE((SELECT quantity FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch),0)+@lotChange>=0
      AND COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0)+@branchChange>=0`, params)]
  if (lotChange > 0 || branchChange > 0) statements.unshift(productStockGuardStatement([at.productId], 'active'))
  if (lotChange > 0) {
    // 0154: positive lot stock needs an active lot. Activate first.
    statements.push(
      { sql: `UPDATE product_batches SET is_active=1, updated_at=datetime('now') WHERE id=@batch AND is_active IS NOT 1`, params },
      { sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(@batch,@branch,@lotChange)
        ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=quantity+excluded.quantity, updated_at=datetime('now')`, params },
    )
  } else if (lotChange < 0) {
    statements.push({ sql: `UPDATE branch_batch_stock SET quantity=quantity+@lotChange, updated_at=datetime('now')
      WHERE batch_id=@batch AND branch_id=@branch`, params })
  }
  if (branchChange > 0) {
    statements.push({ sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(@product,@branch,@branchChange)
      ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=quantity+excluded.quantity`, params })
  } else if (branchChange < 0) {
    statements.push({ sql: 'UPDATE branch_stock SET quantity=quantity+@branchChange WHERE product_id=@product AND branch_id=@branch', params })
  }
  if (branchChange !== 0) {
    statements.push({ sql: 'UPDATE products SET stock_quantity=COALESCE(stock_quantity,0)+@branchChange, updated_at=CURRENT_TIMESTAMP WHERE id=@product', params })
  }
  return statements
}

function movementCost(effect: Effect): MovementCostPair {
  const quantity = Math.abs(effect.lotDelta)
  return resolveMovementCostSnapshot({ quantity, components: [{ quantity, unitCostUsd: effect.unitCostUsd }] })
}

function movementStatement(input: {
  snapshot: Snapshot; effect: Effect; movementType: string; reason: string; kindSql: string; user: SessionUser; extra: { reference: string } & Record<string, unknown>
}): Statement {
  const cost = movementCost(input.effect)
  return {
    sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
        unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at,batch_id,removal_kind)
      VALUES(@product,@productName,@branch,@branchName,@movementType,@quantity,
        @unitCostUsd,@unitCostKhr,@totalCostUsd,@totalCostKhr,@reason,@reference,@userId,@userName,CURRENT_TIMESTAMP,@batch,${input.kindSql})`,
    params: {
      product: input.snapshot.productId, productName: input.effect.productName,
      branch: input.snapshot.branchId, branchName: input.effect.branchName,
      movementType: input.movementType, quantity: Math.abs(input.effect.lotDelta), ...cost,
      reason: input.reason, userId: input.user.id ?? null, userName: actorSnapshot(input.user), batch: input.snapshot.batchId,
      ...input.extra,
    },
  }
}

/**
 * What a Set by received date writes where the dates held more than the branch (X in the table above). `units`: X. `note`: the person's own words, for the row that matches the branch.
 * `counted`: the words of the units only the date held. Kept in revision_json, so a Redo writes the same rows.
 */
type Excess = { units: number; note: string; counted: string }
const excessOf = (units: number, note: string, said: string, textAsSent: boolean): Excess | null =>
  units > 0 ? { units, note: note || said, counted: textAsSent ? said : `Count: ${note}` } : null
const lotSumSql = `(SELECT SUM(s.quantity) FROM product_batches b CROSS JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=@branch WHERE b.variant_product_id=@product)`
const excessUnits = (dates: number | null, branch: number): number => Math.max(0, exactFigure((Number(dates) || 0) - branch))
/** The other dates are part of the figure the branch gets, so they are still what was read. */
const lotSumGuard = (productId: number, branchId: number, dates: number | null): Statement =>
  guard(`abs(COALESCE(${lotSumSql},0)-@dates)<=0.000000001`, { product: productId, branch: branchId, dates: Number(dates) || 0 })
const matchedRow = (excess: Excess, reference: string, prefix = '') => ({ b: null, type: 'adjustment', quantity: excess.units, reason: `${prefix}${excess.note}`, reference })
const dateOnlyRow = (excess: Excess, batchId: number, quantity: number, note: string, reference: string, prefix = '') =>
  ({ b: batchId, type: 'adjustment', quantity: -quantity, reason: `${prefix}${excess.counted} (${note})`, reference, kind: 'count' })

/** The group of the last movement written under a Set's reference. */
const storedKindSql = (reference: string) => `(SELECT removal_kind FROM inventory_movements WHERE reference_id=${reference} ORDER BY id DESC LIMIT 1)`

// The forward half: the movement(s) of one applied generation. Untagged
// downward is a plain 'remove' (a loss); tagged downward is EXACTLY the
// tagged Remove path's HOLD plan; upward is an 'adjustment'. `redoOf` is the
// reference of the generation a Redo repeats: its row says the group, as it
// was stored or as an administrator sorted it since.
function forwardMovementStatements(before: Snapshot, effect: Effect, user: SessionUser, reference: string, operationId: string | null, redoOf?: string): Statement[] {
  const quantity = Math.abs(effect.lotDelta)
  if (effect.lotDelta < 0 && effect.tag) {
    const [activeGuard, lotInsert, holdMovement] = planHoldAsTagged({
      productId: before.productId, productName: effect.productName, branchId: before.branchId, branchName: effect.branchName,
      batchId: before.batchId, quantity, tag: effect.tag, source: 'remove', reason: effect.reason,
      cost: movementCost(effect), referenceId: reference,
      actor: { userId: user.id ?? null, userName: actorSnapshot(user) },
    })
    // Remember WHICH held row this generation created, so its undo can take
    // exactly those units back out of it. last_insert_rowid() is the held row
    // here: the UPDATE between the two inserts inserts nothing itself.
    const remember = operationId ? [{
      sql: "UPDATE stock_lot_adjustment_operations SET revision_json=json_set(revision_json,'$.heldLotId',last_insert_rowid()) WHERE id=@operation",
      params: { operation: operationId },
    }] : []
    return [activeGuard, lotInsert, ...remember, holdMovement]
  }
  return [movementStatement({
    snapshot: before, effect, user, movementType: effect.lotDelta > 0 ? 'adjustment' : 'remove',
    reason: effect.reason,
    ...(redoOf === undefined ? { kindSql: '@removalKind', extra: { reference, removalKind: effect.removalKind } } : { kindSql: storedKindSql('@redoOf'), extra: { reference, redoOf } }),
  })]
}

/** All rows of one Set of one date: the two of `excess` first, then the units the branch really gave or got. */
function setMovementStatements(before: Snapshot, effect: Effect, user: SessionUser, reference: string, operationId: string | null, excess: Excess | null, note: string, redoOf?: string): Statement[] {
  if (!excess) return forwardMovementStatements(before, effect, user, reference, operationId, redoOf)
  const dateOnly = Math.min(excess.units, Math.max(0, -effect.lotDelta)), left = exactFigure(effect.lotDelta + dateOnly), prefix = redoOf === undefined ? '' : 'Redo: '
  return [
    datesMovementStatement([matchedRow(excess, reference, prefix), ...(dateOnly > 0 ? [dateOnlyRow(excess, before.batchId, dateOnly, note, reference, prefix)] : [])],
      { product: before.productId, productName: effect.productName, branch: before.branchId, branchName: effect.branchName, userId: user.id ?? null, userName: actorSnapshot(user) }),
    ...(left ? forwardMovementStatements(before, { ...effect, lotDelta: left }, user, reference, operationId, redoOf) : []),
  ]
}

/** `excess`: X in the table above. */
function snapshotAfter(before: Snapshot, request: StockLotSetRequest, excess: number): { after: Snapshot; lotDelta: number } | null {
  const lotDelta = request.setScope === 'lot' ? request.quantity - before.lotQuantity : request.quantity - before.branchQuantity
  const lotQuantity = before.lotQuantity + lotDelta
  const branchLeft = request.setScope === 'lot' ? before.branchQuantity + excess + lotDelta : request.quantity
  if (!(lotQuantity >= 0) || !(exactFigure(branchLeft) >= 0)) return null
  const branchQuantity = Math.max(0, branchLeft) // binary dust alone
  return {
    lotDelta,
    after: {
      ...before, lotQuantity, branchQuantity,
      lotExists: before.lotExists || (lotQuantity > 0 ? 1 : 0),
      branchExists: before.branchExists || (branchQuantity > 0 ? 1 : 0),
    },
  }
}

function describe(request: StockLotSetRequest, productName: string, receivedAt: string | null): string {
  const lot = receivedAt ? String(receivedAt).slice(0, 10) : `#${request.batchId}`
  return request.setScope === 'lot'
    ? `Set ${productName} received ${lot} to ${request.quantity}`
    : `Set ${productName} branch total to ${request.quantity} (received ${lot})`
}

// The movement's own words for what the Set did, lot first: "Set received
// 2026-09-02 from 3 to 30". The old "Set received date to 30" read as a change
// of DATE and hid that the Set moved one lot by 27 (owner report, 6 Oct 2026).
function setNote(request: StockLotSetRequest, before: Snapshot, after: Snapshot, receivedAt: string | null): string {
  const lot = receivedAt ? String(receivedAt).slice(0, 10) : `#${request.batchId}`
  return request.setScope === 'lot'
    ? `Set received ${lot} from ${before.lotQuantity} to ${after.lotQuantity}`
    : `Set branch total from ${before.branchQuantity} to ${after.branchQuantity}, received ${lot}`
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

// A Set to the figure stock already has (a sale got there first) changes nothing, but it can still be what makes every line of the latest Issue match: the close runs alone, pinned by the
// same state guard, and the answer says whether it landed. There is no operation and no history row: there is nothing to undo.
async function closeUnchanged(
  db: D1Compat, user: SessionUser, unchanged: StockLotSetResult, set: { productId: number; branchId: number; operation: string }, guards: Statement[],
  markWritten: () => Promise<void>, atomicMark?: import('./stockMutationReceipt').StockMutationAtomicMark,
): Promise<StockLotSetResult> {
  const sessionId = crypto.randomUUID(), closingAt = new Date().toISOString()
  const closeArgs = { ...set, organization: user.organization_id ?? null, generation: 0, actorId: user.id, actorName: actorSnapshot(user) ?? '' }
  const statements = [...guards, ...closeIssueStatements(closeArgs, closingAt, { sessionId, answer: false })]
  if (!atomicMark) await markWritten()
  try {
    if (atomicMark?.execute) await atomicMark.execute(db, statements)
    else await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    if (atomicMark?.answered?.(error)) throw error
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    if (isMaintenanceError(error)) return MAINTENANCE_RESPONSE
    return conflict('Stock changed while saving. No correction was applied; refresh and try again.', 'stock_conflict', { productId: set.productId, ...(unchanged.body.productName ? { productName: unchanged.body.productName } : {}) })
  }
  // One read: whether the difference closed, and the count tasks that closed with it.
  const tasksRead = closedTasksSelect(closeArgs, closingAt, sessionId)
  const made = await db.prepare(`SELECT EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@sid) AS closed, ${tasksRead.expr} AS tasks`).get<{ closed: number; tasks: string | null }>({ ...tasksRead.params, sid: sessionId })
  const closedTasks = made?.tasks ? JSON.parse(made.tasks) as string[] : []
  return { status: 200, body: { ...unchanged.body, issue_closed: made?.closed === 1, ...(closedTasks.length ? { closed_tasks: closedTasks } : {}) } }
}

// ALL RECEIVED DATES OF ONE PRODUCT IN ONE SET (6.0.3799). A product counted date by date is one statement about the product: either every date is written, or none.
// Each date keeps the shape of a single lot Set (its own operation row, stock-set:<operation>:<generation> reference and movement), so the ledger, the Stock Changes preview and the
// branch facts read them as before; what joins them is ONE action_history row and revision_json.group = the first date's operation id, which Undo and Redo replay as a whole.
// Every statement reads the dates from one JSON parameter, so the number of statements does not grow with the number of dates.
//   guards   every date's shown quantity (and that it is a date of this product with a row at this branch), and the shown branch quantity
//   writes   each date to its counted figure; the branch by the sum of the date changes (refused if that would leave the branch below 0)
export type StockLotSetDate = { batchId: number; quantity: number; expectedLotQuantity: number }
export type StockLotSetDatesRequest = { productId: number; branchId: number; setScope: 'lot'; lots: StockLotSetDate[]; expectedBranchQuantity: number; reason: string; /** Asked only when the branch total goes down. */ stock_reason?: unknown; conditionTag: null; /** `lots` are the app's own spread of this typed total (lib/countSpread.ts); the server works it out itself and writes only if it is the same. */ total?: number }

export const STOCK_SET_TOO_MANY_DATES = 'stock_set_too_many_dates'
// Binary dust (0.1 + 0.2 - 0.6) must neither refuse a write nor be stored.
const exactFigure = (value: number) => Math.round(value * 1e9) / 1e9
const validFigure = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000
const invalidDates = (): StockLotSetResult => ({ status: 400, body: { error: 'A Set of several received dates needs each date once, with its quantity and the quantity shown, and the branch quantity shown.', code: 'invalid_stock_set' } })

const EACH_DATE = "SELECT json_extract(value,'$.b') FROM json_each(@lines)"
// The movements of several dates in one statement: the figures, the reference and the group come from each line of @moves. A line with `redoOf` repeats an undone one and
// takes the group that row has now.
function datesMovementStatement(lines: unknown[], params: Record<string, unknown>): Statement {
  const line = (key: string) => `json_extract(j.value,'$.${key}')`
  return {
    sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
        unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at,batch_id,removal_kind)
      SELECT @product,@productName,@branch,@branchName,${line('type')},${line('quantity')},${line('unitCostUsd')},${line('unitCostKhr')},${line('totalCostUsd')},${line('totalCostKhr')},
        ${line('reason')},${line('reference')},@userId,@userName,CURRENT_TIMESTAMP,${line('b')},CASE WHEN ${line('redoOf')} IS NULL THEN ${line('kind')} ELSE ${storedKindSql(line('redoOf'))} END
      FROM json_each(@moves) j ORDER BY j.key`,
    params: { ...params, moves: JSON.stringify(lines) },
  }
}
// The Undo of a Set's movements: one counter-movement for each row the last generation wrote (`references` name them), so every one of them is marked as taken back.
// It moves the same units the other way, at the row's own date and cost, and says the row's own reason.
function counterStatement(references: string[], params: Record<string, unknown>): Statement {
  return {
    sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
        unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at,batch_id)
      SELECT @product,@productName,@branch,@branchName,CASE WHEN f.movement_type='adjustment' AND f.quantity>0 THEN 'remove' ELSE 'adjustment' END,ABS(f.quantity),
        f.unit_cost_usd,f.unit_cost_khr,f.total_cost_usd,f.total_cost_khr,
        'Undo: ' || CASE WHEN f.reason LIKE 'Redo: %' THEN substr(f.reason,7) ELSE COALESCE(f.reason,'') END,'revert:' || f.id,@userId,@userName,CURRENT_TIMESTAMP,f.batch_id
      FROM json_each(@references) j CROSS JOIN inventory_movements f ON f.reference_id=j.value ORDER BY j.key,f.id`,
    params: { ...params, references: JSON.stringify(references) },
  }
}
/**
 * The rows of one changed date, in the order they are written. `dateOnly` units the branch never had, and units that only moved to another received date, are a count; the units that left the
 * branch have the group of the chosen reason, in the LAST row of the date (that is the row storedKindSql reads). One row when nothing moved, or when all of it is a count.
 */
function dateRows(delta: number, dateOnly: number, moved: number, removalKind: RemovalKind | null): Array<{ quantity: number; kind: RemovalKind | null; dateOnly?: true }> {
  if (delta > 0) return [{ quantity: delta, kind: null }]
  const had = exactFigure(-delta - dateOnly), gone = exactFigure(had - moved)
  const rows: ReturnType<typeof dateRows> = dateOnly > 0 ? [{ quantity: dateOnly, kind: 'count', dateOnly: true }] : []
  if (moved > 0 && gone > 0) rows.push({ quantity: moved, kind: 'count' }, { quantity: gone, kind: removalKind })
  else if (had > 0) rows.push({ quantity: had, kind: gone > 0 ? removalKind : 'count' })
  return rows
}
/** `pool` units laid on the lowered dates, from the first one on. */
function laidOn(pool: number, lowered: number[]): number[] {
  return lowered.map(units => {
    const taken = exactFigure(Math.min(pool, units))
    pool = exactFigure(pool - taken)
    return taken
  })
}
/**
 * Per change, how many of its lowered units only the date held (`excess` of them), and how many the raised dates took up. Only a loss is split by the second, one nobody sorted yet (null) too;
 * a count is a count for all its units.
 */
function loweredUnits(deltas: number[], excess: number, removalKind: RemovalKind | null): { dateOnly: number[]; moved: number[] } {
  const lowered = deltas.map(delta => Math.max(0, -delta)), dateOnly = laidOn(excess, lowered)
  return { dateOnly, moved: laidOn(removalKind === 'count' ? 0 : deltas.reduce((sum, delta) => sum + Math.max(0, delta), 0), lowered.map((units, at) => exactFigure(units - dateOnly[at]))) }
}

export async function applyStockLotSetDates(
  db: D1Compat,
  user: SessionUser,
  requestId: string,
  request: StockLotSetDatesRequest,
  maxDates: number,
  atomicMark: import('./stockMutationReceipt').StockMutationAtomicMark,
  closeIssue = false,
): Promise<StockLotSetResult> {
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') return { status: 403, body: { error: 'Stock adjustments require Full Access to Inventory.' } }
  if (!Array.isArray(request.lots) || !request.lots.length) return invalidDates()
  if (request.lots.length > maxDates) return { status: 400, body: { error: `Too many received dates for one Set (most ${maxDates}). Set them on Products. No stock was changed.`, code: STOCK_SET_TOO_MANY_DATES, max: maxDates } }
  if (request.lots.some(line => !line || !Number.isSafeInteger(line.batchId) || line.batchId <= 0 || !validFigure(line.quantity) || !validFigure(line.expectedLotQuantity))
    || new Set(request.lots.map(line => line.batchId)).size !== request.lots.length || !validFigure(request.expectedBranchQuantity)
    || (request.total !== undefined && !validFigure(request.total))) return invalidDates()
  // Without the operation table there is no Undo, and several dates without one Undo is not offered.
  if (!await operationsAvailable(db) || !atomicMark.execute) return { status: 503, body: { error: 'Stock recording is unavailable. No stock was changed.', code: 'stock_schema_unavailable' } }

  let landing: BranchEffect
  try {
    landing = await requestBranchEffect(db, request.branchId, null)
  } catch (error) {
    const refusal = branchEffectRefusal(error)
    if (refusal) return { status: 409, body: refusal }
    throw error
  }
  // Loaded only for a spread of one total: every other Set reads and imports as before.
  const spread = request.total === undefined ? null
    : { order: (await import('./productBatches')).TILL_LOT_ORDER_SQL, of: (await import('./countSpread')).spreadTotal }
  const facts = await db.prepare(`SELECT
      (SELECT name FROM products WHERE id=@product) AS product_name,
      (SELECT name FROM branches WHERE id=@branch) AS branch_name,
      COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0) AS branch_quantity,
      EXISTS(SELECT 1 FROM branch_stock WHERE product_id=@product AND branch_id=@branch) AS branch_exists,
      ${lotSumSql} AS dates_quantity,
      (SELECT json_group_array(json_object('b',b.id,'cost',b.unit_cost_usd,'received',b.received_at,'active',b.is_active,'lot',s.quantity))
        FROM json_each(@ids) j CROSS JOIN product_batches b ON b.id=j.value AND b.variant_product_id=@product
        CROSS JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=@branch) AS dates${!spread ? '' : `,
      (SELECT json_group_array(json_object('b',d.id,'q',d.quantity)) FROM (SELECT pb.id AS id, s.quantity AS quantity
        FROM product_batches pb CROSS JOIN branch_batch_stock s ON s.batch_id=pb.id AND s.branch_id=@branch
        WHERE pb.variant_product_id=@product AND pb.is_active=1 AND s.quantity>0 ORDER BY ${spread.order}) d) AS stocked`}`)
    .get<{ product_name: string | null; branch_name: string | null; branch_quantity: number; branch_exists: number; dates_quantity: number | null; dates: string | null; stocked?: string | null }>(
      { product: request.productId, branch: request.branchId, ids: JSON.stringify(request.lots.map(line => line.batchId)) })
  if (!facts?.product_name) return { status: 404, body: { error: 'Product not found' } }
  if (!facts.branch_name) return { status: 400, body: { error: 'An active branch is required before stock can be changed' } }
  const productName = facts.product_name
  const named = { productId: request.productId, productName }
  const read = new Map((JSON.parse(facts.dates || '[]') as Array<{ b: number; cost: number | null; received: string | null; active: number | null; lot: number }>).map(date => [date.b, date]))
  // A date of another product, or one with nothing recorded at this branch.
  if (request.lots.some(line => !read.has(line.batchId))) return conflict(`A selected received date of ${productName} does not belong to it at this branch. No stock was changed.`, 'batch_mismatch', named)
  const branchQuantity = Number(facts.branch_quantity) || 0, branchExists = Number(facts.branch_exists) ? 1 : 0
  const changedSince = () => conflict(`Stock of ${productName} changed since it was loaded. No stock was changed; count it again.`, 'stock_conflict', named)
  // Within 1e-9: a date read through JSON loses the last binary digit of a decimal figure (0.1+0.2 comes back as 0.3).
  const moved = (shown: number, now: number) => Math.abs(shown - now) > 1e-9
  if (moved(request.expectedBranchQuantity, branchQuantity) || request.lots.some(line => moved(line.expectedLotQuantity, read.get(line.batchId)!.lot))) return changedSince()
  // A spread of one total: exactly the lines the rule gives on the dates as they are now, and the branch ends at the total. The sender's arithmetic is never trusted.
  if (spread) {
    const stocked = (JSON.parse(facts.stocked || '[]') as Array<{ b: number; q: number }>).map(date => ({ batchId: date.b, quantity: date.q }))
    const ours = spread.of(stocked, branchQuantity, request.total!)
    const sent = new Map(request.lots.map(line => [line.batchId, line.quantity]))
    if (ours.uncovered || ours.lines.length !== request.lots.length || ours.lines.some(line => !sent.has(line.batchId) || moved(sent.get(line.batchId)!, line.to))) return changedSince()
  }
  const changes = request.lots.map(line => ({ line, date: read.get(line.batchId)!, delta: exactFigure(line.quantity - read.get(line.batchId)!.lot) }))
  const units = excessUnits(facts.dates_quantity, branchQuantity)
  const branchAfter = Math.max(0, exactFigure(changes.reduce((sum, change) => sum + change.delta, branchQuantity + units))) // never below 0: a date gives no more than it holds
  const after = { branchQuantity: branchAfter, lotExists: 1, branchExists: branchExists || (branchAfter > 0 ? 1 : 0) }
  const guardParams = {
    product: request.productId, branch: request.branchId, branchQty: branchQuantity, branchExists, count: request.lots.length,
    lines: JSON.stringify(changes.map(change => ({ b: change.line.batchId, lot: change.date.lot }))),
  }
  const guards: Statement[] = [
    guard(`(SELECT COUNT(*) FROM json_each(@lines) j CROSS JOIN product_batches b ON b.id=json_extract(j.value,'$.b') AND b.variant_product_id=@product
      CROSS JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=@branch AND abs(s.quantity-json_extract(j.value,'$.lot'))<=0.000000001)=@count`, guardParams),
    guard(`abs(COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0)-@branchQty)<=0.000000001
      AND EXISTS(SELECT 1 FROM branch_stock WHERE product_id=@product AND branch_id=@branch)=@branchExists`, guardParams),
    ...(units ? [lotSumGuard(request.productId, request.branchId, facts.dates_quantity)] : []),
  ]
  // Raises first, so the running branch figure of no date is ever below the figure left at the end.
  const changed = changes.filter(change => change.delta !== 0).sort((left, right) => right.delta - left.delta)
  // Every date is as counted and the branch still lacks units of them: the first date carries the row that matches it.
  const moving = changed.length || !units ? changed : changes.slice(0, 1)
  const base = {
    success: true, branchId: request.branchId, productId: request.productId, productName, setScope: 'lot', createdSibling: false, movementType: 'set',
    ...(moving.some(change => change.line.quantity > 0 && Number(change.date.active) !== 1) ? { reactivated: true } : {}),
    before: { branchQuantity, lotExists: 1, branchExists }, after,
  }
  if (!moving.length) {
    const unchanged: StockLotSetResult = { status: 200, body: { ...base, quantity: 0, lines: [], issue_closed: false } }
    if (!closeIssue) return unchanged
    return closeUnchanged(db, user, unchanged, { productId: request.productId, branchId: request.branchId, operation: requestId }, addressedStatements(landing, guards), async () => {}, atomicMark)
  }
  const rule = await askStockCorrection(db, user, { before: branchQuantity, after: branchAfter, stock_reason: request.stock_reason, reason: request.reason,
    movesBetweenDates: moving.some(change => change.delta < 0), receivedDate: 'existing' })
  if (!rule.ok) return rule
  const receives = moving[0].delta > 0 || branchAfter > branchQuantity
  if (moving[0].delta > 0) {
    try { await requireReceivingBranch(db, request.branchId) } catch (error) {
      if (isReceivingBranchError(error)) return { status: 409, body: RECEIVING_BRANCH_INACTIVE }
      throw error
    }
  }
  const excess = excessOf(units, request.reason.trim(), rule.text, false)

  const group = crypto.randomUUID()
  const requestJson = JSON.stringify(request)
  let running = branchQuantity, runningExists = branchExists
  const counts = loweredUnits(moving.map(change => change.delta), units, rule.removalKind)
  let prepared: Array<{ op: string; rid: string; before: Snapshot; after: Snapshot; movements: Array<Record<string, unknown>>; change: typeof moving[number] }>
  try {
    prepared = moving.map((change, index) => {
      const op = index === 0 ? group : crypto.randomUUID()
      const from: Snapshot = { productId: request.productId, branchId: request.branchId, batchId: change.line.batchId, lotQuantity: change.date.lot, branchQuantity: running, lotExists: 1, branchExists: runningExists }
      running = exactFigure(running + change.delta + (index === 0 ? units : 0))
      runningExists = runningExists || (running > 0 ? 1 : 0)
      const to: Snapshot = { ...from, lotQuantity: change.line.quantity, branchQuantity: running, branchExists: runningExists }
      const effect: Effect = { productName, branchName: facts.branch_name, unitCostUsd: change.date.cost ?? null, lotDelta: change.delta, tag: null, reason: rule.text, removalKind: rule.removalKind }
      const note = setNote({ setScope: 'lot', batchId: change.line.batchId } as StockLotSetRequest, from, to, change.date.received)
      return {
        op, rid: index === 0 ? requestId : `${requestId}~${index}`, before: from, after: to, change,
        movements: [...(excess && index === 0 ? [matchedRow(excess, stockSetReference(op, 0))] : []), ...dateRows(change.delta, counts.dateOnly[index], counts.moved[index], rule.removalKind).map(row =>
          row.dateOnly ? dateOnlyRow(excess!, change.line.batchId, row.quantity, note, stockSetReference(op, 0))
            : { b: change.line.batchId, type: change.delta > 0 ? 'adjustment' : 'remove', quantity: row.quantity,
              ...movementCost({ ...effect, lotDelta: row.quantity }), reason: `${rule.text} (${note})`, reference: stockSetReference(op, 0), kind: row.kind })],
      }
    })
  } catch { return { status: 400, body: { error: 'Movement cost is out of range' } } }
  const response = {
    ...base, quantity: changed.length ? exactFigure(moving.reduce((sum, change) => sum + Math.abs(change.delta), 0)) : units,
    lines: prepared.map(part => ({ batchId: part.change.line.batchId, operation_id: part.op, before: part.before, after: part.after })),
    operation_id: group, generation: 0, server_recorded: true, issue_closed: false,
  }
  const requestDigest = await digest(requestJson)
  // What was stored, beside the request as it was sent: an administrator may change the list of reasons, and an Undo or Redo repeats this.
  const recorded = { reason: rule.text, removal_kind: rule.removalKind }
  const operations = prepared.map((part, index) => ({
    op: part.op, rid: part.rid, before: part.before, after: part.after, revision: { generation: 0, unitCostUsd: part.change.date.cost ?? null, group, ...recorded, ...(excess && index === 0 ? { excess } : {}) },
    // The first row holds the whole request and the whole answer (a repeat is answered from it); each other row reads as the single Set of its own date.
    request: index === 0 ? request : { productId: request.productId, branchId: request.branchId, batchId: part.change.line.batchId, quantity: part.change.line.quantity, setScope: 'lot', reason: request.reason, conditionTag: null },
    response: index === 0 ? response : {},
  }))
  const writeParams = {
    ...guardParams, lines: JSON.stringify(moving.map(change => ({ b: change.line.batchId, to: change.line.quantity }))), branchQty: branchAfter, branchExists: after.branchExists,
    productDelta: exactFigure(branchAfter - branchQuantity), actor: user.id, actorName: actorSnapshot(user), digest: requestDigest, operations: JSON.stringify(operations),
    group, payload: JSON.stringify({ applier: STOCK_LOT_SET_KIND, operation_id: group, generation: 0 }), label: `Set ${productName} on ${moving.length} received date${moving.length > 1 ? 's' : ''}`,
  }
  const statements: Statement[] = [
    ...guards,
    ...(receives ? [receivingBranchAssertion(request.branchId)] : []),
    { sql: `INSERT INTO stock_lot_adjustment_operations(id,actor_id,request_id,request_json,request_digest,response_json,before_json,after_json,revision_json)
      SELECT json_extract(j.value,'$.op'),@actor,json_extract(j.value,'$.rid'),json_extract(j.value,'$.request'),@digest,json_extract(j.value,'$.response'),
        json_extract(j.value,'$.before'),json_extract(j.value,'$.after'),json_extract(j.value,'$.revision') FROM json_each(@operations) j ORDER BY j.key`, params: writeParams },
    ...(receives ? [productStockGuardStatement([request.productId], 'active')] : []),
    // 0154: positive lot stock needs an active lot. Activate first.
    { sql: `UPDATE product_batches SET is_active=1, updated_at=datetime('now') WHERE id IN (${EACH_DATE} WHERE json_extract(value,'$.to')>0) AND is_active IS NOT 1`, params: writeParams },
    { sql: `UPDATE branch_batch_stock SET quantity=(SELECT json_extract(j.value,'$.to') FROM json_each(@lines) j WHERE json_extract(j.value,'$.b')=branch_batch_stock.batch_id), updated_at=datetime('now')
      WHERE branch_id=@branch AND batch_id IN (${EACH_DATE})`, params: writeParams },
    { sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) SELECT @product,@branch,@branchQty WHERE @branchExists=1
      ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=excluded.quantity`, params: writeParams },
    { sql: 'UPDATE products SET stock_quantity=COALESCE(stock_quantity,0)+@productDelta, updated_at=CURRENT_TIMESTAMP WHERE id=@product AND @productDelta<>0', params: writeParams },
    datesMovementStatement(prepared.flatMap(part => part.movements),
      { product: request.productId, productName, branch: request.branchId, branchName: facts.branch_name, userId: user.id ?? null, userName: actorSnapshot(user) }),
    { sql: `INSERT INTO action_history(scope,entity,entity_id,label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
      VALUES('inventory','stock_quantity_set',@product,@label,1,'undoable',@payload,@payload,@actor,@actorName)`, params: writeParams },
    { sql: `UPDATE stock_lot_adjustment_operations SET history_id=last_insert_rowid(),
      response_json=CASE WHEN id=@group THEN json_set(response_json,'$.action_history_id',last_insert_rowid()) ELSE response_json END
      WHERE id IN (SELECT json_extract(value,'$.op') FROM json_each(@operations))`, params: writeParams },
    // After the quantity statements, so the match is judged against the stock this Set leaves.
    ...(closeIssue ? closeIssueStatements({ productId: request.productId, branchId: request.branchId, organization: user.organization_id ?? null, operation: group, generation: 0, actorId: user.id, actorName: actorSnapshot(user) ?? '' }) : []),
  ]
  const previous = () => db.prepare('SELECT response_json FROM stock_lot_adjustment_operations WHERE actor_id=@actor AND request_id=@request')
    .get<{ response_json: string }>({ actor: user.id, request: requestId })
  try {
    await atomicMark.execute(db, addressedStatements(landing, statements))
  } catch (error) {
    if (atomicMark.answered?.(error)) throw error
    // A rejected batch may have committed with its answer lost: the own stored operation is the true result. A failed look throws, which answers "result unknown".
    const own = await previous()
    if (own) return { status: 200, body: JSON.parse(own.response_json) }
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    const activeGuard = productStockGuardError(error)
    if (activeGuard) throw activeGuard
    if (isMaintenanceError(error)) return MAINTENANCE_RESPONSE
    if (isReceivingBranchError(error)) return { status: 409, body: RECEIVING_BRANCH_INACTIVE }
    if (isBranchRedirectGuardError(error)) return { status: 409, body: await branchRedirectGuardRefusal(db, landing.addressedBranchId, null) }
    // Only an in-batch guard proves that nothing was written; any other error leaves the result unknown.
    if (!/constraint failed|malformed JSON|bad JSON path/i.test(String(error))) throw error
    return changedSince()
  }
  const stored = await previous()
  return { status: 200, body: stored ? JSON.parse(stored.response_json) : response, recorded }
}

/**
 * Apply one scoped Set. `markWritten` is the 0192 receipt barrier; it is
 * called immediately before the single atomic batch and never earlier.
 */
export async function applyStockLotSet(
  db: D1Compat,
  user: SessionUser,
  requestId: string | null,
  request: StockLotSetRequest,
  markWritten: () => Promise<void> = async () => {},
  // X-Branch-Redirect: a Set addressed to a branch that has since been disabled is applied at the active branch the
  // operator confirmed (on the lot as it exists there); without it the Set is refused branch_redirect_required.
  redirectTarget: RedirectTarget = null,
  atomicMark?: import('./stockMutationReceipt').StockMutationAtomicMark,
  // ic_lot_counts: a Set that leaves every line of the product's latest Issue matching stock closes that Issue in the same batch (lib/stockSetClosesIssue.ts); answered as issue_closed.
  closeIssue = false,
): Promise<StockLotSetResult> {
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return { status: 403, body: { error: 'Stock adjustments require Full Access to Inventory.' } }
  }
  if (request.setScope !== 'lot' && request.setScope !== 'branch') return { status: 400, body: { error: 'Invalid set scope.', code: 'invalid_set_scope' } }
  if (!Number.isSafeInteger(request.batchId) || request.batchId <= 0) {
    return { status: 400, body: { error: 'An existing received date must be selected.', code: 'batch_required' } }
  }
  if (!Number.isFinite(request.quantity) || request.quantity < 0) return { status: 400, body: { error: 'Quantity cannot be negative' } }

  const recordOperation = await operationsAvailable(db)
  const operationRequestId = requestId || crypto.randomUUID()
  const requestJson = JSON.stringify(request)
  const previous = () => db.prepare('SELECT * FROM stock_lot_adjustment_operations WHERE actor_id=@actor AND request_id=@request')
    .get<OperationRow>({ actor: user.id, request: operationRequestId })
  const replay = (row: OperationRow): StockLotSetResult => row.request_json !== requestJson
    ? conflict('client_request_id was already used for different stock adjustment data.', 'idempotency_conflict')
    : { status: 200, body: { ...JSON.parse(row.response_json), replayed: true } }
  // Under the receipt wrapper (atomicMark) a repeat was already answered from its receipt, which commits in the same batch as the operation row, so no operation row can exist for a request the
  // wrapper let through: the look-up is skipped there (one D1 call per Set). Called without the wrapper (Products' PATCH), the operation row is what answers a repeat.
  if (recordOperation && requestId && !atomicMark?.execute) {
    const existing = await previous()
    if (existing) return replay(existing)
  }
  let landing: BranchEffect
  try {
    landing = await requestBranchEffect(db, request.branchId, redirectTarget)
  } catch (error) {
    const refusal = branchEffectRefusal(error)
    if (refusal) return { status: 409, body: refusal }
    throw error
  }
  if (landing.redirected) request = { ...request, branchId: landing.effectBranchId, batchId: Number(await landingLotId(db, landing, request.batchId)) }

  const facts = await db.prepare(`SELECT
      (SELECT name FROM products WHERE id=@product) AS product_name,
      (SELECT name FROM branches WHERE id=@branch) AS branch_name,
      (SELECT variant_product_id FROM product_batches WHERE id=@batch) AS lot_product_id,
      (SELECT unit_cost_usd FROM product_batches WHERE id=@batch) AS unit_cost_usd,
      (SELECT received_at FROM product_batches WHERE id=@batch) AS received_at,
      (SELECT is_active FROM product_batches WHERE id=@batch) AS lot_active,
      COALESCE((SELECT quantity FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch),0) AS lot_quantity,
      COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0) AS branch_quantity,
      EXISTS(SELECT 1 FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch) AS lot_exists,
      EXISTS(SELECT 1 FROM branch_stock WHERE product_id=@product AND branch_id=@branch) AS branch_exists,
      ${request.setScope === 'lot' ? lotSumSql : 'NULL'} AS dates_quantity`)
    .get<{ product_name: string | null; branch_name: string | null; lot_product_id: number | null; unit_cost_usd: number | null; received_at: string | null; lot_active: number | null; dates_quantity: number | null
      lot_quantity: number; branch_quantity: number; lot_exists: number; branch_exists: number }>({ product: request.productId, branch: request.branchId, batch: request.batchId })
  if (!facts?.product_name) return { status: 404, body: { error: 'Product not found' } }
  if (!facts.branch_name) return { status: 400, body: { error: 'An active branch is required before stock can be changed' } }
  if (Number(facts.lot_product_id) !== request.productId) return conflict('Selected received date does not belong to this product.', 'batch_mismatch')

  const before: Snapshot = {
    productId: request.productId, branchId: request.branchId, batchId: request.batchId,
    lotQuantity: Number(facts.lot_quantity) || 0, branchQuantity: Number(facts.branch_quantity) || 0,
    lotExists: Number(facts.lot_exists) ? 1 : 0, branchExists: Number(facts.branch_exists) ? 1 : 0,
  }
  // An approved count line: the target is what the count found, applied to the quantity read above, and pinned by stateGuard in the batch below.
  let variance: { counted: number; seen: number; wanted: number; clamped?: true } | undefined
  if (request.variance) {
    const { counted, seen } = request.variance
    if (!atomicMark?.execute) return { status: 400, body: { error: 'A count variance is applied only under an approval claim.', code: 'variance_requires_claim' } }
    if (!Number.isFinite(counted) || !Number.isFinite(seen) || counted < 0 || seen < 0) return { status: 400, body: { error: 'A count variance needs the counted and the seen figures.', code: 'invalid_variance' } }
    const wanted = (request.setScope === 'lot' ? before.lotQuantity : before.branchQuantity) + counted - seen
    const target = Math.max(0, wanted)
    if (Math.abs(target - Math.round(target)) > 0.000000001) return conflict('The count does not leave a whole number of units.', 'inventory_check_target_not_whole')
    request = { ...request, quantity: Math.round(target) }
    variance = { counted, seen, wanted, ...(wanted < 0 ? { clamped: true as const } : {}) }
  }
  if ((request.expectedLotQuantity !== undefined && request.expectedLotQuantity !== before.lotQuantity)
    || (request.expectedBranchQuantity !== undefined && request.expectedBranchQuantity !== before.branchQuantity)) {
    // The figures the writer itself just read (the facts statement above): the screen patches its row to them and the person confirms or recounts. No extra read.
    return conflict('Stock changed since this received date was loaded. Refresh and try again.', 'stock_conflict', { current: { lotQuantity: before.lotQuantity, branchQuantity: before.branchQuantity } })
  }
  const units = excessUnits(facts.dates_quantity, before.branchQuantity)
  const planned = snapshotAfter(before, request, units)
  if (!planned) return conflict('The selected received date does not have enough stock for this branch total.', 'selected_lot_unavailable')
  const { after, lotDelta } = planned
  // The lowered units the branch really had: only those can lie aside as damaged, or be lost.
  const had = exactFigure(Math.max(0, -lotDelta - units))
  if (request.conditionTag && !had) {
    return { status: 400, body: { error: lotDelta < 0 ? 'The branch has none of these units to set aside. Save it without a condition. សាខាគ្មានទំនិញទាំងនេះដើម្បីទុកដោយឡែកទេ។ រក្សាទុកដោយមិនជ្រើសស្ថានភាព។'
      : 'A condition tag can only be recorded when Set lowers stock.', code: 'set_tag_requires_decrease' } }
  }
  // The figure the person set: the received date or the branch total; the branch alone, where the date is right and the branch lacks its units. Units set aside as damaged are not lost yet, so
  // they have a Note alone.
  const rule = await askStockCorrection(db, user, { ...(lotDelta === 0 && units ? { before: before.branchQuantity, after: after.branchQuantity }
    : { before: request.setScope === 'lot' ? before.lotQuantity : before.branchQuantity, after: request.quantity }),
    stock_reason: request.stock_reason, reason: request.reason, receivedDate: 'existing', textAsSent: !!request.variance, ...(request.conditionTag ? { fixedKind: null } : request.variance?.moved ? { fixedKind: 'count' as const } : {}) })
  if (!rule.ok) return rule
  const base = {
    success: true, branchId: request.branchId, productId: request.productId, productName: facts.product_name,
    batchId: request.batchId, setScope: request.setScope, createdSibling: false,
    // A write that finds the lot retired puts it back in use (0154): the caches that list received dates must hear about it, which is not the quantity-only change a sale is.
    ...(after.lotQuantity > 0 && Number(facts.lot_active) !== 1 && lotDelta !== 0 ? { reactivated: true } : {}),
    ...(variance ? { variance } : {}),
  }
  if (lotDelta === 0 && !units) {
    const unchanged: StockLotSetResult = { status: 200, body: { ...base, movementType: 'set', quantity: 0, before, after, issue_closed: false } }
    if (!closeIssue || request.variance || !recordOperation) return unchanged
    return closeUnchanged(db, user, unchanged, { productId: request.productId, branchId: before.branchId, operation: operationRequestId }, addressedStatements(landing, [stateGuard(before)]), markWritten, atomicMark)
  }
  // A branch brought up to its dates is asked for inside the batch alone (receivingBranchAssertion).
  const receives = lotDelta > 0 || after.branchQuantity > before.branchQuantity
  if (lotDelta > 0) {
    try { await requireReceivingBranch(db, request.branchId) } catch (error) {
      if (isReceivingBranchError(error)) return { status: 409, body: RECEIVING_BRANCH_INACTIVE }
      throw error
    }
  }

  const note = setNote(request, before, after, facts.received_at), excess = excessOf(units, request.reason.trim(), rule.text, !!request.variance)
  const effect: Effect = {
    productName: facts.product_name, branchName: facts.branch_name, unitCostUsd: facts.unit_cost_usd ?? null,
    lotDelta, tag: request.conditionTag, reason: `${rule.text} (${note})`, removalKind: rule.removalKind,
  }
  if (lotDelta) try { movementCost(effect) } catch { return { status: 400, body: { error: 'Movement cost is out of range' } } }
  const recorded = { reason: rule.text, removal_kind: rule.removalKind }
  const operationId = crypto.randomUUID()
  const movementType = lotDelta >= 0 ? 'adjustment' : request.conditionTag ? 'damage_out' : 'remove'
  const payload = JSON.stringify({ applier: STOCK_LOT_SET_KIND, operation_id: operationId, generation: 0 })
  const response = {
    ...base, movementType, quantity: Math.abs(lotDelta) || units, conditionTag: request.conditionTag,
    before, after, operation_id: recordOperation ? operationId : null, generation: 0, server_recorded: recordOperation, issue_closed: false,
  }
  const opParams = {
    operation: operationId, actor: user.id, actorName: actorSnapshot(user), requestId: operationRequestId, requestJson,
    digest: await digest(requestJson), response: JSON.stringify(response), before: JSON.stringify(before), after: JSON.stringify(after),
    // The lot cost captured at apply time: every later generation (undo and
    // redo) posts its movement at this same cost, not at an edited one.
    revision: JSON.stringify({ generation: 0, unitCostUsd: facts.unit_cost_usd ?? null, reason: rule.text, ...(excess ? { excess } : {}) }), payload, label: describe(request, facts.product_name, facts.received_at), product: request.productId,
  }
  const statements: Statement[] = [
    stateGuard(before),
    ...(units ? [lotSumGuard(request.productId, request.branchId, facts.dates_quantity)] : []),
    ...(receives ? [receivingBranchAssertion(request.branchId)] : []),
    ...(recordOperation ? [{ sql: `INSERT INTO stock_lot_adjustment_operations(id,actor_id,request_id,request_json,request_digest,response_json,before_json,after_json,revision_json)
      VALUES(@operation,@actor,@requestId,@requestJson,@digest,@response,@before,@after,@revision)`, params: opParams }] : []),
    ...quantityStatements(before, after),
    ...setMovementStatements(before, effect, user, stockSetReference(operationId, 0), recordOperation ? operationId : null, excess, note),
    ...(recordOperation ? [
      { sql: `INSERT INTO action_history(scope,entity,entity_id,label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
        VALUES('inventory','stock_quantity_set',@product,@label,1,'undoable',@payload,@payload,@actor,@actorName)`, params: opParams },
      { sql: `UPDATE stock_lot_adjustment_operations SET history_id=last_insert_rowid(),
        response_json=json_set(response_json,'$.action_history_id',last_insert_rowid()) WHERE id=@operation`, params: opParams },
      // After the quantity statements, so the match is judged against the stock this Set leaves; conditional in SQL, so issue_closed in the stored answer is exact.
      ...(closeIssue && !request.variance ? closeIssueStatements({ productId: request.productId, branchId: before.branchId, organization: user.organization_id ?? null,
        operation: operationId, generation: 0, actorId: user.id, actorName: actorSnapshot(user) ?? '' }) : []),
    ] : []),
  ]
  if (!atomicMark) await markWritten()
  try {
    if (atomicMark?.execute) {
      await atomicMark.execute(db, addressedStatements(landing, statements))
    } else await executeStockTransaction(db, addressedStatements(landing, statements), 'retry')
  } catch (error) {
    // Out of statements before the batch was sent, or the counts approval this line was written for was taken over or closed first: nothing was written, and the receipt wrapper answers it
    // (a refusal turned into "stock changed" here would tell the person to refresh a count that only needs its next request).
    if (atomicMark?.answered?.(error)) throw error
    if (recordOperation && requestId) {
      const concurrent = await previous()
      if (concurrent) return replay(concurrent)
    }
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    const activeGuard = productStockGuardError(error)
    if (activeGuard) throw activeGuard
    if (isMaintenanceError(error)) return MAINTENANCE_RESPONSE
    if (isReceivingBranchError(error)) return { status: 409, body: RECEIVING_BRANCH_INACTIVE }
    if (isBranchRedirectGuardError(error)) return { status: 409, body: await branchRedirectGuardRefusal(db, landing.addressedBranchId, redirectTarget) }
    return conflict('Stock changed while saving. No correction was applied; refresh and try again.')
  }
  if (!recordOperation) return { status: 200, body: response, recorded }
  const stored = await previous()
  return { status: 200, body: stored ? JSON.parse(stored.response_json) : response, recorded }
}

/**
 * The cache version a scoped Set bumps (read switch stock_bump_narrow, default OFF). OFF: 'products', as every Set always did. ON: 'stock' alone -- the version a sale bumps, so every cached read
 * already follows it (a page's membership is cached, its stock is refreshed live; stock-dependent memberships key on both) -- but only for a Set that changed quantities and nothing else. A date that
 * gained or lost its row at the branch, a branch that gained or lost its aggregate row, or a retired date the Set put back in use is more than a sale ever does, so it keeps bumping 'products'.
 */
export async function scopedSetBump(env: Env, body: Record<string, unknown>): Promise<'stock' | 'products'> {
  if (!await readSwitch(env, 'stock_bump_narrow')) return 'products'
  const before = body.before as Partial<Snapshot> | undefined, after = body.after as Partial<Snapshot> | undefined
  const structural = !before || !after || body.reactivated === true || before.lotExists !== after.lotExists || before.branchExists !== after.branchExists
  return structural ? 'products' : 'stock'
}

/** The product id rides on the broadcast (audit G9) so a client refreshes that product's rows; an unreadable id (a legacy row) still announces the change, id-less. */
export async function bumpStockLotSet(env: Env): Promise<void> {
  // An Undo or Redo may have reopened or closed an Issue: the Issues sets are cached on this version.
  await bumpVersions(env, ['products', 'inventory_checks'])
}
export async function announceStockLotSet(env: Env, productId?: number | string | null): Promise<void> {
  const id = Number(productId)
  const named = Number.isInteger(id) && id > 0 ? { id } : {}
  await Promise.all([
    broadcast(env, 'products', { action: 'update', ...named }),
    broadcast(env, 'inventory', { action: 'adjust', ...named }),
  ])
}
export async function notifyStockLotSet(env: Env, productId?: number | string | null): Promise<void> {
  await bumpStockLotSet(env)
  await announceStockLotSet(env, productId)
}

export class StockLotSetReplayError extends Error {
  readonly statusCode: number
  // RET-D: the blocking record, passed through by the History route.
  readonly refusal: StockRefusalDetails | null
  // The Stock Changes refusal code and the numbers its sentence names
  // (frontend utils/stockRevertError.ts), so Undo and Revert read the same.
  readonly code: string | undefined
  readonly params: Record<string, string | number> | undefined
  // CUTOVER-LR: a branch-effect refusal passes its code as the third argument.
  constructor(message: string, statusCode = 409, refusalOrCode: StockRefusalDetails | string | null = null, code?: string, params?: Record<string, string | number>) {
    super(message)
    this.statusCode = statusCode
    this.refusal = typeof refusalOrCode === 'object' ? refusalOrCode : null
    this.code = typeof refusalOrCode === 'string' ? refusalOrCode : code
    this.params = params
  }
}

/**
 * Undo or Redo of a Set of several received dates (applyStockLotSetDates): the same delta rule as one date, for all of them in one batch. One date that cannot cover its change, or a branch that
 * cannot, refuses the whole replay. `row` is the group's first operation, already checked against the history generation.
 */
async function replayStockLotSetDates(db: D1Compat, user: SessionUser, direction: 'undo' | 'redo', historyId: number, expected: number, row: OperationRow): Promise<string[]> {
  // The operation rows by id (their primary key), from the first row's stored answer: history_id has no index.
  const ids = JSON.stringify((JSON.parse(row.response_json) as { lines: Array<{ operation_id: string }> }).lines.map(line => line.operation_id))
  const rows = await db.prepare('SELECT * FROM stock_lot_adjustment_operations WHERE id IN (SELECT value FROM json_each(@ids)) AND history_id=@history ORDER BY rowid').all<OperationRow>({ ids, history: historyId })
  const oldState = row.state, next = expected + 1
  if (rows.some(part => part.generation !== expected || part.state !== oldState)) throw new StockLotSetReplayError('This stock correction generation is stale. Refresh its history.')
  const target = direction === 'undo' ? 'reversed' : 'applied'
  const sign = direction === 'undo' ? -1 : 1
  // A Set from before the reasons has only its request: no units of it were booked as moved, as in a count.
  const { reason, removal_kind: storedKind, excess }: { reason: string; removal_kind: RemovalKind | null; excess?: Excess } = {
    reason: (JSON.parse(row.request_json) as StockLotSetDatesRequest).reason, removal_kind: 'count', ...(JSON.parse(row.revision_json) as { reason?: string; removal_kind?: RemovalKind | null }) }
  const parts = rows.map(part => {
    const before = JSON.parse(part.before_json) as Snapshot, after = JSON.parse(part.after_json) as Snapshot
    const delta = exactFigure(after.lotQuantity - before.lotQuantity)
    return { id: part.id, before, after, delta, change: sign * delta, cost: (JSON.parse(part.revision_json) as { unitCostUsd?: number | null }).unitCostUsd ?? null, forward: stockSetReference(part.id, expected) }
  }).sort((left, right) => right.change - left.change)
  const { productId, branchId } = parts[0].before
  const facts = await db.prepare(`SELECT (SELECT name FROM products WHERE id=@product) AS product_name,
      (SELECT name FROM branches WHERE id=@branch) AS branch_name, (SELECT is_active FROM branches WHERE id=@branch) AS branch_active,
      COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0) AS branch_quantity,
      (SELECT json_group_array(json_object('b',b.id,'received',b.received_at,'lot',COALESCE(s.quantity,0),
          'forward',(SELECT id FROM inventory_movements WHERE reference_id=json_extract(j.value,'$.f') ORDER BY id DESC LIMIT 1),
          'reverted',EXISTS(SELECT 1 FROM inventory_movements WHERE reference_id='revert:' || (SELECT id FROM inventory_movements WHERE reference_id=json_extract(j.value,'$.f') ORDER BY id DESC LIMIT 1))))
        FROM json_each(@lines) j CROSS JOIN product_batches b ON b.id=json_extract(j.value,'$.b') AND b.variant_product_id=@product
        LEFT JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=@branch) AS dates,
      ${SET_SESSION_FACTS_SQL} AS set_session`)
    .get<{ product_name: string | null; branch_name: string | null; branch_active: number | null; branch_quantity: number; dates: string | null; set_session: string | null }>({
      product: productId, branch: branchId, lines: JSON.stringify(parts.map(part => ({ b: part.before.batchId, f: part.forward }))), setActor: row.actor_id, setKey: setCountKey(row.id),
    })
  if (Number(facts?.branch_active ?? 1) !== 1) throw new StockLotSetReplayError(UNDO_CLOSED_BRANCH_RETIRED_MESSAGE, 409, UNDO_CLOSED_BRANCH_RETIRED_CODE)
  const now = new Map((JSON.parse(facts?.dates || '[]') as Array<{ b: number; received: string | null; lot: number; forward: number | null; reverted: number }>).map(date => [date.b, date]))
  const branchName = facts?.branch_name || 'this branch'
  for (const part of parts) {
    const date = now.get(part.before.batchId)
    const lotNow = Number(date?.lot) || 0
    if (!date) throw new StockLotSetReplayError('The stock changed: a received date of this Set no longer belongs to the product. Nothing was changed.', 409, null, 'stock_changed')
    if (exactFigure(lotNow + part.change) < 0) {
      throw new StockLotSetReplayError(
        `Cannot ${direction}: only ${lotNow} left under a received date at ${branchName}, ${-part.change} needed. Nothing was changed.`, 409,
        await findConsumingBlocker(db, { productId, branchId, batchId: part.before.batchId, afterMovementId: Number(date?.forward) || 0 }),
        'revert_insufficient_lot_stock', { available: lotNow, needed: -part.change },
      )
    }
  }
  const net = exactFigure(parts.reduce((sum, part) => sum + sign * (part.after.branchQuantity - part.before.branchQuantity), 0))
  const branchNow = Number(facts?.branch_quantity) || 0
  if (exactFigure(branchNow + net) < 0) {
    throw new StockLotSetReplayError(
      `Cannot ${direction}: only ${branchNow} in stock at ${branchName}, ${-net} needed. Nothing was changed.`, 409,
      await findConsumingBlocker(db, { productId, branchId, batchId: null, afterMovementId: Math.max(0, ...[...now.values()].map(date => Number(date.forward) || 0)) }),
      'revert_insufficient_branch_stock', { available: branchNow, needed: -net, branch: facts?.branch_name || '' },
    )
  }
  if (direction === 'undo' && [...now.values()].some(date => Number(date.reverted) === 1)) throw new StockLotSetReplayError('This change was already reverted. Nothing was changed.', 409, null, 'already_reverted')

  const params = {
    product: productId, branch: branchId, operation: row.id, history: historyId, generation: expected, next, target, oldState, net, count: parts.length,
    status: direction === 'undo' ? 'redoable' : 'undoable', oldStatus: direction === 'undo' ? 'undoable' : 'redoable',
    lines: JSON.stringify(parts.map(part => ({ b: part.before.batchId, change: part.change, f: part.forward }))), ids,
  }
  const statements: Statement[] = [
    guard(`(SELECT COUNT(*) FROM stock_lot_adjustment_operations WHERE id IN (SELECT value FROM json_each(@ids)) AND history_id=@history AND generation=@generation AND state=@oldState)=@count
      AND EXISTS(SELECT 1 FROM action_history h WHERE h.id=@history AND h.status=@oldStatus
        AND json_extract(h.undo_payload,'$.operation_id')=@operation AND json_extract(h.undo_payload,'$.generation')=@generation)`, params),
    ...(direction === 'undo' ? [guard(`NOT EXISTS(SELECT 1 FROM json_each(@lines) j WHERE NOT EXISTS(SELECT 1 FROM inventory_movements WHERE reference_id=json_extract(j.value,'$.f'))
      OR EXISTS(SELECT 1 FROM inventory_movements WHERE reference_id='revert:' || (SELECT id FROM inventory_movements WHERE reference_id=json_extract(j.value,'$.f') ORDER BY id DESC LIMIT 1)))`, params)] : []),
    guard(`(SELECT COUNT(*) FROM json_each(@lines) j CROSS JOIN product_batches b ON b.id=json_extract(j.value,'$.b') AND b.variant_product_id=@product
        LEFT JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=@branch
        WHERE ROUND(COALESCE(s.quantity,0)+json_extract(j.value,'$.change'),9)>=0)=@count
      AND ROUND(COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0)+@net,9)>=0`, params),
    ...(net > 0 || parts.some(part => part.change > 0) ? [productStockGuardStatement([productId], 'active')] : []),
    // 0154: positive lot stock needs an active lot. Activate first.
    { sql: `UPDATE product_batches SET is_active=1, updated_at=datetime('now') WHERE id IN (${EACH_DATE} WHERE json_extract(value,'$.change')>0) AND is_active IS NOT 1`, params },
    { sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) SELECT json_extract(value,'$.b'),@branch,json_extract(value,'$.change') FROM json_each(@lines) WHERE json_extract(value,'$.change')>0
      ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=ROUND(quantity+excluded.quantity,9), updated_at=datetime('now')`, params },
    { sql: `UPDATE branch_batch_stock SET quantity=ROUND(quantity+(SELECT json_extract(j.value,'$.change') FROM json_each(@lines) j WHERE json_extract(j.value,'$.b')=branch_batch_stock.batch_id),9), updated_at=datetime('now')
      WHERE branch_id=@branch AND batch_id IN (${EACH_DATE} WHERE json_extract(value,'$.change')<0)`, params },
    ...(net > 0 ? [{ sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(@product,@branch,@net)
      ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=ROUND(quantity+excluded.quantity,9)`, params }] : []),
    ...(net < 0 ? [{ sql: 'UPDATE branch_stock SET quantity=ROUND(quantity+@net,9) WHERE product_id=@product AND branch_id=@branch', params }] : []),
    ...(net !== 0 ? [{ sql: 'UPDATE products SET stock_quantity=COALESCE(stock_quantity,0)+@net, updated_at=CURRENT_TIMESTAMP WHERE id=@product', params }] : []),
  ]
  const told = { product: productId, productName: facts?.product_name || `#${productId}`, branch: branchId, branchName: facts?.branch_name ?? null, userId: user.id ?? null, userName: actorSnapshot(user) }
  if (direction === 'undo') statements.push(counterStatement(parts.map(part => part.forward), told))
  else {
    // The same rows as the first time: `parts` are in that order again, the raised dates first.
    const counts = loweredUnits(parts.map(part => part.delta), excess?.units ?? 0, storedKind)
    statements.push(datesMovementStatement(parts.flatMap((part, at): Array<Record<string, unknown>> => {
      const effect: Effect = { productName: told.productName, branchName: told.branchName, unitCostUsd: part.cost, lotDelta: part.delta, tag: null, reason, removalKind: null }
      const note = setNote({ setScope: 'lot', batchId: part.before.batchId } as StockLotSetRequest, part.before, part.after, now.get(part.before.batchId)?.received ?? null)
      const reference = stockSetReference(part.id, next), rows = dateRows(part.delta, counts.dateOnly[at], counts.moved[at], null)
      return [...(excess && part.id === row.id ? [matchedRow(excess, reference, 'Redo: ')] : []), ...rows.map((repeated, index) => repeated.dateOnly
        ? dateOnlyRow(excess!, part.before.batchId, repeated.quantity, note, reference, 'Redo: ')
        : { b: part.before.batchId, type: part.delta > 0 ? 'adjustment' : 'remove', reason: `Redo: ${reason} (${note})`, quantity: repeated.quantity, ...movementCost({ ...effect, lotDelta: repeated.quantity }), reference,
          // Only the row of the units that left takes the stored group; a moved one is a count.
          ...(index === rows.length - 1 ? { redoOf: stockSetReference(part.id, expected - 1) } : { kind: repeated.kind }) })]
    }), told))
  }
  const origin = facts?.set_session ? JSON.parse(facts.set_session) as { org: number | null; branch: number } : null
  if (origin || (JSON.parse(row.response_json || '{}') as { issue_closed?: unknown }).issue_closed === true) {
    const at = new Date().toISOString()
    const closing = { productId, branchId: origin ? Number(origin.branch) : branchId, organization: origin ? origin.org ?? null : user.organization_id ?? null, operation: row.id, generation: next, actorId: user.id, actorName: actorSnapshot(user) ?? '' }
    const where = { setActor: row.actor_id, setKey: setCountKey(row.id) }
    statements.push(...(direction === 'undo'
      ? [...reopenIssueStatements(closing, at), ...takeBackSetCountStatements(closing, where, at).statements]
      : [...closeIssueStatements(closing, at, { restore: true }), ...restoreSetCountStatements(closing, where, at).statements]))
  }
  statements.push(
    { sql: "UPDATE stock_lot_adjustment_operations SET generation=@next,state=@target,revision_json=json_set(revision_json,'$.generation',@next) WHERE id IN (SELECT value FROM json_each(@ids)) AND history_id=@history", params },
    { sql: `UPDATE action_history SET status=@status,last_error=NULL,updated_at=CURRENT_TIMESTAMP,
      undo_payload=json_set(undo_payload,'$.generation',@next),redo_payload=json_set(redo_payload,'$.generation',@next) WHERE id=@history`, params },
  )
  const boards = () => [...new Set([branchId, origin ? Number(origin.branch) : branchId])].map(icTasksNamespace)
  try {
    await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    const current = await db.prepare('SELECT generation,state FROM stock_lot_adjustment_operations WHERE id=@operation').get<OperationRow>({ operation: row.id })
    if (current?.generation === next && current.state === target) return boards()
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    const activeGuard = productStockGuardError(error)
    if (activeGuard) throw activeGuard
    if (isMaintenanceError(error)) throw new StockLotSetReplayError('Maintenance is in progress. Nothing was changed.', 503)
    throw new StockLotSetReplayError('The stock changed while this was being saved. Nothing was changed; refresh and try again.', 409, null, 'stock_changed')
  }
  return boards()
}

/**
 * Server-side undo/redo of one scoped Set generation. Answers the extra cache namespaces it moved (P2.3: the task board of the branch of the Set, and of its count session's branch): the History route
 * adds them to its ONE bump call (the branch is known only here, not in the history payload). A replay that changed nothing answers none.
 */
export async function replayStockLotSet(
  env: Env,
  user: SessionUser,
  direction: 'undo' | 'redo',
  historyId: number,
  generation: unknown,
  payload: Record<string, unknown>,
): Promise<string[]> {
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') throw new StockLotSetReplayError('Stock adjustments require Full Access to Inventory.', 403)
  const db = getDb(env)
  const row = await db.prepare('SELECT * FROM stock_lot_adjustment_operations WHERE id=@operation AND history_id=@history')
    .get<OperationRow>({ operation: String(payload.operation_id || ''), history: historyId })
  if (!row) throw new StockLotSetReplayError('This stock correction has no exact stock provenance.')
  // Older clients send no expected_generation; the payload's own generation is
  // then the expectation, still guarded against the row below.
  const expected = generation == null ? Number(payload.generation) : Number(generation)
  if (!Number.isSafeInteger(expected) || expected < 0) throw new StockLotSetReplayError('A stock correction generation is required.')
  const target = direction === 'undo' ? 'reversed' : 'applied'
  const oldState = direction === 'undo' ? 'applied' : 'reversed'
  const next = expected + 1
  if (row.generation === next && row.state === target) return []
  if (row.generation !== expected || Number(payload.generation) !== expected || row.state !== oldState) {
    throw new StockLotSetReplayError('This stock correction generation is stale. Refresh its history.')
  }
  const request = JSON.parse(row.request_json) as StockLotSetRequest
  const before = JSON.parse(row.before_json) as Snapshot
  const after = JSON.parse(row.after_json) as Snapshot
  const revision = JSON.parse(row.revision_json || '{}') as { heldLotId?: number; unitCostUsd?: number | null; group?: string; reason?: string; excess?: Excess }
  if (revision.group) return replayStockLotSetDates(db, user, direction, historyId, expected, row)
  const facts = await db.prepare(`SELECT (SELECT name FROM products WHERE id=@product) AS product_name,
      (SELECT name FROM branches WHERE id=@branch) AS branch_name, (SELECT is_active FROM branches WHERE id=@branch) AS branch_active,
      (SELECT received_at FROM product_batches WHERE id=@batch) AS received_at,
      COALESCE((SELECT quantity FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch),0) AS lot_quantity,
      COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@product AND branch_id=@branch),0) AS branch_quantity,
      (SELECT id FROM inventory_movements WHERE reference_id=@forward ORDER BY id DESC LIMIT 1) AS forward_id,
      ${SET_SESSION_FACTS_SQL} AS set_session`)
    .get<{ product_name: string | null; branch_name: string | null; branch_active: number | null; received_at: string | null
      lot_quantity: number; branch_quantity: number; forward_id: number | null; set_session: string | null }>({
      product: before.productId, branch: before.branchId, batch: before.batchId, forward: stockSetReference(row.id, expected),
      setActor: row.actor_id, setKey: setCountKey(row.id),
    })
  // An Undo cannot carry a confirmed redirect: a Set at a branch that has since been disabled stays closed.
  if (Number(facts?.branch_active ?? 1) !== 1) throw new StockLotSetReplayError(UNDO_CLOSED_BRANCH_RETIRED_MESSAGE, 409, UNDO_CLOSED_BRANCH_RETIRED_CODE)
  const lotDelta = after.lotQuantity - before.lotQuantity
  const branchDelta = after.branchQuantity - before.branchQuantity
  const sign = direction === 'undo' ? -1 : 1
  const lotChange = sign * lotDelta
  const branchChange = sign * branchDelta
  const tagged = lotDelta < 0 && !!request.conditionTag
  const note = setNote(request, before, after, facts?.received_at ?? null)
  const effect: Effect = {
    productName: facts?.product_name || `#${before.productId}`, branchName: facts?.branch_name ?? null,
    unitCostUsd: revision.unitCostUsd ?? null, lotDelta, tag: request.conditionTag, removalKind: null, reason: `Redo: ${revision.reason ?? request.reason} (${note})`,
  }
  if (direction === 'undo' && tagged && !(Number(revision.heldLotId) > 0)) {
    throw new StockLotSetReplayError('The held row of this correction is unknown, so it cannot be reversed exactly.')
  }
  // Read first for a clean answer; deltaStatements' guard is what enforces it.
  const lotNow = Number(facts?.lot_quantity) || 0
  const branchNow = Number(facts?.branch_quantity) || 0
  if (lotNow + lotChange < 0) {
    throw new StockLotSetReplayError(
      `Cannot ${direction}: only ${lotNow} left under this received date at ${effect.branchName || 'this branch'}, ${-lotChange} needed. Nothing was changed.`,
      409,
      await findConsumingBlocker(db, { productId: before.productId, branchId: before.branchId, batchId: before.batchId, afterMovementId: Number(facts?.forward_id) || 0 }),
      'revert_insufficient_lot_stock', { available: lotNow, needed: -lotChange },
    )
  }
  if (branchNow + branchChange < 0) {
    throw new StockLotSetReplayError(
      `Cannot ${direction}: only ${branchNow} in stock at ${effect.branchName || 'this branch'}, ${-branchChange} needed. Nothing was changed.`,
      409,
      await findConsumingBlocker(db, { productId: before.productId, branchId: before.branchId, batchId: null, afterMovementId: Number(facts?.forward_id) || 0 }),
      'revert_insufficient_branch_stock', { available: branchNow, needed: -branchChange, branch: effect.branchName || '' },
    )
  }
  if (direction === 'undo' && Number(facts?.forward_id) > 0) {
    const reverted = await db.prepare('SELECT id FROM inventory_movements WHERE reference_id=@ref LIMIT 1').get<{ id: number }>({ ref: `revert:${facts?.forward_id}` })
    if (reverted) throw new StockLotSetReplayError('This change was already reverted. Nothing was changed.', 409, null, 'already_reverted')
  }
  const params = {
    operation: row.id, history: historyId, generation: expected, next, target, oldState,
    status: direction === 'undo' ? 'redoable' : 'undoable', oldStatus: direction === 'undo' ? 'undoable' : 'redoable',
    forward: stockSetReference(row.id, expected), heldLotId: Number(revision.heldLotId) || 0, held: exactFigure(Math.max(0, -lotDelta - (revision.excess?.units ?? 0))),
  }
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM stock_lot_adjustment_operations o JOIN action_history h ON h.id=o.history_id
      WHERE o.id=@operation AND h.id=@history AND o.generation=@generation AND o.state=@oldState AND h.status=@oldStatus
      AND json_extract(h.undo_payload,'$.operation_id')=@operation AND json_extract(h.undo_payload,'$.generation')=@generation)`, params),
  ]
  if (direction === 'undo') {
    // Each counter-movement names the forward row it reverses: removalLosses.ts
    // then stops counting an undone loss, and does not count this row either.
    // A forward row that already has a Revert (a ledger Revert written before
    // the ledger refused Set rows) is never reversed a second time.
    statements.push(guard(`EXISTS(SELECT 1 FROM inventory_movements WHERE reference_id=@forward)
      AND NOT EXISTS(SELECT 1 FROM inventory_movements WHERE reference_id='revert:' || (SELECT id FROM inventory_movements WHERE reference_id=@forward ORDER BY id DESC LIMIT 1))`, params))
    if (tagged) {
      statements.push(guard('(SELECT quantity_remaining FROM damaged_stock_lots WHERE id=@heldLotId)=@held', params))
      statements.push({ sql: 'UPDATE damaged_stock_lots SET quantity_remaining=quantity_remaining-@held, updated_at=CURRENT_TIMESTAMP WHERE id=@heldLotId AND quantity_remaining>=@held', params })
    }
    statements.push(...deltaStatements(before, lotChange, branchChange))
    statements.push(counterStatement([params.forward], { product: before.productId, productName: effect.productName, branch: before.branchId, branchName: effect.branchName, userId: user.id ?? null, userName: actorSnapshot(user) }))
  } else {
    statements.push(...deltaStatements(before, lotChange, branchChange))
    statements.push(...setMovementStatements(before, effect, user, stockSetReference(row.id, next), row.id, revision.excess ?? null, note, stockSetReference(row.id, expected - 1)))
  }
  // The Issue this Set closed (issue_closed in its stored answer) is open again after an Undo, and closed again by a Redo; both only while the Set's own count is still the latest (stockSetClosesIssue.ts).
  // The Set's own count (the one item of its stock_set session) is taken back by the Undo and restored by the Redo, and the tasks that rested on it reopen or close in this same batch (owner, 19 Nov).
  // Everything on the count side is fenced by the organization and branch of the Set's own SESSION (facts.set_session), not the undoing user's: an Undo can then never turn the item unstarted while reopening nothing.
  // The gate is the Set's own count session, NOT the stored issue_closed: a Redo whose Issue side cannot land (a newer count, another date Set, a count waiting) rewrites issue_closed to false while its count side still restores the count to Done, and every later Undo would then skip the take-back. Every statement below is conditional SQL, so running them whenever the Set has a count is exact.
  const origin = facts?.set_session ? JSON.parse(facts.set_session) as { org: number | null; branch: number } : null
  if (origin || (JSON.parse(row.response_json || '{}') as { issue_closed?: unknown }).issue_closed === true) {
    const now = new Date().toISOString() // ONE time for the Issue side and the count side (their follow-ups match events by created_at)
    const closing = { productId: before.productId, branchId: origin ? Number(origin.branch) : before.branchId, organization: origin ? origin.org ?? null : user.organization_id ?? null, operation: row.id, generation: next, actorId: user.id, actorName: actorSnapshot(user) ?? '' }
    const where = { setActor: row.actor_id, setKey: setCountKey(row.id) }
    statements.push(...(direction === 'undo'
      ? [...reopenIssueStatements(closing, now), ...takeBackSetCountStatements(closing, where, now).statements]   // ORDER: the Issue side reads the latest count, which must still be the Set's
      : [...closeIssueStatements(closing, now, { restore: true }), ...restoreSetCountStatements(closing, where, now).statements]))
  }
  statements.push(
    { sql: "UPDATE stock_lot_adjustment_operations SET generation=@next,state=@target,revision_json=json_set(revision_json,'$.generation',@next) WHERE id=@operation", params },
    { sql: `UPDATE action_history SET status=@status,last_error=NULL,updated_at=CURRENT_TIMESTAMP,
      undo_payload=json_set(undo_payload,'$.generation',@next),redo_payload=json_set(redo_payload,'$.generation',@next) WHERE id=@history`, params },
  )
  try {
    await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    const current = await db.prepare('SELECT generation,state FROM stock_lot_adjustment_operations WHERE id=@operation').get<OperationRow>({ operation: row.id })
    if (current?.generation === next && current.state === target) return [...new Set([before.branchId, origin ? Number(origin.branch) : before.branchId])].map(icTasksNamespace)
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    const activeGuard = productStockGuardError(error)
    if (activeGuard) throw activeGuard
    if (isMaintenanceError(error)) throw new StockLotSetReplayError('Maintenance is in progress. Nothing was changed.', 503)
    // RET-D: name the change this replay collided with (a concurrent write) -- the
    // newest movement of the product at the branch after this correction's own
    // rows (its stock-set:<operation>:<generation> rows and their Reverts).
    const prefix = `${STOCK_SET_REFERENCE_PREFIX}${row.id}:`
    const own = await db.prepare(`SELECT MAX(id) AS id FROM inventory_movements WHERE (reference_id >= @lo AND reference_id < @hi)
        OR reference_id IN (SELECT 'revert:' || CAST(id AS TEXT) FROM inventory_movements WHERE reference_id >= @lo AND reference_id < @hi)`)
      .get<{ id: number | null }>({ lo: prefix, hi: `${prefix.slice(0, -1)};` }).catch(() => null)
    const refusal = Number(own?.id) > 0
      ? await findLaterChangeBlocker(db, { pairs: [{ productId: before.productId, branchId: before.branchId }], afterMovementId: Number(own?.id) })
      : null
    throw new StockLotSetReplayError('The stock changed while this was being saved. Nothing was changed; refresh and try again.', 409, refusal, 'stock_changed')
  }
  return [...new Set([before.branchId, origin ? Number(origin.branch) : before.branchId])].map(icTasksNamespace)
}
