// Stock records (owner, 27 Dec 2026): a product's stock movements and its own edits as ONE list, newest first.
import type { RecordItem } from './entityRecords.ts'

/** Audit actions that only describe a stock movement. */
const STOCK_AUDIT_ACTIONS = new Set(['stock_set', 'stock_add', 'stock_remove', 'stock_revert', 'stock_tagged_dispose', 'stock_tagged_restore'])
// A movement and its audit entry are written by one request.
const SAME_REQUEST_MS = 60_000

export type StockRecordEntry<M> =
  | { kind: 'movement'; at: number; row: M }
  | { kind: 'edit'; at: number; record: RecordItem }

export function recordTime(raw: unknown): number {
  const value = String(raw || '').trim()
  if (!value) return 0
  const iso = value.includes('T') ? value : value.replace(' ', 'T')
  const parsed = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) || !iso.includes('T') ? iso : `${iso}Z`)
  return Number.isFinite(parsed) ? parsed : 0
}

/** An edit entry that says nothing a movement in the list does not. */
export function describesListedMovement(record: RecordItem, movementTimes: readonly number[]): boolean {
  if (!STOCK_AUDIT_ACTIONS.has(String(record.kind || ''))) return false
  const at = recordTime(record.at)
  return movementTimes.some((time) => Math.abs(time - at) <= SAME_REQUEST_MS)
}

/**
 * `movements` is null when the reader may not see them. Movements arrive a page at a time and edits all at once, so
 * until `complete` only the edits not older than the oldest loaded movement are shown: nothing appears out of order.
 */
export function mergeStockRecords<M extends { created_at: string }>({ movements, complete, edits }: {
  movements: readonly M[] | null
  complete: boolean
  edits: readonly RecordItem[]
}): StockRecordEntry<M>[] {
  const listed: StockRecordEntry<M>[] = (movements || []).map((row) => ({ kind: 'movement', at: recordTime(row.created_at), row }))
  const times = listed.map((entry) => entry.at)
  const boundary = movements && !complete ? (times.length ? Math.min(...times) : Number.POSITIVE_INFINITY) : Number.NEGATIVE_INFINITY
  const shown: StockRecordEntry<M>[] = edits
    .map((record) => ({ kind: 'edit' as const, at: recordTime(record.at), record }))
    .filter((entry) => entry.at >= boundary && !describesListedMovement(entry.record, times))
  // Stable: a movement stays ahead of an edit written in the same instant.
  return [...listed, ...shown].sort((left, right) => right.at - left.at)
}
