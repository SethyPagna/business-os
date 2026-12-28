import { useCallback, useEffect, useState } from 'react'
import { readInventoryCheckOutsideCounts, type InventoryCheckListScope, type InventoryCheckOutsideCounts, type InventoryCheckSession } from '../../api/inventoryChecksTransport.ts'

export const OUTSIDE_PAGE_SIZE = 20

/** A count that waits for an approver: its own approval (every count), or the stock approval of ic_fix_stock. A count of an open task waits with its task. */
export function countWaiting(count: Pick<InventoryCheckSession, 'approval' | 'review'>): boolean {
  if (count.approval) return count.approval.status === 'pending' && !count.approval.closed && !count.approval.replaced
  return count.review?.state === 'waiting' && !count.review.task_open
}

export type OutsideCounts = {
  /** null: not read yet for this branch. */
  data: InventoryCheckOutsideCounts | null
  failed: boolean
  /** The first read of this branch has answered, or failed: what is below the counts can be drawn without moving later. */
  settled: boolean
  retry: () => void
}

// The last answer per viewer and branch, so going Back shows the whole list at once (the board keeps its rows the same way).
const held = new Map<string, InventoryCheckOutsideCounts>()

/**
 * The counts made outside a task, for the Tasks page: shown while `branchId` is given (the board is on screen) and read once the board has answered (`ready`), again when
 * `stamp` changes (the board's version or a refresh). A re-read keeps what is shown until the new answer arrives, so no row moves.
 */
export function useInventoryCheckOutsideCounts(boundary: string, branchId: string, page: number, stamp: string, ready: boolean, scope: InventoryCheckListScope = {}): OutsideCounts {
  const scopeKey = `${scope.startDate ?? ''}|${scope.endDate ?? ''}|${scope.mine ?? ''}`
  const key = branchId ? `${boundary}:${branchId}:${scopeKey}:${page}` : ''
  const [loaded, setLoaded] = useState<{ key: string; data: InventoryCheckOutsideCounts | null; failed: boolean } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!key || !ready) return
    const controller = new AbortController()
    // 'all' names no branch, which is every branch, the ones disabled since included.
    readInventoryCheckOutsideCounts({ branchId: branchId === 'all' ? '' : branchId, page, pageSize: OUTSIDE_PAGE_SIZE, ...scope }, controller.signal).then(data => {
      if (controller.signal.aborted) return
      // An older Worker ignores `view` and answers the whole list: that is not this list.
      const usable = data?.view === 'outside' && Array.isArray(data.active) && Array.isArray(data.items)
      if (usable) held.set(key, data)
      setLoaded({ key, data: usable ? data : null, failed: !usable })
    }, () => {
      if (!controller.signal.aborted) setLoaded(previous => ({ key, data: previous?.key === key ? previous.data : held.get(key) ?? null, failed: true }))
    })
    return () => controller.abort()
  }, [key, page, stamp, attempt, ready])
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  const mine = loaded && loaded.key === key ? loaded : key && held.has(key) ? { data: held.get(key)!, failed: false } : null
  return { data: mine?.data ?? null, failed: mine?.failed === true, settled: mine !== null, retry }
}
