// Set Out of Stock (POST /api/inventory/clear): every selected product goes to zero in ONE batch, date by date, or
// nothing is written. Undo and Redo (`stock.clear`) replay the exact recorded lines the same way. The statement count
// does not grow with the number of products: lines travel as one JSON value.
import { getDb, type D1Compat } from './db'
import { getActionTier } from './permissions'
import { actorSnapshot } from './actorSnapshot'
import { buildAuditStatement } from './audit'
import { executeStockTransaction, StockTransactionOutcomeUnknownError, StockTransactionUnavailableError } from './stockTransaction'
import { executeStockMutationBatch, StockMutationBudgetError, type StockMutationAtomicMark } from './stockMutationReceipt'
import { productStockGuardError, productStockGuardStatement } from './productStockGuard'
import { BRANCH_EFFECT_COLUMNS_SQL, type BranchEffectRow } from './branchEffect'
import { resolveMovementCostSnapshot } from './movementCostSnapshot'
import { sendTelegramEvent } from './telegram'
import type { SessionUser } from './auth'
import type { RemovalKind } from './removalLosses'
import type { StockWriteStatement } from './productBatches'
import type { Env } from '../index'

export const STOCK_CLEAR_KIND = 'stock.clear'

export type StockClearProduct = { productId: number; shown: number }

type Line = {
  n: number; p: number; name: string; b: number; bname: string | null; l: number | null; q: number
  unitCostUsd: number | null; unitCostKhr: number | null; totalCostUsd: number | null; totalCostKhr: number | null
}

type Snapshot = { operation: string; generation: number; stamp: string; reason: string; ids: number[]; lines: Line[] }

export type StockClearAnswer = { success: true; changed: number; units: number }

export class StockClearError extends Error {
  constructor(message: string, readonly code: string, readonly statusCode = 409, readonly params?: Record<string, string | number>) {
    super(message)
  }
}

const round = (value: number): number => Math.round(value * 1e9) / 1e9
const stampNow = (): string => new Date().toISOString().slice(0, 19).replace('T', ' ')
const guard = (condition: string, params: Record<string, unknown>): StockWriteStatement => (
  { sql: `INSERT INTO stock_session_guards(guard_value) SELECT 0 WHERE COALESCE((${condition}),0)=0`, params }
)
/** A guard inside the batch failed: something moved between the read and the write, and nothing was written. */
const stockMoved = (error: unknown): boolean => !!productStockGuardError(error) || /CHECK constraint failed/i.test(error instanceof Error ? error.message : String(error))

const stockWentUp = (name: string) => new StockClearError(`Stock of ${name} went up. Nothing was changed. Check it and press again.`, 'stock_conflict', 409, { name })
const movedAgain = () => new StockClearError('The stock changed while this was being saved. Nothing was changed; check it and press again.', 'stock_changed')

type ProductRow = { id: number; name: string | null; branches: string; dates: string }

// Its own code, not branch_redirect_required: the app would ask to redirect, and a clear cannot act on the answer.
function refuseClosedBranch(branches: BranchEffectRow[], branchId: number, name: string): void {
  const branch = branches.find(row => Number(row.id) === branchId)
  if (!branch || Number(branch.is_active ?? 1) === 1) return
  const at = String(branch.name || `#${branchId}`)
  throw new StockClearError(`${name} still has units at ${at}, which is switched off. Nothing was changed.`, 'stock_clear_closed_branch', 409, { name, branch: at })
}
/** What the guards and the stock updates need of a line; names and costs travel only to the movements and the record. */
const slim = (lines: Line[]): string => JSON.stringify(lines.map(({ p, b, l, q }) => ({ p, b, l, q })))
const APART = 'ABS(COALESCE(s.quantity,0)-json_extract(j.value,\'$.q\'))>0.000001'

