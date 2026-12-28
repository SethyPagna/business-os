// Losses "not sorted": old removals whose own words say no group (migration 0343 leaves them empty), and removals with a reason nobody has marked yet (lib/stockReason.ts).
// An administrator gives one text one group, once.
// Only inventory_movements.removal_kind is written; quantity, cost, date and reason stay as they are (A263). Undo empties exactly those rows again, Redo fills them again.
import { actorSnapshot } from './actorSnapshot'
import { buildAuditStatement, changedFields } from './audit'
import { getDb, type D1Compat } from './db'
import { isAdminControlUser } from './permissions'
import {
  REMOVAL_LOSS_FROM, REMOVAL_LOSS_SELECT, removalLossMovementWhere, summarizeRemovalLosses, type RemovalKind, type RemovalLossRow,
} from './removalLosses'
import { readReasons, reasonOfText } from './stockReason'
import { executeStockTransaction, StockTransactionOutcomeUnknownError, StockTransactionUnavailableError } from './stockTransaction'
import type { SessionUser } from './auth'
import type { StockWriteStatement } from './productBatches'
import type { Env } from '../index'

export const LOSS_SORT_KIND = 'loss.sort'
const HISTORY_ENTITY = 'loss_sorting'

export class LossSortingError extends Error {
  constructor(message: string, readonly code: string, readonly statusCode = 409) { super(message) }
}

type UnsortedRow = RemovalLossRow & { id: number; reason: string | null }
type Snapshot = { text: string; kind: RemovalKind; ids: number[]; generation: number }

const shownText = (reason: string | null): string => String(reason ?? '').replace(/\s+/g, ' ').trim()
/** The same words in capitals or with another space are one text. */
const keyOf = (text: string): string => shownText(text).toLowerCase()

// `removal_kind IS NULL` with the first two conditions of the loss rule is the partial index of migration 0343, so only the unsorted rows are read.
async function readUnsorted(db: D1Compat): Promise<UnsortedRow[]> {
  const [rows, reasons] = [await db.prepare(`SELECT ${REMOVAL_LOSS_SELECT}, m.reason AS reason ${REMOVAL_LOSS_FROM}
    WHERE m.removal_kind IS NULL AND ${removalLossMovementWhere('m')} ORDER BY m.id`).all<UnsortedRow>(), await readReasons(db)]
  // Broken goods from a return are in no loss group, so there is nothing to sort. Rows with a saved reason and different Notes ("Expired: note") are one text: the reason.
  return rows.filter((row) => Number(row.cost_in_profit) !== 1).map((row) => ({ ...row, reason: reasonOfText(reasons, row.reason)?.label ?? row.reason }))
}

export type UnsortedLossText = { text: string; rows: number; quantity: number; usd: number; unvalued_quantity: number; unvalued_rows: number; first_at: string | null; last_at: string | null }

/** Every text that still waits, the most expensive first. */
export async function listUnsortedLosses(env: Env): Promise<{ success: true; items: UnsortedLossText[] }> {
  const texts = new Map<string, UnsortedRow[]>()
  for (const row of await readUnsorted(getDb(env))) {
    const key = keyOf(row.reason ?? '')
    texts.set(key, [...(texts.get(key) ?? []), row])
  }
  const items = [...texts.values()].map((rows) => {
    const loss = summarizeRemovalLosses(rows), days = rows.map((row) => row.created_at ?? null).filter(Boolean).sort()
    return { text: shownText(rows[0].reason), rows: rows.length, quantity: loss.removal_loss_qty, usd: loss.removal_loss_usd, unvalued_quantity: loss.removal_loss_unvalued_qty, unvalued_rows: loss.removal_loss_unvalued_rows,
      first_at: days[0] ?? null, last_at: days.at(-1) ?? null }
  })
  return { success: true, items: items.sort((a, b) => b.usd - a.usd || b.rows - a.rows || a.text.localeCompare(b.text)) }
}

