// Many products removed in one act (the zero-stock clean-up, a replace-all import) leave one History record, and its Undo
// brings them back. A removal of this kind writes is_active alone, so is_active alone is put back.
import type { D1Compat } from './db'
import { buildAuditStatement } from './audit'
import { productStockGuardStatement, openSaleProductIds } from './productStockGuard'
import { identityBarcodeIsRealSql, identityBarcodeKeySql } from './productIdentity'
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
  readonly status = 409
  constructor(message: string, readonly code: string) { super(message) }
}

export async function replayBulkRemoval(db: D1Compat, actor: Actor, direction: 'undo' | 'redo', payload: Record<string, unknown>): Promise<number[]> {
  const ids = Array.isArray(payload.ids) ? payload.ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : []
  if (!ids.length) throw new BulkRemovalReplayError('This record names no product.', 'undo_record_changed')
  const params = { ids: JSON.stringify(ids) }
  const listed = 'id IN (SELECT value FROM json_each(@ids))'
  if (direction === 'undo') {
    // A product whose name and barcode another one took meanwhile would come back as its double: nothing comes back then.
    const twin = `SELECT 1 FROM products p JOIN products t ON t.name_key=p.name_key AND +t.is_active=1 AND t.id<>p.id
      WHERE p.${listed} AND p.is_active IS NOT 1
        AND (NOT ${identityBarcodeIsRealSql('t.barcode')} OR NOT ${identityBarcodeIsRealSql('p.barcode')} OR ${identityBarcodeKeySql('t.barcode')}=${identityBarcodeKeySql('p.barcode')})
        AND t.id NOT IN (SELECT value FROM json_each(@ids))`
    const refuse = () => new BulkRemovalReplayError('Another product now has the name and barcode of one of these, so they cannot be brought back together. Nothing was changed.', 'removal_undo_twin')
    if (await db.prepare(`${twin} LIMIT 1`).get(params)) throw refuse()
    await executeStockTransaction(db, [
      { sql: `SELECT CASE WHEN EXISTS(${twin}) THEN json_extract('', '$') ELSE 1 END`, params },
      { sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,table_name,record_id,details)
          SELECT @actor,@actorName,'product_removal_undo','product',CAST(id AS TEXT),'products',CAST(id AS TEXT),json_object('productName',name,'reason','Removal undone')
          FROM products WHERE ${listed} AND is_active IS NOT 1`, params: { ...params, actor: actor.id, actorName: actor.name } },
      { sql: `UPDATE products SET is_active=1,updated_at=@stamp WHERE ${listed} AND is_active IS NOT 1`, params: { ...params, stamp: new Date().toISOString() } },
    ], 'retry')
    return ids
  }
  if ((await openSaleProductIds(db, ids)).length) throw new BulkRemovalReplayError('One of these products is on a sale that is not finished. Nothing was changed.', 'product_in_open_sale')
  await executeStockTransaction(db, [
    productStockGuardStatement(ids),
    { sql: `UPDATE products SET is_active=0,updated_at=@stamp WHERE ${listed} AND is_active=1`, params: { ...params, stamp: new Date().toISOString() } },
    buildAuditStatement(actor.id, actor.name, 'delete', 'product', null, { source: 'removal_redo', count: ids.length, products: ids }),
  ], 'retry')
  return ids
}