/** The lines that empty these products now, or the refusal of the whole request. */
async function readLines(db: D1Compat, wanted: StockClearProduct[]): Promise<Line[]> {
  const ids = JSON.stringify(wanted.map(entry => entry.productId))
  const rows = await db.prepare(`SELECT p.id, p.name,
      (SELECT json_group_array(json_object('b',s.branch_id,'q',s.quantity)) FROM branch_stock s WHERE s.product_id=p.id AND s.quantity<>0) AS branches,
      (SELECT json_group_array(json_object('l',d.id,'b',s.branch_id,'q',s.quantity,'cost',d.unit_cost_usd))
         FROM product_batches d JOIN branch_batch_stock s ON s.batch_id=d.id WHERE d.variant_product_id=p.id AND s.quantity<>0) AS dates
    FROM json_each(@ids) j JOIN products p ON p.id=j.value`).all<ProductRow>({ ids })
  if (rows.length !== wanted.length) throw new StockClearError('A selected product no longer exists. Nothing was changed. Refresh the list.', 'product_missing')
  const branches = await db.prepare(`SELECT ${BRANCH_EFFECT_COLUMNS_SQL} FROM branches`).all<BranchEffectRow>()
  const shown = new Map(wanted.map(entry => [entry.productId, entry.shown]))
  const lines: Line[] = []
  for (const row of rows) {
    const name = row.name || `#${row.id}`
    const held = JSON.parse(row.branches) as Array<{ b: number; q: number }>
    const dates = JSON.parse(row.dates) as Array<{ l: number; b: number; q: number; cost: number | null }>
    if (round(held.reduce((sum, entry) => sum + entry.q, 0)) > round(shown.get(row.id)!)) throw stockWentUp(name)
    const branchIds = new Set([...held.map(entry => entry.b), ...dates.map(date => date.b)])
    for (const branchId of branchIds) {
      refuseClosedBranch(branches, branchId, name)
      const branchName = branches.find(branch => Number(branch.id) === branchId)?.name ?? null
      // Figures are rounded to 9 places: JSON carries 15 digits, so a stored 0.7000000000000001 must compare as 0.7.
      const own = dates.filter(date => date.b === branchId).map(date => ({ ...date, q: round(date.q) })).filter(date => date.q > 0)
      const undated = round((held.find(entry => entry.b === branchId)?.q ?? 0) - own.reduce((sum, date) => sum + date.q, 0))
      if (undated < 0) {
        throw new StockClearError(`The received dates of ${name} hold more than the branch. Nothing was changed. Set its stock by a count first.`, 'stock_ledgers_differ', 409, { name })
      }
      const add = (dateId: number | null, quantity: number, cost: number | null) => {
        const figures = resolveMovementCostSnapshot({ quantity, components: [{ quantity, unitCostUsd: cost }] })
        lines.push({ n: lines.length, p: row.id, name, b: branchId, bname: branchName, l: dateId, q: quantity, ...figures })
      }
      for (const date of own) add(date.l, date.q, date.cost)
      if (undated > 0) add(null, undated, null)
    }
  }
  return lines
}

type Actor = { userId: number | null; userName: string | null }

const removalPrefix = (operation: string, generation: number) => `stock-clear:${operation}:${generation}:`

const DATED_LINES = `SELECT json_extract(value,'$.p') AS p, json_extract(value,'$.l') AS l, json_extract(value,'$.b') AS b,json_extract(value,'$.q') AS q FROM json_each(@lines) WHERE json_extract(value,'$.l') IS NOT NULL`
const BRANCH_LINES = `SELECT json_extract(value,'$.p') AS p, json_extract(value,'$.b') AS b, ROUND(SUM(json_extract(value,'$.q')),9) AS q FROM json_each(@lines) WHERE true GROUP BY 1,2`

const totalsStatement = (params: Record<string, unknown>): StockWriteStatement => ({
  sql: `UPDATE products SET stock_quantity=(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=products.id), updated_at=CURRENT_TIMESTAMP
    WHERE id IN (SELECT value FROM json_each(@ids))`, params,
})

/**
 * The removal movements of one generation, and for units on no date the record that they came from no date. The first generation stores the Operation the person chose; a Redo copies the one its
 * row of the generation before the Undo has now, so a removal somebody sorted later keeps that.
 */