const guard = (condition: string, params: Record<string, unknown>): StockWriteStatement => (
  { sql: `INSERT INTO stock_session_guards(guard_value) SELECT 0 WHERE COALESCE((${condition}),0)=0`, params }
)
const changedMeanwhile = (error: unknown): boolean => /CHECK constraint failed/i.test(error instanceof Error ? error.message : String(error))
const IDS = '(SELECT value FROM json_each(@ids))'
/** Every row of the change still has the value it is changed from. A row that is gone (its merge was undone) has nothing to change. */
const ALL_HOLD = `NOT EXISTS(SELECT 1 FROM inventory_movements WHERE id IN ${IDS} AND removal_kind IS NOT @from)`
const setKind = (params: Record<string, unknown>): StockWriteStatement => ({ sql: `UPDATE inventory_movements SET removal_kind=@to WHERE id IN ${IDS}`, params })
const auditLine = (user: SessionUser, action: string, snapshot: Pick<Snapshot, 'text' | 'ids'>, from: RemovalKind | null, to: RemovalKind | null) => buildAuditStatement(
  user.id ?? null, actorSnapshot(user), action, 'inventory', keyOf(snapshot.text), { reason: snapshot.text, removal_kind: to, rows: snapshot.ids.length },
  changedFields({ removal_kind: from }, { removal_kind: to }))

export type LossSortingAnswer = { success: true; done_already: boolean; text: string; removal_kind: string | null; rows: number; action_history_id: number | null }

