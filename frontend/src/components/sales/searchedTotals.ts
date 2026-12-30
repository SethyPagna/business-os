import { useRef } from 'react'
import type { SalesStatsResult } from '../../api/salesStatsContract.ts'

/** More sales than this are asked for by the text again: a question to the database holds at most 100 values, and the other filters need some. */
const MAX_FOUND = 50

export const NO_SALES_FOUND: SalesStatsResult = { total_count: 0, revenue_count: 0, revenue_usd: 0, pending_revenue_usd: 0, revenue_without_not_paid_usd: 0, not_paid_owed_usd: 0, truncated_in_list: false }

/** `ids`: the sales a search found, when they all stand on its first page ('' when it found none), null when there are more. */
export type Found = { filter: string; ids: string | null }
type Search = {
  filter: string; isSearch: boolean; page: number; pageSize: number
  /** The rows of this very page as the server gave them, null while they are read. */
  rows: readonly { id: number | string }[] | null
  failed: boolean
}

/**
 * Which sales the totals of a text search are read for. The list has just looked through every sale for the text; asked with the text, the totals would do it a second time.
 * `wait`: the list has not answered yet. What was found is kept by filter, so that another page or order of the same search does not read the totals again.
 */
export function searchedTotals(kept: Found | null, { filter, isSearch, page, pageSize, rows, failed }: Search): { found: Found | null; ids: string | null; wait: boolean } {
  if (!isSearch) return { found: null, ids: null, wait: false }
  const isWhole = rows !== null && rows.length < pageSize && rows.length <= MAX_FOUND
  const known = kept?.filter === filter ? kept : null
  const found = !rows || (known && page > 1) ? known : { filter, ids: isWhole && page === 1 ? rows.map((row) => Number(row.id)).sort((a, b) => a - b).join(',') : null }
  return { found, ids: found?.ids ?? null, wait: !found && !failed }
}

export function useSearchedTotals(search: Search): { ids: string | null; wait: boolean } {
  const kept = useRef<Found | null>(null)
  const { found, ids, wait } = searchedTotals(kept.current, search)
  kept.current = found
  return { ids, wait }
}
