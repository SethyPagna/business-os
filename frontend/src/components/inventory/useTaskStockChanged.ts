import { useEffect, useRef, useState } from 'react'
import { readInventoryCheckTaskDetails, type InventoryCheckStockDifference, type InventoryCheckTask } from '../../api/inventoryChecksTransport.ts'
import { productCount } from './inventoryCheckTaskApproval.ts'

/** How many waiting tasks are looked into at once: each is one read of its details. */
const LOOKED_INTO = 6

/** The products of a sent count whose stock moved after it was counted, so their numbers are never set (the Worker's own mark, as the Approve review reads it). */
export const movedProducts = (differences: readonly InventoryCheckStockDifference[]): number => productCount(differences.filter(row => row.moved_since_count === true))

/**
 * For each waiting task this viewer may hand back, how many of its products had stock moves since they were counted. One details read per such task (a few at most), once for each state of
 * the task: the page's refreshes and other stock writes read nothing more (Approve reads the stock of the moment anyway). A failed read says nothing. `seeStock` off reads nothing: the answer
 * would hold no differences.
 */
export function useTaskStockChanged(tasks: readonly InventoryCheckTask[], seeStock: boolean): ReadonlyMap<string, number> {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(() => new Map())
  const read = useRef(new Map<string, number>())
  const keyOf = (task: InventoryCheckTask) => `${task.id}:${task.revision}`
  const wanted = seeStock ? tasks.filter(task => task.status === 'open' && task.approval_state === 'waiting' && task.can_recount === true).slice(0, LOOKED_INTO) : []
  const keys = wanted.map(keyOf).join(' ')
  useEffect(() => {
    const controller = new AbortController()
    const show = () => setCounts(new Map(wanted.map(task => [task.id, read.current.get(keyOf(task)) ?? 0] as const).filter(([, count]) => count > 0)))
    show()
    for (const task of wanted) {
      const key = keyOf(task)
      if (read.current.has(key)) continue
      readInventoryCheckTaskDetails(task.id, controller.signal).then(details => {
        if (controller.signal.aborted) return
        read.current.set(key, movedProducts(details.stock_differences ?? []))
        show()
      }, () => undefined)
    }
    return () => controller.abort()
    // `keys` names every task state asked for.
  }, [keys])
  return counts
}
