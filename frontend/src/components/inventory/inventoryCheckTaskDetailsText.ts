import type { InventoryCheckTask, InventoryCheckTaskDetails, InventoryCheckTaskEvent } from '../../api/inventoryChecksTransport.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
const who = (name: string | null | undefined) => typeof name === 'string' && name ? `@${name}` : ''
const join = (parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' · ')

/** One state word for the sheet's head: Closed, Approved, Waiting for approval, Open. */
export function taskStateText(t: Translator, task: Pick<InventoryCheckTask, 'status' | 'approval_state'>): string {
  if (task.status === 'closed') return task.approval_state === 'approved' ? label(t, 'inventory_check_task_state_approved', 'Approved') : label(t, 'inventory_check_task_state_closed', 'Closed')
  return task.approval_state === 'waiting' ? label(t, 'inventory_check_task_waiting', 'Waiting for approval') : label(t, 'open', 'Open')
}

/** How a closed task ended, with who and when: "Approved by @x · date", "Closed without approval · @x · date", "Closed by hand ...". */
export function closedHowText(t: Translator, closed: NonNullable<InventoryCheckTaskDetails['closed']>, approval: InventoryCheckTaskDetails['approval']): string {
  const at = fmtDateTime24(closed.at)
  if (closed.how === 'approval') return join([label(t, 'inventory_check_task_approved_by', 'Approved by {name}').replace('{name}', who(approval.approved_by ?? closed.by) || '—'), fmtDateTime24(approval.approved_at ?? closed.at)])
  if (closed.how === 'unapproved') return join([label(t, 'inventory_check_task_closed_unapproved', 'Closed without approval'), who(closed.by), at])
  if (closed.how === 'hand') return join([label(t, 'inventory_check_task_closed_hand', 'Closed by hand'), who(closed.by), at])
  if (closed.how === 'auto') return join([label(t, 'inventory_check_task_closed_auto', 'Closed automatically'), at])
  return join([label(t, 'inventory_check_task_state_closed', 'Closed'), who(closed.by), at])
}

const EVENT_TEXT: Record<string, [string, string]> = {
  issued: ['inventory_check_event_issued', 'Issued'],
  picked_up: ['inventory_check_event_picked_up', 'Picked up'],
  handed_back: ['inventory_check_event_handed_back', 'Handed back'],
  reopened: ['inventory_check_event_reopened', 'Reopened'],
  waiting_for_approval: ['inventory_check_task_waiting', 'Waiting for approval'],
  approved: ['inventory_check_task_state_approved', 'Approved'],
  closed: ['inventory_check_task_state_closed', 'Closed'],
  closed_without_approval: ['inventory_check_task_closed_unapproved', 'Closed without approval'],
}

/** One line of the history: "Picked up · @who · date" (a code this screen does not know is shown as its raw code, never dropped). */
export function eventText(t: Translator, event: InventoryCheckTaskEvent): string {
  const known = EVENT_TEXT[event.code]
  const name = known ? label(t, known[0], known[1]) : String(event.code)
  const why = event.code === 'reopened' && event.reason === 'count_reopened' ? label(t, 'inventory_check_task_reopened_count', 'Reopened: a count was taken back')
    : event.code === 'reopened' && event.reason === 'set_undone' ? label(t, 'inventory_check_task_reopened_set', 'Reopened: a stock Set was undone') : ''
  return join([why || name, who(event.by), fmtDateTime24(event.at)])
}

/** What the board row already knows, shaped like the details answer, so the sheet is full from its first frame and the read only adds the history and how it closed. */
export function provisionalDetails(task: InventoryCheckTask): InventoryCheckTaskDetails {
  return {
    task,
    issued: { by: task.issued_by ?? null, at: task.issued_at },
    picked_up: task.picked_up_by ? { by: task.picked_up_by, at: task.picked_up_at ?? task.issued_at } : null,
    approval: { state: task.approval_state ?? null, waiting_at: task.waiting_at ?? null, approved_by: task.approved_by ?? null, approved_at: task.approved_at ?? null },
    closed: task.status === 'closed' && task.closed_at ? { at: task.closed_at, how: task.approval_state === 'approved' ? 'approval' : 'unknown', by: null } : null,
    events: [], stock_differences: null, can_approve: task.can_approve === true,
  }
}

export type DetailRow = { id: string; label: string; value: string }

/** The facts rows of the sheet, in order. Everything comes from the details answer; nothing is guessed. */
export function detailRows(t: Translator, details: InventoryCheckTaskDetails): DetailRow[] {
  const { task, issued, picked_up: pickedUp, approval, closed } = details
  const rows: DetailRow[] = [
    { id: 'state', label: label(t, 'status', 'Status'), value: taskStateText(t, task) },
    { id: 'issued', label: label(t, 'inventory_check_task_issued_by', 'Issued by'), value: join([who(issued.by), fmtDateTime24(issued.at)]) },
    { id: 'doing', label: label(t, 'inventory_check_task_doing', 'Doing it'), value: pickedUp ? join([who(pickedUp.by), label(t, 'inventory_check_task_since', 'since {date}').replace('{date}', fmtDateTime24(pickedUp.at))]) : label(t, 'inventory_check_task_nobody', 'Nobody yet') },
    { id: 'progress', label: label(t, 'inventory_check_counted', 'Counted'), value: `${task.done}/${task.total}` },
  ]
  if (approval.state === 'waiting') rows.push({ id: 'approval', label: label(t, 'inventory_check_approval', 'Count approval'), value: join([label(t, 'inventory_check_task_waiting', 'Waiting for approval'), approval.waiting_at ? fmtDateTime24(approval.waiting_at) : '']) })
  if (closed) rows.push({ id: 'closed', label: label(t, 'shift_status_closed', 'Closed'), value: closedHowText(t, closed, approval) })
  return rows
}
