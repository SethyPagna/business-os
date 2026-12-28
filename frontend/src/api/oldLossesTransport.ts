// Old removals whose own words name no group (cloudflare/src/lib/lossSorting.ts). Administrators only; the server checks it.
import { apiFetch, route } from './http.ts'
import { undoActionHistory } from './actionHistoryTransport.ts'
import type { StockKind } from '../utils/stockKindNote.ts'

/** Every record with one text: '' where nothing was written. `usd` is the known cost, `unvalued_rows` the records without one. */
export type OldLoss = { text: string; rows: number; quantity: number; usd: number; unvalued_rows: number; first_at: string | null; last_at: string | null }
/** `done_already`: somebody sorted this text before, and `removal_kind` is what he chose; nothing was written now. */
export type OldLossSorted = { done_already: boolean; text: string; removal_kind: StockKind; rows: number; action_history_id: number | null }

export async function getOldLosses(): Promise<OldLoss[]> {
  const answer = await route('inventory:old-losses', () => apiFetch('GET', '/api/inventory/unsorted-losses'), undefined, { raceLocalFallback: false }) as { items?: OldLoss[] } | null
  if (!Array.isArray(answer?.items)) throw new Error('Unexpected answer')
  return answer.items
}

export function sortOldLoss(text: string, kind: StockKind): Promise<OldLossSorted> {
  return route('inventory:old-losses:sort', () => apiFetch('POST', '/api/inventory/unsorted-losses', { text, removal_kind: kind }), null, true) as Promise<OldLossSorted>
}

/** Right after the tap, while the entry is as the tap wrote it. Later it is undone in History. */
export function undoOldLoss(historyId: number): Promise<unknown> {
  return undoActionHistory(historyId, { require_applied: true, expected_generation: 0 })
}