function removalMovements(snapshot: Snapshot, generation: number, stamp: string, actor: Actor, removalKind?: RemovalKind | null): StockWriteStatement[] {
  const prefix = removalPrefix(snapshot.operation, generation)
  const params = { lines: JSON.stringify(snapshot.lines), ids: JSON.stringify(snapshot.ids), prefix, stamp, reason: snapshot.reason, userId: actor.userId, userName: actor.userName,
    ...(removalKind === undefined ? { redoOf: removalPrefix(snapshot.operation, generation - 2) } : { removalKind }) }
  const kindSql = removalKind === undefined
    ? `(SELECT f.removal_kind FROM inventory_movements f WHERE f.reference_id=@redoOf || json_extract(value,'$.n') AND f.movement_type='remove' ORDER BY f.id DESC LIMIT 1)` : '@removalKind'
  return [
    { sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
        unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at,batch_id,removal_kind)
      SELECT json_extract(value,'$.p'),json_extract(value,'$.name'),json_extract(value,'$.b'),json_extract(value,'$.bname'),'remove',json_extract(value,'$.q'),
        json_extract(value,'$.unitCostUsd'),json_extract(value,'$.unitCostKhr'),json_extract(value,'$.totalCostUsd'),json_extract(value,'$.totalCostKhr'),
        @reason,@prefix || json_extract(value,'$.n'),@userId,@userName,@stamp,json_extract(value,'$.l'),${kindSql} FROM json_each(@lines)`, params },
    ...(snapshot.lines.some(line => line.l == null) ? [{ sql: `INSERT INTO dated_stock_count_batch_actions(movement_id,batch_id,quantity)
      SELECT m.id, (SELECT MAX(id) FROM product_batches WHERE variant_product_id=m.product_id), 0 FROM inventory_movements m
      WHERE m.product_id IN (SELECT value FROM json_each(@ids)) AND m.created_at=@stamp AND m.batch_id IS NULL AND substr(m.reference_id,1,length(@prefix))=@prefix
        AND EXISTS(SELECT 1 FROM product_batches WHERE variant_product_id=m.product_id)`, params }] : []),
  ]
}

/** Writes the whole removal, its Undo entry, its audit line and its receipt in one batch. `reason` and `removalKind` are the Note and the Operation the route checked (lib/stockKindRule.ts). */
export async function clearStock(env: Env, user: SessionUser, wanted: StockClearProduct[], reason: string, removalKind: RemovalKind | null, atomicMark: StockMutationAtomicMark): Promise<{ answer: StockClearAnswer; names: string[] }> {
  const db = getDb(env)
  const actor = { userId: user.id ?? null, userName: actorSnapshot(user) }
  for (let attempt = 0; attempt < 2; attempt++) {
    const lines = await readLines(db, wanted)
    if (!lines.length) return { answer: { success: true, changed: 0, units: 0 }, names: [] }
    const cleared = [...new Set(lines.map(line => line.p))]
    const units = round(lines.reduce((sum, line) => sum + line.q, 0))
    const answer: StockClearAnswer = { success: true, changed: cleared.length, units }
    const snapshot: Snapshot = { operation: crypto.randomUUID(), generation: 0, stamp: stampNow(), reason, ids: cleared, lines }
    const branchQuantities = new Map<string, { p: number; b: number; q: number }>()
    for (const line of lines) {
      const key = `${line.p}:${line.b}`, entry = branchQuantities.get(key) ?? { p: line.p, b: line.b, q: 0 }
      entry.q = round(entry.q + line.q)
      branchQuantities.set(key, entry)
    }
    const params = { lines: slim(lines), ids: JSON.stringify(cleared), branches: JSON.stringify([...branchQuantities.values()]) }
    const label = `Set ${cleared.length} product${cleared.length === 1 ? '' : 's'} to no stock`
    const statements: StockWriteStatement[] = [
      guard(`NOT EXISTS(SELECT 1 FROM json_each(@lines) j LEFT JOIN branch_batch_stock s ON s.batch_id=json_extract(j.value,'$.l') AND s.branch_id=json_extract(j.value,'$.b')
        WHERE json_extract(j.value,'$.l') IS NOT NULL AND ${APART})`, params),
      guard(`NOT EXISTS(SELECT 1 FROM json_each(@branches) j LEFT JOIN branch_stock s ON s.product_id=json_extract(j.value,'$.p') AND s.branch_id=json_extract(j.value,'$.b')
        LEFT JOIN branches br ON br.id=json_extract(j.value,'$.b') WHERE ${APART} OR COALESCE(br.is_active,1)<>1)`, params),
      productStockGuardStatement(cleared, 'active'),
      { sql: `UPDATE branch_batch_stock SET quantity=0, updated_at=datetime('now') WHERE (batch_id,branch_id) IN (SELECT l,b FROM (${DATED_LINES}))`, params },
      { sql: `UPDATE branch_stock SET quantity=0 WHERE (product_id,branch_id) IN (SELECT p,b FROM (${BRANCH_LINES}))`, params },
      totalsStatement(params),
      ...removalMovements(snapshot, 0, snapshot.stamp, actor, removalKind),
      guard(`NOT EXISTS(SELECT 1 FROM branch_stock WHERE product_id IN (SELECT value FROM json_each(@ids)) AND ABS(quantity)>0.000001)
        AND NOT EXISTS(SELECT 1 FROM product_batches d JOIN branch_batch_stock s ON s.batch_id=d.id WHERE d.variant_product_id IN (SELECT value FROM json_each(@ids)) AND ABS(s.quantity)>0.000001)`, params),
      { sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name) VALUES(@kind,'applied',@payload,@userId,@userName)`,
        params: { kind: STOCK_CLEAR_KIND, payload: JSON.stringify(snapshot), ...actor } },
      { sql: `INSERT INTO action_history(scope,entity,entity_id,label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
        VALUES('products','stock_clear',@operation,@label,1,'undoable',
          json_object('applier',@kind,'snapshot_id',last_insert_rowid(),'generation',0),
          json_object('applier',@kind,'snapshot_id',last_insert_rowid(),'generation',0),@userId,@userName)`,
        params: { operation: snapshot.operation, label, kind: STOCK_CLEAR_KIND, ...actor } },
      { sql: `UPDATE undo_snapshots SET payload_json=json_set(payload_json,'$.history_id',last_insert_rowid())
        WHERE id=(SELECT json_extract(undo_payload,'$.snapshot_id') FROM action_history WHERE id=last_insert_rowid())`, params: {} },
      buildAuditStatement(actor.userId, actor.userName, 'stock_remove', 'inventory', snapshot.operation, { source: 'out_of_stock', reason, removal_kind: removalKind, products: cleared.length, units }),
    ]
    try {
      await executeStockMutationBatch(db, statements, atomicMark, { status: 200, body: answer })
    } catch (error) {
      if (stockMoved(error)) continue
      // Free plan: the second try does not fit this request. Nothing was written, so say what happened.
      if (attempt === 1 && error instanceof StockMutationBudgetError) throw movedAgain()
      throw error
    }
    return { answer, names: [...new Set(lines.map(line => line.name))] }
  }
  throw movedAgain()
}

