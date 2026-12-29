import type { InventoryCheckStockDifference, InventoryCheckTask, InventoryCheckTaskDetails, InventoryCheckTaskEvent } from '../../api/inventoryChecksTransport.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import { progressOrAllText, removedText } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
const who = (name: string | null | undefined) => typeof name === 'string' && name ? `@${name}` : ''
const join = (parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' · ')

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
  waiting_for_approval: ['inventory_check_task_waiting', 'Attention!'],
  approved: ['inventory_check_task_state_approved', 'Approved'],
  closed: ['inventory_check_task_state_closed', 'Closed'],
  closed_without_approval: ['inventory_check_task_closed_unapproved', 'Closed without approval'],
}

/** One line of the history: "Picked up · @who · date" (a code this screen does not know is shown as its raw code, never dropped). */
export function eventText(t: Translator, event: InventoryCheckTaskEvent): string {
  const known = EVENT_TEXT[event.code]
  const name = known ? label(t, known[0], known[1]) : String(event.code)
  const why = event.code === 'reopened' && event.reason === 'count_reopened' ? label(t, 'inventory_check_task_reopened_count', 'Reopened: a count was taken back')
    : event.code === 'reopened' && event.reason === 'set_undone' ? label(t, 'inventory_check_task_reopened_set', 'Reopened: a stock Set was undone')
      : event.code === 'reopened' && event.reason === 'recount' ? [label(t, 'inventory_check_task_reopened_recount', 'Handed back for a recount'), event.note].filter(Boolean).join(': ') : ''
  return join([why || name, who(event.by), fmtDateTime24(event.at)])
}

const countedApprovedText = (t: Translator, name: string, at: string) => join([label(t, 'inventory_check_task_counted_approved_by', 'Counted and approved by {name}').replace('{name}', who(name)), fmtDateTime24(at)])

/** The count that an approval decided, when the person who completed it is the approver: the newest approval and the waiting before it, with no reopening between. Events are newest first. */
function selfApproval(events: readonly InventoryCheckTaskEvent[]): { approved: InventoryCheckTaskEvent; waiting: InventoryCheckTaskEvent } | null {
  const from = events.findIndex(event => event.code === 'approved')
  if (from < 0) return null
  const approved = events[from]
  const before = events.slice(from + 1).find(event => event.code === 'waiting_for_approval' || event.code === 'reopened' || event.code === 'approved')
  return before?.code === 'waiting_for_approval' && approved.by && before.by === approved.by ? { approved, waiting: before } : null
}

/** `counts`: on a hand back, the counts whose figures it took back; each keeps them in its own history. */
export function historyLines(t: Translator, events: readonly InventoryCheckTaskEvent[]): Array<{ code: InventoryCheckTaskEvent['code']; at: string; text: string; counts: string[] }> {
  const own = selfApproval(events)
  return events.filter(event => event !== own?.waiting).map(event => ({
    code: event.code, at: event.at, counts: event.counts ?? [],
    text: own && event === own.approved ? countedApprovedText(t, event.by as string, event.at) : eventText(t, event),
  }))
}

/** A details answer the sheet can draw; anything less is a failed read. */
export function completeDetails(answer: unknown): boolean {
  const value = answer as Partial<InventoryCheckTaskDetails> | null | undefined
  return !!(value?.task && value.issued && value.approval && Array.isArray(value.events))
}

/** What the board row already knows, shaped like the details answer, so the sheet is full from its first frame and a read only adds the history, the differences and how it closed. */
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

/** The products whose count differs from stock and has not moved since it (a moved one needs a new count, not a difference): the same products the second review can set. */
export function differingProducts(units: readonly InventoryCheckStockDifference[]): number {
  return new Set(units.filter(unit => unit.moved_since_count === false).map(unit => unit.product_id)).size
}

export type DetailRow = { id: string; label: string; value: string }

/** The facts of the sheet, one short line each, in order. Everything comes from the board row or the details answer; nothing is guessed. `differences`: a figure, '…' while it is read, null to say nothing. */
export function detailRows(t: Translator, details: InventoryCheckTaskDetails, differences: number | string | null = null): DetailRow[] {
  const { task, issued, picked_up: pickedUp, approval, closed } = details
  const rows: DetailRow[] = [
    { id: 'date', label: label(t, 'date', 'Date'), value: fmtDateTime24(issued.at) },
    { id: 'products', label: label(t, 'products', 'Products'), value: join([String(task.total), task.removed > 0 ? removedText(t, task.removed) : '']) },
    { id: 'counted', label: label(t, 'inventory_check_counted', 'Counted'), value: task.status === 'closed' && task.at_close === true ? progressOrAllText(t, task) : `${task.done}/${task.total}` },
  ]
  const picker = label(t, 'inventory_check_task_doing', 'Picked up by')
  if (pickedUp) rows.push({ id: 'picked_up', label: picker, value: join([who(pickedUp.by), fmtDateTime24(pickedUp.at)]) })
  else if (task.status === 'open') rows.push({ id: 'picked_up', label: picker, value: label(t, 'inventory_check_task_nobody', 'Nobody yet') })
  if (who(issued.by)) rows.push({ id: 'created_by', label: label(t, 'inventory_check_created_by', 'Created by'), value: who(issued.by) })
  if (differences !== null) rows.push({ id: 'differences', label: label(t, 'inventory_check_issue', 'Differs'), value: String(differences) })
  const own = closed?.how === 'approval' ? selfApproval(details.events) : null
  if (closed) rows.push({ id: 'closed', label: label(t, 'shift_status_closed', 'Closed'), value: own ? countedApprovedText(t, own.approved.by as string, approval.approved_at ?? closed.at) : closedHowText(t, closed, approval) })
  return rows
}
