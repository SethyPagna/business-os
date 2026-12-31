// Many products removed in one act (the zero-stock clean-up, a replace-all import) leave one History record, and its Undo
// brings them back. A removal of this kind writes is_active alone, so is_active alone is put back.
import type { D1Compat } from './db'
import { buildAuditStatement } from './audit'
import { productStockGuardStatement, openSaleProductIds } from './productStockGuard'
import { twinSql } from './removedProducts'
import { executeStockTransaction } from './stockTransaction'

export const CLEANUP_REMOVAL_APPLIER = 'product.cleanup_removal'
export const REPLACE_REMOVAL_APPLIER = 'product.replace_removal'

type Actor = { id: number | null; name: string | null }

/** The record of a removal, for the same batch. `ids` is SQL giving one `id` column: run it before the products are switched off. */
export function removalHistoryStatement(applier: string, label: string, ids: { sql: string; params: Record<string, unknown> }, actor: Actor) {
  return {
    sql: `INSERT INTO action_history(scope,entity,entity_id,label,undo_label,redo_label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
      SELECT 'products','product',NULL,@historyLabel || ' (' || COUNT(*) || ')','Bring the removed products back','Remove them again',1,'undoable',
        json_object('applier',@historyApplier,'ids',json_group_array(id)),json_object('applier',@historyApplier,'ids',json_group_array(id)),@historyActor,@historyActorName
      FROM (${ids.sql}) HAVING COUNT(*)>0`,
    params: { ...ids.params, historyApplier: applier, historyLabel: label, historyActor: actor.id, historyActorName: actor.name },
  }
}

export class BulkRemovalReplayError extends Error {
  readonly statusCode = 409
  constructor(message: string, readonly code: string) { super(message) }
}

const lines = (actions: string) => `FROM audit_logs a WHERE a.entity='product' AND a.entity_id=CAST(p.id AS TEXT) AND a.action IN (${actions})`
const REMOVALS = "'merge_duplicate','delete','zero_quantity_delete'"
/**
 * The products a replay could change, and whether another act stands behind them now. Every removal and merge leaves its own line on the product, kept for ever (lib/audit.ts).
 * Undo: a second line since this record (its own is written with it, hence the minute). Redo: the last line is anything but the Undo of such a record.
 */
const OPEN = { undo: 'p.is_active IS NOT 1', redo: 'p.is_active=1' }
const TOUCHED = {
  undo: `(SELECT COUNT(*) ${lines(REMOVALS)} AND datetime(a.created_at)>=(SELECT datetime(created_at,'-1 minute') FROM action_history WHERE id=@record))>1`,
  redo: `(SELECT a.action || ':' || json_extract(a.details,'$.reason') ${lines(`${REMOVALS},'product_removal_undo','product_removal_redo'`)} ORDER BY a.id DESC LIMIT 1) IS NOT 'product_removal_undo:Removal undone'`,
}

/** Undo brings back, and Redo removes again, only the products this record itself changed and nobody touched since. `kept` names the others: they stay as they are. */
export async function replayBulkRemoval(db: D1Compat, actor: Actor, direction: 'undo' | 'redo', payload: Record<string, unknown>, record: number): Promise<{ ids: number[]; kept: string[] }> {
  const named = Array.isArray(payload.ids) ? payload.ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : []
  if (!named.length) throw new BulkRemovalReplayError('This record names no product.', 'undo_record_changed')
  const listed = 'id IN (SELECT value FROM json_each(@ids))'
  const rows = await db.prepare(`SELECT p.id, p.name, ${TOUCHED[direction]} AS touched FROM products p WHERE p.${listed} AND ${OPEN[direction]} ORDER BY p.id`)
    .all<{ id: number; name: string; touched: number }>({ ids: JSON.stringify(named), record })
  const ids = rows.filter((row) => !row.touched).map((row) => Number(row.id)), kept = rows.filter((row) => row.touched).map((row) => row.name)
  if (!ids.length) return { ids, kept }
  const params = { ids: JSON.stringify(ids) }
  // Asked again in the write itself: nobody came in between.
  const untouched = { sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM products p WHERE p.${listed} AND ${OPEN[direction]} AND ${TOUCHED[direction]}) THEN json_extract('', '$') ELSE 1 END`, params: { ...params, record } }
  if (direction === 'undo') {
    // A product whose name and barcode another one took meanwhile would come back as its double: nothing comes back then.
    const twin = `SELECT 1 FROM products p WHERE p.${listed} AND p.is_active IS NOT 1 AND ${twinSql('p')}`
    const refuse = () => new BulkRemovalReplayError('Another product now has the name and barcode of one of these, so they cannot be brought back together. Nothing was changed.', 'removal_undo_twin')
    if (await db.prepare(`${twin} LIMIT 1`).get(params)) throw refuse()
    await executeStockTransaction(db, [
      untouched,
      { sql: `SELECT CASE WHEN EXISTS(${twin}) THEN json_extract('', '$') ELSE 1 END`, params },
      { sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,table_name,record_id,details)
          SELECT @actor,@actorName,'product_removal_undo','product',CAST(id AS TEXT),'products',CAST(id AS TEXT),json_object('productName',name,'reason','Removal undone')
          FROM products WHERE ${listed} AND is_active IS NOT 1`, params: { ...params, actor: actor.id, actorName: actor.name } },
      { sql: `UPDATE products SET is_active=1,updated_at=@stamp WHERE ${listed} AND is_active IS NOT 1`, params: { ...params, stamp: new Date().toISOString() } },
    ], 'retry')
    return { ids, kept }
  }
  if ((await openSaleProductIds(db, ids)).length) throw new BulkRemovalReplayError('One of these products is on a sale that is not finished. Nothing was changed.', 'product_in_open_sale')
  await executeStockTransaction(db, [
    untouched,
    productStockGuardStatement(ids),
    { sql: `UPDATE products SET is_active=0,updated_at=@stamp WHERE ${listed} AND is_active=1`, params: { ...params, stamp: new Date().toISOString() } },
    buildAuditStatement(actor.id, actor.name, 'delete', 'product', null, { source: 'removal_redo', count: ids.length, products: ids }),
  ], 'retry')
  return { ids, kept }
}