/** After the commit: one Telegram message for the whole request. */
export async function announceStockClear(env: Env, user: SessionUser, answer: StockClearAnswer, names: string[], reason: string): Promise<void> {
  await sendTelegramEvent(env, {
    type: 'stock_out',
    lines: [
      `Products: ${answer.changed}`,
      `Stock change: −${answer.units}`,
      `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` +${names.length - 5}` : ''}`,
      reason ? `Reason: ${reason}` : '',
      actorSnapshot(user) ? `By: ${actorSnapshot(user)}` : '',
    ],
  }).catch(error => console.error('[telegram] out-of-stock notification failed', error))
}

/** Undo or Redo of one recorded clear: exactly its lines, or a whole refusal. */
export async function replayStockClear(env: Env, user: SessionUser, direction: 'undo' | 'redo', historyId: number, expectedGeneration: unknown, payload: Record<string, unknown>): Promise<void> {
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') throw new StockClearError('Stock adjustments require Full Access to Inventory.', 'forbidden', 403)
  const db = getDb(env)
  const snapshotId = Number(payload.snapshot_id)
  const row = await db.prepare('SELECT status,payload_json FROM undo_snapshots WHERE id=@id AND kind=@kind').get<{ status: string; payload_json: string }>({ id: snapshotId, kind: STOCK_CLEAR_KIND })
  const snapshot = row ? JSON.parse(row.payload_json) as Snapshot & { history_id?: number } : null
  if (!row || !snapshot || Number(snapshot.history_id) !== historyId) throw new StockClearError('This stock change has no exact record.', 'undo_history_unusable')
  const expected = expectedGeneration == null ? Number(payload.generation) : Number(expectedGeneration)
  const next = expected + 1
  const oldStatus = direction === 'undo' ? 'applied' : 'reversed'
  const newStatus = direction === 'undo' ? 'reversed' : 'applied'
  if (snapshot.generation === next && row.status === newStatus) return
  if (snapshot.generation !== expected || row.status !== oldStatus) throw new StockClearError('This History entry is out of date. Refresh History.', 'undo_history_stale')

  const lineList = snapshot.lines
  const params = {
    lines: slim(lineList), ids: JSON.stringify(snapshot.ids), snapshot: snapshotId, history: historyId, kind: STOCK_CLEAR_KIND,
    generation: expected, next, oldStatus, newStatus,
    historyOld: direction === 'undo' ? 'undoable' : 'redoable', historyNew: direction === 'undo' ? 'redoable' : 'undoable',
  }
  // The removal rows of the last generation that removed, found by product and time (reference_id has no general index).
  const removedPrefix = removalPrefix(snapshot.operation, direction === 'undo' ? expected : expected - 1)
  const movementParams = { ...params, prefix: removedPrefix, stamp: snapshot.stamp, count: lineList.length }
  const since = `WITH m AS MATERIALIZED (SELECT id,reference_id FROM inventory_movements WHERE product_id IN (SELECT value FROM json_each(@ids)) AND created_at>=@stamp),
    removal AS (SELECT id FROM m WHERE substr(reference_id,1,length(@prefix))=@prefix),
    counter AS (SELECT m.id FROM m JOIN removal r ON m.reference_id='revert:' || r.id)`
  const notReverted = direction === 'undo'
    ? `${since} SELECT (SELECT COUNT(*) FROM removal)=@count AND (SELECT COUNT(*) FROM counter)=0`
    : `${since} SELECT (SELECT COUNT(*) FROM m JOIN counter c ON m.reference_id='revert:' || c.id)=0`

  const facts = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM products WHERE id IN (SELECT value FROM json_each(@ids)) AND is_active=1) AS products,
      (SELECT COUNT(*) FROM (${BRANCH_LINES}) x JOIN branches br ON br.id=x.b WHERE br.is_active<>1) AS closed`)
    .get<{ products: number; closed: number }>({ lines: params.lines, ids: params.ids })
  if (Number(facts?.products) !== snapshot.ids.length) throw new StockClearError('A product of this change was removed since. Nothing was changed.', 'stock_clear_product_removed')
  if (Number(facts?.closed) > 0) {
    const branches = await db.prepare(`SELECT ${BRANCH_EFFECT_COLUMNS_SQL} FROM branches`).all<BranchEffectRow>()
    for (const line of lineList) refuseClosedBranch(branches, line.b, line.name)
  }
  const still = await db.prepare(notReverted).get<Record<string, number>>(movementParams)
  if (Number(Object.values(still || {})[0]) !== 1) throw new StockClearError('This change was already reverted. Nothing was changed.', 'already_reverted')

  const actor = { userId: user.id ?? null, userName: actorSnapshot(user) }
  const stamp = stampNow()
  const datesBelong = `(SELECT COUNT(*) FROM (${DATED_LINES}) x JOIN product_batches d ON d.id=x.l AND d.variant_product_id=x.p)`
  const statements: StockWriteStatement[] = [
    guard(`EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshot AND kind=@kind AND status=@oldStatus AND json_extract(payload_json,'$.generation')=@generation)
      AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status=@historyOld)`, params),
    guard(`NOT EXISTS(SELECT 1 FROM (${BRANCH_LINES}) x JOIN branches br ON br.id=x.b WHERE br.is_active<>1)`, params),
    productStockGuardStatement(snapshot.ids, 'active'),
    guard(notReverted, movementParams),
  ]
  const dated = lineList.filter(line => line.l != null).length
  if (direction === 'undo') {
    statements.push(
      guard(`${datesBelong}=@dated`, { ...params, dated }),
      // 0154: positive lot stock needs an active lot. Activate first.
      { sql: `UPDATE product_batches SET is_active=1, updated_at=datetime('now') WHERE id IN (SELECT l FROM (${DATED_LINES})) AND is_active IS NOT 1`, params },
      { sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) SELECT l,b,q FROM (${DATED_LINES}) WHERE true
        ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=ROUND(quantity+excluded.quantity,9), updated_at=datetime('now')`, params },
      { sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) SELECT p,b,q FROM (${BRANCH_LINES}) WHERE true
        ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=ROUND(quantity+excluded.quantity,9)`, params },
      totalsStatement(params),
      { sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
          unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at,batch_id)
        SELECT product_id,product_name,branch_id,branch_name,'adjustment',quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,
          'Undo: ' || @reason,'revert:' || id,@userId,@userName,@now,batch_id FROM inventory_movements
        WHERE product_id IN (SELECT value FROM json_each(@ids)) AND created_at=@stamp AND substr(reference_id,1,length(@prefix))=@prefix`,
        params: { ...movementParams, reason: snapshot.reason, now: stamp, ...actor } },
    )
  } else {
    statements.push(
      guard(`${datesBelong}=@dated
        AND NOT EXISTS(SELECT 1 FROM (${DATED_LINES}) x LEFT JOIN branch_batch_stock s ON s.batch_id=x.l AND s.branch_id=x.b WHERE COALESCE(s.quantity,0)<x.q)
        AND NOT EXISTS(SELECT 1 FROM (${BRANCH_LINES}) x LEFT JOIN branch_stock s ON s.product_id=x.p AND s.branch_id=x.b WHERE COALESCE(s.quantity,0)<x.q)
        AND NOT EXISTS(SELECT 1 FROM json_each(@lines) j WHERE json_extract(j.value,'$.l') IS NULL AND
          COALESCE((SELECT quantity FROM branch_stock WHERE product_id=json_extract(j.value,'$.p') AND branch_id=json_extract(j.value,'$.b')),0)
          -COALESCE((SELECT SUM(s.quantity) FROM product_batches d CROSS JOIN branch_batch_stock s ON s.batch_id=d.id
            WHERE d.variant_product_id=json_extract(j.value,'$.p') AND s.branch_id=json_extract(j.value,'$.b')),0)<json_extract(j.value,'$.q')-0.000001)`, { ...params, dated }),
      { sql: `UPDATE branch_batch_stock SET quantity=ROUND(quantity-x.q,9), updated_at=datetime('now') FROM (${DATED_LINES}) x WHERE batch_id=x.l AND branch_id=x.b`, params },
      { sql: `UPDATE branch_stock SET quantity=ROUND(quantity-x.q,9) FROM (${BRANCH_LINES}) x WHERE product_id=x.p AND branch_id=x.b`, params },
      totalsStatement(params),
      ...removalMovements(snapshot, next, stamp, actor),
    )
  }
  statements.push(
    { sql: `UPDATE undo_snapshots SET status=@newStatus, updated_at=CURRENT_TIMESTAMP, payload_json=json_set(payload_json,'$.generation',@next,'$.stamp',@stamp) WHERE id=@snapshot`,
      params: { ...params, stamp: direction === 'redo' ? stamp : snapshot.stamp } },
    { sql: `UPDATE action_history SET status=@historyNew, last_error=NULL, updated_at=CURRENT_TIMESTAMP,
        undo_payload=json_set(undo_payload,'$.generation',@next), redo_payload=json_set(redo_payload,'$.generation',@next) WHERE id=@history`, params },
    buildAuditStatement(actor.userId, actor.userName, direction === 'undo' ? 'stock_add' : 'stock_remove', 'inventory', snapshot.operation, { source: `out_of_stock_${direction}`, products: snapshot.ids.length }),
  )
  try {
    await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    const current = await db.prepare(`SELECT status, json_extract(payload_json,'$.generation') AS generation FROM undo_snapshots WHERE id=@id`).get<{ status: string; generation: number }>({ id: snapshotId })
    if (current?.generation === next && current.status === newStatus) return
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    if (stockMoved(error)) throw new StockClearError('The stock changed. Nothing was changed; refresh and check it.', 'stock_changed')
    throw error
  }
}
