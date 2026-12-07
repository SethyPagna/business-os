import type { InventoryCheckStockDifference, InventoryCheckTask, InventoryCheckTaskDetails } from '../../api/inventoryChecksTransport.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { approveReview, isStockMovedRefusal, splitDifferences, stockSetBody, stockSetResultReview, stockSetResultText, stockSetReview } from './inventoryCheckTaskApproval.ts'
import type { TaskOutcome } from './useInventoryCheckTasks.ts'
import type { TaskReview } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined

/** The Set of a product keeps its request id until it went through, so asking again after a lost answer never sets twice. */
const setRequestIds = new Map<string, string>()
const setRequestId = (taskId: string, productId: number) => {
  const key = `${taskId}:${productId}`
  let id = setRequestIds.get(key)
  if (!id) { id = createClientRequestId('inventory_set'); setRequestIds.set(key, id) }
  return id
}

export type ApproveFlowDeps = {
  task: InventoryCheckTask
  branchId: number
  branchName: string | null
  t: Translator
  tr: (key: string, fallback: string) => string
  /** The approval itself (asks the first review, sends one request). */
  approve: (task: InventoryCheckTask, review: TaskReview) => Promise<TaskOutcome>
  readDetails: (taskId: string) => Promise<InventoryCheckTaskDetails>
  askToConfirm: (request: ConfirmRequest) => Promise<boolean>
  /** The existing Set quantity path (`adjustStock`). */
  setStock: (body: ReturnType<typeof stockSetBody>) => Promise<unknown>
  /** This account may set stock (the Set permission); without it the second step does not exist. */
  canSet: boolean
  notify: (message: string, tone?: 'success' | 'warning' | 'error') => void
  current: () => boolean
}

/**
 * Approve a waiting task, then ask AGAIN whether to set the stock of the products whose count differs from the stock now.
 * Declining leaves the task approved and stock unchanged. Stock is written only by `setStock`, one product at a time, each under its own request id.
 */
export async function approveThenOfferSet(deps: ApproveFlowDeps): Promise<TaskOutcome> {
  const { task, t, tr } = deps
  const outcome = await deps.approve(task, approveReview(t, task, deps.branchName))
  if (outcome.kind !== 'done' || !deps.current()) return outcome
  deps.notify(tr('inventory_check_task_approved', 'Task approved'), 'success')
  if (!deps.canSet) return outcome
  let differences: InventoryCheckStockDifference[] | null
  try { differences = (await deps.readDetails(task.id)).stock_differences } catch {
    if (deps.current()) deps.notify(tr('inventory_check_task_set_unread', 'Could not check which stock differs. Set it from Inventory.'), 'warning')
    return outcome
  }
  if (!deps.current() || !differences?.length) return outcome
  const { settable, recount } = splitDifferences(differences)
  if (!settable.length) { await deps.askToConfirm(stockSetReview(t, differences, deps.branchName)); return outcome }
  if (!await deps.askToConfirm(stockSetReview(t, differences, deps.branchName)) || !deps.current()) return outcome
  const reason = tr('inventory_check_fix_stock_reason', 'Inventory check')
  let done = 0
  const moved = [...recount], failed: InventoryCheckStockDifference[] = []
  for (const row of settable) {
    try {
      await deps.setStock(stockSetBody(row, deps.branchId, reason, setRequestId(task.id, row.product_id)))
      setRequestIds.delete(`${task.id}:${row.product_id}`)
      done += 1
    } catch (cause) {
      if (isStockMovedRefusal(cause)) { setRequestIds.delete(`${task.id}:${row.product_id}`); moved.push(row) } else failed.push(row)
    }
    if (!deps.current()) return outcome
  }
  deps.notify(stockSetResultText(t, done, failed.length, moved.length), failed.length || moved.length ? 'warning' : 'success')
  const result = stockSetResultReview(t, done, moved, failed)
  if (result) await deps.askToConfirm(result)
  return outcome
}