/** Gives every unsorted loss with this text the chosen group, in one batch with its history entry and its audit line. */
export async function sortLosses(env: Env, user: SessionUser, text: string, kind: RemovalKind): Promise<LossSortingAnswer> {
  const db = getDb(env), key = keyOf(text), actor = { userId: user.id ?? null, userName: actorSnapshot(user) }
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows = (await readUnsorted(db)).filter((row) => keyOf(row.reason ?? '') === key)
    if (!rows.length) return doneAlready(db, key)
    const snapshot: Snapshot = { text: shownText(rows[0].reason), kind, ids: rows.map((row) => Number(row.id)), generation: 0 }
    const params = { ids: JSON.stringify(snapshot.ids), from: null, to: kind }
    const label = `Old losses "${snapshot.text.slice(0, 80)}": ${kind[0].toUpperCase()}${kind.slice(1)} (${rows.length})`
    const pointer = `json_object('applier',@kind,'snapshot_id',last_insert_rowid(),'generation',0)`
    try {
      await executeStockTransaction(db, [
        guard(ALL_HOLD, params),
        setKind(params),
        { sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name) VALUES(@kind,'applied',@payload,@userId,@userName)`,
          params: { kind: LOSS_SORT_KIND, payload: JSON.stringify(snapshot), ...actor } },
        { sql: `INSERT INTO action_history(scope,entity,entity_id,label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
          VALUES('inventory','${HISTORY_ENTITY}',@key,@label,1,'undoable',${pointer},${pointer},@userId,@userName)`, params: { key, label, kind: LOSS_SORT_KIND, ...actor } },
        { sql: `UPDATE undo_snapshots SET payload_json=json_set(payload_json,'$.history_id',last_insert_rowid())
          WHERE id=(SELECT json_extract(undo_payload,'$.snapshot_id') FROM action_history WHERE id=last_insert_rowid())`, params: {} },
        auditLine(user, 'loss_sort', snapshot, null, kind),
      ], 'once')
    } catch (error) {
      if (changedMeanwhile(error)) continue
      throw error
    }
    return { success: true, done_already: false, text: snapshot.text, removal_kind: kind, rows: rows.length, action_history_id: (await lastSorting(db, key))?.id ?? null }
  }
  throw new LossSortingError('These losses changed while this was being saved. Nothing was changed; press again.', 'loss_sorting_changed')
}

const lastSorting = (db: D1Compat, key: string) => db.prepare(`SELECT h.id AS id, s.payload_json AS payload FROM action_history h
    JOIN undo_snapshots s ON s.id=json_extract(h.undo_payload,'$.snapshot_id') AND s.kind=@kind
  WHERE h.scope='inventory' AND h.entity='${HISTORY_ENTITY}' AND h.entity_id=@key AND h.status='undoable' ORDER BY h.updated_at DESC, h.id DESC LIMIT 1`)
  .get<{ id: number; payload: string }>({ kind: LOSS_SORT_KIND, key })

/** Nothing with this text waits any more: somebody has sorted it, or the text never was in the list. */
async function doneAlready(db: D1Compat, key: string): Promise<LossSortingAnswer> {
  const done = await lastSorting(db, key)
  if (!done) throw new LossSortingError('No loss with this text waits to be sorted. Refresh the list.', 'loss_sorting_unknown', 404)
  const snapshot = JSON.parse(done.payload) as Snapshot
  return { success: true, done_already: true, text: snapshot.text, removal_kind: snapshot.kind, rows: snapshot.ids.length, action_history_id: done.id }
}

/** Undo or Redo of one sorting: exactly its rows, or a refusal that changes nothing. */
export async function replayLossSorting(env: Env, user: SessionUser, direction: 'undo' | 'redo', historyId: number, expectedGeneration: unknown, payload: Record<string, unknown>): Promise<void> {
  if (!isAdminControlUser(user)) throw new LossSortingError('Only an administrator can sort old losses.', 'forbidden', 403)
  const db = getDb(env), snapshotId = Number(payload.snapshot_id)
  const read = () => db.prepare('SELECT status,payload_json FROM undo_snapshots WHERE id=@id AND kind=@kind').get<{ status: string; payload_json: string }>({ id: snapshotId, kind: LOSS_SORT_KIND })
  const row = await read(), snapshot = row ? JSON.parse(row.payload_json) as Snapshot & { history_id?: number } : null
  if (!row || !snapshot || Number(snapshot.history_id) !== historyId) throw new LossSortingError('This change has no exact record.', 'undo_history_unusable')
  const expected = Number(expectedGeneration ?? payload.generation), next = expected + 1
  const [oldStatus, newStatus] = direction === 'undo' ? ['applied', 'reversed'] : ['reversed', 'applied']
  if (snapshot.generation === next && row.status === newStatus) return
  if (snapshot.generation !== expected || row.status !== oldStatus) throw new LossSortingError('This History entry is out of date. Refresh History.', 'undo_history_stale')
  const [from, to] = direction === 'undo' ? [snapshot.kind, null] : [null, snapshot.kind]
  const params = { ids: JSON.stringify(snapshot.ids), from, to }
  const record = { snapshot: snapshotId, history: historyId, expected, next, oldStatus, newStatus,
    historyOld: direction === 'undo' ? 'undoable' : 'redoable', historyNew: direction === 'undo' ? 'redoable' : 'undoable' }
  try {
    await executeStockTransaction(db, [
      guard(`EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshot AND status=@oldStatus AND json_extract(payload_json,'$.generation')=@expected)
        AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status=@historyOld)`, record),
      guard(ALL_HOLD, params),
      setKind(params),
      { sql: `UPDATE undo_snapshots SET status=@newStatus, updated_at=CURRENT_TIMESTAMP, payload_json=json_set(payload_json,'$.generation',@next) WHERE id=@snapshot`, params: record },
      { sql: `UPDATE action_history SET status=@historyNew, last_error=NULL, updated_at=CURRENT_TIMESTAMP,
          undo_payload=json_set(undo_payload,'$.generation',@next), redo_payload=json_set(redo_payload,'$.generation',@next) WHERE id=@history`, params: record },
      auditLine(user, `loss_sort_${direction}`, snapshot, from, to),
    ], 'retry')
  } catch (error) {
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError || !changedMeanwhile(error)) throw error
    const current = await read()
    if (current?.status === newStatus && (JSON.parse(current.payload_json) as Snapshot).generation === next) return
    throw new LossSortingError('These losses were sorted in another way since. Nothing was changed.', 'loss_sorting_changed')
  }
}
