import type { InventoryCheckStockDifference, InventoryCheckTask } from '../../api/inventoryChecksTransport.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { taskName, taskNumberText, type TaskReview } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** The most products the second review lists by name; the rest are counted in one "and N more" row. */
export const SET_REVIEW_ROWS = 8

/** An open task whose every countable product is counted and that no approver has decided yet. */
export const isWaitingForApproval = (task: Pick<InventoryCheckTask, 'status' | 'approval_state'>) => task.status === 'open' && task.approval_state === 'waiting'

/** The one state a task row or bar names: waiting for approval wins over open. */
export const taskStateChip = (task: Pick<InventoryCheckTask, 'status' | 'approval_state'>): 'waiting' | 'open' | 'closed' => isWaitingForApproval(task) ? 'waiting' : task.status === 'open' ? 'open' : 'closed'

export const waitingText = (t: Translator) => label(t, 'inventory_check_task_waiting', 'Waiting for approval')

/** The first review: approving closes the task and moves no stock. */
export function approveReview(t: Translator, task: Pick<InventoryCheckTask, 'title' | 'issued_at' | 'selection' | 'total' | 'done' | 'task_no'>, branchName: string | null): TaskReview {
  const number = taskNumberText(task)
  return {
    title: label(t, 'inventory_check_task_approve_review_title', 'Approve this task?'),
    message: [number, taskName(t, task)].filter(Boolean).join(' · '),
    items: [{ label: label(t, 'inventory_check_counted', 'Counted'), value: `${task.done}/${task.total}` }, { label: label(t, 'branch', 'Branch'), value: branchName || '—' }],
    note: label(t, 'inventory_check_task_approve_note', 'Approving closes the task. Stock does not change.'),
    confirmLabel: label(t, 'inventory_check_task_approve', 'Approve'),
  }
}

/**
 * The second review, asked after an approval. Lines that will be set read "stock now → counted"; lines whose stock moved since the count
 * will NOT be set and sit under their own heading with the counted figure only (no arrow). With nothing to set it is an explanation and Close.
 */
export function stockSetReview(t: Translator, differences: readonly InventoryCheckStockDifference[], branchName: string | null): ConfirmRequest {
  const { settable, recount } = splitDifferences(differences)
  const more = (list: readonly InventoryCheckStockDifference[]) => list.length > SET_REVIEW_ROWS ? [{ label: label(t, 'inventory_check_task_set_more', 'and {count} more').replace('{count}', String(list.length - SET_REVIEW_ROWS)), value: '' }] : []
  const toSet = [...settable.slice(0, SET_REVIEW_ROWS).map(row => ({ label: row.name, value: `${row.stock_now} → ${row.counted}` })), ...more(settable)]
  const countedText = label(t, 'inventory_check_task_counted_line', 'counted {count}')
  const skipped = recount.length ? [{ label: label(t, 'inventory_check_task_recount_group', 'Not set: stock changed since the count'), value: String(recount.length) },
    ...recount.slice(0, SET_REVIEW_ROWS).map(row => ({ label: row.name, value: countedText.replace('{count}', String(row.counted)) })), ...more(recount)] : []
  const branch = { label: label(t, 'branch', 'Branch'), value: branchName || '—' }
  if (!settable.length) {
    return {
      title: label(t, 'inventory_check_task_none_title', 'No stock to set'),
      message: label(t, 'inventory_check_task_none_message', 'Stock changed since the count for every product. Count them again.'),
      items: [...skipped, branch],
      confirmLabel: label(t, 'close', 'Close'),
    }
  }
  const message = settable.length === 1
    ? label(t, 'inventory_check_task_set_message_one', '1 product will be set. Cancel changes no stock.')
    : label(t, 'inventory_check_task_set_message_many', '{count} products will be set. Cancel changes no stock.').replace('{count}', String(settable.length))
  return {
    title: label(t, 'inventory_check_task_set_title', 'Set stock to these counts?'),
    message,
    items: [...toSet, ...skipped, branch],
    confirmLabel: label(t, 'inventory_check_set', 'Set'),
  }
}

/** Lines whose stock moved after the count are never set: they need a new count. */
export function splitDifferences(differences: readonly InventoryCheckStockDifference[]) {
  return { settable: differences.filter(row => row.moved_since_count === false), recount: differences.filter(row => row.moved_since_count !== false) }
}

/** A Set the server refused because the stock is not what the read said (nothing was written): the line needs a new count. */
export const isStockMovedRefusal = (cause: unknown): boolean => { const code = (cause as { code?: unknown } | null)?.code; return code === 'stock_conflict' || code === 'stock_changed' }

/** The result of the Sets: one line per product that was refused or failed, so the person sees which ones need a new count. Null when every Set went through. */
export function stockSetResultReview(t: Translator, done: number, moved: readonly InventoryCheckStockDifference[], failed: readonly InventoryCheckStockDifference[]): ConfirmRequest | null {
  if (!moved.length && !failed.length) return null
  const items = [
    ...moved.map(row => ({ label: row.name, value: label(t, 'inventory_check_task_line_moved', 'Stock changed: count again') })),
    ...failed.map(row => ({ label: row.name, value: label(t, 'inventory_check_task_line_failed', 'Not set') })),
  ]
  return { title: stockSetResultText(t, done, failed.length, moved.length), items, confirmLabel: label(t, 'done', 'Done') }
}

/** The Set request of one product, through the existing Set quantity path (`adjustStock`): the branch total becomes the counted figure, only while the branch stock is still the figure the read showed. */
export function stockSetBody(row: InventoryCheckStockDifference, branchId: number, reason: string, clientRequestId: string) {
  return { type: 'set' as const, setScope: 'branch' as const, productId: row.product_id, branchId, quantity: row.counted, expectedBranchQuantity: row.stock_now, reason, client_request_id: clientRequestId }
}

/** The one line after the Sets: how many were set, how many need a new count, how many failed otherwise. */
export function stockSetResultText(t: Translator, done: number, failed: number, recount = 0): string {
  const parts = [label(t, 'inventory_check_task_set_done', 'Stock set for {count} products').replace('{count}', String(done))]
  if (recount > 0) parts.push(label(t, 'inventory_check_task_recount_result', '{count} need a new count: stock changed.').replace('{count}', String(recount)))
  if (failed > 0) parts.push(label(t, 'inventory_check_task_set_failed', '{count} not set.').replace('{count}', String(failed)))
  return parts.length > 1 ? `${parts[0]}. ${parts.slice(1).join(' ')}` : parts[0]
}
