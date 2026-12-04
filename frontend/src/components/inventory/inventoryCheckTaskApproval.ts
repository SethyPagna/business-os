import type { InventoryCheckStockDifference, InventoryCheckTask } from '../../api/inventoryChecksTransport.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { taskName, taskNumberText, type TaskReview } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** The most products the second review lists by name; the rest are counted in one "and N more" row. */
export const SET_REVIEW_ROWS = 8

/** An open task whose every countable product is counted and that no approver has decided yet. */
export const isWaitingForApproval = (task: Pick<InventoryCheckTask, 'status' | 'approval_state'>) => task.status === 'open' && task.approval_state === 'waiting'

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

/** The second review, asked after an approval: the products whose count differs from the stock now, each as "stock now → counted". */
export function stockSetReview(t: Translator, differences: readonly InventoryCheckStockDifference[], branchName: string | null): ConfirmRequest {
  const shown = differences.slice(0, SET_REVIEW_ROWS)
  const items = shown.map(row => ({ label: row.name, value: `${row.stock_now} → ${row.counted}` }))
  if (differences.length > shown.length) items.push({ label: label(t, 'inventory_check_task_set_more', 'and {count} more').replace('{count}', String(differences.length - shown.length)), value: '' })
  items.push({ label: label(t, 'branch', 'Branch'), value: branchName || '—' })
  return {
    title: label(t, 'inventory_check_task_set_title', 'Set stock to these counts?'),
    message: label(t, 'inventory_check_task_set_message', 'Products: {count}. The task stays approved if you do not.').replace('{count}', String(differences.length)),
    items,
    confirmLabel: label(t, 'inventory_check_set', 'Set'),
  }
}

/** The Set request of one product, through the existing Set quantity path (`adjustStock`): the branch total becomes the counted figure. */
export function stockSetBody(row: InventoryCheckStockDifference, branchId: number, reason: string, clientRequestId: string) {
  return { type: 'set' as const, productId: row.product_id, branchId, quantity: row.counted, reason, client_request_id: clientRequestId }
}

/** The one line after the Sets: how many were set and how many were not. */
export function stockSetResultText(t: Translator, done: number, failed: number): string {
  if (failed === 0) return label(t, 'inventory_check_task_set_done', 'Stock set for {count} products').replace('{count}', String(done))
  return label(t, 'inventory_check_task_set_partial', 'Stock set for {done} products. {failed} not set.').replace('{done}', String(done)).replace('{failed}', String(failed))
}
