// Old removals whose own words name no group (cloudflare/src/lib/lossSorting.ts). Administrators only; the server checks it.
import { apiFetch, route } from './http.ts'
import type { StockKind } from '../utils/stockKindNote.ts'

/** Every record with one text: '' where nothing was written. */
export type OldLoss = { text: string; rows: number; quantity: number }
/** `done_already`: somebody sorted this text before, and `removal_kind` is what he chose; nothing was written now. */
export type OldLossSorted = { done_already: boolean; removal_kind: StockKind }

export async function getOldLosses(): Promise<OldLoss[]> {
  const answer = await route('inventory:old-losses', () => apiFetch('GET', '/api/inventory/unsorted-losses'), undefined, { raceLocalFallback: false }) as { items?: OldLoss[] } | null
  if (!Array.isArray(answer?.items)) throw new Error('Unexpected answer')
  return answer.items
}

export function sortOldLoss(text: string, kind: StockKind): Promise<OldLossSorted> {
  return route('inventory:old-losses:sort', () => apiFetch('POST', '/api/inventory/unsorted-losses', { text, removal_kind: kind }), null, true) as Promise<OldLossSorted>
}